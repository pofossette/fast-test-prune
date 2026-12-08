/**
 * BudgetSession: builds and memoizes the selection plan for one Vitest run.
 *
 * The session is shared between the BudgetSequencer (which prunes/orders
 * specs) and the BudgetReporter (which writes durations back, merges runtime
 * edges and reconciles Shadow Mode). One plan per run, computed lazily at
 * the first sort() call so the actual collected test files are known.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import type { Vitest } from 'vitest/node';
import { computeCoChange, loadCoChangeCache, saveCoChangeCache } from '../core/cochange.js';
import {
  getChangedFilesWithPatch,
  isTestFile,
  snapshotTrackedFiles,
  touchedSymbolsOf,
} from '../core/diff.js';
import {
  cachedExportsOf,
  defaultBucketOf,
  emptyGraphCache,
  type GraphCache,
  graphFromCache,
  loadGraphCache,
  mergeRuntimeEdges,
  saveGraphCache,
  updateGraphCache,
  watchGlobsFromCache,
} from '../core/graph.js';
import { lockfilePackageChanges } from '../core/lockfile.js';
import {
  type AssociationRule,
  type ProjectInfo,
  planWithinBudget,
  type SelectImpactedTestsInput,
  selectImpactedTests,
} from '../core/selection.js';
import {
  type DurationStore,
  durationForMs,
  loadDurations,
  loadPinnedTests,
  mergeDurations,
  mergeFailureRates,
  saveDurations,
  savePinnedTests,
  updatePinnedTests,
} from '../core/state.js';
import type {
  BudgetPlan,
  CoChangeTarget,
  ImportGraph,
  PruningConstraints,
  RankingOptions,
  RecallChannels,
  RecallWeights,
  ScoreFusion,
  Selection,
} from '../core/types.js';
import { parseBudgetMs } from '../core/types.js';
import { getNativeBinding } from '../native/binding.js';
import {
  computeCoChangeNative,
  getChangedFilesNative,
  planWithinBudgetNative,
  selectImpactedTestsNative,
} from '../native/bridge.js';
import { createResolver, extractProjectContexts, type ProjectContext } from './resolver.js';

export interface BudgetPluginOptions {
  /** Wall-clock budget: '15s', '15000ms', or seconds as a number. */
  budget?: string | number;
  /** State directory relative to the repo root. Default '.fast-test-prune'. */
  stateDir?: string;
  maxHops?: number;
  fanOutThreshold?: number;
  fanOutNeighborCap?: number;
  /** Concurrency factor override (default: 0.35 × CPU cores, min 1). */
  workers?: number;
  /** Fixed Vitest startup overhead subtracted from the wall budget (ms). */
  startupMs?: number;
  /** Declarative recall rules, applied before the built-in defaults. */
  rules?: AssociationRule[];
  /** Recall channel switches (default: all enabled). */
  channels?: RecallChannels;
  /** Per-channel score weight overrides. */
  weights?: RecallWeights;
  /** Multi-channel score fusion (default: noisy-or). */
  fusion?: ScoreFusion;
  /**
   * Capped git co-change recall tuning. `enabled: false` disables the
   * channel entirely; the rest mirrors `CoChangeOptions`. Default: enabled.
   */
  coChange?: {
    enabled?: boolean;
    windowDays?: number;
    maxCommits?: number;
    megaCommitLimit?: number;
    lambda?: number;
    topK?: number;
  };
  /** Budget-claim order (default: density). */
  ranking?: RankingOptions;
  /** Flexible pruning constraints alongside the time budget. */
  pruning?: PruningConstraints;
  /** Diff base ref (env VITEST_BUDGET_BASE wins). Default: worktree diff vs HEAD. */
  base?: string;
  /** Diff head ref (env VITEST_BUDGET_HEAD wins). Default 'HEAD'. */
  head?: string;
  /** Diff the staged index instead. */
  staged?: boolean;
  /** Print the full explain trace after selection. */
  explain?: boolean;
  /**
   * Exclude type-only edges (`import type` / `export type … from`) from the
   * reverse dependency traversal. Default false (safe).
   */
  ignoreTypeImports?: boolean;
  /**
   * Failure-rate prior strength: effective score = score × (1 + weight ×
   * failureRate), using the EMA failure rates recorded in durations.json.
   * Default 0.5; 0 disables the prior.
   */
  failurePriorWeight?: number;
}

export type BudgetMode = 'off' | 'budget' | 'shadow';

/**
 * Spec-independent selection inputs, shared between prewarm() and plan().
 * `selection`/`plan` are null when they still depend on the collected test
 * files (finalized in plan()); `graph === null` marks the already-final
 * fail-open and empty-diff branches.
 */
interface WarmState {
  mode: BudgetMode;
  budgetMs: number | null;
  projects: ProjectInfo[];
  contexts: ProjectContext[];
  durationStore: DurationStore;
  graphCache: GraphCache;
  changedFiles: string[];
  deletedFiles: string[];
  /** Last-failure pinned tests, loaded from `<stateDir>/pinned.json`. */
  pinnedTests: string[];
  selection: Selection | null;
  plan: BudgetPlan | null;
  universe: Set<string>;
  graph: ImportGraph | null;
  touchedSymbols: Map<string, Set<string> | null>;
  /** Capped git co-change edges (null when disabled or git unavailable). */
  coChange: Map<string, CoChangeTarget[]> | null;
  /**
   * Precise lockfile recall: changed lockfile → confidently extracted npm
   * package names (undefined = fail open to the build-critical global rule).
   */
  lockfileChanges: Map<string, string[]> | undefined;
  /** Milliseconds spent computing this state (excludes plan() finalize). */
  durationMs: number;
}

export interface PlannedSession {
  mode: BudgetMode;
  /** null when inactive (mode 'off' or no budget configured). */
  budgetMs: number | null;
  repoRoot: string;
  stateDir: string;
  projects: ProjectInfo[];
  contexts: ProjectContext[];
  explain: boolean;
  selection: Selection | null;
  plan: BudgetPlan | null;
  selectionDurationMs: number;
  durationStore: DurationStore;
  graphCache: GraphCache;
  universe: Set<string>;
  /** Absolute moduleId → repo-relative path. */
  toRel(absPath: string): string;
}

const DEFAULT_STATE_DIR = '.fast-test-prune';
/** Default fixed Vitest startup overhead subtracted from the wall budget (ms). */
export const DEFAULT_STARTUP_MS = 2_000;
const DEFAULT_SHADOW_BUDGET_MS = 15_000;

function truthy(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/** True when budget pruning mode (not off, not shadow) is active for this run. */
export function isBudgetModeActive(options: BudgetPluginOptions = {}): boolean {
  if (truthy(process.env.VITEST_BUDGET_SKIP)) return false;
  if (truthy(process.env.VITEST_BUDGET_SHADOW)) return false;
  const budget = process.env.VITEST_BUDGET ?? options.budget;
  return budget !== undefined && parseBudgetMs(budget) !== null;
}

// ── Module-level registry (sequencer + reporter share one instance) ───

let activeOptions: BudgetPluginOptions = {};

/** Called by the plugin factory. One plugin instance per Vitest process. */
export function setActiveOptions(options: BudgetPluginOptions): void {
  activeOptions = options;
}

const sessions = new WeakMap<Vitest, BudgetSession>();

/** Get (or create) the shared session for a Vitest instance. */
export function getSession(ctx: Vitest): BudgetSession {
  let session = sessions.get(ctx);
  if (!session) {
    session = new BudgetSession(ctx, activeOptions);
    sessions.set(ctx, session);
  }
  return session;
}

// ── Session ───────────────────────────────────────────────────────────

export class BudgetSession {
  private planned: PlannedSession | null | undefined;
  private readonly ctx: Vitest;
  private readonly options: BudgetPluginOptions;

  constructor(ctx: Vitest, options: BudgetPluginOptions) {
    this.ctx = ctx;
    this.options = options;
  }

  get repoRoot(): string {
    return this.ctx.config.root;
  }

  get stateDir(): string {
    return this.options.stateDir ?? DEFAULT_STATE_DIR;
  }

  mode(): BudgetMode {
    if (truthy(process.env.VITEST_BUDGET_SKIP)) return 'off';
    if (truthy(process.env.VITEST_BUDGET_SHADOW)) return 'shadow';
    const budget = process.env.VITEST_BUDGET ?? this.options.budget;
    return budget !== undefined && parseBudgetMs(budget) !== null ? 'budget' : 'off';
  }

  budgetMs(): number | null {
    const budget = process.env.VITEST_BUDGET ?? this.options.budget;
    return budget === undefined ? null : parseBudgetMs(budget);
  }

  explainEnabled(): boolean {
    return (
      truthy(process.env.VITEST_BUDGET_EXPLAIN) ||
      (this.options.explain ?? false) ||
      process.argv.includes('--explain')
    );
  }

  private toRel(absPath: string): string {
    const posixPath = absPath.replace(/\\/g, '/');
    const prefix = `${this.repoRoot.replace(/\\/g, '/')}/`;
    return posixPath.startsWith(prefix) ? posixPath.slice(prefix.length) : posixPath;
  }

  /**
   * Spec-independent selection inputs, computed either eagerly (prewarm, at
   * reporter onInit — before Vitest's glob/pool-spawn contention) or lazily
   * at the first plan() call. `graph === null` means selection/plan are
   * already final (fail-open or empty-diff branches); otherwise plan() runs
   * the cheap spec-dependent select+budget steps on top.
   */
  private warm: WarmState | null | undefined;

  /**
   * Prewarm the selection inputs. Called by the reporter's onInit so the git
   * spawns, cache update and symbol attribution run before Vitest's glob and
   * worker-fork storm make every syscall slower. Safe no-op when inactive;
   * any failure defers to the lazy path in plan().
   */
  prewarm(): void {
    if (this.planned !== undefined || this.warm !== undefined) return;
    if (this.mode() === 'off') return;
    // extractProjectContexts needs resolved projects; if the host invokes
    // onInit before they exist, defer to the lazy path.
    if (this.ctx.projects.length === 0) return;
    try {
      this.warm = this.computeWarm();
    } catch {
      this.warm = null;
    }
  }

  private computeWarm(): WarmState {
    const startedAt = performance.now();
    const mode = this.mode();
    const repoRoot = this.repoRoot;
    const contexts = extractProjectContexts(this.ctx);
    const projects: ProjectInfo[] = contexts
      .filter((c) => c.rootPrefix !== '')
      .map((c) => ({ name: c.name, prefix: c.rootPrefix }));
    const stateDirAbs = join(repoRoot, this.stateDir);
    const durationStore = loadDurations(join(stateDirAbs, 'durations.json'));
    const graphCache = loadGraphCache(join(stateDirAbs, 'graph.json'));
    // Shadow mode also computes the budgeted run set for reconciliation;
    // without an explicit budget it defaults to 15s.
    const budgetMs =
      mode === 'budget' ? this.budgetMs() : (this.budgetMs() ?? DEFAULT_SHADOW_BUDGET_MS);

    const trackedSnapshot = snapshotTrackedFiles(repoRoot, graphCache.meta?.tracked);
    if (trackedSnapshot !== null) {
      graphCache.meta = { ...graphCache.meta, tracked: trackedSnapshot };
    }
    const tracked = trackedSnapshot === null ? null : trackedSnapshot.files;
    const diffOptions = {
      staged: this.options.staged,
      base: process.env.VITEST_BUDGET_BASE ?? this.options.base,
      head: process.env.VITEST_BUDGET_HEAD ?? this.options.head,
    };
    // Prefer the zero-subprocess native diff; pre-push stdin and native
    // failures fall back to the TS git-spawn path (which also captures the
    // per-file patch text in a single spawn — the native path re-spawns it
    // lazily inside touchedSymbolsOf).
    const nativeDiff = getChangedFilesNative(repoRoot, diffOptions);
    const diff =
      nativeDiff !== null
        ? { ...nativeDiff, patchByFile: new Map<string, string>() }
        : getChangedFilesWithPatch(repoRoot, diffOptions);

    // Last-failure pins are loaded before the empty-diff shortcut: with no
    // changes but outstanding pins, selection must still run (the pinned
    // tests are the whole plan).
    const pinnedTests = loadPinnedTests(join(stateDirAbs, 'pinned.json'));

    const base: Omit<
      WarmState,
      | 'selection'
      | 'plan'
      | 'universe'
      | 'graph'
      | 'touchedSymbols'
      | 'coChange'
      | 'lockfileChanges'
    > = {
      mode,
      budgetMs,
      projects,
      contexts,
      durationStore,
      graphCache,
      changedFiles: diff?.changed ?? [],
      deletedFiles: diff?.deleted ?? [],
      pinnedTests,
      durationMs: 0,
    };

    if (tracked === null || diff === null) {
      // No git / uncomputable diff → fail open: run everything (no pruning),
      // ordered like the default sequencer.
      return {
        ...base,
        selection: {
          global: true,
          globalReasons: ['git diff unavailable'],
          tests: [],
          changedFiles: [],
          unmatchedFiles: [],
          hints: [],
        },
        plan: null,
        universe: new Set(),
        graph: null,
        touchedSymbols: new Map(),
        coChange: null,
        lockfileChanges: undefined,
        changedFiles: [],
        deletedFiles: [],
        durationMs: performance.now() - startedAt,
      };
    }
    if (diff.changed.length === 0 && diff.deleted.length === 0 && pinnedTests.length === 0) {
      return {
        ...base,
        selection: {
          global: false,
          globalReasons: [],
          tests: [],
          changedFiles: [],
          unmatchedFiles: [],
          hints: [],
        },
        plan: { run: [], pruned: [], estimatedTotalMs: 0, budgetMs: budgetMs ?? 0 },
        universe: new Set(),
        graph: null,
        touchedSymbols: new Map(),
        coChange: null,
        lockfileChanges: undefined,
        changedFiles: [],
        deletedFiles: [],
        durationMs: performance.now() - startedAt,
      };
    }

    const universe = new Set([...tracked.allFiles, ...diff.deleted]);
    const resolver = createResolver(repoRoot, contexts, universe);
    // updateGraphCache returns the in-memory reverse graph — no second
    // graphFromCache pass needed.
    const graph = updateGraphCache({
      repoRoot,
      cache: graphCache,
      parseableFiles: tracked.sourceFiles,
      resolve: resolver,
      universe,
    });
    const touchedSymbols = touchedSymbolsOf(
      repoRoot,
      diffOptions,
      diff.changed,
      cachedExportsOf(graphCache),
      diff.patchByFile,
    );
    return {
      ...base,
      // Finalized in plan() once the collected test files are known.
      selection: null,
      plan: null,
      universe,
      graph,
      touchedSymbols,
      coChange: this.coChangeEdges(join(stateDirAbs, 'cochange.json')),
      // Precise lockfile recall: undefined fails open to the build-critical
      // global rule (unparseable diff, empty package set, added lockfile).
      lockfileChanges: lockfilePackageChanges(repoRoot, diffOptions, diff.changed),
      changedFiles: diff.changed,
      deletedFiles: diff.deleted,
      durationMs: performance.now() - startedAt,
    };
  }

  /**
   * Capped git co-change edges for the co-change recall channel, cached by
   * HEAD sha at `<stateDir>/cochange.json`. Native gix walk first, TS git-
   * subprocess fallback; null when disabled or git is unavailable (fail open).
   */
  private coChangeEdges(cachePath: string): Map<string, CoChangeTarget[]> | null {
    const option = this.options.coChange;
    if (option?.enabled === false) return null;
    let headSha: string;
    try {
      headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: this.repoRoot,
        encoding: 'utf8',
      }).trim();
    } catch {
      return null;
    }
    const cached = loadCoChangeCache(cachePath);
    if (cached !== null && cached.headSha === headSha) return cached.edges;
    const { enabled: _enabled, ...tunable } = option ?? {};
    const output =
      computeCoChangeNative(this.repoRoot, tunable) ?? computeCoChange(this.repoRoot, tunable);
    if (output === null) return null;
    try {
      saveCoChangeCache(cachePath, output);
    } catch {
      // Cache write is best-effort; a failed write must not lose the edges.
    }
    return output.edges;
  }

  /**
   * Build the plan once. `testFiles` are the repo-relative paths of the
   * collected test files (from the sequencer's specs, or the reporter's
   * modules). Returns null when the plugin is inactive.
   */
  plan(testFiles: readonly string[]): PlannedSession | null {
    if (this.planned !== undefined) return this.planned;
    const mode = this.mode();

    if (mode === 'off') {
      this.planned = null;
      return null;
    }

    const finalizeStart = performance.now();
    let warm = this.warm;
    if (warm === undefined || warm === null || warm.mode !== mode) {
      warm = this.computeWarm();
    }
    const { budgetMs, durationStore, graphCache, universe, projects, contexts } = warm;

    let selection = warm.selection;
    let plan = warm.plan;
    if (warm.graph !== null) {
      const diffChanged = warm.changedFiles;
      const diffDeleted = warm.deletedFiles;
      const allTestFiles = testFiles.filter(isTestFile);
      const collectOptions: SelectImpactedTestsInput['collectOptions'] = {};
      if (this.options.maxHops !== undefined) collectOptions.maxHops = this.options.maxHops;
      if (this.options.fanOutThreshold !== undefined) {
        collectOptions.fanOutThreshold = this.options.fanOutThreshold;
      }
      if (this.options.fanOutNeighborCap !== undefined) {
        collectOptions.fanOutNeighborCap = this.options.fanOutNeighborCap;
      }
      const selectionInput: SelectImpactedTestsInput = {
        changedFiles: diffChanged,
        allTestFiles,
        graph: warm.graph,
        touchedSymbols: warm.touchedSymbols,
        extraGraphCandidates: diffDeleted.filter((f) => !isTestFile(f)),
        coChange: warm.coChange ?? undefined,
        pinnedTests: warm.pinnedTests,
        watchGlobs: watchGlobsFromCache(graphCache),
        projects,
        rules: this.options.rules,
        collectOptions,
        channels: this.options.channels,
        weights: this.options.weights,
        fusion: this.options.fusion,
        lockfileChanges: warm.lockfileChanges,
        ignoreTypeImports: this.options.ignoreTypeImports,
      };
      const native = getNativeBinding();
      selection = native
        ? selectImpactedTestsNative(selectionInput)
        : selectImpactedTests(selectionInput);
      // Deleted files report alongside changed ones (they recall via
      // surviving importers).
      selection.changedFiles = [...diffChanged, ...diffDeleted];

      if (!selection.global) {
        const wallBudgetMs = budgetMs ?? 0;
        const startupMs = this.options.startupMs ?? DEFAULT_STARTUP_MS;
        const workers = resolveWorkers(this.options);
        const budget = effectiveBudgetMs(wallBudgetMs, this.options);
        const estimate = (file: string): number =>
          durationForMs(durationStore, file, fileBytes(this.repoRoot, file));
        const planOptions = {
          ranking: this.options.ranking,
          pruning: this.options.pruning,
          projectOf: (path: string) =>
            projects.find((p) => path.startsWith(p.prefix))?.prefix ?? defaultBucketOf(path),
          // Single-file wall-clock cap: one file cannot be split across
          // workers, so a non-mandatory file longer than the remaining wall
          // budget can never fit.
          wallCapMs: Math.max(wallBudgetMs - startupMs, 1_000),
          parallelism: { startupMs, workers },
          // EMA failure-rate prior: recently failing tests claim budget first.
          failureRates: durationStore.failureRates,
          failurePriorWeight: this.options.failurePriorWeight,
        };
        plan = native
          ? planWithinBudgetNative(selection, estimate, budget, planOptions)
          : planWithinBudget(selection, estimate, budget, planOptions);
      }
    }

    this.planned = {
      mode,
      budgetMs,
      repoRoot: this.repoRoot,
      stateDir: this.stateDir,
      projects,
      contexts,
      explain: this.explainEnabled(),
      selection,
      plan,
      selectionDurationMs: Math.round(warm.durationMs + (performance.now() - finalizeStart)),
      durationStore,
      graphCache,
      universe,
      toRel: (abs) => this.toRel(abs),
    };
    return this.planned;
  }

  /**
   * Persist durations (EMA merge) and pass/fail outcomes (failure-rate EMA
   * prior) back to durations.json.
   */
  writeDurations(
    planned: PlannedSession,
    observed: Record<string, number>,
    outcomes?: Record<string, 0 | 1>,
  ): void {
    if (Object.keys(observed).length === 0 && Object.keys(outcomes ?? {}).length === 0) return;
    mergeDurations(planned.durationStore, observed);
    if (outcomes !== undefined) mergeFailureRates(planned.durationStore, outcomes);
    saveDurations(
      join(planned.repoRoot, planned.stateDir, 'durations.json'),
      planned.durationStore,
    );
  }

  /**
   * Reconcile `.fast-test-prune/pinned.json` after a run: newly failed tests
   * are pinned, passed tests are unpinned and pins of deleted files are
   * pruned. Never creates the file when there is nothing to record. Returns
   * the resulting pinned set.
   */
  writePinnedTests(
    planned: PlannedSession,
    update: { failed: readonly string[]; passed: readonly string[] },
  ): string[] {
    const path = join(planned.repoRoot, planned.stateDir, 'pinned.json');
    const current = loadPinnedTests(path);
    const next = updatePinnedTests(current, {
      failed: update.failed,
      passed: update.passed,
      exists: (file) => existsSync(join(planned.repoRoot, file)),
    });
    if (next.length === 0 && current.length === 0) return next;
    if (next.length !== current.length || next.some((file, i) => file !== current[i])) {
      savePinnedTests(path, next);
    }
    return next;
  }

  /** Merge runtime edges into the graph cache and persist it. */
  writeGraphEdges(
    planned: PlannedSession,
    edges: readonly { importer: string; target: string }[],
  ): number {
    if (planned.universe.size === 0) {
      planned.universe = new Set(graphFromCache(planned.graphCache, new Set()).files);
      for (const e of edges) {
        planned.universe.add(e.importer);
        planned.universe.add(e.target);
      }
    }
    const added = mergeRuntimeEdges(planned.graphCache, edges, planned.universe);
    saveGraphCache(join(planned.repoRoot, planned.stateDir, 'graph.json'), planned.graphCache);
    return added;
  }

  /** If the cache never saw the graph build (inactive run), keep it usable. */
  ensureGraphCache(planned: PlannedSession): GraphCache {
    return planned.graphCache ?? emptyGraphCache();
  }
}

function fileBytes(repoRoot: string, file: string): number {
  try {
    return statSync(join(repoRoot, file)).size;
  } catch {
    return 0;
  }
}

/**
 * The wall-clock budget in per-file-duration-sum units. Vitest runs files
 * across worker processes, so the summed durations may exceed the wall
 * budget by roughly the worker count; 0.35 × cores is deliberately
 * conservative (contention, jsdom startup and import time eat into the
 * theoretical ratio).
 */
export function effectiveBudgetMs(budgetMs: number, options: BudgetPluginOptions): number {
  const workers = resolveWorkers(options);
  const startupMs = options.startupMs ?? DEFAULT_STARTUP_MS;
  return Math.max(budgetMs - startupMs, 1_000) * workers;
}

/** Worker-count estimate: 0.35 × CPU cores (min 1), overridable. */
export function resolveWorkers(options: BudgetPluginOptions): number {
  return options.workers !== undefined
    ? Math.max(1, Math.floor(options.workers))
    : Math.max(1, Math.floor(cpus().length * 0.35));
}
