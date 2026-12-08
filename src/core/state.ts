/**
 * Local state & observability layer (`.fast-test-prune/`).
 *
 * - `durations.json`: EMA-smoothed per-test-file wall times. Cold start
 *   falls back to a static byte-size estimate; after every run the observed
 *   durations are merged back so budget pruning converges on real timings.
 * - `stats.jsonl`: one decision/reconciliation record per run.
 *
 * The state dir is a local calibration cache, never a shared source of
 * truth — losing it just means falling back to estimates.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { BudgetPlan, Selection } from './types.js';

// ── Duration store ────────────────────────────────────────────────────

export interface DurationStore {
  version: 1;
  updatedAt: string;
  /** Repo-relative test file → observed wall time in ms. */
  durations: Record<string, number>;
  /**
   * Repo-relative test file → EMA failure rate in [0, 1] (0 = recent passes,
   * 1 = recent failures). Optional for backward compatibility with
   * `durations.json` files written before this field existed; used as a
   * gentle ranking prior in `planWithinBudget`.
   */
  failureRates?: Record<string, number>;
}

export function emptyDurationStore(): DurationStore {
  return { version: 1, updatedAt: '', durations: {} };
}

export function loadDurations(path: string): DurationStore {
  try {
    if (!existsSync(path)) return emptyDurationStore();
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DurationStore>;
    if (parsed.version !== 1 || typeof parsed.durations !== 'object' || !parsed.durations) {
      return emptyDurationStore();
    }
    const durations: Record<string, number> = {};
    for (const [file, ms] of Object.entries(parsed.durations)) {
      if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) durations[file] = ms;
    }
    const store: DurationStore = {
      version: 1,
      updatedAt: String(parsed.updatedAt ?? ''),
      durations,
    };
    if (typeof parsed.failureRates === 'object' && parsed.failureRates !== null) {
      const failureRates: Record<string, number> = {};
      for (const [file, rate] of Object.entries(parsed.failureRates)) {
        if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1) {
          failureRates[file] = rate;
        }
      }
      store.failureRates = failureRates;
    }
    return store;
  } catch {
    return emptyDurationStore();
  }
}

export function saveDurations(path: string, store: DurationStore): void {
  mkdirSync(dirname(path), { recursive: true });
  store.updatedAt = new Date().toISOString();
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

/**
 * Static cold-start estimate: a per-file runner floor plus a size-scaled
 * term, capped so one huge generated test cannot eat the whole budget.
 */
export function estimateDurationMs(fileBytes: number): number {
  const estimate = 500 + fileBytes * 0.02;
  return Math.min(Math.max(Math.round(estimate), 300), 15_000);
}

/** Historical duration when known, otherwise the static estimate. */
export function durationForMs(store: DurationStore, file: string, fileBytes: number): number {
  return store.durations[file] ?? estimateDurationMs(fileBytes);
}

const SMOOTHING = 0.4;

/** Merge freshly observed durations into the store (EMA against history). */
export function mergeDurations(store: DurationStore, observed: Record<string, number>): void {
  for (const [file, ms] of Object.entries(observed)) {
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const previous = store.durations[file];
    store.durations[file] =
      previous === undefined
        ? Math.round(ms)
        : Math.round(previous * (1 - SMOOTHING) + ms * SMOOTHING);
  }
}

// ── Last-failure pinning (pinned.json) ────────────────────────────────

export interface PinnedTestStore {
  version: 1;
  updatedAt: string;
  /** Repo-relative test files pinned by their last failure (sorted). */
  pinned: string[];
}

/**
 * Load the pinned test files, or an empty list when the file is missing or
 * corrupt (pinning is a convenience cache — losing it must never fail a run).
 */
export function loadPinnedTests(path: string): string[] {
  try {
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PinnedTestStore>;
    if (parsed.version !== 1 || !Array.isArray(parsed.pinned)) return [];
    return parsed.pinned.filter((file): file is string => typeof file === 'string' && file !== '');
  } catch {
    return [];
  }
}

export function savePinnedTests(path: string, pinned: readonly string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const store: PinnedTestStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    pinned: [...pinned],
  };
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

/**
 * Reconcile the pinned set after a run: newly failed files are pinned, files
 * that ran and passed are unpinned, and (when `exists` is given) pins whose
 * file vanished from disk are pruned. Returns the new set, sorted.
 */
export function updatePinnedTests(
  pinned: readonly string[],
  update: {
    /** Test files that failed this run. */
    failed: readonly string[];
    /** Test files that ran and passed this run. */
    passed: readonly string[];
    /** Existence check used to prune pins of deleted files. */
    exists?: (file: string) => boolean;
  },
): string[] {
  const failed = new Set(update.failed);
  const passed = new Set(update.passed);
  const next = new Set<string>();
  for (const file of pinned) {
    if (failed.has(file) || passed.has(file)) continue;
    if (update.exists !== undefined && !update.exists(file)) continue;
    next.add(file);
  }
  for (const file of failed) next.add(file);
  return [...next].sort();
}

/** EMA smoothing for the failure-rate prior (gentler than durations). */
const FAILURE_SMOOTHING = 0.3;

/**
 * Merge pass/fail outcomes (0 = pass, 1 = fail) into the failure-rate prior.
 * A test's first observed outcome becomes its rate directly, so a fresh
 * regression is boosted immediately; afterwards the EMA decays toward the
 * recent behavior.
 */
export function mergeFailureRates(store: DurationStore, outcomes: Record<string, 0 | 1>): void {
  const entries = Object.entries(outcomes);
  if (entries.length === 0) return;
  const rates = store.failureRates ?? {};
  store.failureRates = rates;
  for (const [file, outcome] of entries) {
    const previous = rates[file];
    const next =
      previous === undefined
        ? outcome
        : previous * (1 - FAILURE_SMOOTHING) + outcome * FAILURE_SMOOTHING;
    rates[file] = Number(next.toFixed(4));
  }
}

// ── Stats & shadow reconciliation ─────────────────────────────────────

export interface StatsRecord {
  timestamp: string;
  mode: 'budget' | 'shadow';
  budgetMs: number;
  selectionDurationMs: number;
  global: boolean;
  globalReasons: string[];
  changedCount: number;
  selectedCount: number;
  prunedCount: number;
  estimatedWallMs: number;
  /** Present only in shadow reconciliation. */
  totalFailed?: number;
  caught?: string[];
  /** Failed test files that were recalled but pruned by the time budget. */
  missedPruned?: string[];
  /** Failed test files that were not recalled at all by any channel. */
  missedUnrecalled?: string[];
  /** caught / totalFailed, or null when totalFailed === 0. */
  shadowRecall?: number | null;
  /** Ms from run start to the first failed test module (fail-fast metric). */
  timeToFirstFailureMs?: number | null;
}

/** Append one record as a JSON line to `statsPath`. */
export function appendStats(statsPath: string, record: StatsRecord): void {
  mkdirSync(dirname(statsPath), { recursive: true });
  appendFileSync(statsPath, `${JSON.stringify(record)}\n`, 'utf8');
}

export interface ShadowReconciliation {
  caught: string[];
  missedPruned: string[];
  missedUnrecalled: string[];
  /** caught / totalFailed, or null when nothing failed. */
  recall: number | null;
}

/**
 * Reconcile a selection + budget plan against the actual failed test files
 * (Shadow Mode): caught = failed ∩ run (or global), missedPruned = failed ∩
 * pruned, missedUnrecalled = failed outside any recall channel.
 */
export function reconcileShadow(
  selection: Selection,
  plan: BudgetPlan | null,
  failedFiles: readonly string[],
): ShadowReconciliation {
  const runSet = new Set(plan?.run.map((t) => t.file) ?? []);
  const prunedSet = new Set(plan?.pruned.map((t) => t.file) ?? []);

  const caught: string[] = [];
  const missedPruned: string[] = [];
  const missedUnrecalled: string[] = [];

  for (const file of failedFiles) {
    if (selection.global || runSet.has(file)) {
      caught.push(file);
    } else if (prunedSet.has(file)) {
      missedPruned.push(file);
    } else {
      missedUnrecalled.push(file);
    }
  }

  return {
    caught,
    missedPruned,
    missedUnrecalled,
    recall:
      failedFiles.length === 0 ? null : Number((caught.length / failedFiles.length).toFixed(4)),
  };
}
