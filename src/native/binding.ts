/**
 * Loader for the optional NAPI-RS native core (`crates/budget-core`).
 *
 * The native binding accelerates the hot paths (git diff via gitoxide,
 * selection/budget planning, parallel oxc parsing with a bincode cache). The
 * pure TS core (`src/core/`) stays the reference implementation and runtime
 * fallback: when the platform package is not installed and no local build
 * exists, every native call site must degrade to the TS implementation.
 *
 * Set `VITEST_BUDGET_NO_NATIVE=1` to force the TS fallback (debugging,
 * parity checks).
 */

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BudgetPlan, Selection } from '../core/types.js';

// ── Native boundary shapes (camelCase mirrors of the Rust serde types) ──

export interface NativeReverseEdge {
  importer: string;
  names: '*' | string[];
  kind: 'import' | 'reexport' | 'reexport-all' | 'dynamic' | 'mock' | 'runtime';
  reexports?: Record<string, string>;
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
  projects: { name: string; prefix: string }[];
  ruleDecisions: NativeRuleDecision[];
  collectOptions: {
    maxHops?: number;
    fanOutThreshold?: number;
    fanOutNeighborCap?: number;
  };
  channels: {
    changedTest?: boolean;
    nameMapping?: boolean;
    dependency?: boolean;
    configRules?: boolean;
  };
  weights: {
    changedTest?: number;
    nameMappingSameDir?: number;
    nameMappingSamePkg?: number;
    nameMappingCrossPkg?: number;
    dependencyBase?: number;
    dependencyHopDecay?: number;
    configRule?: number;
  };
  fusion: { mode?: string; secondChannelFactor?: number };
}

export interface NativePlanWithinBudgetInput {
  selection: Selection;
  estimates: Record<string, number>;
  budgetMs: number;
  ranking: { strategy?: string };
  pruning: {
    minTests?: number;
    maxTests?: number;
    minScore?: number;
    guaranteedScore?: number;
    perProjectMin?: number;
  };
  projectBuckets: Record<string, string>;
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
}

export interface NativeParsedModule {
  imports: NativeParsedImport[];
  exports: string[];
}

export interface NativeParsedFile {
  path: string;
  edges: (NativeParsedImport & { specifier: string })[];
  exports: string[];
}

export interface NativeGraphParseOutput {
  files: NativeParsedFile[];
  totalFiles: number;
  reparsedFiles: number;
  cacheHits: number;
  cacheSaved: boolean;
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
    join(packageRoot, `vitest-plugin-budget.${triple}.node`),
    // Published platform package (optionalDependencies).
    `vitest-plugin-budget-${triple}`,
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
