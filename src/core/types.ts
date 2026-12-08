/**
 * Shared types for the pure core. No vitest/vite imports allowed here.
 */

/** Repo-relative, posix-style path. */
export type RepoPath = string;

export type EdgeKind =
  | 'import'
  | 'reexport'
  | 'reexport-all'
  | 'dynamic'
  | 'mock'
  /** Edge observed at runtime (e.g. via importDurations); symbol names unknowable. */
  | 'runtime'
  /** Weak edge from a path string literal found in a test file. */
  | 'path-literal';

export interface ReverseEdge {
  /** Repo-relative importing file. */
  importer: RepoPath;
  /**
   * Names the importer uses from the imported module ('b' for
   * `import { b as c }`), 'default' for a default import, or '*' for
   * namespace/side-effect/dynamic/mock/runtime edges where names are
   * unknowable.
   */
  names: '*' | string[];
  kind: EdgeKind;
  /** For kind 'reexport': imported name → re-exported name (`a`→`b` for `export { a as b } from`). */
  reexports?: Record<string, string>;
  /**
   * True for `import type` / `export type … from` edges (including
   * declarations whose specifiers are all inline `type`). Excluded from
   * reverse dependency traversal when `ignoreTypeImports` is enabled.
   */
  typeOnly?: boolean;
}

export interface ImportGraph {
  /** imported file → records of who imports it. */
  reverse: Map<RepoPath, ReverseEdge[]>;
  /** Resolution universe (parseable files plus pure targets). */
  files: Set<RepoPath>;
}

// ── Recall reasons & selection ────────────────────────────────────────

export type RecallReason =
  | { kind: 'changed-test' }
  | { kind: 'name-mapping'; source: RepoPath }
  | { kind: 'dependency'; source: RepoPath; hops: number; symbolFiltered: boolean }
  | { kind: 'runtime-only'; source: RepoPath }
  | { kind: 'path-literal'; source: RepoPath }
  | { kind: 'co-change'; source: RepoPath }
  | { kind: 'rule'; rule: string }
  /** Pinned by its last failure (`.fast-test-prune/pinned.json`). */
  | { kind: 'pinned' }
  /** Self-declared `// @prune-watch <glob>` annotation in the test file. */
  | { kind: 'prune-watch'; source: RepoPath; pattern: string };

export interface SelectedTest {
  /** Repo-relative test file path. */
  file: RepoPath;
  /** Combined score, fused per `ScoreFusion` (default: top + 0.25 × second channel). */
  score: number;
  /** Mandatory tests run regardless of the remaining budget. */
  mandatory: boolean;
  reasons: RecallReason[];
}

export interface Selection {
  /** True when a build-critical change demands the full suite. */
  global: boolean;
  globalReasons: string[];
  tests: SelectedTest[];
  changedFiles: RepoPath[];
  /** Changed files that recalled nothing (informational). */
  unmatchedFiles: RepoPath[];
  /** Human hints printed alongside the plan (e.g. "also run go test"). */
  hints: string[];
}

export interface RankedTest extends SelectedTest {
  estimatedMs: number;
  /** score / estimatedMs */
  density: number;
}

/** A capped git co-change edge: source file → co-changing target. */
export interface CoChangeTarget {
  target: RepoPath;
  /** Asymmetric smoothed confidence in [0, 1); scales the channel score. */
  confidence: number;
}

export interface BudgetPlan {
  run: RankedTest[];
  pruned: RankedTest[];
  estimatedTotalMs: number;
  budgetMs: number;
  /**
   * Wall-clock estimate: startupMs + max(maxFileMs, sumMs / workers).
   * Present when parallelism info was supplied to `planWithinBudget`.
   */
  estimatedWallMs?: number;
}

// ── Selection tuning (all optional; defaults preserve prior behavior) ──

/** Recall channel switches — a disabled channel recalls nothing. */
export interface RecallChannels {
  /** A changed test file recalls itself (mandatory). Default true. */
  changedTest?: boolean;
  /** `src/foo/bar.ts` ↔ `bar.test.ts` name mapping. Default true. */
  nameMapping?: boolean;
  /** Reverse dependency graph traversal. Default true. */
  dependency?: boolean;
  /**
   * Declarative association rules (built-in defaults + caller rules),
   * including build-critical config → global full-suite. Default true.
   */
  configRules?: boolean;
  /**
   * Isolated low-weight channel for runtime-observed edges (importDurations
   * write-back). Runtime edges never join dependency traversal; they only
   * recall their observers when the runtime target itself changed.
   * Default true.
   */
  runtimeOnly?: boolean;
  /** Weak edges from path string literals in test files. Default true. */
  pathLiteral?: boolean;
  /** Capped git co-change recall. Default true. */
  coChange?: boolean;
  /** Last-failure pinning (mandatory recall of pinned tests). Default true. */
  pinned?: boolean;
  /** Self-declared `// @prune-watch` glob recall. Default true. */
  pruneWatch?: boolean;
}

/** Per-channel score weights (defaults in parentheses). */
export interface RecallWeights {
  /** Changed test file recalls itself (100). */
  changedTest?: number;
  /** Name mapping, same project + same relative dir (85). */
  nameMappingSameDir?: number;
  /** Name mapping, same project (70). */
  nameMappingSamePkg?: number;
  /** Name mapping, cross-project (25). */
  nameMappingCrossPkg?: number;
  /** Dependency score before hop decay (100). */
  dependencyBase?: number;
  /** Score subtracted per dependency hop (20). */
  dependencyHopDecay?: number;
  /** Default score for rule-recalled tests (70). */
  configRule?: number;
  /** Runtime-only recall score (40). */
  runtimeOnly?: number;
  /** Path-literal recall score (40). */
  pathLiteral?: number;
  /** Co-change base score, scaled by confidence (60). */
  coChange?: number;
  /** Last-failure pinned test score (100). */
  pinned?: number;
  /** `@prune-watch` glob match score (80). */
  pruneWatch?: number;
}

/** How multi-channel evidence for one test fuses into a single score. */
export interface ScoreFusion {
  /**
   * - `noisy-or` (default): 100 × (1 - ∏(1 - min(0.99, s/100))) — independent
   *   evidence channels combine probabilistically
   * - `sublinear`: top channel + secondChannelFactor × second channel
   * - `sum`: all channel scores added
   * - `max`: top channel only
   */
  mode?: 'noisy-or' | 'sublinear' | 'sum' | 'max';
  /** Second-channel weight for `sublinear` mode. Default 0.25. */
  secondChannelFactor?: number;
}

export type RankingStrategy = 'density' | 'score' | 'duration';

export interface RankingOptions {
  /**
   * Order in which tests claim the budget:
   * - `density` (default): score / estimatedMs^durationExponent — max risk caught per second
   * - `score`: highest fused score first, regardless of cost
   * - `duration`: cheapest tests first — max test count per budget
   */
  strategy?: RankingStrategy;
  /**
   * Exponent applied to `estimatedMs` in `density` mode:
   * `density = score / Math.max(estimatedMs ** durationExponent, 1)`.
   * Default 0.2: keeps same-score fail-fast ordering while preventing large
   * integration/cold-start test files from being buried under weak tiny hits.
   * Pass `1` for strict linear `score / estimatedMs`.
   */
  durationExponent?: number;
}

/** Flexible pruning constraints applied alongside the time budget. */
export interface PruningConstraints {
  /** Keep at least the top-N ranked tests even when the budget is exceeded. */
  minTests?: number;
  /**
   * Hard cap on the number of selected test files. Applies to non-protected
   * tests only — mandatory tests are never pruned.
   */
  maxTests?: number;
  /** Drop non-mandatory tests scoring below this before budgeting. */
  minScore?: number;
  /** Tests scoring at or above this are unprunable (like mandatory). */
  guaranteedScore?: number;
  /**
   * Reserve at least N tests per affected project (the selector's
   * `projectOf` bucket) before the global budget fills.
   */
  perProjectMin?: number;
}

// ── Machine-readable plan output (--json / FAST_TEST_PRUNE_JSON) ──────

/** One entry of the `selected` list in {@link JsonPlanOutput}. */
export interface JsonSelectedTest {
  /** Repo-relative test file path. */
  file: string;
  /** Fused recall score. */
  score: number;
  /** Estimated wall duration of the file in ms (0 when unknown). */
  estimatedMs: number;
  /** Mandatory tests run regardless of the remaining budget. */
  mandatory: boolean;
  /** Human-readable recall reasons (see `formatReason`). */
  reasons: string[];
}

/** One entry of the `pruned` list in {@link JsonPlanOutput}. */
export interface JsonPrunedTest {
  /** Repo-relative test file path. */
  file: string;
  /** Fused recall score. */
  score: number;
  /** Estimated wall duration of the file in ms. */
  estimatedMs: number;
  /** Human-readable recall reasons (see `formatReason`). */
  reasons: string[];
}

/**
 * Stable JSON schema emitted by the CLI (`--json` / FAST_TEST_PRUNE_JSON=1)
 * and the Vitest reporter (FAST_TEST_PRUNE_JSON=1). `version` bumps on any
 * breaking schema change.
 */
export interface JsonPlanOutput {
  version: 1;
  /** True when a build-critical change demands the full suite. */
  global: boolean;
  globalReasons: string[];
  /** Milliseconds spent computing the selection plan. */
  selectionDurationMs: number;
  /** Estimated wall-clock duration of the selected set (0 when unknown). */
  estimatedWallMs: number;
  selected: JsonSelectedTest[];
  pruned: JsonPrunedTest[];
  hints: string[];
  /** First failing test file (reporter mode only). */
  firstFailure?: string | undefined;
  /** Milliseconds from run start to the first failure (reporter mode only). */
  timeToFirstFailureMs?: number | undefined;
}

// ── Budget parsing ────────────────────────────────────────────────────

/**
 * Parse a budget string like '15s', '15000ms', '500' (ms) or a number
 * (seconds, matching the CLI convention) into milliseconds.
 * Returns null when unparseable.
 */
export function parseBudgetMs(value: string | number): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : null;
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s)?\s*$/i.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] ?? 'ms').toLowerCase();
  return Math.round(unit === 's' ? amount * 1000 : amount);
}

/** Human-readable reason formatting for `--explain` traces. */
export function formatReason(reason: RecallReason): string {
  switch (reason.kind) {
    case 'changed-test':
      return 'changed-test';
    case 'name-mapping':
      return `name:${reason.source}`;
    case 'dependency':
      return `dep:${reason.source}(${reason.hops}hop${reason.symbolFiltered ? ',symbol' : ''})`;
    case 'runtime-only':
      return `runtime:${reason.source}`;
    case 'path-literal':
      return `literal:${reason.source}`;
    case 'co-change':
      return `cochange:${reason.source}`;
    case 'rule':
      return `rule:${reason.rule}`;
    case 'pinned':
      return 'pinned';
    case 'prune-watch':
      return `watch:${reason.source}(${reason.pattern})`;
  }
}
