//! Impacted-test selection: multi-channel recall → denoise → rank → budget.
//! Port of `selectImpactedTests` from `src/core/selection.ts`.
//!
//! The declarative-rule *matching* (RegExp / function matchers) stays on the
//! JS side; this module consumes pre-matched `RuleDecision`s so behavior is
//! identical without porting JS regex semantics.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;

use crate::graph::{
    collect_dependents, default_bucket_of, is_test_file, CollectOptions,
    DEFAULT_FAN_OUT_NEIGHBOR_CAP, DEFAULT_FAN_OUT_THRESHOLD, DEFAULT_MAX_HOPS,
};
use crate::types::{
    EdgeKind, PlanSelectionInput, RecallReason, RuleAction, SelectedTest, Selection,
};

/// Basenames whose name-mapping would recall half the repo.
const GENERIC_BASENAMES: [&str; 5] = ["index", "types", "constants", "utils", "helpers"];

/// Extra weight for a second independent recall channel (sub-linear fusion).
const SECOND_CHANNEL_BONUS: f64 = 0.25;
const PROJECT_TESTS_SCORE: f64 = 25.0;

#[derive(Clone, Copy, Debug)]
struct Weights {
    changed_test: f64,
    name_mapping_same_path: f64,
    name_mapping_same_project: f64,
    name_mapping_cross_project: f64,
    rule_recall: f64,
    dependency_base: f64,
    dependency_hop_penalty: f64,
    runtime_only: f64,
    path_literal: f64,
    co_change: f64,
    pinned: f64,
    prune_watch: f64,
}

const DEFAULT_WEIGHTS: Weights = Weights {
    changed_test: 100.0,
    name_mapping_same_path: 85.0,
    name_mapping_same_project: 70.0,
    name_mapping_cross_project: 25.0,
    rule_recall: 70.0,
    dependency_base: 100.0,
    dependency_hop_penalty: 20.0,
    runtime_only: 40.0,
    path_literal: 40.0,
    co_change: 60.0,
    pinned: 100.0,
    prune_watch: 80.0,
};

// ── `@prune-watch` glob matching ──────────────────────────────────────

fn glob_inner(p: &[char], pi: usize, s: &[char], si: usize) -> bool {
    if pi == p.len() {
        return si == s.len();
    }
    if p[pi] == '*' {
        if pi + 1 < p.len() && p[pi + 1] == '*' {
            // '**' matches any run of characters, '/' included.
            return glob_inner(p, pi + 2, s, si) || (si < s.len() && glob_inner(p, pi, s, si + 1));
        }
        return glob_inner(p, pi + 1, s, si)
            || (si < s.len() && s[si] != '/' && glob_inner(p, pi, s, si + 1));
    }
    if si == s.len() {
        return false;
    }
    if p[pi] == '?' {
        return s[si] != '/' && glob_inner(p, pi + 1, s, si + 1);
    }
    p[pi] == s[si] && glob_inner(p, pi + 1, s, si + 1)
}

/**
 * Match a repo-relative path against a self-declared `@prune-watch` glob:
 * `**` crosses `/`, `*` and `?` stay within one path segment, everything
 * else is literal. Kept algorithm-identical to the TS port
 * (`matchWatchGlob` in src/core/selection.ts).
 */
pub fn watch_glob_match(pattern: &str, path: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = path.chars().collect();
    glob_inner(&p, 0, &s, 0)
}

pub fn is_parseable(path: &str) -> bool {
    const PARSEABLE_SUFFIXES: [&str; 8] =
        [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
    PARSEABLE_SUFFIXES.iter().any(|s| path.ends_with(s))
}

fn is_dependency_candidate(path: &str) -> bool {
    const CANDIDATE_SUFFIXES: [&str; 13] = [
        ".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".sql", ".json", ".yaml",
        ".yml", ".proto",
    ];
    CANDIDATE_SUFFIXES.iter().any(|s| path.ends_with(s)) || path.ends_with(".go")
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn strip_test_marker(file_stem: &str) -> &str {
    const MARKERS: [&str; 6] = [".test", "-test", ".spec", "-spec", ".e2e", "-e2e"];
    for marker in MARKERS {
        for (idx, _) in file_stem.match_indices(marker) {
            let after = &file_stem[idx + marker.len()..];
            if after.is_empty() || after.starts_with('.') {
                return &file_stem[..idx];
            }
        }
    }
    file_stem
}

fn stem(path: &str) -> &str {
    let base = basename(path);
    for ext in [
        ".tsx", ".ts", ".jsx", ".js", ".mtsx", ".mts", ".ctsx", ".cts", ".mjsx", ".mjs", ".cjsx",
        ".cjs",
    ] {
        if let Some(stripped) = base.strip_suffix(ext) {
            return stripped;
        }
    }
    base
}

/// Directory path inside its project, sans the conventional src/test root.
fn inner_dir(path: &str, project_prefix: &str) -> String {
    let rel = &path[project_prefix.len().min(path.len())..];
    let mut parts: Vec<&str> = rel.split('/').collect();
    parts.pop();
    parts
        .into_iter()
        .filter(|p| *p != "src" && *p != "test" && *p != "__tests__")
        .collect::<Vec<_>>()
        .join("/")
}

/// Two-segment project prefix heuristic (`packages/x/`, `apps/x/`, ...).
fn heuristic_prefix_of(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() >= 2 {
        Some(format!("{}/{}/", parts[0], parts[1]))
    } else {
        None
    }
}

#[derive(Default)]
struct TestAccum {
    mandatory: bool,
    reasons: Vec<RecallReason>,
    /// Best score per recall channel kind.
    channel_scores: HashMap<&'static str, f64>,
}

fn upsert(
    tests: &mut IndexMap<String, TestAccum>,
    file: &str,
    score: f64,
    mandatory: bool,
    reason: RecallReason,
) {
    let channel = reason.channel();
    let entry = tests.entry(file.to_string()).or_default();
    entry.mandatory = entry.mandatory || mandatory;
    entry.reasons.push(reason);
    let prev = entry.channel_scores.get(channel).copied().unwrap_or(0.0);
    if score > prev {
        entry.channel_scores.insert(channel, score);
    }
}

fn combine_scores(channel_scores: &HashMap<&'static str, f64>, mode: &str, factor: f64) -> f64 {
    let mut ranked: Vec<f64> = channel_scores.values().copied().collect();
    ranked.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
    match mode {
        "sum" => ranked.iter().sum(),
        "max" => ranked.first().copied().unwrap_or(0.0),
        "sublinear" => {
            ranked.first().copied().unwrap_or(0.0) + factor * ranked.get(1).copied().unwrap_or(0.0)
        }
        // noisy-or (default): independent evidence channels combine
        // probabilistically instead of capping the second channel at a fixed
        // sublinear bonus — 100 × (1 - ∏(1 - min(0.99, s/100))).
        _ => {
            let mut miss = 1.0f64;
            for score in ranked {
                miss *= 1.0 - (score / 100.0).min(0.99);
            }
            100.0 * (1.0 - miss)
        }
    }
}

pub fn select_impacted_tests(input: &PlanSelectionInput) -> Selection {
    let test_set: HashSet<&str> = input.all_test_files.iter().map(String::as_str).collect();
    let mut tests: IndexMap<String, TestAccum> = IndexMap::new();
    let mut global_reasons: Vec<String> = Vec::new();
    let mut hints: Vec<String> = Vec::new();
    let mut matched_changed: HashSet<&str> = HashSet::new();

    let channels = (
        input.channels.changed_test.unwrap_or(true),
        input.channels.name_mapping.unwrap_or(true),
        input.channels.dependency.unwrap_or(true),
        input.channels.config_rules.unwrap_or(true),
        input.channels.runtime_only.unwrap_or(true),
        input.channels.path_literal.unwrap_or(true),
        input.channels.co_change.unwrap_or(true),
        input.channels.pinned.unwrap_or(true),
        input.channels.prune_watch.unwrap_or(true),
    );
    let (
        ch_changed_test,
        ch_name_mapping,
        ch_dependency,
        ch_config_rules,
        ch_runtime_only,
        ch_path_literal,
        ch_co_change,
        ch_pinned,
        ch_prune_watch,
    ) = channels;
    let weights = Weights {
        changed_test: input
            .weights
            .changed_test
            .unwrap_or(DEFAULT_WEIGHTS.changed_test),
        name_mapping_same_path: input
            .weights
            .name_mapping_same_dir
            .unwrap_or(DEFAULT_WEIGHTS.name_mapping_same_path),
        name_mapping_same_project: input
            .weights
            .name_mapping_same_pkg
            .unwrap_or(DEFAULT_WEIGHTS.name_mapping_same_project),
        name_mapping_cross_project: input
            .weights
            .name_mapping_cross_pkg
            .unwrap_or(DEFAULT_WEIGHTS.name_mapping_cross_project),
        rule_recall: input
            .weights
            .config_rule
            .unwrap_or(DEFAULT_WEIGHTS.rule_recall),
        dependency_base: input
            .weights
            .dependency_base
            .unwrap_or(DEFAULT_WEIGHTS.dependency_base),
        dependency_hop_penalty: input
            .weights
            .dependency_hop_decay
            .unwrap_or(DEFAULT_WEIGHTS.dependency_hop_penalty),
        runtime_only: input
            .weights
            .runtime_only
            .unwrap_or(DEFAULT_WEIGHTS.runtime_only),
        path_literal: input
            .weights
            .path_literal
            .unwrap_or(DEFAULT_WEIGHTS.path_literal),
        co_change: input.weights.co_change.unwrap_or(DEFAULT_WEIGHTS.co_change),
        pinned: input.weights.pinned.unwrap_or(DEFAULT_WEIGHTS.pinned),
        prune_watch: input
            .weights
            .prune_watch
            .unwrap_or(DEFAULT_WEIGHTS.prune_watch),
    };
    let rule_decisions: HashMap<&str, &crate::types::RuleDecision> = if ch_config_rules {
        input
            .rule_decisions
            .iter()
            .map(|d| (d.changed_file.as_str(), d))
            .collect()
    } else {
        HashMap::new()
    };
    let projects = &input.projects;
    let prefix_of = |path: &str| -> Option<String> {
        projects
            .iter()
            .find(|p| path.starts_with(&p.prefix))
            .map(|p| p.prefix.clone())
            .or_else(|| heuristic_prefix_of(path))
    };

    let mut tests_by_stem: HashMap<String, Vec<&str>> = HashMap::new();
    for file in &input.all_test_files {
        let file_stem = stem(file);
        let test_stem = strip_test_marker(file_stem);
        tests_by_stem
            .entry(test_stem.to_string())
            .or_default()
            .push(file.as_str());
    }

    // Channel 3 first: declarative rules decide global vs. targeted.
    let mut graph_candidates: Vec<String> = input.extra_graph_candidates.clone();
    let mut candidate_set: HashSet<String> = graph_candidates.iter().cloned().collect();
    for file in &input.changed_files {
        let file = file.as_str();
        if is_test_file(file) {
            if ch_changed_test {
                upsert(
                    &mut tests,
                    file,
                    weights.changed_test,
                    true,
                    RecallReason::ChangedTest,
                );
                matched_changed.insert(file);
            }
            continue;
        }
        // Precise lockfile recall: the JS side vouches the changed package
        // names were confidently extracted — recall the tests that
        // transitively import them (`npm:<pkg>` virtual nodes) instead of
        // running the full suite. Absent entries fall through to the
        // (pre-matched) build-critical global decision — fail open.
        if let Some(packages) = input.lockfile_changes.get(file) {
            for pkg in packages {
                let node = format!("npm:{pkg}");
                if candidate_set.insert(node.clone()) {
                    graph_candidates.push(node);
                }
            }
            matched_changed.insert(file);
            continue;
        }
        if let Some(decision) = rule_decisions.get(file) {
            match decision.action {
                Some(RuleAction::Global) => {
                    global_reasons.push(format!("{file} ({})", decision.rule));
                    matched_changed.insert(file);
                    continue;
                }
                Some(RuleAction::Ignore) => {
                    matched_changed.insert(file);
                    continue;
                }
                Some(RuleAction::Recall) => {
                    let score = decision.score.unwrap_or(weights.rule_recall);
                    let mandatory = decision.mandatory.unwrap_or(true);
                    for test in &decision.tests {
                        if test_set.contains(test.as_str()) {
                            upsert(
                                &mut tests,
                                test,
                                score,
                                mandatory,
                                RecallReason::Rule {
                                    rule: decision.rule.clone(),
                                },
                            );
                        }
                    }
                    if let Some(hint) = &decision.hint {
                        hints.push(hint.clone());
                    }
                    matched_changed.insert(file);
                    continue;
                }
                None => {}
            }
        }
        // Channel 1: path/name mapping, weighted by path affinity.
        if ch_name_mapping && is_parseable(file) && !GENERIC_BASENAMES.contains(&stem(file)) {
            let name = stem(file);
            let changed_prefix = prefix_of(file);
            let changed_dir = changed_prefix
                .as_deref()
                .map(|prefix| inner_dir(file, prefix))
                .unwrap_or_default();
            if let Some(matched_tests) = tests_by_stem.get(name) {
                for test in matched_tests {
                    let test_prefix = prefix_of(test);
                    let mut score = weights.name_mapping_cross_project;
                    if test_prefix.is_some() && test_prefix == changed_prefix {
                        score = match &test_prefix {
                            Some(prefix) if inner_dir(test, prefix) == changed_dir => {
                                weights.name_mapping_same_path
                            }
                            _ => weights.name_mapping_same_project,
                        };
                    }
                    upsert(
                        &mut tests,
                        test,
                        score,
                        false,
                        RecallReason::NameMapping {
                            source: file.to_string(),
                        },
                    );
                    matched_changed.insert(file);
                }
            }
        }
        // Co-change channel: capped, time-decayed git co-change recall.
        // Test targets are recalled directly (confidence-scaled); source
        // targets join the dependency traversal as extra roots.
        if ch_co_change {
            if let Some(targets) = input.co_change.get(file) {
                let mut recalled = false;
                for target in targets {
                    if test_set.contains(target.target.as_str()) {
                        upsert(
                            &mut tests,
                            &target.target,
                            weights.co_change * target.confidence,
                            false,
                            RecallReason::CoChange {
                                source: file.to_string(),
                            },
                        );
                        recalled = true;
                    } else if candidate_set.insert(target.target.clone()) {
                        graph_candidates.push(target.target.clone());
                        recalled = true;
                    }
                }
                if recalled {
                    matched_changed.insert(file);
                }
            }
        }
        if ch_dependency && is_dependency_candidate(file) {
            graph_candidates.push(file.to_string());
        }
    }

    // Last-failure pinning: previously failed tests are recalled mandatory so
    // a fix-verify loop never loses them to budget pruning. Pins not in the
    // collected test set (deleted/renamed files) are ignored — the reporter
    // prunes them from pinned.json.
    if ch_pinned {
        for file in &input.pinned_tests {
            if test_set.contains(file.as_str()) {
                upsert(&mut tests, file, weights.pinned, true, RecallReason::Pinned);
            }
        }
    }

    // Self-declared `// @prune-watch` annotations: a changed file matching
    // any of a test file's globs recalls the declaring test. This explicit
    // opt-in applies even to files a declarative rule ignored (e.g. docs) —
    // the annotation is the test author's deliberate association.
    if ch_prune_watch && !input.watch_globs.is_empty() {
        for (test, globs) in &input.watch_globs {
            if !test_set.contains(test.as_str()) {
                continue;
            }
            for changed in &input.changed_files {
                let mut matched = false;
                for pattern in globs {
                    if watch_glob_match(pattern, changed) {
                        upsert(
                            &mut tests,
                            test,
                            weights.prune_watch,
                            false,
                            RecallReason::PruneWatch {
                                source: changed.clone(),
                                pattern: pattern.clone(),
                            },
                        );
                        matched = true;
                        break; // One matching glob per changed file is enough.
                    }
                }
                if matched {
                    matched_changed.insert(changed.as_str());
                }
            }
        }
    }

    // Channel 2: reverse dependency graph with symbol propagation.
    if ch_dependency {
        let touched_symbols: HashMap<String, Option<HashSet<String>>> = input
            .touched_symbols
            .iter()
            .map(|(file, symbols)| {
                (
                    file.clone(),
                    symbols.as_ref().map(|list| list.iter().cloned().collect()),
                )
            })
            .collect();
        let collect_options = CollectOptions {
            max_hops: input.collect_options.max_hops.unwrap_or(DEFAULT_MAX_HOPS),
            fan_out_threshold: input
                .collect_options
                .fan_out_threshold
                .unwrap_or(DEFAULT_FAN_OUT_THRESHOLD),
            fan_out_neighbor_cap: input
                .collect_options
                .fan_out_neighbor_cap
                .unwrap_or(DEFAULT_FAN_OUT_NEIGHBOR_CAP),
            touched_symbols,
            ignore_type_imports: input
                .ignore_type_imports
                .or(input.collect_options.ignore_type_imports)
                .unwrap_or(false),
        };
        let bucket_of = |path: &str| -> String {
            projects
                .iter()
                .find(|p| path.starts_with(&p.prefix))
                .map(|p| p.prefix.clone())
                .unwrap_or_else(|| default_bucket_of(path))
        };
        let hits = collect_dependents(
            &input.graph,
            &graph_candidates,
            &collect_options,
            &is_test_file,
            &bucket_of,
        );
        for hit in hits.values() {
            if !test_set.contains(hit.file.as_str()) {
                continue;
            }
            let reason = if hit.via_literal {
                RecallReason::PathLiteral {
                    source: hit.origin.clone(),
                }
            } else {
                RecallReason::Dependency {
                    source: hit.origin.clone(),
                    hops: hit.hops,
                    symbol_filtered: hit.symbol_filtered,
                }
            };
            let score = if hit.via_literal {
                weights.path_literal
            } else {
                weights.dependency_base - weights.dependency_hop_penalty * hit.hops as f64
            };
            if hit.via_literal && !ch_path_literal {
                continue;
            }
            upsert(&mut tests, &hit.file, score, false, reason);
        }
        for file in &graph_candidates {
            if input.graph.reverse.get(file).map_or(0, Vec::len) > 0 {
                matched_changed.insert(file);
            }
        }
    }

    // Isolated runtime-only channel: runtime edges (importDurations write-
    // back) are never traversed by the dependency channel — a changed target
    // recalls its runtime observers directly at a low weight.
    if ch_runtime_only {
        for file in &graph_candidates {
            let file = file.as_str();
            if changed_has_runtime_observers(input, file) {
                for edge in input.graph.reverse.get(file).unwrap_or(&Vec::new()) {
                    if edge.kind != EdgeKind::Runtime {
                        continue;
                    }
                    let importer = edge.importer.as_str();
                    if !test_set.contains(importer) {
                        continue;
                    }
                    upsert(
                        &mut tests,
                        importer,
                        weights.runtime_only,
                        false,
                        RecallReason::RuntimeOnly {
                            source: file.to_string(),
                        },
                    );
                    matched_changed.insert(file);
                }
            }
        }
    }

    // Non-source files inside a known project that produced no recall at all
    // fall back to that project's tests (assets, fixtures, SQL, ...).
    for file in &input.changed_files {
        let file = file.as_str();
        if matched_changed.contains(file) || is_parseable(file) {
            continue;
        }
        let Some(project) = projects.iter().find(|p| file.starts_with(&p.prefix)) else {
            continue;
        };
        for test in &input.all_test_files {
            if test.starts_with(&project.prefix) {
                upsert(
                    &mut tests,
                    test,
                    PROJECT_TESTS_SCORE,
                    false,
                    RecallReason::Rule {
                        rule: "project-tests".to_string(),
                    },
                );
            }
        }
    }

    let fusion_mode = input.fusion.mode.as_deref().unwrap_or("noisy-or");
    let fusion_factor = input
        .fusion
        .second_channel_factor
        .unwrap_or(SECOND_CHANNEL_BONUS);

    Selection {
        global: !global_reasons.is_empty(),
        global_reasons,
        tests: tests
            .into_iter()
            .map(|(file, accum)| SelectedTest {
                file,
                score: combine_scores(&accum.channel_scores, fusion_mode, fusion_factor),
                mandatory: accum.mandatory,
                reasons: accum.reasons,
            })
            .collect(),
        changed_files: input.changed_files.clone(),
        unmatched_files: input
            .changed_files
            .iter()
            .filter(|f| !matched_changed.contains(f.as_str()) && prefix_of(f).is_none())
            .cloned()
            .collect(),
        hints,
    }
}

fn changed_has_runtime_observers(input: &PlanSelectionInput, file: &str) -> bool {
    input
        .graph
        .reverse
        .get(file)
        .is_some_and(|edges| edges.iter().any(|e| e.kind == EdgeKind::Runtime))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{
        ChannelsInput, CoChangeTarget, EdgeKind, FusionInput, GraphInput, Names,
        PlanSelectionInput, ProjectInfo, ReverseEdge, RuleDecision, WeightsInput,
    };

    const ALL_TESTS: [&str; 5] = [
        "packages/foo/test/bar.test.ts",
        "packages/foo/test/nested/bar.test.ts",
        "packages/foo/test/baz.test.ts",
        "packages/other/test/bar.test.ts",
        "apps/web/test/bar.test.ts",
    ];

    fn projects() -> Vec<ProjectInfo> {
        vec![
            ProjectInfo {
                name: "foo".into(),
                prefix: "packages/foo/".into(),
            },
            ProjectInfo {
                name: "other".into(),
                prefix: "packages/other/".into(),
            },
            ProjectInfo {
                name: "web".into(),
                prefix: "apps/web/".into(),
            },
        ]
    }

    fn base_input(changed: &[&str]) -> PlanSelectionInput {
        PlanSelectionInput {
            changed_files: changed.iter().map(|s| s.to_string()).collect(),
            all_test_files: ALL_TESTS.iter().map(|s| s.to_string()).collect(),
            projects: projects(),
            ..Default::default()
        }
    }

    fn score_of(selection: &Selection, file: &str) -> Option<f64> {
        selection
            .tests
            .iter()
            .find(|t| t.file == file)
            .map(|t| t.score)
    }

    fn assert_score_close(actual: Option<f64>, expected: f64) {
        let Some(actual) = actual else {
            panic!("expected score {expected}, got None");
        };
        assert!(
            (actual - expected).abs() < 1e-9,
            "score {actual} deviates from {expected}"
        );
    }

    #[test]
    fn path_affinity_tiers() {
        let selection = select_impacted_tests(&base_input(&["packages/foo/src/bar.ts"]));
        assert_score_close(score_of(&selection, "packages/foo/test/bar.test.ts"), 85.0);
        assert_score_close(
            score_of(&selection, "packages/foo/test/nested/bar.test.ts"),
            70.0,
        );
        assert_score_close(
            score_of(&selection, "packages/other/test/bar.test.ts"),
            25.0,
        );
        assert_score_close(score_of(&selection, "apps/web/test/bar.test.ts"), 25.0);
        assert_eq!(score_of(&selection, "packages/foo/test/baz.test.ts"), None);
    }

    #[test]
    fn skips_generic_basenames() {
        let selection = select_impacted_tests(&base_input(&["packages/foo/src/index.ts"]));
        assert!(selection.tests.is_empty());
    }

    #[test]
    fn changed_test_recalls_itself_mandatory() {
        let selection = select_impacted_tests(&base_input(&["packages/foo/test/baz.test.ts"]));
        assert_eq!(selection.tests.len(), 1);
        assert!(selection.tests[0].mandatory);
        assert!(matches!(
            selection.tests[0].reasons[0],
            RecallReason::ChangedTest
        ));
    }

    #[test]
    fn fusion_adds_second_channel_bonus() {
        let graph = GraphInput {
            reverse: HashMap::from([(
                "packages/foo/src/widget.ts".to_string(),
                vec![ReverseEdge {
                    importer: "apps/web/test/widget.test.ts".to_string(),
                    names: Names::List(vec!["widget".into()]),
                    kind: EdgeKind::Import,
                    reexports: None,
                    type_only: false,
                }],
            )]),
            files: vec![],
        };
        let input = PlanSelectionInput {
            changed_files: vec!["packages/foo/src/widget.ts".to_string()],
            all_test_files: vec!["apps/web/test/widget.test.ts".to_string()],
            graph,
            projects: projects(),
            ..Default::default()
        };
        let selection = select_impacted_tests(&input);
        assert_eq!(selection.tests.len(), 1);
        let test = &selection.tests[0];
        // dependency hop1 = 80; name-mapping cross = 25;
        // noisy-or: 100 × (1 - (1-0.8)(1-0.25)) = 85.
        assert_score_close(Some(test.score), 85.0);
        let mut kinds: Vec<&str> = test.reasons.iter().map(|r| r.channel()).collect();
        kinds.sort();
        assert_eq!(kinds, vec!["dependency", "name-mapping"]);
    }

    #[test]
    fn build_critical_config_marks_global() {
        let mut input = base_input(&["package.json"]);
        input.rule_decisions = vec![RuleDecision {
            changed_file: "package.json".into(),
            rule: "build-critical-config".into(),
            action: Some(RuleAction::Global),
            ..Default::default()
        }];
        let selection = select_impacted_tests(&input);
        assert!(selection.global);
        assert!(selection.global_reasons[0].contains("build-critical-config"));
    }

    #[test]
    fn custom_rule_recalls_targeted_tests_mandatory_with_hint() {
        let mut input = base_input(&["config/grafana/x.yml"]);
        input.all_test_files = vec![
            "packages/foo/test/dockerfile.test.ts".to_string(),
            "packages/foo/test/bar.test.ts".to_string(),
        ];
        input.rule_decisions = vec![RuleDecision {
            changed_file: "config/grafana/x.yml".into(),
            rule: "deploy-config".into(),
            action: Some(RuleAction::Recall),
            tests: vec!["packages/foo/test/dockerfile.test.ts".into()],
            hint: Some("deploy config changed".into()),
            ..Default::default()
        }];
        let selection = select_impacted_tests(&input);
        assert_eq!(selection.tests.len(), 1);
        assert_eq!(
            selection.tests[0].file,
            "packages/foo/test/dockerfile.test.ts"
        );
        assert!(selection.tests[0].mandatory);
        assert_eq!(selection.hints, vec!["deploy config changed".to_string()]);
    }

    #[test]
    fn non_source_file_in_project_falls_back_to_project_tests() {
        let selection = select_impacted_tests(&base_input(&["packages/foo/fixtures/data.json"]));
        let files: Vec<&str> = selection.tests.iter().map(|t| t.file.as_str()).collect();
        assert!(files.contains(&"packages/foo/test/bar.test.ts"));
        assert!(!files.contains(&"packages/other/test/bar.test.ts"));
        assert!(matches!(
            &selection.tests[0].reasons[0],
            RecallReason::Rule { rule } if rule == "project-tests"
        ));
    }

    #[test]
    fn runtime_edges_recall_via_isolated_channel_and_keep_barrel_denoise() {
        // A runtime write-back edge (importDurations closure) on the barrel
        // must not flood unrelated tests into the dependency channel; it
        // only fires when the runtime *target* itself changed.
        let graph = GraphInput {
            reverse: HashMap::from([
                (
                    "src/leaf.ts".to_string(),
                    vec![ReverseEdge {
                        importer: "src/barrel.ts".to_string(),
                        names: Names::Star,
                        kind: EdgeKind::ReexportAll,
                        reexports: None,
                        type_only: false,
                    }],
                ),
                (
                    "src/barrel.ts".to_string(),
                    vec![
                        ReverseEdge {
                            importer: "test/foo.test.ts".to_string(),
                            names: Names::List(vec!["Foo".into()]),
                            kind: EdgeKind::Import,
                            reexports: None,
                            type_only: false,
                        },
                        ReverseEdge {
                            importer: "test/bar.test.ts".to_string(),
                            names: Names::List(vec!["Bar".into()]),
                            kind: EdgeKind::Import,
                            reexports: None,
                            type_only: false,
                        },
                        ReverseEdge {
                            importer: "test/unrelated.test.ts".to_string(),
                            names: Names::Star,
                            kind: EdgeKind::Runtime,
                            reexports: None,
                            type_only: false,
                        },
                    ],
                ),
            ]),
            files: vec![],
        };
        let input = PlanSelectionInput {
            changed_files: vec!["src/leaf.ts".to_string()],
            all_test_files: vec![
                "test/foo.test.ts".to_string(),
                "test/bar.test.ts".to_string(),
                "test/unrelated.test.ts".to_string(),
            ],
            graph: graph.clone(),
            touched_symbols: HashMap::from([(
                "src/leaf.ts".to_string(),
                Some(vec!["Foo".to_string()].into_iter().collect()),
            )]),
            ..Default::default()
        };
        let selection = select_impacted_tests(&input);
        let files: Vec<&str> = selection.tests.iter().map(|t| t.file.as_str()).collect();
        assert!(files.contains(&"test/foo.test.ts"));
        assert!(!files.contains(&"test/bar.test.ts"));
        assert!(!files.contains(&"test/unrelated.test.ts"));

        // When the runtime target itself changes, its observer is recalled
        // at the isolated low weight.
        let runtime_input = PlanSelectionInput {
            changed_files: vec!["src/barrel.ts".to_string()],
            all_test_files: vec![
                "test/foo.test.ts".to_string(),
                "test/bar.test.ts".to_string(),
                "test/unrelated.test.ts".to_string(),
            ],
            graph,
            touched_symbols: HashMap::from([(
                "src/barrel.ts".to_string(),
                Some(vec!["Foo".to_string()].into_iter().collect()),
            )]),
            ..Default::default()
        };
        let selection = select_impacted_tests(&runtime_input);
        let by_file: HashMap<&str, f64> = selection
            .tests
            .iter()
            .map(|t| (t.file.as_str(), t.score))
            .collect();
        assert_eq!(by_file.get("test/unrelated.test.ts"), Some(&40.0));
    }

    #[test]
    fn co_change_recalls_test_targets_and_boosts_source_candidates() {
        let mut input = base_input(&["packages/foo/src/util.ts"]);
        input.co_change = HashMap::from([(
            "packages/foo/src/util.ts".to_string(),
            vec![
                CoChangeTarget {
                    target: "packages/foo/test/baz.test.ts".to_string(),
                    confidence: 0.8,
                },
                CoChangeTarget {
                    target: "packages/foo/src/other.ts".to_string(),
                    confidence: 0.5,
                },
            ],
        )]);
        let selection = select_impacted_tests(&input);
        assert_score_close(
            score_of(&selection, "packages/foo/test/baz.test.ts"),
            60.0 * 0.8,
        );
    }

    #[test]
    fn channels_disable_recall_paths() {
        let mut input = base_input(&["packages/foo/src/bar.ts"]);
        input.channels = ChannelsInput {
            name_mapping: Some(false),
            ..Default::default()
        };
        assert!(select_impacted_tests(&input).tests.is_empty());

        let mut input = base_input(&["packages/foo/test/baz.test.ts"]);
        input.channels = ChannelsInput {
            changed_test: Some(false),
            ..Default::default()
        };
        assert!(select_impacted_tests(&input).tests.is_empty());

        let mut input = base_input(&["package.json"]);
        input.channels = ChannelsInput {
            config_rules: Some(false),
            ..Default::default()
        };
        input.rule_decisions = vec![RuleDecision {
            changed_file: "package.json".into(),
            rule: "build-critical-config".into(),
            action: Some(RuleAction::Global),
            ..Default::default()
        }];
        assert!(!select_impacted_tests(&input).global);
    }

    #[test]
    fn weights_override_channel_scores() {
        let mut input = base_input(&["packages/foo/src/bar.ts"]);
        input.weights = WeightsInput {
            name_mapping_same_dir: Some(55.0),
            name_mapping_cross_pkg: Some(5.0),
            ..Default::default()
        };
        let selection = select_impacted_tests(&input);
        assert_score_close(score_of(&selection, "packages/foo/test/bar.test.ts"), 55.0);
        assert_score_close(score_of(&selection, "packages/other/test/bar.test.ts"), 5.0);
    }

    #[test]
    fn watch_glob_match_semantics() {
        assert!(watch_glob_match("docs/**", "docs/a/b.md"));
        assert!(watch_glob_match("docs/**", "docs/"));
        assert!(watch_glob_match("AGENTS.md", "AGENTS.md"));
        assert!(!watch_glob_match("AGENTS.md", "docs/AGENTS.md"));
        assert!(watch_glob_match("src/*", "src/a.ts"));
        assert!(!watch_glob_match("src/*", "src/a/b.ts"));
        assert!(watch_glob_match("src/*.test.ts", "src/foo.test.ts"));
        assert!(watch_glob_match("src/?.ts", "src/a.ts"));
        assert!(!watch_glob_match("src/?.ts", "src/ab.ts"));
        assert!(watch_glob_match("**/*.test.ts", "a/b/c.test.ts"));
    }

    #[test]
    fn pinned_tests_are_recalled_mandatory() {
        let mut input = base_input(&[]);
        input.pinned_tests = vec![
            "packages/foo/test/baz.test.ts".to_string(),
            // Deleted/uncollected pins are ignored.
            "packages/foo/test/gone.test.ts".to_string(),
        ];
        let selection = select_impacted_tests(&input);
        assert_eq!(selection.tests.len(), 1);
        assert_eq!(selection.tests[0].file, "packages/foo/test/baz.test.ts");
        assert!(selection.tests[0].mandatory);
        assert!(matches!(selection.tests[0].reasons[0], RecallReason::Pinned));

        input.channels = ChannelsInput {
            pinned: Some(false),
            ..Default::default()
        };
        assert!(select_impacted_tests(&input).tests.is_empty());
    }

    #[test]
    fn prune_watch_globs_recall_declaring_tests() {
        let mut input = base_input(&["tool.yaml"]);
        input.watch_globs = HashMap::from([(
            "packages/foo/test/baz.test.ts".to_string(),
            vec!["*.yaml".to_string(), "docs/**".to_string()],
        )]);
        let selection = select_impacted_tests(&input);
        assert_score_close(score_of(&selection, "packages/foo/test/baz.test.ts"), 80.0);
        assert!(matches!(
            selection.tests[0].reasons[0],
            RecallReason::PruneWatch { .. }
        ));
        assert!(selection.unmatched_files.is_empty());

        input.channels = ChannelsInput {
            prune_watch: Some(false),
            ..Default::default()
        };
        let disabled = select_impacted_tests(&input);
        assert!(disabled.tests.is_empty());
        assert_eq!(disabled.unmatched_files, vec!["tool.yaml".to_string()]);
    }

    #[test]
    fn lockfile_changes_recall_npm_virtual_node_importers() {
        let graph = GraphInput {
            reverse: HashMap::from([
                (
                    "npm:lodash".to_string(),
                    vec![ReverseEdge {
                        importer: "src/util.ts".to_string(),
                        names: Names::Star,
                        kind: EdgeKind::Import,
                        reexports: None,
                        type_only: false,
                    }],
                ),
                (
                    "src/util.ts".to_string(),
                    vec![ReverseEdge {
                        importer: "packages/foo/test/baz.test.ts".to_string(),
                        names: Names::List(vec!["util".into()]),
                        kind: EdgeKind::Import,
                        reexports: None,
                        type_only: false,
                    }],
                ),
            ]),
            files: vec![],
        };
        let mut input = base_input(&["pnpm-lock.yaml"]);
        input.graph = graph;
        input.lockfile_changes =
            HashMap::from([("pnpm-lock.yaml".to_string(), vec!["lodash".to_string()])]);
        let selection = select_impacted_tests(&input);
        // No global fallback: the transitive npm:lodash importer is recalled.
        assert!(!selection.global);
        let files: Vec<&str> = selection.tests.iter().map(|t| t.file.as_str()).collect();
        assert_eq!(files, vec!["packages/foo/test/baz.test.ts"]);
        assert!(!selection.unmatched_files.contains(&"pnpm-lock.yaml".to_string()));

        // Without lockfileChanges the build-critical global decision (pre-
        // matched on the JS side) would fire; with it absent, nothing is
        // recalled through npm: nodes by accident.
        let plain = select_impacted_tests(&base_input(&["pnpm-lock.yaml"]));
        assert!(plain.tests.is_empty());
    }

    #[test]
    fn ignore_type_imports_excludes_type_only_edges_from_recall() {
        let graph = GraphInput {
            reverse: HashMap::from([(
                "src/types.ts".to_string(),
                vec![
                    ReverseEdge {
                        importer: "packages/foo/test/baz.test.ts".to_string(),
                        names: Names::Star,
                        kind: EdgeKind::Import,
                        reexports: None,
                        type_only: true,
                    },
                    ReverseEdge {
                        importer: "packages/foo/test/bar.test.ts".to_string(),
                        names: Names::List(vec!["T".into()]),
                        kind: EdgeKind::Import,
                        reexports: None,
                        type_only: false,
                    },
                ],
            )]),
            files: vec![],
        };
        let mut input = base_input(&["src/types.ts"]);
        input.graph = graph;
        input.ignore_type_imports = Some(true);
        let selection = select_impacted_tests(&input);
        let files: Vec<&str> = selection.tests.iter().map(|t| t.file.as_str()).collect();
        assert!(!files.contains(&"packages/foo/test/baz.test.ts"));
        assert!(files.contains(&"packages/foo/test/bar.test.ts"));
    }

    #[test]
    fn fusion_modes() {
        let graph = GraphInput {
            reverse: HashMap::from([(
                "packages/foo/src/widget.ts".to_string(),
                vec![ReverseEdge {
                    importer: "apps/web/test/widget.test.ts".to_string(),
                    names: Names::List(vec!["widget".into()]),
                    kind: EdgeKind::Import,
                    reexports: None,
                    type_only: false,
                }],
            )]),
            files: vec![],
        };
        let make = |fusion: FusionInput| PlanSelectionInput {
            changed_files: vec!["packages/foo/src/widget.ts".to_string()],
            all_test_files: vec!["apps/web/test/widget.test.ts".to_string()],
            graph: graph.clone(),
            projects: projects(),
            fusion,
            ..Default::default()
        };
        // dependency hop1 = 80, name-mapping cross = 25.
        // Default noisy-or: 100 × (1 - 0.2 × 0.75) = 85.
        assert_score_close(
            Some(select_impacted_tests(&make(FusionInput::default())).tests[0].score),
            85.0,
        );
        assert_eq!(
            select_impacted_tests(&make(FusionInput {
                mode: Some("sublinear".into()),
                ..Default::default()
            }))
            .tests[0]
                .score,
            80.0 + 0.25 * 25.0
        );
        assert_eq!(
            select_impacted_tests(&make(FusionInput {
                mode: Some("sum".into()),
                ..Default::default()
            }))
            .tests[0]
                .score,
            105.0
        );
        assert_eq!(
            select_impacted_tests(&make(FusionInput {
                mode: Some("max".into()),
                ..Default::default()
            }))
            .tests[0]
                .score,
            80.0
        );
        assert_eq!(
            select_impacted_tests(&make(FusionInput {
                mode: Some("sublinear".into()),
                second_channel_factor: Some(0.5),
            }))
            .tests[0]
                .score,
            80.0 + 0.5 * 25.0
        );
    }
}
