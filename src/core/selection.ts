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
 *   4. runtime-only        — isolated low-weight channel for runtime-observed
 *      edges (importDurations write-back). Runtime edges never join
 *      dependency traversal; a changed runtime target recalls its observers
 *      directly at a low weight, keeping barrel symbol denoising intact.
 *   5. path-literal        — weak edges from path string literals in test
 *      files (see graph.ts), recalled via the dependency traversal but
 *      constrained to a single literal hop.
 *   6. co-change           — capped git co-change recall (see cochange.ts):
 *      test targets are recalled directly (confidence-scaled), source
 *      targets join the dependency traversal as extra roots.
 *
 * Scoring fuses multi-channel evidence with noisy-or (default:
 * 100 × (1 - ∏(1 - min(0.99, s/100)))) so independent evidence channels
 * combine probabilistically; `sublinear` (top + 0.25 × second), `sum` and
 * `max` stay configurable.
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
  NPM_NODE_PREFIX,
  PARSEABLE_RE,
} from './graph.js';
import type {
  BudgetPlan,
  CoChangeTarget,
  ImportGraph,
  PruningConstraints,
  RankedTest,
  RankingOptions,
  RankingStrategy,
  RecallChannels,
  RecallReason,
  RecallWeights,
  RepoPath,
  ScoreFusion,
  Selection,
} from './types.js';

const TEST_FILE_RE = /[.-](?:test|spec|e2e)(?:\.[a-zA-Z0-9_-]+)*\.(?:[cm]?tsx?|[cm]?jsx?)$/;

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
  /** Isolated low-weight channel for runtime-observed edges. */
  runtimeOnly: 40,
  /** Weak path-literal edge recall. */
  pathLiteral: 40,
  /** Co-change base score, scaled by per-edge confidence. */
  coChange: 60,
  /** Last-failure pinned tests run mandatory, like a changed test. */
  pinned: 100,
  /** Self-declared `@prune-watch` match — as strong as a direct import. */
  pruneWatch: 80,
  projectTests: 25,
} as const;

// ── `@prune-watch` glob matching ──────────────────────────────────────

/**
 * Match a repo-relative path against a self-declared `@prune-watch` glob:
 * `**` crosses `/`, `*` and `?` stay within one path segment, everything
 * else is literal. Kept algorithm-identical to the Rust port
 * (`watch_glob_match` in crates/fast-test-prune-core/src/selection.rs).
 */
export function matchWatchGlob(pattern: string, path: string): boolean {
  const p = [...pattern];
  const s = [...path];
  const inner = (pi: number, si: number): boolean => {
    if (pi === p.length) return si === s.length;
    if (p[pi] === '*') {
      if (p[pi + 1] === '*') {
        // '**' matches any run of characters, '/' included.
        return inner(pi + 2, si) || (si < s.length && inner(pi, si + 1));
      }
      return inner(pi + 1, si) || (si < s.length && s[si] !== '/' && inner(pi, si + 1));
    }
    if (si === s.length) return false;
    if (p[pi] === '?') return s[si] !== '/' && inner(pi + 1, si + 1);
    return p[pi] === s[si] && inner(pi + 1, si + 1);
  };
  return inner(0, 0);
}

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
  /**
   * Capped git co-change edges: changed file → co-changing targets with
   * confidence. Test targets are recalled directly; source targets join the
   * dependency traversal as extra roots.
   */
  coChange?: Map<string, CoChangeTarget[]> | undefined;
  /**
   * Last-failure pinned test files (`.fast-test-prune/pinned.json`): recalled
   * mandatory so a fix-verify loop never loses them to budget pruning.
   */
  pinnedTests?: readonly string[] | undefined;
  /**
   * Test file → self-declared `// @prune-watch` globs (see
   * `watchGlobsFromCache`). A changed file matching any glob recalls the
   * declaring test.
   */
  watchGlobs?: ReadonlyMap<string, readonly string[]> | undefined;
  /** Known projects for path affinity; falls back to two-segment heuristic. */
  projects?: readonly ProjectInfo[];
  /** Caller rules take precedence over DEFAULT_RULES. */
  rules?: readonly AssociationRule[] | undefined;
  collectOptions?: Partial<Omit<CollectDependentsOptions, 'touchedSymbols'>> | undefined;
  /** Recall channel switches (default: all enabled). */
  channels?: RecallChannels | undefined;
  /** Per-channel score weight overrides. */
  weights?: RecallWeights | undefined;
  /** Multi-channel score fusion (default: noisy-or). */
  fusion?: ScoreFusion | undefined;
  /**
   * Precise lockfile recall, pre-computed by the caller (see lockfile.ts):
   * changed lockfile → confidently extracted npm package names. A listed
   * lockfile bypasses the build-critical global rule and instead recalls the
   * tests that transitively import those packages (`npm:<pkg>` virtual
   * nodes). Absent (or missing entries) keeps the global fallback.
   */
  lockfileChanges?: ReadonlyMap<RepoPath, readonly string[]> | undefined;
  /**
   * Exclude type-only edges (`import type` / `export type … from`) from the
   * reverse dependency traversal. Default false (safe: type changes recall
   * exactly like value changes).
   */
  ignoreTypeImports?: boolean | undefined;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function stem(path: string): string {
  return basename(path).replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/, '');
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

function combineScores(
  channelScores: TestAccum['channelScores'],
  fusion: ScoreFusion | undefined,
): number {
  const ranked = Object.values(channelScores).sort((a, b) => b - a);
  const mode = fusion?.mode ?? 'noisy-or';
  if (mode === 'sum') return ranked.reduce((sum, score) => sum + score, 0);
  if (mode === 'max') return ranked[0] ?? 0;
  if (mode === 'sublinear') {
    return (
      (ranked[0] ?? 0) + (fusion?.secondChannelFactor ?? SECOND_CHANNEL_BONUS) * (ranked[1] ?? 0)
    );
  }
  // noisy-or (default): independent evidence channels combine
  // probabilistically instead of capping the second channel at a fixed
  // sublinear bonus — 100 × (1 - ∏(1 - min(0.99, s/100))).
  let miss = 1;
  for (const score of ranked) miss *= 1 - Math.min(0.99, score / 100);
  return 100 * (1 - miss);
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

  const channels = {
    changedTest: input.channels?.changedTest ?? true,
    nameMapping: input.channels?.nameMapping ?? true,
    dependency: input.channels?.dependency ?? true,
    configRules: input.channels?.configRules ?? true,
    runtimeOnly: input.channels?.runtimeOnly ?? true,
    pathLiteral: input.channels?.pathLiteral ?? true,
    coChange: input.channels?.coChange ?? true,
    pinned: input.channels?.pinned ?? true,
    pruneWatch: input.channels?.pruneWatch ?? true,
  };
  const weights = {
    changedTest: input.weights?.changedTest ?? SCORE.changedTest,
    nameMappingSamePath: input.weights?.nameMappingSameDir ?? SCORE.nameMappingSamePath,
    nameMappingSameProject: input.weights?.nameMappingSamePkg ?? SCORE.nameMappingSameProject,
    nameMappingCrossProject: input.weights?.nameMappingCrossPkg ?? SCORE.nameMappingCrossProject,
    dependencyBase: input.weights?.dependencyBase ?? SCORE.dependencyBase,
    dependencyHopPenalty: input.weights?.dependencyHopDecay ?? SCORE.dependencyHopPenalty,
    ruleRecall: input.weights?.configRule ?? SCORE.ruleRecall,
    runtimeOnly: input.weights?.runtimeOnly ?? SCORE.runtimeOnly,
    pathLiteral: input.weights?.pathLiteral ?? SCORE.pathLiteral,
    coChange: input.weights?.coChange ?? SCORE.coChange,
    pinned: input.weights?.pinned ?? SCORE.pinned,
    pruneWatch: input.weights?.pruneWatch ?? SCORE.pruneWatch,
  };
  const rules: readonly AssociationRule[] = channels.configRules
    ? [...(input.rules ?? []), ...DEFAULT_RULES]
    : [];
  const projects = input.projects ?? [];
  const prefixOf = (path: string): string | undefined => {
    const known = projects.find((p) => path.startsWith(p.prefix));
    return known?.prefix ?? heuristicPrefixOf(path);
  };

  const testsByStem = new Map<string, string[]>();
  for (const file of input.allTestFiles) {
    const testStem = stem(file).replace(/[.-](?:test|spec|e2e)(?:\.[a-zA-Z0-9_-]+)*$/, '');
    const list = testsByStem.get(testStem) ?? [];
    list.push(file);
    testsByStem.set(testStem, list);
  }

  // Channel 3 first: declarative rules decide global vs. targeted.
  const graphCandidates: string[] = [...(input.extraGraphCandidates ?? [])];
  const candidateSet = new Set<string>(graphCandidates);
  for (const file of input.changedFiles) {
    if (isTestFile(file)) {
      if (channels.changedTest) {
        upsert(tests, file, weights.changedTest, true, { kind: 'changed-test' });
        matchedChanged.add(file);
      }
      continue;
    }
    // Precise lockfile recall: the caller vouches the changed package names
    // were confidently extracted (see lockfile.ts) — recall the tests that
    // transitively import them instead of running the full suite. When the
    // lockfile is absent from this map, the build-critical global rule below
    // stays in charge (fail open).
    const lockfilePackages = input.lockfileChanges?.get(file);
    if (lockfilePackages !== undefined) {
      for (const pkg of lockfilePackages) {
        const node = `${NPM_NODE_PREFIX}${pkg}`;
        if (!candidateSet.has(node)) {
          candidateSet.add(node);
          graphCandidates.push(node);
        }
      }
      matchedChanged.add(file);
      continue;
    }
    const rule = channels.configRules ? rules.find((r) => ruleMatches(r, file)) : undefined;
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
      const score = rule.score ?? weights.ruleRecall;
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
    if (channels.nameMapping) {
      const name = stem(file);
      if (PARSEABLE_RE.test(file) && !GENERIC_BASENAMES.has(name)) {
        const changedPrefix = prefixOf(file);
        const changedDir = changedPrefix ? innerDir(file, changedPrefix) : '';
        for (const test of testsByStem.get(name) ?? []) {
          const testPrefix = prefixOf(test);
          let score: number = weights.nameMappingCrossProject;
          if (testPrefix !== undefined && testPrefix === changedPrefix) {
            score =
              innerDir(test, testPrefix) === changedDir
                ? weights.nameMappingSamePath
                : weights.nameMappingSameProject;
          }
          upsert(tests, test, score, false, { kind: 'name-mapping', source: file });
          matchedChanged.add(file);
        }
      }
    }
    // Co-change channel: capped, time-decayed git co-change recall. Test
    // targets are recalled directly (confidence-scaled); source targets join
    // the dependency traversal as extra roots.
    if (channels.coChange) {
      const targets = input.coChange?.get(file);
      if (targets !== undefined) {
        let recalled = false;
        for (const target of targets) {
          if (testSet.has(target.target)) {
            upsert(tests, target.target, weights.coChange * target.confidence, false, {
              kind: 'co-change',
              source: file,
            });
            recalled = true;
          } else if (!candidateSet.has(target.target)) {
            candidateSet.add(target.target);
            graphCandidates.push(target.target);
            recalled = true;
          }
        }
        if (recalled) matchedChanged.add(file);
      }
    }
    if (channels.dependency && /\.(?:[cm]?tsx?|[cm]?jsx?|sql|json|ya?ml|proto|go)$/.test(file)) {
      graphCandidates.push(file);
    }
  }

  // Last-failure pinning: previously failed tests are recalled mandatory so a
  // fix-verify loop never loses them to budget pruning. Pins not in the
  // collected test set (deleted/renamed files) are ignored — the reporter
  // prunes them from pinned.json.
  if (channels.pinned) {
    for (const file of input.pinnedTests ?? []) {
      if (testSet.has(file)) upsert(tests, file, weights.pinned, true, { kind: 'pinned' });
    }
  }

  // Self-declared `// @prune-watch` annotations: a changed file matching any
  // of a test file's globs recalls the declaring test. This explicit opt-in
  // applies even to files a declarative rule ignored (e.g. docs) — the
  // annotation is the test author's deliberate association.
  if (channels.pruneWatch && input.watchGlobs !== undefined && input.watchGlobs.size > 0) {
    for (const [test, globs] of input.watchGlobs) {
      if (!testSet.has(test)) continue;
      for (const changed of input.changedFiles) {
        for (const pattern of globs) {
          if (matchWatchGlob(pattern, changed)) {
            upsert(tests, test, weights.pruneWatch, false, {
              kind: 'prune-watch',
              source: changed,
              pattern,
            });
            matchedChanged.add(changed);
            break; // One matching glob per changed file is enough.
          }
        }
      }
    }
  }

  // Channel 2: reverse dependency graph with symbol propagation.
  if (channels.dependency) {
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
    if (input.ignoreTypeImports !== undefined) {
      collectOptions.ignoreTypeImports = input.ignoreTypeImports;
    }
    const hits = collectDependents(input.graph, graphCandidates, collectOptions);
    for (const hit of hits.values()) {
      if (!testSet.has(hit.file)) continue;
      // Weak literal edges are scored on their own channel so they never
      // outrank real dependency hits.
      if (hit.viaLiteral) {
        if (!channels.pathLiteral) continue;
        upsert(tests, hit.file, weights.pathLiteral, false, {
          kind: 'path-literal',
          source: hit.origin,
        });
        continue;
      }
      upsert(
        tests,
        hit.file,
        weights.dependencyBase - weights.dependencyHopPenalty * hit.hops,
        false,
        {
          kind: 'dependency',
          source: hit.origin,
          hops: hit.hops,
          symbolFiltered: hit.symbolFiltered,
        },
      );
    }
    for (const file of graphCandidates) {
      if ((input.graph.reverse.get(file)?.length ?? 0) > 0) matchedChanged.add(file);
    }
  }

  // Isolated runtime-only channel: runtime edges (importDurations write-back)
  // are never traversed by the dependency channel — a changed target recalls
  // its runtime observers directly at a low weight.
  if (channels.runtimeOnly) {
    for (const file of graphCandidates) {
      const edges = input.graph.reverse.get(file);
      if (!edges?.some((e) => e.kind === 'runtime')) continue;
      for (const edge of edges) {
        if (edge.kind !== 'runtime' || !testSet.has(edge.importer)) continue;
        upsert(tests, edge.importer, weights.runtimeOnly, false, {
          kind: 'runtime-only',
          source: file,
        });
        matchedChanged.add(file);
      }
    }
  }

  // Non-source files inside a known project that produced no recall at all
  // fall back to that project's tests (assets, fixtures, SQL, ...).
  for (const file of input.changedFiles) {
    if (matchedChanged.has(file) || PARSEABLE_RE.test(file)) continue;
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
      score: combineScores(accum.channelScores, input.fusion),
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

export interface PlanOptions {
  /** Ranking strategy (default: density). */
  ranking?: RankingOptions | undefined;
  /** Flexible pruning constraints alongside the time budget. */
  pruning?: PruningConstraints | undefined;
  /**
   * Project bucket per test file for `pruning.perProjectMin`. Defaults to
   * the two-segment heuristic when unset.
   */
  projectOf?: ((file: string) => string | undefined) | undefined;
  /**
   * Single-file wall-clock cap: one file cannot be split across workers, so
   * a non-mandatory test whose estimate alone exceeds this cap can never fit
   * and is pruned up front.
   */
  wallCapMs?: number | undefined;
  /**
   * Parallelism info used for the wall-clock estimate on the returned plan:
   * `estimatedWallMs = startupMs + max(maxFileMs, totalMs / workers)`.
   */
  parallelism?: { startupMs?: number; workers?: number } | undefined;
  /**
   * EMA failure-rate prior per test file in [0, 1] (see state.ts
   * `failureRates`): recently failing tests get a gentle score boost so real
   * regressions claim budget first, without starving the rest.
   */
  failureRates?: Readonly<Record<string, number>> | undefined;
  /**
   * Boost strength: effective score = score × (1 + weight × failureRate).
   * Default 0.5 (a always-failing test scores up to 1.5×); 0 disables.
   */
  failurePriorWeight?: number | undefined;
}

/** Default failure-rate prior strength (mirrors the Rust plan.rs port). */
export const DEFAULT_FAILURE_PRIOR_WEIGHT = 0.5;

/** Failure-rate prior boost: score × (1 + weight × clamp(rate, 0, 1)). */
function applyFailurePrior(score: number, rate: number | undefined, weight: number): number {
  if (rate === undefined || !Number.isFinite(rate) || weight <= 0) return score;
  return score * (1 + weight * Math.min(Math.max(rate, 0), 1));
}

/** Default duration exponent in density mode (damps cold-start size bias). */
export const DEFAULT_DURATION_EXPONENT = 0.2;

export function planWithinBudget(
  selection: Selection,
  estimateMs: (file: string) => number,
  budgetMs: number,
  options: PlanOptions = {},
): BudgetPlan {
  const comparator = comparatorFor(options.ranking?.strategy ?? 'density');
  const durationExponent = options.ranking?.durationExponent ?? DEFAULT_DURATION_EXPONENT;
  const pruning = options.pruning ?? {};
  const wallCapMs = options.wallCapMs;
  const priorWeight = options.failurePriorWeight ?? DEFAULT_FAILURE_PRIOR_WEIGHT;
  const ranked: RankedTest[] = selection.tests.map((t) => {
    const estimatedMs = Math.max(estimateMs(t.file), 1);
    const score = applyFailurePrior(t.score, options.failureRates?.[t.file], priorWeight);
    const cost =
      durationExponent === 1
        ? estimatedMs
        : Math.max(estimatedMs ** Math.max(durationExponent, 0), 1);
    return { ...t, score, estimatedMs, density: score / cost };
  });

  const isProtected = (t: RankedTest): boolean =>
    t.mandatory || (pruning.guaranteedScore !== undefined && t.score >= pruning.guaranteedScore);

  const mandatory = ranked.filter(isProtected);
  const droppedByScore = ranked.filter(
    (t) => !isProtected(t) && pruning.minScore !== undefined && t.score < pruning.minScore,
  );
  // Single-file wall-clock cap: one file cannot be split across workers, so
  // a non-mandatory test whose estimate alone exceeds the remaining wall
  // budget can never fit and is pruned up front.
  const droppedByWall = ranked.filter(
    (t) =>
      !isProtected(t) &&
      !(pruning.minScore !== undefined && t.score < pruning.minScore) &&
      wallCapMs !== undefined &&
      t.estimatedMs > wallCapMs,
  );
  const optional = ranked
    .filter(
      (t) =>
        !isProtected(t) &&
        !(pruning.minScore !== undefined && t.score < pruning.minScore) &&
        !(wallCapMs !== undefined && t.estimatedMs > wallCapMs),
    )
    .sort(comparator);

  const run: RankedTest[] = [...mandatory];
  const pruned: RankedTest[] = [...droppedByScore, ...droppedByWall];
  let total = mandatory.reduce((sum, t) => sum + t.estimatedMs, 0);
  // maxTests is a hard cap on selected files; protected tests are exempt
  // (mandatory means never pruned) but count toward the cap.
  const capReached = () => pruning.maxTests !== undefined && run.length >= pruning.maxTests;
  const take = (t: RankedTest): void => {
    run.push(t);
    total += t.estimatedMs;
  };

  let index = 0;
  // Per-project reserves claim their slots before the global budget fills.
  // Already-selected mandatory tests count toward their project's quota, and
  // a reserve never pushes the total past the budget.
  if (pruning.perProjectMin !== undefined && pruning.perProjectMin > 0) {
    const perProjectMin = pruning.perProjectMin;
    const projectOf = options.projectOf ?? defaultBucketOf;
    const reserved = new Map<string, number>();
    for (const taken of run) {
      const project = projectOf(taken.file) ?? '';
      reserved.set(project, (reserved.get(project) ?? 0) + 1);
    }
    const rest: RankedTest[] = [];
    for (const test of optional) {
      const project = projectOf(test.file) ?? '';
      const count = reserved.get(project) ?? 0;
      if (count < perProjectMin && !capReached() && total + test.estimatedMs <= budgetMs) {
        reserved.set(project, count + 1);
        take(test);
      } else {
        rest.push(test);
      }
    }
    optional.length = 0;
    optional.push(...rest);
  }
  // minTests: the top-N ranked tests run even when the budget is exceeded.
  if (pruning.minTests !== undefined) {
    while (run.length < pruning.minTests && index < optional.length && !capReached()) {
      take(optional[index++]!);
    }
  }
  for (; index < optional.length; index++) {
    const test = optional[index]!;
    if (capReached() || total + test.estimatedMs > budgetMs) {
      pruned.push(test);
    } else {
      take(test);
    }
  }
  // Fail-fast ordering: highest-ranked first (the most likely failure per
  // invested second runs in the first second, under the default density
  // strategy).
  run.sort(comparator);
  const plan: BudgetPlan = { run, pruned, estimatedTotalMs: total, budgetMs };
  // Wall-clock estimate: Vitest spreads files across workers, so the wall
  // time is startup overhead plus the worse of the slowest single file and
  // the summed durations divided across the workers.
  const workers = options.parallelism?.workers;
  if (workers !== undefined) {
    const maxFileMs = run.reduce((max, t) => Math.max(max, t.estimatedMs), 0);
    plan.estimatedWallMs =
      (options.parallelism?.startupMs ?? 0) + Math.max(maxFileMs, total / Math.max(workers, 1));
  }
  return plan;
}

function comparatorFor(strategy: RankingStrategy): (a: RankedTest, b: RankedTest) => number {
  switch (strategy) {
    case 'score':
      return (a, b) => b.score - a.score || b.density - a.density || a.file.localeCompare(b.file);
    case 'duration':
      return (a, b) =>
        a.estimatedMs - b.estimatedMs || b.score - a.score || a.file.localeCompare(b.file);
    default:
      return byDensityDescending;
  }
}

function byDensityDescending(a: RankedTest, b: RankedTest): number {
  return b.density - a.density || b.score - a.score || a.file.localeCompare(b.file);
}
