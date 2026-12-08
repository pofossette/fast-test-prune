/**
 * Impacted-test selection: multi-channel recall → denoise → rank → budget.
 *
 * Recall channels, all fed by the git diff's changed files:
 *
 *   1. path/name mapping   — `src/foo/bar.ts` recalls `bar.test.ts(x)` with
 *      path-affinity tiers (same project + same relative dir > same project >
 *      cross-project); generic basenames like `index`/`types` are skipped.
 *      A changed test file recalls itself.
 *   2. reverse dependency  — tests reached by walking the import graph from
 *      changed sources (see graph.ts; the affected export-symbol set is
 *      propagated through re-export barrels, and high-fan-out nodes are
 *      denoised by symbol hits plus a project round-robin cap).
 *   3. declarative rules   — a caller-supplied rule table mapping changes
 *      to targeted test sets or a global full-suite fallback (e.g. build-
 *      critical config changes).
 *
 * Scoring fuses multi-channel evidence sub-linearly (top score + 0.25 × the
 * second channel's score) so a real dependency hit outranks a bare
 * cross-project name collision, without double-counting one channel.
 *
 * Ranking is `score / estimatedMs` (risk density): risk favours tests most
 * likely to catch the change, dividing by real historical duration stops the
 * budget from being eaten by slow files of mediocre relevance. Greedy
 * pruning then keeps the densest tests that fit the time budget; mandatory
 * tests are never pruned.
 */

import {
  type CollectDependentsOptions,
  collectDependents,
  DEFAULT_COLLECT_OPTIONS,
  defaultBucketOf,
} from './graph.js';
import type { BudgetPlan, ImportGraph, RankedTest, RecallReason, Selection } from './types.js';

const TEST_FILE_RE = /\.(?:test|spec)\.(?:tsx?|jsx?|mjs)$/;

export function isTestFile(path: string): boolean {
  return TEST_FILE_RE.test(path);
}

/** Basenames whose name-mapping would recall half the repo. */
const GENERIC_BASENAMES = new Set(['index', 'types', 'constants', 'utils', 'helpers']);

// ── Declarative association rules ─────────────────────────────────────

export interface AssociationRule {
  /** Rule name, used in explain traces. */
  rule: string;
  match: RegExp | ((path: string) => boolean);
  /**
   * - `global`: the whole suite runs (build-critical config).
   * - `ignore`: no recall (docs, CI config, ...).
   * - `recall`: recall the rule's targeted tests.
   */
  action: 'global' | 'ignore' | 'recall';
  /** Explicit repo-relative test files to recall. */
  tests?: readonly string[];
  /** RegExp matched against test file paths to recall. */
  testMatch?: RegExp;
  /** Score for recalled tests (default 70). */
  score?: number;
  /** Recalled tests are mandatory (never pruned). Default true. */
  mandatory?: boolean;
  /** Human hint printed alongside the plan. */
  hint?: string;
}

/**
 * Build-critical config, matched by basename at any depth: a package-level
 * package.json/tsconfig change can break install/build exactly like the
 * root one.
 */
const BUILD_CRITICAL_RE =
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|tsconfig[^/]*\.json|vitest\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s)$/;

export const DEFAULT_RULES: readonly AssociationRule[] = [
  { rule: 'build-critical-config', match: BUILD_CRITICAL_RE, action: 'global' },
  {
    rule: 'docs',
    match: (p) => p.startsWith('docs/') || /\.(md|mdx)$/.test(p),
    action: 'ignore',
  },
  {
    rule: 'ci-or-hooks',
    match: (p) => p.startsWith('.github/') || p.startsWith('.husky/'),
    action: 'ignore',
  },
];

// ── Project affinity ──────────────────────────────────────────────────

/**
 * A known project (e.g. a vitest `test.projects` entry): repo-relative root
 * prefix with a display name. Used for name-mapping affinity tiers and the
 * round-robin denoise bucket.
 */
export interface ProjectInfo {
  name: string;
  /** Repo-relative root prefix, e.g. `packages/foo/` (with trailing slash). */
  prefix: string;
}

const SCORE = {
  changedTest: 100,
  /** Same project AND same relative directory (`src/foo/x` ↔ `test/foo/x`). */
  nameMappingSamePath: 85,
  nameMappingSameProject: 70,
  /** Cross-project same-stem matches are weak evidence. */
  nameMappingCrossProject: 25,
  ruleRecall: 70,
  /** Hop 1 lands at 80 — a direct import beats a bare name match. */
  dependencyBase: 100,
  dependencyHopPenalty: 20,
  projectTests: 25,
} as const;

/** Extra weight for a second independent recall channel (sub-linear fusion). */
const SECOND_CHANNEL_BONUS = 0.25;

export interface SelectImpactedTestsInput {
  changedFiles: readonly string[];
  /** All known repo-relative test files. */
  allTestFiles: readonly string[];
  graph: ImportGraph;
  /** changed file → touched exported symbols (null/absent = unknown, fail open). */
  touchedSymbols?: Map<string, Set<string> | null>;
  /**
   * Extra graph traversal roots, e.g. deleted source files kept in the
   * resolution universe as virtual nodes: their surviving importers light up.
   */
  extraGraphCandidates?: readonly string[];
  /** Known projects for path affinity; falls back to two-segment heuristic. */
  projects?: readonly ProjectInfo[];
  /** Caller rules take precedence over DEFAULT_RULES. */
  rules?: readonly AssociationRule[] | undefined;
  collectOptions?: Partial<Omit<CollectDependentsOptions, 'touchedSymbols'>> | undefined;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function stem(path: string): string {
  return basename(path).replace(/\.(?:tsx?|jsx?|mjs)$/, '');
}

/** Directory path inside its project, sans the conventional src/test root. */
function innerDir(path: string, projectPrefix: string): string {
  const rel = path.slice(projectPrefix.length);
  const parts = rel.split('/');
  parts.pop();
  const filtered = parts.filter((p) => p !== 'src' && p !== 'test' && p !== '__tests__');
  return filtered.join('/');
}

/** Two-segment project prefix heuristic (`packages/x/`, `apps/x/`, ...). */
function heuristicPrefixOf(path: string): string | undefined {
  const parts = path.split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}/` : undefined;
}

interface TestAccum {
  mandatory: boolean;
  reasons: RecallReason[];
  /** Best score per recall channel kind. */
  channelScores: Partial<Record<RecallReason['kind'], number>>;
}

function upsert(
  tests: Map<string, TestAccum>,
  file: string,
  score: number,
  mandatory: boolean,
  reason: RecallReason,
): void {
  const existing = tests.get(file);
  if (!existing) {
    tests.set(file, { mandatory, reasons: [reason], channelScores: { [reason.kind]: score } });
    return;
  }
  existing.mandatory = existing.mandatory || mandatory;
  existing.reasons.push(reason);
  const prev = existing.channelScores[reason.kind] ?? 0;
  if (score > prev) existing.channelScores[reason.kind] = score;
}

function combineScores(channelScores: TestAccum['channelScores']): number {
  const ranked = Object.values(channelScores).sort((a, b) => b - a);
  return (ranked[0] ?? 0) + SECOND_CHANNEL_BONUS * (ranked[1] ?? 0);
}

function ruleMatches(rule: AssociationRule, path: string): boolean {
  return typeof rule.match === 'function' ? rule.match(path) : rule.match.test(path);
}

export function selectImpactedTests(input: SelectImpactedTestsInput): Selection {
  const testSet = new Set(input.allTestFiles);
  const tests = new Map<string, TestAccum>();
  const globalReasons: string[] = [];
  const hints: string[] = [];
  const matchedChanged = new Set<string>();

  const rules: readonly AssociationRule[] = [...(input.rules ?? []), ...DEFAULT_RULES];
  const projects = input.projects ?? [];
  const prefixOf = (path: string): string | undefined => {
    const known = projects.find((p) => path.startsWith(p.prefix));
    return known?.prefix ?? heuristicPrefixOf(path);
  };

  const testsByStem = new Map<string, string[]>();
  for (const file of input.allTestFiles) {
    const testStem = stem(file).replace(/\.(?:test|spec)$/, '');
    const list = testsByStem.get(testStem) ?? [];
    list.push(file);
    testsByStem.set(testStem, list);
  }

  // Channel 3 first: declarative rules decide global vs. targeted.
  const graphCandidates: string[] = [...(input.extraGraphCandidates ?? [])];
  for (const file of input.changedFiles) {
    if (isTestFile(file)) {
      upsert(tests, file, SCORE.changedTest, true, { kind: 'changed-test' });
      matchedChanged.add(file);
      continue;
    }
    const rule = rules.find((r) => ruleMatches(r, file));
    if (rule?.action === 'global') {
      globalReasons.push(`${file} (${rule.rule})`);
      matchedChanged.add(file);
      continue;
    }
    if (rule?.action === 'ignore') {
      matchedChanged.add(file);
      continue;
    }
    if (rule?.action === 'recall') {
      const score = rule.score ?? SCORE.ruleRecall;
      const mandatory = rule.mandatory ?? true;
      for (const test of rule.tests ?? []) {
        if (testSet.has(test))
          upsert(tests, test, score, mandatory, { kind: 'rule', rule: rule.rule });
      }
      if (rule.testMatch) {
        for (const test of testSet) {
          if (rule.testMatch.test(test)) {
            upsert(tests, test, score, mandatory, { kind: 'rule', rule: rule.rule });
          }
        }
      }
      if (rule.hint) hints.push(rule.hint);
      matchedChanged.add(file);
      continue;
    }
    // Channel 1: path/name mapping, weighted by path affinity.
    const name = stem(file);
    if (/\.tsx?$/.test(file) && !GENERIC_BASENAMES.has(name)) {
      const changedPrefix = prefixOf(file);
      const changedDir = changedPrefix ? innerDir(file, changedPrefix) : '';
      for (const test of testsByStem.get(name) ?? []) {
        const testPrefix = prefixOf(test);
        let score: number = SCORE.nameMappingCrossProject;
        if (testPrefix !== undefined && testPrefix === changedPrefix) {
          score =
            innerDir(test, testPrefix) === changedDir
              ? SCORE.nameMappingSamePath
              : SCORE.nameMappingSameProject;
        }
        upsert(tests, test, score, false, { kind: 'name-mapping', source: file });
        matchedChanged.add(file);
      }
    }
    if (/\.(?:tsx?|jsx?|mjs|sql|json|ya?ml|proto|go)$/.test(file)) {
      graphCandidates.push(file);
    }
  }

  // Channel 2: reverse dependency graph with symbol propagation.
  const collectOptions: CollectDependentsOptions = {
    ...DEFAULT_COLLECT_OPTIONS,
    ...input.collectOptions,
    touchedSymbols: input.touchedSymbols ?? new Map(),
    isTest: isTestFile,
    bucketOf: (path) => {
      const known = projects.find((p) => path.startsWith(p.prefix));
      return known?.prefix ?? defaultBucketOf(path);
    },
  };
  const hits = collectDependents(input.graph, graphCandidates, collectOptions);
  for (const hit of hits.values()) {
    if (!testSet.has(hit.file)) continue;
    upsert(tests, hit.file, SCORE.dependencyBase - SCORE.dependencyHopPenalty * hit.hops, false, {
      kind: 'dependency',
      source: hit.origin,
      hops: hit.hops,
      symbolFiltered: hit.symbolFiltered,
    });
  }
  for (const file of graphCandidates) {
    if ((input.graph.reverse.get(file)?.length ?? 0) > 0) matchedChanged.add(file);
  }

  // Non-source files inside a known project that produced no recall at all
  // fall back to that project's tests (assets, fixtures, SQL, ...).
  for (const file of input.changedFiles) {
    if (matchedChanged.has(file) || /\.(?:tsx?|jsx?|mjs)$/.test(file)) continue;
    const project = projects.find((p) => file.startsWith(p.prefix));
    if (!project) continue;
    for (const test of testSet) {
      if (test.startsWith(project.prefix)) {
        upsert(tests, test, SCORE.projectTests, false, { kind: 'rule', rule: 'project-tests' });
      }
    }
  }

  return {
    global: globalReasons.length > 0,
    globalReasons,
    tests: [...tests.entries()].map(([file, accum]) => ({
      file,
      score: combineScores(accum.channelScores),
      mandatory: accum.mandatory,
      reasons: accum.reasons,
    })),
    changedFiles: [...input.changedFiles],
    unmatchedFiles: input.changedFiles.filter(
      (f) => !matchedChanged.has(f) && prefixOf(f) === undefined,
    ),
    hints,
  };
}

// ── Ranking & budget pruning ──────────────────────────────────────────

export function planWithinBudget(
  selection: Selection,
  estimateMs: (file: string) => number,
  budgetMs: number,
): BudgetPlan {
  const ranked: RankedTest[] = selection.tests.map((t) => {
    const estimatedMs = Math.max(estimateMs(t.file), 1);
    return { ...t, estimatedMs, density: t.score / estimatedMs };
  });

  const mandatory = ranked.filter((t) => t.mandatory);
  const optional = ranked.filter((t) => !t.mandatory).sort(byDensityDescending);

  const run: RankedTest[] = [...mandatory];
  const pruned: RankedTest[] = [];
  let total = mandatory.reduce((sum, t) => sum + t.estimatedMs, 0);
  for (const test of optional) {
    if (total + test.estimatedMs <= budgetMs) {
      run.push(test);
      total += test.estimatedMs;
    } else {
      pruned.push(test);
    }
  }
  // Fail-fast ordering: highest risk density first (the most likely failure
  // per invested second runs in the first second).
  run.sort(byDensityDescending);
  return { run, pruned, estimatedTotalMs: total, budgetMs };
}

function byDensityDescending(a: RankedTest, b: RankedTest): number {
  return b.density - a.density || b.score - a.score || a.file.localeCompare(b.file);
}
