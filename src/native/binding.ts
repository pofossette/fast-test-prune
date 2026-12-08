/**
 * Loader for the optional NAPI-RS native core (`crates/fast-test-prune-core`).
 *
 * The native binding accelerates the hot paths (git diff via gitoxide,
 * selection/budget planning, parallel oxc parsing with a bincode cache,
 * capped git co-change edges). The pure TS core (`src/core/`) stays the
 * reference implementation and runtime fallback: when the platform package is
 * not installed and no local build exists, every native call site must
 * degrade to the TS implementation.
 *
 * Set `VITEST_BUDGET_NO_NATIVE=1` to force the TS fallback (debugging,
 * parity checks).
 */

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BudgetPlan, CoChangeTarget, Selection } from '../core/types.js';

// ── Native boundary shapes (camelCase mirrors of the Rust serde types) ──

export interface NativeReverseEdge {
  importer: string;
  names: '*' | string[];
  kind: 'import' | 'reexport' | 'reexport-all' | 'dynamic' | 'mock' | 'runtime' | 'path-literal';
  reexports?: Record<string, string>;
  /** Type-only edge (`import type` / `export type … from`). */
  typeOnly?: boolean;
}

export interface NativeRuleDecision {
  /** The changed (non-test) file this rule matched. */
  changedFile: string;
  rule: string;
  action: 'global' | 'ignore' | 'recall';
  /** Explicit + testMatch-resolved repo-relative test files. */
  tests: string[];
  hint?: string;
  score?: number;
  mandatory?: boolean;
}

export interface NativePlanSelectionInput {
  changedFiles: string[];
  allTestFiles: string[];
  graph: { reverse: Record<string, NativeReverseEdge[]>; files: string[] };
  touchedSymbols: Record<string, string[] | null>;
  extraGraphCandidates: string[];
  /** Capped git co-change edges: changed file → confidence-ranked targets. */
  coChange: Record<string, CoChangeTarget[]>;
  /** Last-failure pinned test files (mandatory recall). */
  pinnedTests: string[];
  /** Test file → self-declared `// @prune-watch` globs. */
  watchGlobs: Record<string, string[]>;
  projects: { name: string; prefix: string }[];
  ruleDecisions: NativeRuleDecision[];
  collectOptions: {
    maxHops?: number;
    fanOutThreshold?: number;
    fanOutNeighborCap?: number;
    ignoreTypeImports?: boolean;
  };
  channels: {
    changedTest?: boolean;
    nameMapping?: boolean;
    dependency?: boolean;
    configRules?: boolean;
    runtimeOnly?: boolean;
    pathLiteral?: boolean;
    coChange?: boolean;
    pinned?: boolean;
    pruneWatch?: boolean;
  };
  weights: {
    changedTest?: number;
    nameMappingSameDir?: number;
    nameMappingSamePkg?: number;
    nameMappingCrossPkg?: number;
    dependencyBase?: number;
    dependencyHopDecay?: number;
    configRule?: number;
    runtimeOnly?: number;
    pathLiteral?: number;
    coChange?: number;
    pinned?: number;
    pruneWatch?: number;
  };
  fusion: { mode?: string; secondChannelFactor?: number };
  /** Precise lockfile recall: changed lockfile → extracted npm package names. */
  lockfileChanges?: Record<string, string[]>;
  /** Exclude type-only edges from the dependency traversal (default false). */
  ignoreTypeImports?: boolean;
}

export interface NativePlanWithinBudgetInput {
  selection: Selection;
  estimates: Record<string, number>;
  budgetMs: number;
  ranking: { strategy?: string; durationExponent?: number };
  pruning: {
    minTests?: number;
    maxTests?: number;
    minScore?: number;
    guaranteedScore?: number;
    perProjectMin?: number;
  };
  projectBuckets: Record<string, string>;
  /** Single-file wall-clock cap for non-mandatory tests. */
  wallCapMs?: number;
  /** Startup overhead for the wall-clock estimate. */
  startupMs?: number;
  /** Worker count for the wall-clock estimate. */
  workers?: number;
  /** EMA failure-rate prior per test file (0..1). */
  failureRates?: Record<string, number>;
  /** Prior strength: score × (1 + weight × failureRate). Default 0.5. */
  failurePriorWeight?: number;
}

export interface NativeDiffOptions {
  staged?: boolean;
  base?: string;
  head?: string;
}

export interface NativeDiffFiles {
  changed: string[];
  deleted: string[];
}

export interface NativeParsedImport {
  specifier: string;
  names: '*' | string[];
  kind: NativeReverseEdge['kind'];
  reexports?: Record<string, string>;
  typeOnly?: boolean;
}

export interface NativeParsedModule {
  imports: NativeParsedImport[];
  exports: string[];
  pathLiterals: string[];
  /** Self-declared `// @prune-watch` globs from the file header. */
  watchGlobs: string[];
}

export interface NativeParsedFile {
  path: string;
  edges: (NativeParsedImport & { specifier: string })[];
  exports: string[];
  pathLiterals: string[];
  /** Self-declared `// @prune-watch` globs from the file header. */
  watchGlobs: string[];
}

export interface NativeGraphParseOutput {
  files: NativeParsedFile[];
  totalFiles: number;
  reparsedFiles: number;
  cacheHits: number;
  cacheSaved: boolean;
}

export interface NativeCoChangeOptions {
  windowDays?: number;
  maxCommits?: number;
  megaCommitLimit?: number;
  lambda?: number;
  topK?: number;
}

export interface NativeCoChangeOutput {
  headSha: string;
  edges: Record<string, CoChangeTarget[]>;
}

export interface NativeBinding {
  planSelection(input: NativePlanSelectionInput): Selection;
  planWithinBudget(input: NativePlanWithinBudgetInput): BudgetPlan;
  getChangedFiles(args: { repoRoot: string; options?: NativeDiffOptions }): NativeDiffFiles | null;
  parseModule(args: { content: string; filename?: string }): NativeParsedModule;
  updateGraphCache(args: {
    repoRoot: string;
    parseableFiles: string[];
    cachePath: string;
  }): NativeGraphParseOutput;
  computeCoChange(args: {
    repoRoot: string;
    options?: NativeCoChangeOptions;
  }): NativeCoChangeOutput | null;
}

// ── Loader ────────────────────────────────────────────────────────────

/** napi artifact/platform-package suffix per host platform. */
function platformTriple(): string | null {
  const { platform, arch } = process;
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64-gnu';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64-gnu';
  if (platform === 'win32' && arch === 'x64') return 'win32-x64-msvc';
  return null;
}

const BINDING_FUNCTIONS = [
  'planSelection',
  'planWithinBudget',
  'getChangedFiles',
  'parseModule',
  'updateGraphCache',
  'computeCoChange',
] as const;

function isNativeBinding(value: unknown): value is NativeBinding {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return BINDING_FUNCTIONS.every((name) => typeof record[name] === 'function');
}

const require_ = createRequire(import.meta.url);
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function candidates(triple: string): string[] {
  return [
    // Local `napi build` output at the package root (dev / CI).
    join(packageRoot, `fast-test-prune.${triple}.node`),
    // Published platform package (optionalDependencies).
    `fast-test-prune-${triple}`,
  ];
}

function load(): NativeBinding | null {
  if (process.env.VITEST_BUDGET_NO_NATIVE === '1' || process.env.VITEST_BUDGET_NO_NATIVE === 'true')
    return null;
  const triple = platformTriple();
  if (triple === null) return null;
  for (const candidate of candidates(triple)) {
    try {
      const loaded: unknown = require_(candidate);
      if (isNativeBinding(loaded)) return loaded;
    } catch {
      // Try the next candidate; absence of the native build is expected.
    }
  }
  return null;
}

let cached: NativeBinding | null | undefined;

/**
 * The native binding, or null when unavailable — callers must fall back to
 * the TS core. The result is memoized for the process.
 */
export function getNativeBinding(): NativeBinding | null {
  if (cached === undefined) cached = load();
  return cached;
}
