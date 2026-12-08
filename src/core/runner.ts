/**
 * Cross-runner bridge: format the selected test list for external runners
 * (Jest, `node --test`, Playwright, ...) and execute an external command
 * with the pruned file list appended.
 *
 * Pure `node:*` helpers — no vitest/vite imports, same as the rest of
 * `src/core/`. Fail-open semantics mirror the selector: when the plan is
 * `global` the external runner is invoked bare (full suite), and a plan
 * with zero selected tests skips execution entirely instead of running a
 * command with no file arguments (many runners interpret that as "run
 * everything", which would silently widen the selection).
 */

import { spawnSync } from 'node:child_process';
import { constants as osConstants } from 'node:os';

export type ListFormat = 'lines' | 'space' | 'json';

export const LIST_FORMATS: readonly ListFormat[] = ['lines', 'space', 'json'];

/**
 * The test-list view of a selection plan: the risk-density ordered
 * selection, plus the full test-file universe for the global fallback.
 */
export interface RunnerPlan {
  /** True when a build-critical change demands the full suite. */
  global: boolean;
  /** Why the full suite runs (build-critical files, unavailable diff, ...). */
  globalReasons: string[];
  /** Selected test files in risk-density order (empty when global). */
  selected: string[];
  /** Full known test-file universe, listed when `global` is true. */
  all: string[];
}

/**
 * Render the plan's file list. `global` plans never produce a silently
 * empty list: `lines`/`space` fall back to the full test-file universe and
 * `json` carries the explicit `global` flag and reasons.
 */
export function formatTestList(plan: RunnerPlan, format: ListFormat): string {
  const files = plan.global ? [...plan.all].sort() : plan.selected;
  switch (format) {
    case 'space':
      return files.join(' ');
    case 'json':
      return JSON.stringify(
        {
          version: 1,
          global: plan.global,
          globalReasons: plan.globalReasons,
          files,
        },
        null,
        2,
      );
    default:
      return files.join('\n');
  }
}

export interface ExecRequest {
  /** Raw command line, e.g. `npx playwright test --reporter=line`. */
  command: string;
  /** Selected test files in risk-density order. */
  selected: readonly string[];
  /** True → run the bare command (full suite), appending no file args. */
  global: boolean;
}

export interface ExecPlan {
  /** Executable followed by its arguments. */
  argv: string[];
  /** True when there is nothing to run (zero selected, not global). */
  skip: boolean;
}

export class CommandLineError extends Error {}

/**
 * Split a command line into argv: whitespace-separated tokens with
 * single/double quotes and backslash escapes. No shell expansion — the
 * command is spawned without a shell.
 */
export function splitCommandLine(command: string): string[] {
  const argv: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let started = false;
  for (const ch of command) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started || current.length > 0) argv.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (escaped) current += '\\';
  if (quote !== null) throw new CommandLineError(`unterminated ${quote} quote in: ${command}`);
  if (started || current.length > 0) argv.push(current);
  if (argv.length === 0) throw new CommandLineError('empty command');
  return argv;
}

/**
 * Build the argv for an external runner invocation:
 * - `global`: the bare command (full-suite fallback);
 * - zero selected (non-global): skip execution, the caller exits 0;
 * - otherwise: command + selected files in risk-density order.
 */
export function buildExecArgs(request: ExecRequest): ExecPlan {
  const base = splitCommandLine(request.command);
  if (request.global) return { argv: base, skip: false };
  if (request.selected.length === 0) return { argv: base, skip: true };
  return { argv: [...base, ...request.selected], skip: false };
}

export interface ExecResult {
  /** Exit code to forward (0 when skipped). */
  code: number;
  /** True when the command was not run (zero selected, not global). */
  skipped: boolean;
  /** Spawn failure message (e.g. command not found); `code` is 127 then. */
  error?: string;
}

/**
 * Run the external runner synchronously, inheriting stdio, and forward the
 * child exit code. A signal-terminated child maps to the shell convention
 * 128 + signal number; a spawn failure maps to 127.
 */
export function runExternalRunner(
  request: ExecRequest,
  options: { cwd?: string | undefined } = {},
): ExecResult {
  const plan = buildExecArgs(request);
  if (plan.skip) return { code: 0, skipped: true };
  const [file, ...args] = plan.argv;
  const result = spawnSync(file!, args, {
    cwd: options.cwd,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error !== undefined) {
    return { code: 127, skipped: false, error: `failed to run ${file}: ${result.error.message}` };
  }
  if (result.status !== null) return { code: result.status, skipped: false };
  const signals: Record<string, number> = osConstants.signals;
  const signalNumber = result.signal !== null ? (signals[result.signal] ?? 0) : 0;
  return { code: 128 + signalNumber, skipped: false };
}
