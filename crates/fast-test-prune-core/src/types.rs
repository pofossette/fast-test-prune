//! Serde types shared across the NAPI boundary. Field names are camelCase to
//! mirror the TypeScript core shapes (`src/core/types.ts`).

use std::collections::HashMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// serde `skip_serializing_if` helper for `bool` fields defaulting to false.
pub(crate) fn is_false(value: &bool) -> bool {
    !*value
}

/// Import edge names: `'*'` (whole module surface) or the concrete names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Names {
    Star,
    List(Vec<String>),
}

impl Names {
    pub fn contains(&self, name: &str) -> bool {
        match self {
            Names::Star => true,
            Names::List(list) => list.iter().any(|n| n == name),
        }
    }
}

impl Serialize for Names {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Names::Star => serializer.serialize_str("*"),
            Names::List(list) => list.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for Names {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct NamesVisitor;

        impl<'de> serde::de::Visitor<'de> for NamesVisitor {
            type Value = Names;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("'*' or a list of imported names")
            }

            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Names, E> {
                if value == "*" {
                    Ok(Names::Star)
                } else {
                    Ok(Names::List(vec![value.to_owned()]))
                }
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Names, A::Error> {
                let mut out = Vec::new();
                while let Some(item) = seq.next_element::<String>()? {
                    out.push(item);
                }
                Ok(Names::List(out))
            }
        }

        deserializer.deserialize_any(NamesVisitor)
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum EdgeKind {
    Import,
    Reexport,
    ReexportAll,
    Dynamic,
    Mock,
    /// Edge observed at runtime (e.g. via importDurations).
    Runtime,
    /// Weak edge from a path string literal found in a test file.
    PathLiteral,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReverseEdge {
    /// Repo-relative importing file.
    pub importer: String,
    pub names: Names,
    pub kind: EdgeKind,
    /// For kind 'reexport': imported name → re-exported name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reexports: Option<HashMap<String, String>>,
    /// Type-only edge (`import type` / `export type … from`); excluded from
    /// traversal when `ignoreTypeImports` is enabled.
    #[serde(default, skip_serializing_if = "is_false")]
    pub type_only: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GraphInput {
    /// imported file → records of who imports it.
    pub reverse: HashMap<String, Vec<ReverseEdge>>,
    /// Resolution universe (parseable files plus pure targets).
    pub files: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind")]
pub enum RecallReason {
    #[serde(rename = "changed-test")]
    ChangedTest,
    #[serde(rename = "name-mapping")]
    NameMapping { source: String },
    #[serde(rename = "dependency", rename_all = "camelCase")]
    Dependency {
        source: String,
        hops: u32,
        symbol_filtered: bool,
    },
    #[serde(rename = "runtime-only")]
    RuntimeOnly { source: String },
    #[serde(rename = "path-literal")]
    PathLiteral { source: String },
    #[serde(rename = "co-change")]
    CoChange { source: String },
    #[serde(rename = "rule")]
    Rule { rule: String },
    /// Pinned by its last failure (`.fast-test-prune/pinned.json`).
    #[serde(rename = "pinned")]
    Pinned,
    /// Self-declared `// @prune-watch <glob>` annotation in the test file.
    #[serde(rename = "prune-watch", rename_all = "camelCase")]
    PruneWatch { source: String, pattern: String },
}

impl RecallReason {
    /// Discriminant used for per-channel score fusion.
    pub fn channel(&self) -> &'static str {
        match self {
            RecallReason::ChangedTest => "changed-test",
            RecallReason::NameMapping { .. } => "name-mapping",
            RecallReason::Dependency { .. } => "dependency",
            RecallReason::RuntimeOnly { .. } => "runtime-only",
            RecallReason::PathLiteral { .. } => "path-literal",
            RecallReason::CoChange { .. } => "co-change",
            RecallReason::Rule { .. } => "rule",
            RecallReason::Pinned => "pinned",
            RecallReason::PruneWatch { .. } => "prune-watch",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedTest {
    pub file: String,
    pub score: f64,
    pub mandatory: bool,
    pub reasons: Vec<RecallReason>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Selection {
    pub global: bool,
    pub global_reasons: Vec<String>,
    pub tests: Vec<SelectedTest>,
    pub changed_files: Vec<String>,
    pub unmatched_files: Vec<String>,
    pub hints: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankedTest {
    pub file: String,
    pub score: f64,
    pub mandatory: bool,
    pub reasons: Vec<RecallReason>,
    pub estimated_ms: f64,
    /// score / estimatedMs
    pub density: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetPlan {
    pub run: Vec<RankedTest>,
    pub pruned: Vec<RankedTest>,
    pub estimated_total_ms: f64,
    pub budget_ms: f64,
    /// Wall-clock estimate: startupMs + max(maxFileMs, sumMs / workers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_wall_ms: Option<f64>,
}

// ── Selection tuning inputs ───────────────────────────────────────────

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelsInput {
    pub changed_test: Option<bool>,
    pub name_mapping: Option<bool>,
    pub dependency: Option<bool>,
    pub config_rules: Option<bool>,
    /// Isolated low-weight channel for runtime-observed edges. Default true.
    pub runtime_only: Option<bool>,
    /// Weak edges from path string literals in test files. Default true.
    pub path_literal: Option<bool>,
    /// Capped git co-change recall. Default true.
    pub co_change: Option<bool>,
    /// Last-failure pinning (mandatory recall of pinned tests). Default true.
    pub pinned: Option<bool>,
    /// Self-declared `// @prune-watch` glob recall. Default true.
    pub prune_watch: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WeightsInput {
    pub changed_test: Option<f64>,
    pub name_mapping_same_dir: Option<f64>,
    pub name_mapping_same_pkg: Option<f64>,
    pub name_mapping_cross_pkg: Option<f64>,
    pub dependency_base: Option<f64>,
    pub dependency_hop_decay: Option<f64>,
    pub config_rule: Option<f64>,
    /// Score for runtime-only recalls (default 40).
    pub runtime_only: Option<f64>,
    /// Score for path-literal recalls (default 40).
    pub path_literal: Option<f64>,
    /// Base score for co-change recalls, scaled by confidence (default 60).
    pub co_change: Option<f64>,
    /// Score for last-failure pinned recalls (default 100).
    pub pinned: Option<f64>,
    /// Score for `@prune-watch` glob matches (default 80).
    pub prune_watch: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FusionInput {
    pub mode: Option<String>,
    pub second_channel_factor: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollectOptionsInput {
    pub max_hops: Option<u32>,
    pub fan_out_threshold: Option<usize>,
    pub fan_out_neighbor_cap: Option<usize>,
    /// Exclude type-only edges from the dependency traversal (default false).
    pub ignore_type_imports: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub name: String,
    /// Repo-relative root prefix, e.g. `packages/foo/` (with trailing slash).
    pub prefix: String,
}

/// Declarative association rule action, as decided by the JS side.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuleAction {
    Global,
    Ignore,
    Recall,
}

/**
 * A rule outcome pre-matched on the JS side: the TS adapter evaluates
 * `rule.match` (RegExp or function) and `rule.testMatch` per changed file and
 * passes only the decision, so function matchers need no Rust port. At most
 * one decision per changed file (the first matching rule wins, as in TS).
 */
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleDecision {
    /// The changed (non-test) file this rule matched.
    pub changed_file: String,
    pub rule: String,
    pub action: Option<RuleAction>,
    /// Explicit + testMatch-resolved repo-relative test files.
    pub tests: Vec<String>,
    pub hint: Option<String>,
    pub score: Option<f64>,
    pub mandatory: Option<bool>,
}

impl Default for RuleDecision {
    fn default() -> Self {
        Self {
            changed_file: String::new(),
            rule: String::new(),
            action: None,
            tests: Vec::new(),
            hint: None,
            score: None,
            mandatory: None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlanSelectionInput {
    pub changed_files: Vec<String>,
    /// All known repo-relative test files.
    pub all_test_files: Vec<String>,
    pub graph: GraphInput,
    /// changed file → touched exported symbols (null = unknown, fail open).
    pub touched_symbols: HashMap<String, Option<Vec<String>>>,
    /// Extra graph traversal roots (e.g. deleted files as virtual nodes).
    pub extra_graph_candidates: Vec<String>,
    pub projects: Vec<ProjectInfo>,
    /// Pre-matched declarative rule outcomes (see RuleDecision).
    pub rule_decisions: Vec<RuleDecision>,
    pub collect_options: CollectOptionsInput,
    pub channels: ChannelsInput,
    pub weights: WeightsInput,
    pub fusion: FusionInput,
    /// Capped co-change targets per changed file (top-K, time-decayed).
    pub co_change: HashMap<String, Vec<CoChangeTarget>>,
    /// Last-failure pinned test files (mandatory recall).
    pub pinned_tests: Vec<String>,
    /// Test file → self-declared `// @prune-watch` globs.
    pub watch_globs: HashMap<String, Vec<String>>,
    /// Precise lockfile recall: changed lockfile → confidently extracted npm
    /// package names (bypasses the build-critical global decision, which is
    /// pre-matched on the JS side and simply absent for these files).
    pub lockfile_changes: HashMap<String, Vec<String>>,
    /// Exclude type-only edges from the dependency traversal (default false).
    pub ignore_type_imports: Option<bool>,
}

/// A co-change recall target with its smoothed, time-decayed confidence.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChangeTarget {
    pub target: String,
    pub confidence: f64,
}

// ── Budget planning inputs ────────────────────────────────────────────

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RankingInput {
    pub strategy: Option<String>,
    pub duration_exponent: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PruningInput {
    pub min_tests: Option<usize>,
    pub max_tests: Option<usize>,
    pub min_score: Option<f64>,
    pub guaranteed_score: Option<f64>,
    pub per_project_min: Option<usize>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlanWithinBudgetInput {
    pub selection: Selection,
    /// test file → estimated duration in ms (complete for all selected tests).
    pub estimates: HashMap<String, f64>,
    pub budget_ms: f64,
    pub ranking: RankingInput,
    pub pruning: PruningInput,
    /// test file → project bucket for `perProjectMin` (pre-computed by JS).
    pub project_buckets: HashMap<String, String>,
    /// Single-file wall-clock cap for non-mandatory tests (one file cannot
    /// be split across workers): estimatedMs must be ≤ this value.
    pub wall_cap_ms: Option<f64>,
    /// Vitest startup overhead, for the estimatedWallMs report.
    pub startup_ms: Option<f64>,
    /// Effective worker count, for the estimatedWallMs report.
    pub workers: Option<f64>,
    /// EMA failure-rate prior per test file (0..1).
    pub failure_rates: HashMap<String, f64>,
    /// Prior strength: score × (1 + weight × failureRate). Default 0.5.
    pub failure_prior_weight: Option<f64>,
}

// ── Diff & parse IO types ─────────────────────────────────────────────

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiffOptionsInput {
    pub staged: Option<bool>,
    pub base: Option<String>,
    pub head: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFilesOutput {
    pub changed: Vec<String>,
    pub deleted: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedImportOutput {
    pub specifier: String,
    pub names: Names,
    pub kind: EdgeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reexports: Option<HashMap<String, String>>,
    /// True when the whole declaration is type-only (`import type …`,
    /// `export type … from`, or every specifier is an inline `type`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub type_only: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedModuleOutput {
    pub imports: Vec<ParsedImportOutput>,
    /// Exported names (sorted); contains 'default' when a default export exists.
    pub exports: Vec<String>,
    /// Relative/package path string literals (excluding import specifiers),
    /// used for weak `path-literal` edges in test files.
    pub path_literals: Vec<String>,
    /// Self-declared `// @prune-watch <glob...>` annotations from the file header.
    pub watch_globs: Vec<String>,
}
