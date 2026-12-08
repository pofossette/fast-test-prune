#!/usr/bin/env node
/**
 * `fast-test-prune` CLI: runs the pure core planner against the current
 * working directory and prints the explain trace — without going through
 * Vitest's CLI parser (which rejects unknown flags like `--explain`).
 *
 *   fast-test-prune --explain [--budget 15s] [--base <ref>] [--head <ref>] [--staged]
 *   fast-test-prune --json    (or FAST_TEST_PRUNE_JSON=1) — machine-readable plan
 *   fast-test-prune init [--dry-run]
 *   fast-test-prune report [--state-dir <dir>] [--json]
 *
 * The planner mode is read-only: the CLI never writes to the state directory
 * (`init` is the only mode that modifies the repository). Exit codes:
 * 0 = plan computed (including fail-open fallbacks), 2 = usage error.
 */

import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createResolver, findTsconfigPaths, type ProjectContext } from './adapter/resolver.js';
import { DEFAULT_STARTUP_MS, effectiveBudgetMs, resolveWorkers } from './adapter/session.js';
import { runInit } from './commands/init.js';
import { runReport } from './commands/report.js';
import { computeCoChangeCached } from './core/cochange.js';
import {
  getChangedFilesWithPatch,
  isTestFile,
  snapshotTrackedFiles,
  touchedSymbolsOf,
} from './core/diff.js';
import { formatExplainTrace } from './core/explain.js';
import {
  cachedExportsOf,
  loadGraphCache,
  updateGraphCache,
  watchGlobsFromCache,
} from './core/graph.js';
import { renderJsonPlan } from './core/json-output.js';
import {
  CommandLineError,
  formatTestList,
  LIST_FORMATS,
  type ListFormat,
  type RunnerPlan,
  runExternalRunner,
} from './core/runner.js';
import { planWithinBudget, selectImpactedTests } from './core/selection.js';
import { durationForMs, loadDurations, loadPinnedTests } from './core/state.js';
import type {
  BudgetPlan,
  PruningConstraints,
  RankingOptions,
  RecallChannels,
  RecallWeights,
  ScoreFusion,
  Selection,
} from './core/types.js';
import { parseBudgetMs } from './core/types.js';

const DEFAULT_BUDGET = '15s';
const DEFAULT_STATE_DIR = '.fast-test-prune';

export interface CliOptions {
  explain: boolean;
  json: boolean;
  list: boolean;
  format: ListFormat | undefined;
  execCmd: string | undefined;
  budget: string | undefined;
  base: string | undefined;
  head: string | undefined;
  staged: boolean;
  help: boolean;
  channels: RecallChannels;
  weights: RecallWeights;
  fusion: ScoreFusion;
  ranking: RankingOptions;
  pruning: PruningConstraints;
}

export class CliUsageError extends Error {}

const USAGE = `Usage: fast-test-prune [--explain] [options]
       fast-test-prune init [--dry-run]
       fast-test-prune report [--state-dir <dir>] [--json]

Runs the budget test-selection planner against the current working directory
and prints the explain trace. Read-only: writes nothing.

Subcommands:
  init      Detect the repo setup and wire fast-test-prune into .gitignore and
            a pre-push hook (idempotent; --dry-run previews without writing)
  report    Summarize .fast-test-prune/stats.jsonl: run counts, estimated
            wall-clock saved, Shadow Recall, and top missed files

Options:
  --explain          Print the full recall/scoring/budget trace
  --json             Print the machine-readable JSON plan instead of text
                     (env FAST_TEST_PRUNE_JSON=1; supersedes --explain)
  --list             Print only the selected test files (risk-density order);
                     a global fallback lists every known test file
  --format <fmt>     List format for --list: lines (default), space, json
  --exec <cmd>       Run <cmd> with the selected files appended and forward
                     its exit code; a global fallback runs the bare <cmd>,
                     and zero selected tests skip the run (exit 0)
  --budget <budget>  Wall-clock budget: '15s', '15000ms' (env VITEST_BUDGET; default ${DEFAULT_BUDGET})
  --base <ref>       Diff base ref (env VITEST_BUDGET_BASE; default: worktree diff vs HEAD)
  --head <ref>       Diff head ref (env VITEST_BUDGET_HEAD; default 'HEAD')
  --staged           Diff the staged index instead
  --disable-channel <name>   Disable a recall channel: changedTest, nameMapping,
                             dependency, configRules, runtimeOnly, pathLiteral,
                             coChange (repeatable)
  --weight <name=value>      Override a score weight: changedTest, nameMappingSameDir,
                             nameMappingSamePkg, nameMappingCrossPkg, dependencyBase,
                             dependencyHopDecay, configRule, runtimeOnly, pathLiteral,
                             coChange (repeatable)
  --fusion <mode>    Score fusion: noisy-or (default), sublinear, sum, max
  --fusion-factor <n>        Second-channel factor for sublinear fusion (default 0.25)
  --ranking <strategy>       Budget-claim order: density (default), score, duration
  --min-tests <n>    Keep at least the top-N ranked tests even over budget
  --max-tests <n>    Hard cap on selected test files (mandatory tests exempt)
  --min-score <n>    Drop non-mandatory tests scoring below n
  --guaranteed-score <n>     Tests scoring >= n are unprunable
  --per-project-min <n>      Reserve at least n tests per affected project
  -h, --help         Show this help
`;

const CHANNEL_NAMES = [
  'changedTest',
  'nameMapping',
  'dependency',
  'configRules',
  'runtimeOnly',
  'pathLiteral',
  'coChange',
] as const;
const WEIGHT_NAMES = [
  'changedTest',
  'nameMappingSameDir',
  'nameMappingSamePkg',
  'nameMappingCrossPkg',
  'dependencyBase',
  'dependencyHopDecay',
  'configRule',
  'runtimeOnly',
  'pathLiteral',
  'coChange',
] as const;
const FUSION_MODES = ['noisy-or', 'sublinear', 'sum', 'max'] as const;
const RANKING_STRATEGIES = ['density', 'score', 'duration'] as const;

function parseNumber(flag: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new CliUsageError(`invalid number for ${flag}: ${raw}`);
  return value;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    explain: false,
    json: false,
    list: false,
    format: undefined,
    execCmd: undefined,
    budget: undefined,
    base: undefined,
    head: undefined,
    staged: false,
    help: false,
    channels: {},
    weights: {},
    fusion: {},
    ranking: {},
    pruning: {},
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
      case '--json':
        options.json = true;
        break;
      case '--list':
        options.list = true;
        break;
      case '--format': {
        const format = readValue(flag, inline, next);
        const match = LIST_FORMATS.find((f) => f === format);
        if (!match) {
          throw new CliUsageError(
            `unknown list format: ${format} (one of ${LIST_FORMATS.join(', ')})`,
          );
        }
        options.format = match;
        break;
      }
      case '--exec':
        options.execCmd = readValue(flag, inline, next);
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
      case '--disable-channel': {
        const name = readValue(flag, inline, next);
        if (!(CHANNEL_NAMES as readonly string[]).includes(name)) {
          throw new CliUsageError(`unknown channel: ${name} (one of ${CHANNEL_NAMES.join(', ')})`);
        }
        options.channels[name as (typeof CHANNEL_NAMES)[number]] = false;
        break;
      }
      case '--weight': {
        const pair = readValue(flag, inline, next);
        const sep = pair.indexOf('=');
        const name = sep === -1 ? pair : pair.slice(0, sep);
        if (!(WEIGHT_NAMES as readonly string[]).includes(name)) {
          throw new CliUsageError(`unknown weight: ${name} (one of ${WEIGHT_NAMES.join(', ')})`);
        }
        options.weights[name as (typeof WEIGHT_NAMES)[number]] = parseNumber(
          flag,
          pair.slice(sep + 1),
        );
        break;
      }
      case '--fusion': {
        const mode = readValue(flag, inline, next);
        if (!(FUSION_MODES as readonly string[]).includes(mode)) {
          throw new CliUsageError(
            `unknown fusion mode: ${mode} (one of ${FUSION_MODES.join(', ')})`,
          );
        }
        options.fusion.mode = mode as (typeof FUSION_MODES)[number];
        break;
      }
      case '--fusion-factor':
        options.fusion.secondChannelFactor = parseNumber(flag, readValue(flag, inline, next));
        break;
      case '--ranking': {
        const strategy = readValue(flag, inline, next);
        if (!(RANKING_STRATEGIES as readonly string[]).includes(strategy)) {
          throw new CliUsageError(
            `unknown ranking strategy: ${strategy} (one of ${RANKING_STRATEGIES.join(', ')})`,
          );
        }
        options.ranking.strategy = strategy as (typeof RANKING_STRATEGIES)[number];
        break;
      }
      case '--min-tests':
        options.pruning.minTests = parseNumber(flag, readValue(flag, inline, next));
        break;
      case '--max-tests':
        options.pruning.maxTests = parseNumber(flag, readValue(flag, inline, next));
        break;
      case '--min-score':
        options.pruning.minScore = parseNumber(flag, readValue(flag, inline, next));
        break;
      case '--guaranteed-score':
        options.pruning.guaranteedScore = parseNumber(flag, readValue(flag, inline, next));
        break;
      case '--per-project-min':
        options.pruning.perProjectMin = parseNumber(flag, readValue(flag, inline, next));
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

function truthy(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/**
 * Run the CLI. Returns the process exit code; output goes to `log`.
 */
export function runCli(argv: readonly string[], cwd: string, log: (line: string) => void): number {
  const [command, ...rest] = argv;
  if (command === 'init') return runInit(rest, cwd, log);
  if (command === 'report') return runReport(rest, cwd, log);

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

  // Machine-readable output supersedes --explain and the summary line.
  const jsonEnabled = options.json || truthy(process.env.FAST_TEST_PRUNE_JSON);
  const startedAt = performance.now();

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

  let selection: Selection;
  let plan: BudgetPlan | null;
  if (tracked === null || diff === null) {
    // Fail open: no git data means the full suite (an empty test universe,
    // since without git we cannot even enumerate it).
    selection = {
      global: true,
      globalReasons: ['git diff unavailable'],
      tests: [],
      changedFiles: [],
      unmatchedFiles: [],
      hints: [],
    };
    plan = null;
  } else {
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
    // Co-change edges: the CLI is read-only, so a HEAD-keyed cache hit is used
    // when present but a fresh computation is never persisted (save = false).
    const coChange = computeCoChangeCached(repoRoot, join(stateDirAbs, 'cochange.json'), {}, false);

    selection = selectImpactedTests({
      changedFiles: diff.changed,
      allTestFiles: tracked.testFiles,
      graph,
      touchedSymbols,
      extraGraphCandidates: diff.deleted.filter((f) => !isTestFile(f)),
      coChange: coChange?.edges,
      // Read-only like the rest of the CLI: pins and `@prune-watch` globs are
      // loaded from the state dir, never written.
      pinnedTests: loadPinnedTests(join(stateDirAbs, 'pinned.json')),
      watchGlobs: watchGlobsFromCache(graphCache),
      channels: options.channels,
      weights: options.weights,
      fusion: options.fusion,
    });
    selection.changedFiles = [...diff.changed, ...diff.deleted];

    plan = selection.global
      ? null
      : planWithinBudget(
          selection,
          (file) => durationForMs(durationStore, file, fileBytes(repoRoot, file)),
          effectiveBudgetMs(budgetMs, {}),
          {
            ranking: options.ranking,
            pruning: options.pruning,
            wallCapMs: Math.max(budgetMs - DEFAULT_STARTUP_MS, 1_000),
            parallelism: { startupMs: DEFAULT_STARTUP_MS, workers: resolveWorkers({}) },
          },
        );
  }

  const runnerPlan: RunnerPlan = {
    global: selection.global,
    globalReasons: selection.globalReasons,
    // plan.run is sorted risk-density first; the selection order is the
    // fallback for plans that never materialized (global only).
    selected: plan?.run.map((t) => t.file) ?? selection.tests.map((t) => t.file),
    all: tracked?.testFiles ?? [],
  };

  if (options.format !== undefined && !options.list) {
    log('error: --format requires --list');
    return 2;
  }
  if (options.list) {
    const output = formatTestList(runnerPlan, options.format ?? 'lines');
    if (output !== '') log(output);
    return 0;
  }
  if (options.execCmd !== undefined) {
    let code: number;
    try {
      const result = runExternalRunner(
        { command: options.execCmd, selected: runnerPlan.selected, global: runnerPlan.global },
        { cwd: repoRoot },
      );
      if (result.error !== undefined) log(`error: ${result.error}`);
      if (result.skipped) log('[fast-test-prune] no tests selected; skipping --exec');
      code = result.code;
    } catch (error) {
      if (error instanceof CommandLineError) {
        log(`error: ${error.message}`);
        return 2;
      }
      throw error;
    }
    return code;
  }

  if (jsonEnabled) {
    log(renderJsonPlan({ selection, plan, selectionDurationMs: elapsedMs(startedAt) }));
    return 0;
  }
  if (!options.explain) {
    if (selection.global) {
      log(
        `[fast-test-prune] global fallback: ${selection.globalReasons.join(', ')} ` +
          `(pass --explain for the full trace)`,
      );
      return 0;
    }
    log(
      `[fast-test-prune] selected=${plan?.run.length ?? selection.tests.length} ` +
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

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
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
    console.error(`fast-test-prune: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
