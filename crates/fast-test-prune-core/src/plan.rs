//! Ranking & budget pruning. Port of `planWithinBudget` from
//! `src/core/selection.ts`.
//!
//! Note: TS breaks comparator ties with `String.prototype.localeCompare`;
//! this port uses byte ordering (`str::cmp`). For ASCII repo paths the two
//! agree for the keys that matter (score/density ties are rare), and every
//! comparator chain ends at a unique file name so results stay deterministic.

use std::cmp::Ordering;

use crate::graph::default_bucket_of;
use crate::types::{BudgetPlan, PlanWithinBudgetInput, RankedTest};

type Comparator = fn(&RankedTest, &RankedTest) -> Ordering;

/// Default failure-rate prior strength (mirrors the TS selection.ts port).
const DEFAULT_FAILURE_PRIOR_WEIGHT: f64 = 0.5;

/// Failure-rate prior boost: score × (1 + weight × clamp(rate, 0, 1)).
fn apply_failure_prior(score: f64, rate: Option<f64>, weight: f64) -> f64 {
    match rate {
        Some(rate) if rate.is_finite() && weight > 0.0 => {
            score * (1.0 + weight * rate.clamp(0.0, 1.0))
        }
        _ => score,
    }
}

fn cmp_f64(a: f64, b: f64) -> Ordering {
    b.partial_cmp(&a).unwrap_or(Ordering::Equal)
}

fn by_density_descending(a: &RankedTest, b: &RankedTest) -> Ordering {
    cmp_f64(a.density, b.density)
        .then_with(|| cmp_f64(a.score, b.score))
        .then_with(|| a.file.cmp(&b.file))
}

fn comparator_for(strategy: &str) -> Comparator {
    match strategy {
        "score" => |a, b| {
            cmp_f64(a.score, b.score)
                .then_with(|| cmp_f64(a.density, b.density))
                .then_with(|| a.file.cmp(&b.file))
        },
        "duration" => |a, b| {
            a.estimated_ms
                .partial_cmp(&b.estimated_ms)
                .unwrap_or(Ordering::Equal)
                .then_with(|| cmp_f64(a.score, b.score))
                .then_with(|| a.file.cmp(&b.file))
        },
        _ => by_density_descending,
    }
}

/// Default duration exponent in density mode (mirrors TS DEFAULT_DURATION_EXPONENT).
const DEFAULT_DURATION_EXPONENT: f64 = 0.2;

pub fn plan_within_budget(input: &PlanWithinBudgetInput) -> BudgetPlan {
    let comparator = comparator_for(input.ranking.strategy.as_deref().unwrap_or("density"));
    let duration_exponent = input
        .ranking
        .duration_exponent
        .unwrap_or(DEFAULT_DURATION_EXPONENT);
    let pruning = &input.pruning;
    let prior_weight = input
        .failure_prior_weight
        .unwrap_or(DEFAULT_FAILURE_PRIOR_WEIGHT);
    let mut ranked: Vec<RankedTest> = input
        .selection
        .tests
        .iter()
        .map(|t| {
            let estimated_ms = input
                .estimates
                .get(&t.file)
                .copied()
                .unwrap_or(0.0)
                .max(1.0);
            // EMA failure-rate prior: recently failing tests get a gentle
            // score boost so real regressions claim budget first.
            let score = apply_failure_prior(t.score, input.failure_rates.get(&t.file).copied(), prior_weight);
            let cost = if (duration_exponent - 1.0).abs() < f64::EPSILON {
                estimated_ms
            } else {
                estimated_ms.powf(duration_exponent.max(0.0)).max(1.0)
            };
            RankedTest {
                file: t.file.clone(),
                score,
                mandatory: t.mandatory,
                reasons: t.reasons.clone(),
                estimated_ms,
                density: score / cost,
            }
        })
        .collect();

    let is_protected = |t: &RankedTest| -> bool {
        t.mandatory
            || pruning
                .guaranteed_score
                .is_some_and(|threshold| t.score >= threshold)
    };

    let mandatory: Vec<RankedTest> = ranked.iter().filter(|t| is_protected(t)).cloned().collect();
    let dropped_by_score: Vec<RankedTest> = ranked
        .iter()
        .filter(|t| !is_protected(t) && pruning.min_score.is_some_and(|min| t.score < min))
        .cloned()
        .collect();
    // Single-file wall-clock cap: one file cannot be split across workers, so
    // a non-mandatory test whose estimate alone exceeds the remaining wall
    // budget can never fit and is pruned up front.
    let dropped_by_wall: Vec<RankedTest> = ranked
        .iter()
        .filter(|t| {
            !is_protected(t)
                && !pruning.min_score.is_some_and(|min| t.score < min)
                && input.wall_cap_ms.is_some_and(|cap| t.estimated_ms > cap)
        })
        .cloned()
        .collect();
    ranked.retain(|t| {
        !is_protected(t)
            && !pruning.min_score.is_some_and(|min| t.score < min)
            && !input.wall_cap_ms.is_some_and(|cap| t.estimated_ms > cap)
    });
    let mut optional = ranked;
    optional.sort_by(comparator);

    let mut run: Vec<RankedTest> = mandatory;
    let mut pruned: Vec<RankedTest> = dropped_by_score;
    pruned.extend(dropped_by_wall);
    let mut total: f64 = run.iter().map(|t| t.estimated_ms).sum();
    // maxTests is a hard cap on selected files; protected tests are exempt
    // (mandatory means never pruned) but count toward the cap.
    let cap_reached = |run_len: usize| pruning.max_tests.is_some_and(|max| run_len >= max);

    let mut index = 0usize;
    // Per-project reserves claim their slots before the global budget fills.
    // Already-selected mandatory tests count toward their project's quota,
    // and a reserve never pushes the total past the budget.
    if pruning.per_project_min.is_some_and(|min| min > 0) {
        let per_project_min = pruning.per_project_min.unwrap_or(0);
        let mut reserved: std::collections::HashMap<String, usize> = Default::default();
        for taken in &run {
            let project = input
                .project_buckets
                .get(&taken.file)
                .cloned()
                .unwrap_or_else(|| default_bucket_of(&taken.file));
            *reserved.entry(project).or_insert(0) += 1;
        }
        let mut rest: Vec<RankedTest> = Vec::new();
        for test in optional.into_iter() {
            let project = input
                .project_buckets
                .get(&test.file)
                .cloned()
                .unwrap_or_else(|| default_bucket_of(&test.file));
            let count = reserved.get(&project).copied().unwrap_or(0);
            if count < per_project_min
                && !cap_reached(run.len())
                && total + test.estimated_ms <= input.budget_ms
            {
                reserved.insert(project, count + 1);
                total += test.estimated_ms;
                run.push(test);
            } else {
                rest.push(test);
            }
        }
        optional = rest;
    }
    // minTests: the top-N ranked tests run even when the budget is exceeded.
    if let Some(min_tests) = pruning.min_tests {
        while run.len() < min_tests && index < optional.len() && !cap_reached(run.len()) {
            let test = optional[index].clone();
            index += 1;
            total += test.estimated_ms;
            run.push(test);
        }
    }
    while index < optional.len() {
        let test = optional[index].clone();
        index += 1;
        if cap_reached(run.len()) || total + test.estimated_ms > input.budget_ms {
            pruned.push(test);
        } else {
            total += test.estimated_ms;
            run.push(test);
        }
    }
    // Fail-fast ordering: highest-ranked first (the most likely failure per
    // invested second runs in the first second, under the default density
    // strategy).
    run.sort_by(comparator);
    // Wall-clock estimate: Vitest spreads files across workers, so the wall
    // time is startup overhead plus the worse of the slowest single file and
    // the summed durations divided across the workers.
    let estimated_wall_ms = input.workers.map(|workers| {
        let max_file_ms = run.iter().map(|t| t.estimated_ms).fold(0.0f64, f64::max);
        input.startup_ms.unwrap_or(0.0) + max_file_ms.max(total / workers.max(1.0))
    });
    BudgetPlan {
        run,
        pruned,
        estimated_total_ms: total,
        budget_ms: input.budget_ms,
        estimated_wall_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{
        PlanWithinBudgetInput, PruningInput, RankingInput, SelectedTest, Selection,
    };

    fn test(file: &str, score: f64, mandatory: bool) -> SelectedTest {
        SelectedTest {
            file: file.to_string(),
            score,
            mandatory,
            reasons: vec![],
        }
    }

    fn selection() -> Selection {
        Selection {
            tests: vec![
                test("fast.test.ts", 80.0, false),
                test("slow.test.ts", 90.0, false),
                test("must.test.ts", 10.0, true),
                test("mid.test.ts", 60.0, false),
            ],
            ..Default::default()
        }
    }

    fn estimates() -> std::collections::HashMap<String, f64> {
        std::collections::HashMap::from([
            ("fast.test.ts".to_string(), 100.0),  // density 0.8
            ("slow.test.ts".to_string(), 9000.0), // density 0.01
            ("must.test.ts".to_string(), 5000.0), // mandatory
            ("mid.test.ts".to_string(), 300.0),   // density 0.2
        ])
    }

    fn plan(selection: Selection, budget_ms: f64) -> BudgetPlan {
        plan_within_budget(&PlanWithinBudgetInput {
            selection,
            estimates: estimates(),
            budget_ms,
            ..Default::default()
        })
    }

    fn run_files(plan: &BudgetPlan) -> Vec<&str> {
        plan.run.iter().map(|t| t.file.as_str()).collect()
    }

    fn pruned_files_sorted(plan: &BudgetPlan) -> Vec<&str> {
        let mut files: Vec<&str> = plan.pruned.iter().map(|t| t.file.as_str()).collect();
        files.sort_unstable();
        files
    }

    fn no_mandatory() -> Selection {
        let mut s = selection();
        s.tests.retain(|t| !t.mandatory);
        s
    }

    #[test]
    fn failure_rate_prior_boosts_recent_regressions_gently() {
        // fast.test.ts (80, 100ms) vs mid.test.ts (60, 300ms): without a prior
        // fast wins on density (0.8 vs 0.2); a max failure rate lifts mid to
        // 60 × 1.5 / 300 = 0.3 — still below fast (gentle, no starvation),
        // while slow.test.ts (90, 9000ms, always failing) overtakes its
        // no-prior position against equal-density peers.
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            failure_rates: std::collections::HashMap::from([("mid.test.ts".to_string(), 1.0)]),
            ..Default::default()
        });
        assert_eq!(run_files(&plan), vec!["fast.test.ts", "mid.test.ts", "slow.test.ts"]);
        let mid = plan.run.iter().find(|t| t.file == "mid.test.ts").unwrap();
        assert_eq!(mid.score, 90.0);

        // weight 0 disables the prior entirely.
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            failure_rates: std::collections::HashMap::from([("mid.test.ts".to_string(), 1.0)]),
            failure_prior_weight: Some(0.0),
            ..Default::default()
        });
        let mid = plan.run.iter().find(|t| t.file == "mid.test.ts").unwrap();
        assert_eq!(mid.score, 60.0);
    }

    #[test]
    fn mandatory_kept_even_over_budget() {
        let plan = plan(selection(), 1000.0);
        assert!(run_files(&plan).contains(&"must.test.ts"));
    }

    #[test]
    fn greedy_prune_keeps_densest_ordered_by_density_desc() {
        let plan = plan(selection(), 5200.0);
        let files = run_files(&plan);
        assert!(files.contains(&"fast.test.ts"));
        assert!(!files.contains(&"mid.test.ts"));
        assert!(!files.contains(&"slow.test.ts"));
        assert_eq!(files[0], "fast.test.ts");
        assert_eq!(
            pruned_files_sorted(&plan),
            vec!["mid.test.ts", "slow.test.ts"]
        );
        assert_eq!(plan.estimated_total_ms, 5100.0);
    }

    #[test]
    fn wall_cap_prunes_single_files_that_can_never_fit() {
        // slow.test.ts (9000ms) alone exceeds the 8000ms wall cap: one file
        // cannot be split across workers, so it is pruned up front even with
        // a huge summed budget.
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            wall_cap_ms: Some(8_000.0),
            ..Default::default()
        });
        let files = run_files(&plan);
        assert!(files.contains(&"fast.test.ts"));
        assert!(files.contains(&"mid.test.ts"));
        assert!(!files.contains(&"slow.test.ts"));
    }

    #[test]
    fn wall_cap_does_not_touch_mandatory_tests() {
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: selection(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            wall_cap_ms: Some(1_000.0),
            ..Default::default()
        });
        assert!(run_files(&plan).contains(&"must.test.ts"));
    }

    #[test]
    fn estimated_wall_ms_uses_startup_and_workers() {
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: selection(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            workers: Some(4.0),
            startup_ms: Some(2_000.0),
            ..Default::default()
        });
        // run: must(5000) + slow(9000) + fast(100) + mid(300) = 14400;
        // wall = 2000 + max(9000, 14400/4=3600) = 11000.
        assert_eq!(plan.estimated_wall_ms, Some(11_000.0));
    }

    #[test]
    fn min_score_drops_weak_tests_before_budgeting() {
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: selection(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            pruning: PruningInput {
                min_score: Some(70.0),
                ..Default::default()
            },
            ..Default::default()
        });
        let files = run_files(&plan);
        assert!(files.contains(&"fast.test.ts"));
        assert!(files.contains(&"slow.test.ts"));
        assert!(files.contains(&"must.test.ts"));
        assert!(!files.contains(&"mid.test.ts"));
        assert_eq!(pruned_files_sorted(&plan), vec!["mid.test.ts"]);
    }

    #[test]
    fn guaranteed_score_makes_high_scorers_unprunable() {
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100.0,
            pruning: PruningInput {
                guaranteed_score: Some(85.0),
                ..Default::default()
            },
            ..Default::default()
        });
        assert_eq!(run_files(&plan), vec!["slow.test.ts"]);
        assert_eq!(
            pruned_files_sorted(&plan),
            vec!["fast.test.ts", "mid.test.ts"]
        );
    }

    #[test]
    fn min_tests_keeps_top_n_even_over_budget() {
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100.0,
            pruning: PruningInput {
                min_tests: Some(2),
                ..Default::default()
            },
            ..Default::default()
        });
        assert_eq!(run_files(&plan), vec!["fast.test.ts", "mid.test.ts"]);
        assert_eq!(pruned_files_sorted(&plan), vec!["slow.test.ts"]);
    }

    #[test]
    fn max_tests_hard_caps_selected_files() {
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            pruning: PruningInput {
                max_tests: Some(2),
                ..Default::default()
            },
            ..Default::default()
        });
        assert_eq!(run_files(&plan), vec!["fast.test.ts", "mid.test.ts"]);
        assert_eq!(pruned_files_sorted(&plan), vec!["slow.test.ts"]);
    }

    #[test]
    fn per_project_min_reserves_before_budget_fills() {
        let selection = Selection {
            tests: vec![
                test("packages/a/x.test.ts", 90.0, false),
                test("packages/a/y.test.ts", 85.0, false),
                test("packages/b/z.test.ts", 80.0, false),
            ],
            ..Default::default()
        };
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection,
            estimates: std::collections::HashMap::from([
                ("packages/a/x.test.ts".to_string(), 600.0),
                ("packages/a/y.test.ts".to_string(), 600.0),
                ("packages/b/z.test.ts".to_string(), 600.0),
            ]),
            budget_ms: 1_250.0,
            pruning: PruningInput {
                per_project_min: Some(1),
                ..Default::default()
            },
            ..Default::default()
        });
        assert!(run_files(&plan).contains(&"packages/b/z.test.ts"));
    }

    #[test]
    fn per_project_min_counts_mandatory_toward_quota_and_respects_budget() {
        let selection = Selection {
            tests: vec![
                test("packages/a/must.test.ts", 10.0, true),
                test("packages/a/x.test.ts", 90.0, false),
                test("packages/b/z.test.ts", 80.0, false),
            ],
            ..Default::default()
        };
        let plan = plan_within_budget(&PlanWithinBudgetInput {
            selection,
            estimates: std::collections::HashMap::from([
                ("packages/a/must.test.ts".to_string(), 500.0),
                ("packages/a/x.test.ts".to_string(), 600.0),
                ("packages/b/z.test.ts".to_string(), 600.0),
            ]),
            // must(500) + z(600) fits 1100; x(600) would break the budget.
            budget_ms: 1_150.0,
            pruning: PruningInput {
                per_project_min: Some(1),
                ..Default::default()
            },
            ..Default::default()
        });
        let files = run_files(&plan);
        // The mandatory test already fills packages/a's quota → x is not
        // reserved; z wins packages/b's slot within budget.
        assert!(files.contains(&"packages/a/must.test.ts"));
        assert!(files.contains(&"packages/b/z.test.ts"));
        assert!(!files.contains(&"packages/a/x.test.ts"));
    }

    #[test]
    fn ranking_strategies_change_budget_claim_order() {
        let by_score = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            ranking: RankingInput {
                strategy: Some("score".to_string()),
                ..Default::default()
            },
            ..Default::default()
        });
        assert_eq!(
            run_files(&by_score),
            vec!["slow.test.ts", "fast.test.ts", "mid.test.ts"]
        );
        let by_duration = plan_within_budget(&PlanWithinBudgetInput {
            selection: no_mandatory(),
            estimates: estimates(),
            budget_ms: 100_000.0,
            ranking: RankingInput {
                strategy: Some("duration".to_string()),
                ..Default::default()
            },
            ..Default::default()
        });
        assert_eq!(
            run_files(&by_duration),
            vec!["fast.test.ts", "mid.test.ts", "slow.test.ts"]
        );
    }
}
