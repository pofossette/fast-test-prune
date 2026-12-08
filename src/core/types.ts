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
  | 'runtime';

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
  | { kind: 'rule'; rule: string };

export interface SelectedTest {
  /** Repo-relative test file path. */
  file: RepoPath;
  /** Combined score: top channel + 0.25 × second channel. */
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

export interface BudgetPlan {
  run: RankedTest[];
  pruned: RankedTest[];
  estimatedTotalMs: number;
  budgetMs: number;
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
    case 'rule':
      return `rule:${reason.rule}`;
  }
}
