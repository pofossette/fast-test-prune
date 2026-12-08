/**
 * `fast-test-prune report`: summarizes `.fast-test-prune/stats.jsonl` — run
 * counts, estimated wall-clock saved, Shadow Recall (mean/P50), and the top
 * missed files. Read-only, tolerant of missing/empty/malformed ledgers.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type computeReport, parseStats, runReport } from '../src/commands/report.js';
import type { StatsRecord } from '../src/core/state.js';

function budgetRecord(overrides: Partial<StatsRecord> = {}): StatsRecord {
  return {
    timestamp: '2026-01-01T00:00:00.000Z',
    mode: 'budget',
    budgetMs: 15_000,
    selectionDurationMs: 10,
    global: false,
    globalReasons: [],
    changedCount: 1,
    selectedCount: 2,
    prunedCount: 3,
    estimatedWallMs: 2_000,
    ...overrides,
  };
}

function shadowRecord(overrides: Partial<StatsRecord> = {}): StatsRecord {
  return {
    ...budgetRecord({ mode: 'shadow' }),
    totalFailed: 2,
    caught: ['test/a.test.ts'],
    missedPruned: [],
    missedUnrecalled: [],
    shadowRecall: 0.5,
    ...overrides,
  };
}

describe('parseStats', () => {
  it('skips blank lines and counts malformed ones', () => {
    const good = JSON.stringify(budgetRecord());
    const { records, malformed } = parseStats(`${good}\n\nnot json\n{"mode":"mystery"}\n${good}\n`);
    expect(records).toHaveLength(2);
    expect(malformed).toBe(2);
  });
});

describe('runReport', () => {
  let repo: string;

  const run = (argv: string[] = []) => {
    const lines: string[] = [];
    const code = runReport(argv, repo, (line) => lines.push(line));
    return { code, lines, output: lines.join('\n') };
  };

  const writeStats = (records: readonly StatsRecord[], extraLines: string[] = []): void => {
    mkdirSync(join(repo, '.fast-test-prune'), { recursive: true });
    const lines = [...records.map((r) => JSON.stringify(r)), ...extraLines];
    writeFileSync(join(repo, '.fast-test-prune', 'stats.jsonl'), `${lines.join('\n')}\n`);
  };

  const writeDurations = (durations: Record<string, number>): void => {
    mkdirSync(join(repo, '.fast-test-prune'), { recursive: true });
    writeFileSync(
      join(repo, '.fast-test-prune', 'durations.json'),
      JSON.stringify({ version: 1, updatedAt: '', durations }),
    );
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-report-'));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('reports friendly guidance when stats.jsonl is missing', () => {
    const { code, output } = run();
    expect(code).toBe(0);
    expect(output).toContain('no stats found');
    expect(output).toContain('.fast-test-prune');
  });

  it('reports friendly guidance when stats.jsonl is empty', () => {
    writeStats([]);
    const { code, output } = run();
    expect(code).toBe(0);
    expect(output).toContain('no stats found');
  });

  it('summarizes runs, savings, recall, and top missed files', () => {
    writeStats([
      budgetRecord({ estimatedWallMs: 2_000 }),
      budgetRecord({ estimatedWallMs: 3_000 }),
      budgetRecord({ global: true, globalReasons: ['git diff unavailable'] }),
      shadowRecord({ shadowRecall: 1, missedPruned: ['test/slow.test.ts'] }),
      shadowRecord({
        shadowRecall: 0.5,
        missedPruned: ['test/slow.test.ts'],
        missedUnrecalled: ['test/orphan.test.ts'],
      }),
    ]);
    // Full-suite baseline: 2_000 + 8_000 = 10_000ms.
    writeDurations({ 'test/a.test.ts': 2_000, 'test/b.test.ts': 8_000 });

    const { code, output } = run();
    expect(code).toBe(0);
    expect(output).toContain('[fast-test-prune:report] state=.fast-test-prune');
    expect(output).toContain('runs: 5 total (3 budget, 2 shadow, 1 global-fallback)');
    // Saved: (10s - 2s) + (10s - 3s) + 0 (global run) = 15s.
    expect(output).toContain('estimated wall-clock saved: 15s');
    // Recall: mean (1 + 0.5)/2 = 75%, p50 of [0.5, 1] = 50%.
    expect(output).toContain('shadow recall: mean 75.0% p50 50.0% (n=2)');
    expect(output).toContain('test/slow.test.ts (2× pruned by budget)');
    expect(output).toContain('test/orphan.test.ts (1× not recalled)');
    expect(output).toContain('prune-watch');
    expect(output).toContain('guaranteedScore');
  });

  it('reports unknown savings when no durations baseline exists', () => {
    writeStats([budgetRecord()]);
    const { code, output } = run();
    expect(code).toBe(0);
    expect(output).toContain('estimated wall-clock saved: unknown');
  });

  it('tolerates malformed lines and says so', () => {
    writeStats([budgetRecord()], ['garbage', '{"mode":"nope"}']);
    const { code, output } = run();
    expect(code).toBe(0);
    expect(output).toContain('runs: 1 total');
    expect(output).toContain('skipped 2 malformed stats line(s)');
  });

  it('--json prints a machine-readable summary', () => {
    writeStats([
      budgetRecord({ estimatedWallMs: 1_000 }),
      shadowRecord({ shadowRecall: 1, missedUnrecalled: ['test/orphan.test.ts'] }),
    ]);
    writeDurations({ 'test/a.test.ts': 5_000 });
    const { code, output } = run(['--json']);
    expect(code).toBe(0);
    const summary = JSON.parse(output) as ReturnType<typeof computeReport> extends null
      ? never
      : NonNullable<ReturnType<typeof computeReport>>;
    expect(summary.totalRuns).toBe(2);
    expect(summary.budgetRuns).toBe(1);
    expect(summary.shadowRuns).toBe(1);
    expect(summary.estimatedSavedMs).toBe(4_000);
    expect(summary.shadowRecall).toEqual({ count: 1, mean: 1, p50: 1 });
    expect(summary.topMissed).toEqual([
      { file: 'test/orphan.test.ts', count: 1, prunedCount: 0, unrecalledCount: 1 },
    ]);
  });

  it('--state-dir reads a custom directory', () => {
    mkdirSync(join(repo, 'custom-state'), { recursive: true });
    writeFileSync(join(repo, 'custom-state', 'stats.jsonl'), `${JSON.stringify(budgetRecord())}\n`);
    const { code, output } = run(['--state-dir', 'custom-state']);
    expect(code).toBe(0);
    expect(output).toContain('state=custom-state');
    expect(output).toContain('runs: 1 total');
  });

  it('--top limits the missed-file list', () => {
    writeStats([
      shadowRecord({
        missedUnrecalled: ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'],
      }),
    ]);
    const { output } = run(['--top', '2']);
    expect(output).toContain('test/a.test.ts');
    expect(output).toContain('test/b.test.ts');
    expect(output).not.toContain('test/c.test.ts');
  });

  it('never writes to the state directory (read-only)', () => {
    writeStats([budgetRecord()]);
    writeDurations({ 'test/a.test.ts': 1_000 });
    const statsBefore = readFileSync(join(repo, '.fast-test-prune', 'stats.jsonl'), 'utf8');
    run();
    run(['--json']);
    expect(readFileSync(join(repo, '.fast-test-prune', 'stats.jsonl'), 'utf8')).toBe(statsBefore);
    expect(existsSync(join(repo, '.fast-test-prune', 'report.json'))).toBe(false);
  });

  it('--help prints usage and exits 0', () => {
    const { code, output } = run(['--help']);
    expect(code).toBe(0);
    expect(output).toContain('Usage: fast-test-prune report');
  });

  it('unknown flags and bad values are usage errors (exit 2)', () => {
    expect(run(['--nope']).code).toBe(2);
    expect(run(['--top', 'x']).code).toBe(2);
    expect(run(['--state-dir']).code).toBe(2);
    expect(run(['--nope']).output).toContain('unknown argument');
  });
});
