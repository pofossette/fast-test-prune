import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  appendStats,
  durationForMs,
  emptyDurationStore,
  estimateDurationMs,
  loadDurations,
  loadPinnedTests,
  mergeDurations,
  mergeFailureRates,
  reconcileShadow,
  type StatsRecord,
  saveDurations,
  savePinnedTests,
  updatePinnedTests,
} from '../src/core/state.js';
import type { BudgetPlan, Selection } from '../src/core/types.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fast-test-prune-state-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('duration store', () => {
  it('cold-start estimate is byte-size based and bounded', () => {
    expect(estimateDurationMs(0)).toBe(500);
    expect(estimateDurationMs(10_000)).toBe(700);
    expect(estimateDurationMs(10_000_000)).toBe(15_000); // capped
  });

  it('durationForMs prefers history over the estimate', () => {
    const store = emptyDurationStore();
    store.durations['a.test.ts'] = 1234;
    expect(durationForMs(store, 'a.test.ts', 50_000)).toBe(1234);
    expect(durationForMs(store, 'b.test.ts', 0)).toBe(estimateDurationMs(0));
  });

  it('EMA merge converges toward observations', () => {
    const store = emptyDurationStore();
    mergeDurations(store, { 'a.test.ts': 1000 });
    expect(store.durations['a.test.ts']).toBe(1000);
    mergeDurations(store, { 'a.test.ts': 2000 });
    // 0.6 × 1000 + 0.4 × 2000
    expect(store.durations['a.test.ts']).toBe(1400);
  });

  it('skips invalid observations', () => {
    const store = emptyDurationStore();
    mergeDurations(store, { 'a.test.ts': 0, 'b.test.ts': Number.NaN, 'c.test.ts': 500 });
    expect(store.durations).toEqual({ 'c.test.ts': 500 });
  });

  it('load/save round-trips and corrupt files degrade to empty', () => {
    const path = join(dir, 'durations.json');
    const store = emptyDurationStore();
    store.durations['x.test.ts'] = 42;
    saveDurations(path, store);
    const loaded = loadDurations(path);
    expect(loaded.durations['x.test.ts']).toBe(42);
    expect(loaded.updatedAt).not.toBe('');

    writeFileSync(join(dir, 'broken.json'), '{"version": 99}');
    expect(loadDurations(join(dir, 'broken.json'))).toEqual(emptyDurationStore());
    expect(loadDurations(join(dir, 'missing.json'))).toEqual(emptyDurationStore());
  });
});

describe('stats.jsonl', () => {
  it('appends one JSON line per record', () => {
    const path = join(dir, 'stats.jsonl');
    const base: StatsRecord = {
      timestamp: '2026-12-08T00:00:00.000Z',
      mode: 'budget',
      budgetMs: 15_000,
      selectionDurationMs: 12,
      global: false,
      globalReasons: [],
      changedCount: 2,
      selectedCount: 3,
      prunedCount: 1,
      estimatedWallMs: 4000,
      timeToFirstFailureMs: null,
    };
    appendStats(path, base);
    appendStats(path, { ...base, selectedCount: 5 });
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).selectedCount).toBe(3);
    expect(JSON.parse(lines[1]!).selectedCount).toBe(5);
  });
});

describe('last-failure pinning (pinned.json)', () => {
  it('load/save round-trips and corrupt files degrade to empty', () => {
    const path = join(dir, 'pinned.json');
    savePinnedTests(path, ['test/a.test.ts', 'test/b.test.ts']);
    expect(loadPinnedTests(path)).toEqual(['test/a.test.ts', 'test/b.test.ts']);

    expect(loadPinnedTests(join(dir, 'missing-pinned.json'))).toEqual([]);
    writeFileSync(join(dir, 'broken-pinned.json'), '{"version": 2, "pinned": []}');
    expect(loadPinnedTests(join(dir, 'broken-pinned.json'))).toEqual([]);
    writeFileSync(join(dir, 'garbage-pinned.json'), 'not json');
    expect(loadPinnedTests(join(dir, 'garbage-pinned.json'))).toEqual([]);
    writeFileSync(join(dir, 'mixed-pinned.json'), '{"version":1,"pinned":["a.test.ts",1,""]}');
    expect(loadPinnedTests(join(dir, 'mixed-pinned.json'))).toEqual(['a.test.ts']);
  });

  it('updatePinnedTests pins failures, unpins passes and prunes deleted files', () => {
    const next = updatePinnedTests(
      ['test/old.test.ts', 'test/flaky.test.ts', 'test/gone.test.ts'],
      {
        failed: ['test/new.test.ts', 'test/flaky.test.ts'],
        passed: ['test/old.test.ts'],
        exists: (file) => file !== 'test/gone.test.ts',
      },
    );
    expect(next).toEqual(['test/flaky.test.ts', 'test/new.test.ts']);
  });

  it('updatePinnedTests dedupes and sorts; exists is optional', () => {
    expect(
      updatePinnedTests([], {
        failed: ['test/b.test.ts', 'test/a.test.ts', 'test/b.test.ts'],
        passed: [],
      }),
    ).toEqual(['test/a.test.ts', 'test/b.test.ts']);
    // Without an existence check, stale pins survive (fail open).
    expect(updatePinnedTests(['test/stale.test.ts'], { failed: [], passed: [] })).toEqual([
      'test/stale.test.ts',
    ]);
  });
});

describe('reconcileShadow', () => {
  const selection: Selection = {
    global: false,
    globalReasons: [],
    tests: [],
    changedFiles: ['src/x.ts'],
    unmatchedFiles: [],
    hints: [],
  };
  const plan: BudgetPlan = {
    run: [
      {
        file: 'test/caught.test.ts',
        score: 80,
        mandatory: false,
        reasons: [],
        estimatedMs: 100,
        density: 0.8,
      },
    ],
    pruned: [
      {
        file: 'test/pruned-fail.test.ts',
        score: 70,
        mandatory: false,
        reasons: [],
        estimatedMs: 100,
        density: 0.7,
      },
    ],
    estimatedTotalMs: 100,
    budgetMs: 1000,
  };

  it('splits failed files into caught / missed-pruned / missed-unrecalled', () => {
    const reconciliation = reconcileShadow(selection, plan, [
      'test/caught.test.ts',
      'test/pruned-fail.test.ts',
      'test/never-recalled.test.ts',
    ]);
    expect(reconciliation.caught).toEqual(['test/caught.test.ts']);
    expect(reconciliation.missedPruned).toEqual(['test/pruned-fail.test.ts']);
    expect(reconciliation.missedUnrecalled).toEqual(['test/never-recalled.test.ts']);
    expect(reconciliation.recall).toBeCloseTo(1 / 3, 4);
  });

  it('returns null recall when nothing failed', () => {
    expect(reconcileShadow(selection, plan, []).recall).toBeNull();
  });

  it('a global selection counts every failure as caught', () => {
    const globalSelection = { ...selection, global: true };
    const reconciliation = reconcileShadow(globalSelection, plan, ['test/x.test.ts']);
    expect(reconciliation.caught).toEqual(['test/x.test.ts']);
    expect(reconciliation.recall).toBe(1);
  });
});

describe('failure-rate prior (failureRates EMA)', () => {
  it('first outcome becomes the rate; later outcomes smooth via EMA', () => {
    const store = emptyDurationStore();
    mergeFailureRates(store, { 'a.test.ts': 1 });
    expect(store.failureRates?.['a.test.ts']).toBe(1);
    // 1 × 0.7 + 0 × 0.3
    mergeFailureRates(store, { 'a.test.ts': 0 });
    expect(store.failureRates?.['a.test.ts']).toBeCloseTo(0.7, 4);
    mergeFailureRates(store, { 'a.test.ts': 0 });
    expect(store.failureRates?.['a.test.ts']).toBeCloseTo(0.49, 4);
    // A passing test starts at 0 — no boost for never-failing files.
    mergeFailureRates(store, { 'b.test.ts': 0 });
    expect(store.failureRates?.['b.test.ts']).toBe(0);
  });

  it('is a no-op for empty outcomes and keeps the field absent until used', () => {
    const store = emptyDurationStore();
    mergeFailureRates(store, {});
    expect(store.failureRates).toBeUndefined();
  });

  it('load/save round-trips failureRates and stays backward compatible', () => {
    const path = join(dir, 'durations-with-rates.json');
    const store = emptyDurationStore();
    store.durations['x.test.ts'] = 100;
    mergeFailureRates(store, { 'x.test.ts': 1, 'y.test.ts': 0 });
    saveDurations(path, store);
    const loaded = loadDurations(path);
    expect(loaded.failureRates?.['x.test.ts']).toBe(1);
    expect(loaded.failureRates?.['y.test.ts']).toBe(0);

    // Old durations.json without the field loads unchanged.
    writeFileSync(
      join(dir, 'legacy.json'),
      JSON.stringify({ version: 1, updatedAt: '', durations: { 'x.test.ts': 5 } }),
    );
    expect(loadDurations(join(dir, 'legacy.json')).failureRates).toBeUndefined();
  });

  it('drops invalid rates on load', () => {
    writeFileSync(
      join(dir, 'bad-rates.json'),
      JSON.stringify({
        version: 1,
        updatedAt: '',
        durations: { 'x.test.ts': 5 },
        failureRates: { 'ok.test.ts': 0.5, 'neg.test.ts': -0.1, 'big.test.ts': 2, nan: 'x' },
      }),
    );
    expect(loadDurations(join(dir, 'bad-rates.json')).failureRates).toEqual({
      'ok.test.ts': 0.5,
    });
  });
});
