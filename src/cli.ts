#!/usr/bin/env node
/**
 * `vitest-budget` CLI: runs the pure core planner against the current
 * working directory and prints the explain trace — without going through
 * Vitest's CLI parser (which rejects unknown flags like `--explain`).
 *
 *   vitest-budget --explain [--budget 15s] [--base <ref>] [--head <ref>] [--staged]
 *
 * Read-only: the CLI never writes to the state directory. Exit codes:
 * 0 = plan computed (including fail-open fallbacks), 2 = usage error.
 */

import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createResolver, findTsconfigPaths, type ProjectContext } from './adapter/resolver.js';
import { effectiveBudgetMs } from './adapter/session.js';
import {
  getChangedFilesWithPatch,
  isTestFile,
  snapshotTrackedFiles,
  touchedSymbolsOf,
} from './core/diff.js';
import { formatExplainTrace } from './core/explain.js';
import { cachedExportsOf, loadGraphCache, updateGraphCache } from './core/graph.js';
import { planWithinBudget, selectImpactedTests } from './core/selection.js';
import { durationForMs, loadDurations } from './core/state.js';
import { parseBudgetMs } from './core/types.js';

const DEFAULT_BUDGET = '15s';
const DEFAULT_STATE_DIR = '.vitest-budget';

export interface CliOptions {
  explain: boolean;
  budget: string | undefined;
  base: string | undefined;
  head: string | undefined;
  staged: boolean;
  help: boolean;
}

export class CliUsageError extends Error {}

const USAGE = `Usage: vitest-budget --explain [options]

Runs the budget test-selection planner against the current working directory
and prints the explain trace. Read-only: writes nothing.

Options:
  --explain          Print the full recall/scoring/budget trace
  --budget <budget>  Wall-clock budget: '15s', '15000ms' (env VITEST_BUDGET; default ${DEFAULT_BUDGET})
  --base <ref>       Diff base ref (env VITEST_BUDGET_BASE; default: worktree diff vs HEAD)
  --head <ref>       Diff head ref (env VITEST_BUDGET_HEAD; default 'HEAD')
  --staged           Diff the staged index instead
  -h, --help         Show this help
`;

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    explain: false,
    budget: undefined,
    base: undefined,
    head: undefined,
    staged: false,
    help: false,
  };
  const readValue = (
    flag: string,
    inline: string | undefined,
    next: () => string | undefined,
  ): string => {
    if (inline !== undefined) return inline;
    const value = next();
    if (value === undefined) throw new CliUsageError(`missing value for ${flag}`);
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const next = () => argv[++i];
    switch (flag) {
      case '--explain':
        options.explain = true;
        break;
      case '--budget':
        options.budget = readValue(flag, inline, next);
        break;
      case '--base':
        options.base = readValue(flag, inline, next);
        break;
      case '--head':
        options.head = readValue(flag, inline, next);
        break;
      case '--staged':
        options.staged = true;
        break;
      case '--':
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      default:
        throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function fileBytes(repoRoot: string, file: string): number {
  try {
    return statSync(join(repoRoot, file)).size;
  } catch {
    return 0;
  }
}

/**
 * Run the CLI. Returns the process exit code; output goes to `log`.
 */
export function runCli(argv: readonly string[], cwd: string, log: (line: string) => void): number {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof CliUsageError) {
      log(`error: ${error.message}`);
      log(USAGE);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    log(USAGE);
    return 0;
  }

  const budgetRaw = options.budget ?? process.env.VITEST_BUDGET ?? DEFAULT_BUDGET;
  const budgetMs = parseBudgetMs(budgetRaw);
  if (budgetMs === null) {
    log(`error: unparseable budget: ${budgetRaw}`);
    return 2;
  }
  // Env wins over flags, matching BudgetSession's precedence.
  const diffOptions = {
    staged: options.staged,
    base: process.env.VITEST_BUDGET_BASE ?? options.base,
    head: process.env.VITEST_BUDGET_HEAD ?? options.head,
  };

  const repoRoot = cwd;
  const stateDirAbs = join(repoRoot, DEFAULT_STATE_DIR);
  const graphCache = loadGraphCache(join(stateDirAbs, 'graph.json'));
  const trackedSnapshot = snapshotTrackedFiles(repoRoot, graphCache.meta?.tracked);
  if (trackedSnapshot !== null) {
    graphCache.meta = { ...graphCache.meta, tracked: trackedSnapshot };
  }
  const tracked = trackedSnapshot === null ? null : trackedSnapshot.files;
  const diff = getChangedFilesWithPatch(repoRoot, diffOptions);

  if (tracked === null || diff === null) {
    for (const line of formatExplainTrace({
      mode: 'budget',
      selection: {
        global: true,
        globalReasons: ['git diff unavailable'],
        tests: [],
        changedFiles: [],
        unmatchedFiles: [],
        hints: [],
      },
      plan: null,
      budgetMs,
    })) {
      log(line);
    }
    return 0;
  }

  const durationStore = loadDurations(join(stateDirAbs, 'durations.json'));

  const universe = new Set([...tracked.allFiles, ...diff.deleted]);
  const contexts: ProjectContext[] = [
    {
      name: '(root)',
      root: repoRoot,
      rootPrefix: '',
      aliases: [],
      tsconfigPaths: findTsconfigPaths(repoRoot, repoRoot),
    },
  ];
  const resolver = createResolver(repoRoot, contexts, universe);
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

  const selection = selectImpactedTests({
    changedFiles: diff.changed,
    allTestFiles: tracked.testFiles,
    graph,
    touchedSymbols,
    extraGraphCandidates: diff.deleted.filter((f) => !isTestFile(f)),
  });
  selection.changedFiles = [...diff.changed, ...diff.deleted];

  const plan = selection.global
    ? null
    : planWithinBudget(
        selection,
        (file) => durationForMs(durationStore, file, fileBytes(repoRoot, file)),
        effectiveBudgetMs(budgetMs, {}),
      );

  if (!options.explain) {
    log(
      `[vitest-budget] selected=${plan?.run.length ?? selection.tests.length} ` +
        `pruned=${plan?.pruned.length ?? 0} changed=${selection.changedFiles.length} ` +
        `(pass --explain for the full trace)`,
    );
    return 0;
  }
  for (const line of formatExplainTrace({ mode: 'budget', selection, plan, budgetMs })) {
    log(line);
  }
  return 0;
}

const invokedAsScript = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
})();

if (invokedAsScript) {
  try {
    process.exitCode = runCli(process.argv.slice(2), process.cwd(), (line) => console.log(line));
  } catch (error) {
    console.error(`vitest-budget: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
