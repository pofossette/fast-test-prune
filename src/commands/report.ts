/**
 * `fast-test-prune report`: the local observability ledger.
 *
 * Reads `.fast-test-prune/stats.jsonl` (one decision record per run, written
 * by the BudgetReporter) and summarizes:
 * - total runs (budget vs shadow vs global-fallback),
 * - estimated wall-clock time saved by pruning,
 * - Shadow Recall statistics (mean / P50),
 * - the most frequently missed test files, with concrete remediation hints.
 *
 * Read-only: never writes to the state directory. A missing or empty stats
 * file is a friendly message, not an error.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadDurations, type StatsRecord } from '../core/state.js';

export class ReportUsageError extends Error {}

export interface ReportOptions {
  stateDir: string;
  json: boolean;
  top: number;
}

const DEFAULT_STATE_DIR = '.fast-test-prune';
const DEFAULT_TOP = 5;

const USAGE = `Usage: fast-test-prune report [--state-dir <dir>] [--json] [--top <n>]

Summarizes the local decision ledger (.fast-test-prune/stats.jsonl): run
counts, estimated wall-clock time saved, Shadow Recall (mean/P50), and the
top missed test files with remediation hints. Read-only.

Options:
  --state-dir <dir>  State directory to read (default ${DEFAULT_STATE_DIR})
  --json             Print the summary as JSON
  --top <n>          Show the top-N missed test files (default ${DEFAULT_TOP})
  -h, --help         Show this help
`;

export interface MissedFileStat {
  file: string;
  count: number;
  prunedCount: number;
  unrecalledCount: number;
}

export interface ReportSummary {
  stateDir: string;
  totalRuns: number;
  budgetRuns: number;
  shadowRuns: number;
  globalRuns: number;
  malformedLines: number;
  /** Sum of estimatedWallMs across budget runs (what the selected set cost). */
  estimatedWallMsTotal: number;
  /**
   * Estimated wall-clock ms saved by pruning, or null when the durations
   * store is unavailable (no full-suite baseline to compare against).
   */
  estimatedSavedMs: number | null;
  shadowRecall: {
    count: number;
    mean: number | null;
    p50: number | null;
  };
  topMissed: MissedFileStat[];
}

function isStatsRecord(value: unknown): value is StatsRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<StatsRecord>;
  return (
    (record.mode === 'budget' || record.mode === 'shadow') &&
    typeof record.estimatedWallMs === 'number' &&
    typeof record.global === 'boolean'
  );
}

function percentile50(sorted: readonly number[]): number {
  return sorted[Math.max(Math.ceil(sorted.length * 0.5) - 1, 0)]!;
}

/** Parse `stats.jsonl` content; malformed lines are counted, never fatal. */
export function parseStats(content: string): { records: StatsRecord[]; malformed: number } {
  const records: StatsRecord[] = [];
  let malformed = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isStatsRecord(parsed)) records.push(parsed);
      else malformed++;
    } catch {
      malformed++;
    }
  }
  return { records, malformed };
}

/**
 * Compute the summary for a state directory. Returns null when the stats
 * file is missing or holds no records.
 */
export function computeReport(root: string, stateDir: string, top: number): ReportSummary | null {
  const statsPath = join(root, stateDir, 'stats.jsonl');
  if (!existsSync(statsPath)) return null;
  const { records, malformed } = parseStats(readFileSync(statsPath, 'utf8'));
  if (records.length === 0) return null;

  const budgetRecords = records.filter((r) => r.mode === 'budget');
  const shadowRecords = records.filter((r) => r.mode === 'shadow');
  const recalls = shadowRecords
    .map((r) => r.shadowRecall)
    .filter((r): r is number => typeof r === 'number' && Number.isFinite(r))
    .sort((a, b) => a - b);

  // Full-suite baseline: the sum of every observed per-file duration. Each
  // non-global budget run saved roughly (baseline - selected wall estimate).
  const durations = loadDurations(join(root, stateDir, 'durations.json'));
  const knownDurations = Object.values(durations.durations);
  const fullSuiteMs =
    knownDurations.length === 0 ? null : knownDurations.reduce((sum, ms) => sum + ms, 0);
  let estimatedSavedMs: number | null = null;
  if (fullSuiteMs !== null) {
    estimatedSavedMs = 0;
    for (const record of budgetRecords) {
      if (record.global) continue;
      estimatedSavedMs += Math.max(0, fullSuiteMs - record.estimatedWallMs);
    }
  }

  const missed = new Map<string, MissedFileStat>();
  const tally = (files: readonly string[] | undefined, kind: 'pruned' | 'unrecalled'): void => {
    for (const file of files ?? []) {
      const stat = missed.get(file) ?? { file, count: 0, prunedCount: 0, unrecalledCount: 0 };
      stat.count++;
      if (kind === 'pruned') stat.prunedCount++;
      else stat.unrecalledCount++;
      missed.set(file, stat);
    }
  };
  for (const record of shadowRecords) {
    tally(record.missedPruned, 'pruned');
    tally(record.missedUnrecalled, 'unrecalled');
  }
  const topMissed = [...missed.values()]
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .slice(0, Math.max(top, 0));

  return {
    stateDir,
    totalRuns: records.length,
    budgetRuns: budgetRecords.length,
    shadowRuns: shadowRecords.length,
    globalRuns: records.filter((r) => r.global).length,
    malformedLines: malformed,
    estimatedWallMsTotal: budgetRecords.reduce((sum, r) => sum + r.estimatedWallMs, 0),
    estimatedSavedMs,
    shadowRecall: {
      count: recalls.length,
      mean: recalls.length === 0 ? null : recalls.reduce((sum, r) => sum + r, 0) / recalls.length,
      p50: recalls.length === 0 ? null : percentile50(recalls),
    },
    topMissed,
  };
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`;
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function formatReport(summary: ReportSummary): string[] {
  const lines: string[] = [];
  lines.push(`[fast-test-prune:report] state=${summary.stateDir}`);
  lines.push(
    `runs: ${summary.totalRuns} total ` +
      `(${summary.budgetRuns} budget, ${summary.shadowRuns} shadow, ` +
      `${summary.globalRuns} global-fallback)`,
  );
  if (summary.malformedLines > 0) {
    lines.push(`skipped ${summary.malformedLines} malformed stats line(s)`);
  }
  if (summary.estimatedSavedMs === null) {
    lines.push('estimated wall-clock saved: unknown (no durations.json baseline yet)');
  } else {
    lines.push(
      `estimated wall-clock saved: ${formatDuration(summary.estimatedSavedMs)} ` +
        `(selected runs cost ${formatDuration(summary.estimatedWallMsTotal)} in total)`,
    );
  }
  if (summary.shadowRecall.count === 0) {
    lines.push('shadow recall: no shadow runs recorded yet (run with VITEST_BUDGET_SHADOW=1)');
  } else {
    const { mean, p50, count } = summary.shadowRecall;
    lines.push(
      `shadow recall: mean ${formatPercent(mean ?? 0)} p50 ${formatPercent(p50 ?? 0)} (n=${count})`,
    );
  }
  if (summary.topMissed.length === 0) {
    lines.push('missed test files: none recorded');
  } else {
    lines.push('top missed test files:');
    summary.topMissed.forEach((stat, index) => {
      const parts: string[] = [];
      if (stat.prunedCount > 0) parts.push(`${stat.prunedCount}× pruned by budget`);
      if (stat.unrecalledCount > 0) parts.push(`${stat.unrecalledCount}× not recalled`);
      lines.push(`  ${index + 1}. ${stat.file} (${parts.join(', ')})`);
      if (stat.unrecalledCount > 0) {
        lines.push(
          `     not recalled → add a \`rules\` association in fastTestPrune() or ` +
            `\`// @prune-watch <glob>\` at the top of the test file`,
        );
      }
      if (stat.prunedCount > 0) {
        lines.push(
          `     pruned by budget → raise VITEST_BUDGET or protect it via ` +
            `\`guaranteedScore\` / \`minTests\``,
        );
      }
    });
  }
  return lines;
}

/**
 * Run `fast-test-prune report` against `cwd`. Returns the process exit code
 * (0 = report printed or no data yet, 2 = usage error).
 */
export function runReport(
  argv: readonly string[],
  cwd: string,
  log: (line: string) => void,
): number {
  let options: ReportOptions | null;
  try {
    options = parseReportArgs(argv);
  } catch (error) {
    if (error instanceof ReportUsageError) {
      log(`error: ${error.message}`);
      log(USAGE);
      return 2;
    }
    throw error;
  }
  if (options === null) {
    log(USAGE);
    return 0;
  }

  const summary = computeReport(cwd, options.stateDir, options.top);
  if (summary === null) {
    const message =
      `no stats found in ${join(options.stateDir, 'stats.jsonl')} — ` +
      `run the suite with the fastTestPrune() plugin first`;
    log(options.json ? JSON.stringify({ stateDir: options.stateDir, totalRuns: 0 }) : message);
    return 0;
  }
  if (options.json) {
    log(JSON.stringify(summary, null, 2));
  } else {
    for (const line of formatReport(summary)) log(line);
  }
  return 0;
}

/** Parse `report` flags. Returns null for `--help`. */
export function parseReportArgs(argv: readonly string[]): ReportOptions | null {
  const options: ReportOptions = { stateDir: DEFAULT_STATE_DIR, json: false, top: DEFAULT_TOP };
  let help = false;
  const readValue = (flag: string, inline: string | undefined, next: () => string | undefined) => {
    if (inline !== undefined) return inline;
    const value = next();
    if (value === undefined) throw new ReportUsageError(`missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const next = () => argv[++i];
    switch (flag) {
      case '--state-dir':
        options.stateDir = readValue(flag, inline, next);
        break;
      case '--json':
        options.json = true;
        break;
      case '--top': {
        const value = Number(readValue(flag, inline, next));
        if (!Number.isInteger(value) || value < 0) {
          throw new ReportUsageError(`invalid number for --top: must be a non-negative integer`);
        }
        options.top = value;
        break;
      }
      case '-h':
      case '--help':
        help = true;
        break;
      case '--':
        break;
      default:
        throw new ReportUsageError(`unknown argument: ${arg}`);
    }
  }
  return help ? null : options;
}
