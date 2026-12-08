/**
 * BudgetSession: builds and memoizes the selection plan for one Vitest run.
 *
 * The session is shared between the BudgetSequencer (which prunes/orders
 * specs) and the BudgetReporter (which writes durations back, merges runtime
 * edges and reconciles Shadow Mode). One plan per run, computed lazily at
 * the first sort() call so the actual collected test files are known.
 */

import { statSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import type { Vitest } from 'vitest/node';

import { getChangedFiles, isTestFile, listTrackedFiles, touchedSymbolsOf } from '../core/diff.js';
import {
  emptyGraphCache,
  type GraphCache,
  graphFromCache,
  loadGraphCache,
  mergeRuntimeEdges,
  saveGraphCache,
  updateGraphCache,
} from '../core/graph.js';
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
  mergeDurations,
  saveDurations,
} from '../core/state.js';
import type { BudgetPlan, Selection } from '../core/types.js';
import { parseBudgetMs } from '../core/types.js';
import { createResolver, extractProjectContexts, type ProjectContext } from './resolver.js';

export interface BudgetPluginOptions {
  /** Wall-clock budget: '15s', '15000ms', or seconds as a number. */
  budget?: string | number;
  /** State directory relative to the repo root. Default '.vitest-budget'. */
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
  /** Diff base ref (env VITEST_BUDGET_BASE wins). Default: worktree diff vs HEAD. */
  base?: string;
  /** Diff head ref (env VITEST_BUDGET_HEAD wins). Default 'HEAD'. */
  head?: string;
  /** Diff the staged index instead. */
  staged?: boolean;
  /** Print the full explain trace after selection. */
  explain?: boolean;
}

export type BudgetMode = 'off' | 'budget' | 'shadow';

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

const DEFAULT_STATE_DIR = '.vitest-budget';
const DEFAULT_STARTUP_MS = 2_000;
const DEFAULT_SHADOW_BUDGET_MS = 15_000;

function truthy(value: string | undefined): boolean {
  return value === '1' || value === 'true';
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
   * Build the plan once. `testFiles` are the repo-relative paths of the
   * collected test files (from the sequencer's specs, or the reporter's
   * modules). Returns null when the plugin is inactive.
   */
  plan(testFiles: readonly string[]): PlannedSession | null {
    if (this.planned !== undefined) return this.planned;
    const startedAt = performance.now();
    const mode = this.mode();

    if (mode === 'off') {
      this.planned = null;
      return null;
    }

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

    const tracked = listTrackedFiles(repoRoot);
    const diff = getChangedFiles(repoRoot, {
      staged: this.options.staged,
      base: process.env.VITEST_BUDGET_BASE ?? this.options.base,
      head: process.env.VITEST_BUDGET_HEAD ?? this.options.head,
    });

    let selection: Selection | null = null;
    let plan: BudgetPlan | null = null;
    let universe = new Set<string>();

    if (tracked === null || diff === null) {
      // No git / uncomputable diff → fail open: run everything (no pruning),
      // ordered like the default sequencer.
      selection = {
        global: true,
        globalReasons: ['git diff unavailable'],
        tests: [],
        changedFiles: [],
        unmatchedFiles: [],
        hints: [],
      };
    } else if (diff.changed.length === 0 && diff.deleted.length === 0) {
      selection = {
        global: false,
        globalReasons: [],
        tests: [],
        changedFiles: [],
        unmatchedFiles: [],
        hints: [],
      };
      plan = { run: [], pruned: [], estimatedTotalMs: 0, budgetMs: budgetMs ?? 0 };
    } else {
      universe = new Set([...tracked.allFiles, ...diff.deleted]);
      const resolver = createResolver(repoRoot, contexts, universe);
      updateGraphCache({
        repoRoot,
        cache: graphCache,
        parseableFiles: tracked.sourceFiles,
        resolve: resolver,
        universe,
      });
      const graph = graphFromCache(graphCache, universe);
      const touchedSymbols = touchedSymbolsOf(
        repoRoot,
        {
          staged: this.options.staged,
          base: process.env.VITEST_BUDGET_BASE ?? this.options.base,
          head: process.env.VITEST_BUDGET_HEAD ?? this.options.head,
        },
        diff.changed,
      );
      const allTestFiles = testFiles.filter(isTestFile);
      const collectOptions: SelectImpactedTestsInput['collectOptions'] = {};
      if (this.options.maxHops !== undefined) collectOptions.maxHops = this.options.maxHops;
      if (this.options.fanOutThreshold !== undefined) {
        collectOptions.fanOutThreshold = this.options.fanOutThreshold;
      }
      if (this.options.fanOutNeighborCap !== undefined) {
        collectOptions.fanOutNeighborCap = this.options.fanOutNeighborCap;
      }
      selection = selectImpactedTests({
        changedFiles: diff.changed,
        allTestFiles,
        graph,
        touchedSymbols,
        extraGraphCandidates: diff.deleted.filter((f) => !isTestFile(f)),
        projects,
        rules: this.options.rules,
        collectOptions,
      });
      // Deleted files report alongside changed ones (they recall via
      // surviving importers).
      selection.changedFiles = [...diff.changed, ...diff.deleted];

      if (!selection.global) {
        const budget = effectiveBudgetMs(budgetMs ?? 0, this.options);
        plan = planWithinBudget(
          selection,
          (file) => durationForMs(durationStore, file, fileBytes(repoRoot, file)),
          budget,
        );
      }
    }

    this.planned = {
      mode,
      budgetMs,
      repoRoot,
      stateDir: this.stateDir,
      projects,
      contexts,
      explain: this.explainEnabled(),
      selection,
      plan,
      selectionDurationMs: Math.round(performance.now() - startedAt),
      durationStore,
      graphCache,
      universe,
      toRel: (abs) => this.toRel(abs),
    };
    return this.planned;
  }

  /** Persist durations (EMA merge) back to durations.json. */
  writeDurations(planned: PlannedSession, observed: Record<string, number>): void {
    if (Object.keys(observed).length === 0) return;
    mergeDurations(planned.durationStore, observed);
    saveDurations(
      join(planned.repoRoot, planned.stateDir, 'durations.json'),
      planned.durationStore,
    );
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
  const workers =
    options.workers !== undefined
      ? Math.max(1, Math.floor(options.workers))
      : Math.max(1, Math.floor(cpus().length * 0.35));
  const startupMs = options.startupMs ?? DEFAULT_STARTUP_MS;
  return Math.max(budgetMs - startupMs, 1_000) * workers;
}
