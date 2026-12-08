/**
 * Warm-cache selection profiler for vitest-plugin-budget.
 *
 * Usage (run with a TS runner from the *target* repo so its vitest.config.ts
 * dependencies resolve):
 *
 *   cd <target-repo> && pnpm exec tsx <this-file> [base] [head] [iterations]
 *
 * Example:
 *   cd ../TrapMap-for-vibing && \
 *     pnpm exec tsx ../vitest-plugin-budget/benchmarks/selection-profile.mts \
 *       c6d48558~1 c6d48558 10
 *
 * Mirrors BudgetSession.plan() phase-for-phase against the target repo's real
 * vitest.config.ts project layout and .vitest-budget state, and prints a
 * per-phase timing breakdown (min/median/max over N iterations). Read-only:
 * nothing is written to the target repo.
 */

import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createResolver, extractProjectContexts } from '../src/adapter/resolver.js';
import { effectiveBudgetMs } from '../src/adapter/session.js';
import {
  getChangedFilesWithPatch,
  isTestFile,
  snapshotTrackedFiles,
  touchedSymbolsOf,
} from '../src/core/diff.js';
import {
  cachedExportsOf,
  graphFromCache,
  loadGraphCache,
  updateGraphCache,
} from '../src/core/graph.js';
import { planWithinBudget, selectImpactedTests } from '../src/core/selection.js';
import { durationForMs, loadDurations } from '../src/core/state.js';

interface PhaseTimings {
  [phase: string]: number[];
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
}

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const base = process.argv[2] ?? 'HEAD~1';
  const head = process.argv[3] ?? 'HEAD';
  const iterations = Number(process.argv[4] ?? '10');

  // Load the target repo's vitest config to derive real project contexts.
  // TrapMap's config references __dirname (vite-node supplies it); polyfill.
  (globalThis as Record<string, unknown>).__dirname = repoRoot;
  const configUrl = pathToFileURL(join(repoRoot, 'vitest.config.ts')).href;
  const config = (await import(configUrl)).default as {
    test: {
      projects: {
        test: { name: string; root: string };
        resolve?: { alias?: unknown };
      }[];
    };
  };
  const ctx = {
    config: { root: repoRoot },
    projects: config.test.projects.map((p) => ({
      name: p.test.name,
      config: { root: resolve(repoRoot, p.test.root) },
      vite: {
        config: {
          root: resolve(repoRoot, p.test.root),
          resolve: { alias: p.resolve?.alias },
        },
      },
    })),
  };

  const phases: PhaseTimings = {};
  const time = async <T,>(phase: string, fn: () => T | Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await fn();
    const list = phases[phase] ?? [];
    phases[phase] = list;
    list.push(performance.now() - t0);
    return out;
  };

  let lastSummary = '';
  for (let i = 0; i < iterations; i++) {
    const total0 = performance.now();

    const contexts = await time('extractProjectContexts', () => extractProjectContexts(ctx));
    const projects = contexts
      .filter((c) => c.rootPrefix !== '')
      .map((c) => ({ name: c.name, prefix: c.rootPrefix }));

    const stateDirAbs = join(repoRoot, '.vitest-budget');
    const durationStore = await time('loadDurations', () =>
      loadDurations(join(stateDirAbs, 'durations.json')),
    );
    const graphCache = await time('loadGraphCache', () =>
      loadGraphCache(join(stateDirAbs, 'graph.json')),
    );
    const tracked = await time('listTrackedFiles', () => {
      const snapshot = snapshotTrackedFiles(repoRoot, graphCache.meta?.tracked);
      if (snapshot !== null) {
        graphCache.meta = { ...graphCache.meta, tracked: snapshot };
      }
      return snapshot === null ? null : snapshot.files;
    });
    const diffOptions = { base, head };
    const diff = await time('getChangedFiles', () =>
      getChangedFilesWithPatch(repoRoot, diffOptions),
    );
    if (tracked === null || diff === null) throw new Error('git unavailable — fail open');

    const universe = new Set([...tracked.allFiles, ...diff.deleted]);
    const resolver = await time('createResolver', () =>
      createResolver(repoRoot, contexts, universe),
    );
    const graph = await time('updateGraphCache', () =>
      updateGraphCache({
        repoRoot,
        cache: graphCache,
        parseableFiles: tracked.sourceFiles,
        resolve: resolver,
        universe,
      }),
    );
    await time('graphFromCache', () => graphFromCache(graphCache, universe));
    const touchedSymbols = await time('touchedSymbolsOf', () =>
      touchedSymbolsOf(
        repoRoot,
        diffOptions,
        diff.changed,
        cachedExportsOf(graphCache),
        diff.patchByFile,
      ),
    );

    const allTestFiles = tracked.testFiles.filter(isTestFile);
    const selection = await time('selectImpactedTests', () =>
      selectImpactedTests({
        changedFiles: diff.changed,
        allTestFiles,
        graph,
        touchedSymbols,
        extraGraphCandidates: diff.deleted.filter((f) => !isTestFile(f)),
        projects,
      }),
    );
    const budget = effectiveBudgetMs(15_000, {});
    const plan = selection.global
      ? null
      : await time('planWithinBudget', () =>
          planWithinBudget(
            selection,
            (file) => {
              try {
                return durationForMs(durationStore, file, statSync(join(repoRoot, file)).size);
              } catch {
                return durationForMs(durationStore, file, 0);
              }
            },
            budget,
          ),
        );

    const total = performance.now() - total0;
    const totals = phases.TOTAL ?? [];
    phases.TOTAL = totals;
    totals.push(total);
    lastSummary = `changed=${diff.changed.length} deleted=${diff.deleted.length} selected=${plan?.run.length ?? 0} pruned=${plan?.pruned.length ?? 0} global=${selection.global}`;
  }

  console.log(`repo=${repoRoot} range=${base}...${head} iterations=${iterations}`);
  console.log(`last run: ${lastSummary}`);
  console.log('');
  console.log('phase                     min    median   p90      max   (ms)');
  for (const [phase, times] of Object.entries(phases)) {
    const sorted = [...times].sort((a, b) => a - b);
    console.log(
      `${phase.padEnd(24)} ${percentile(sorted, 0).toFixed(1).padStart(6)} ${percentile(sorted, 0.5).toFixed(1).padStart(8)} ${percentile(sorted, 0.9).toFixed(1).padStart(8)} ${sorted[sorted.length - 1]!.toFixed(1).padStart(8)}`,
    );
  }
}

await main();
