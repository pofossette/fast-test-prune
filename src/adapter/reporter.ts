/**
 * BudgetReporter: runtime capture and reconciliation.
 *
 * - Collects real per-file test durations from the in-memory test modules
 *   and merges them into `.vitest-budget/durations.json` (EMA).
 * - Reads Vitest's `importDurations` module-load observations and merges
 *   runtime edges into `.vitest-budget/graph.json`, covering dynamic
 *   `import()` / `vi.importActual` chains that static analysis cannot see.
 * - In Shadow Mode (`VITEST_BUDGET_SHADOW=1`), reconciles the actual failed
 *   test files against the budgeted `run` set and reports the Shadow Recall.
 * - Appends one decision record per run to `.vitest-budget/stats.jsonl`.
 */

import { join } from 'node:path';
import type { Reporter, TestModule, Vitest } from 'vitest/node';

import { isTestFile } from '../core/diff.js';
import { appendStats, reconcileShadow, type StatsRecord } from '../core/state.js';
import { type BudgetSession, getSession, type PlannedSession } from './session.js';

interface ImportDurationLike {
  selfTime?: number;
  totalTime?: number;
}

export class BudgetReporter implements Reporter {
  private ctx: Vitest | undefined;
  private session: BudgetSession | undefined;
  private readonly startTimes = new Map<string, number>();
  private readonly moduleIds = new Set<string>();
  private readonly durations = new Map<string, number>();
  private readonly runtimeEdges = new Map<string, Set<string>>();
  private readonly failedFiles = new Set<string>();
  private runStartMs: number | null = null;
  private firstFailureMs: number | null = null;

  onInit(ctx: Vitest): void {
    this.ctx = ctx;
    this.session = getSession(ctx);
    // Run the git/cache/symbol phases now — before glob and worker-fork
    // contention — so plan() at sort() time only does the spec-dependent
    // select+budget steps. No-op when the plugin is inactive.
    this.session.prewarm();
  }

  onTestRunStart(): void {
    this.runStartMs = performance.now();
  }

  onTestModuleStart(testModule: TestModule): void {
    this.startTimes.set(testModule.moduleId, performance.now());
    this.moduleIds.add(this.toRel(testModule.moduleId));
  }

  onTestModuleEnd(testModule: TestModule): void {
    const rel = this.toRel(testModule.moduleId);
    const start = this.startTimes.get(testModule.moduleId);
    const wall = start !== undefined ? Math.round(performance.now() - start) : undefined;

    let diagnosticDuration: number | undefined;
    let importDurations: Record<string, ImportDurationLike> | undefined;
    try {
      const diagnostic = testModule.diagnostic();
      diagnosticDuration = diagnostic.duration;
      importDurations = diagnostic.importDurations as
        | Record<string, ImportDurationLike>
        | undefined;
    } catch {
      // Diagnostic unavailable: wall time still works, runtime edges skipped.
    }

    const ms =
      wall !== undefined && wall >= 1
        ? wall
        : diagnosticDuration !== undefined
          ? Math.round(diagnosticDuration)
          : 0;
    if (ms > 0) this.durations.set(rel, ms);

    if (importDurations) {
      const targets = this.runtimeEdges.get(rel) ?? new Set<string>();
      for (const depId of Object.keys(importDurations)) {
        const depRel = this.toRel(depId);
        if (depRel !== rel) targets.add(depRel);
      }
      if (targets.size > 0) this.runtimeEdges.set(rel, targets);
    }

    if (!testModule.ok() && this.firstFailureMs === null) {
      this.firstFailureMs = performance.now();
    }
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    for (const testModule of testModules) {
      if (!testModule.ok()) this.failedFiles.add(this.toRel(testModule.moduleId));
    }
    this.finalize();
  }

  // ── internals ──────────────────────────────────────────────────────

  private toRel(absPath: string): string {
    const root = (this.ctx?.config.root ?? process.cwd()).replace(/\\/g, '/');
    const posixPath = absPath.replace(/\\/g, '/');
    return posixPath.startsWith(`${root}/`) ? posixPath.slice(root.length + 1) : posixPath;
  }

  private finalize(): void {
    const session = this.session;
    if (!session) return;
    const planned = session.plan([...this.moduleIds]);
    if (planned === null) return;

    // 1. Duration write-back (EMA).
    const observed: Record<string, number> = {};
    for (const [file, ms] of this.durations) {
      if (isTestFile(file)) observed[file] = ms;
    }
    session.writeDurations(planned, observed);

    // 2. Runtime edge merge (dynamic import / importActual blind spots).
    const edges: { importer: string; target: string }[] = [];
    for (const [importer, targets] of this.runtimeEdges) {
      for (const target of targets) edges.push({ importer, target });
    }
    const addedEdges = session.writeGraphEdges(planned, edges);

    // 3. Stats record (+ shadow reconciliation when applicable).
    const record = this.buildStatsRecord(planned, addedEdges);
    appendStats(join(planned.repoRoot, planned.stateDir, 'stats.jsonl'), record);

    if (planned.mode === 'shadow' && record.shadowRecall !== undefined) {
      this.printShadowSummary(record);
    }
    if (planned.explain) {
      this.printRunSummary(planned, record);
    }
  }

  private buildStatsRecord(planned: PlannedSession, _addedEdges: number): StatsRecord {
    const selection = planned.selection;
    const plan = planned.plan;
    const failed = [...this.failedFiles].sort();
    const timeToFirstFailureMs =
      this.firstFailureMs !== null && this.runStartMs !== null
        ? Math.round(this.firstFailureMs - this.runStartMs)
        : null;

    const base: StatsRecord = {
      timestamp: new Date().toISOString(),
      mode: planned.mode === 'shadow' ? 'shadow' : 'budget',
      budgetMs: planned.budgetMs ?? 0,
      selectionDurationMs: planned.selectionDurationMs,
      global: selection?.global ?? false,
      globalReasons: selection?.globalReasons ?? [],
      changedCount: selection?.changedFiles.length ?? 0,
      selectedCount: plan?.run.length ?? 0,
      prunedCount: plan?.pruned.length ?? 0,
      estimatedWallMs: plan?.estimatedTotalMs ?? 0,
      timeToFirstFailureMs,
    };

    if (planned.mode === 'shadow' && selection) {
      const reconciliation = reconcileShadow(selection, plan, failed);
      return {
        ...base,
        totalFailed: failed.length,
        caught: reconciliation.caught,
        missedPruned: reconciliation.missedPruned,
        missedUnrecalled: reconciliation.missedUnrecalled,
        shadowRecall: reconciliation.recall,
      };
    }
    return base;
  }

  private printShadowSummary(record: StatsRecord): void {
    const recallStr =
      record.shadowRecall === null || record.shadowRecall === undefined
        ? 'n/a (0 failures)'
        : `${(record.shadowRecall * 100).toFixed(1)}%`;
    console.log(
      `[vitest-budget:shadow] budget=${(record.budgetMs / 1000).toFixed(1)}s ` +
        `select=${record.selectionDurationMs}ms selected=${record.selectedCount} ` +
        `pruned=${record.prunedCount} failed=${record.totalFailed ?? 0} ` +
        `caught=${record.caught?.length ?? 0} recall=${recallStr}`,
    );
    if (record.missedPruned && record.missedPruned.length > 0) {
      console.log(
        `[vitest-budget:shadow] missed (pruned by budget): ${record.missedPruned.join(', ')}`,
      );
    }
    if (record.missedUnrecalled && record.missedUnrecalled.length > 0) {
      console.log(
        `[vitest-budget:shadow] missed (not recalled): ${record.missedUnrecalled.join(', ')}`,
      );
    }
  }

  private printRunSummary(planned: PlannedSession, record: StatsRecord): void {
    console.log(
      `[vitest-budget] mode=${record.mode} selected=${record.selectedCount} ` +
        `pruned=${record.prunedCount} select=${record.selectionDurationMs}ms ` +
        `tff=${record.timeToFirstFailureMs ?? 'n/a'}ms`,
    );
    for (const hint of planned.selection?.hints ?? []) {
      console.log(`[vitest-budget] hint: ${hint}`);
    }
  }
}
