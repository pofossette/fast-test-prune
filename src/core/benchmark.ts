/**
 * Repo-agnostic historical replay & ablation benchmark harness.
 *
 * Replays real git history against the pure planner (`selectImpactedTests` +
 * `planWithinBudget`) to measure multi-channel recall, ranking and pruning
 * quality offline — no Vitest, no guessing:
 *
 *   1. Discovery: candidate commits come from `git log` (optionally
 *      `--grep`-filtered) or an explicit list. Merge commits are skipped
 *      (a merge diff is not a fix unit); commits without a parent (the root
 *      commit) are skipped because there is no base to diff against.
 *   2. Replay: each commit `<sha>` is evaluated against its parent `<sha>~1`.
 *      The repo is cloned once into a temporary directory and the parent is
 *      checked out per commit, so the import graph, co-change edges and
 *      touched symbols all reflect the point-in-time base state — no leakage
 *      of future commits. The clone is hardlinked to the source repo's
 *      objects, so setup is cheap, and the source repo is never mutated.
 *   3. Ground truth = test files changed in `<sha>` (deletions excluded).
 *      With `maskChangedTests` (default) the changed test files are removed
 *      from the selector input, so recall measures *non-self* recall: can
 *      name mapping / dependency / co-change / rules recover the failing
 *      tests without being told they changed?
 *   4. For each variant (channel/fusion/ranking ablation) and budget tier
 *      the plan is reconciled against the ground truth via the same
 *      `reconcileShadow` semantics used by shadow mode: caught = recalled &
 *      run, missedPruned = recalled but budget-pruned, missedUnrecalled =
 *      never recalled.
 *
 * Commits whose diff triggers a global full-suite fallback (build-critical
 * config) are reported separately via `globalFallbackCount` — a global
 * fallback catches everything, so their recall is 1 by construction.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { performance } from 'node:perf_hooks';

import { type CoChangeOptions, computeCoChange } from './cochange.js';
import {
  getChangedFilesWithPatch,
  isTestFile,
  listTrackedFiles,
  touchedSymbolsOf,
} from './diff.js';
import {
  createRelativeResolver,
  emptyGraphCache,
  PARSEABLE_RE,
  type Resolver,
  updateGraphCache,
} from './graph.js';
import { type ProjectInfo, planWithinBudget, selectImpactedTests } from './selection.js';
import { estimateDurationMs, reconcileShadow } from './state.js';
import type { RankingOptions, RecallChannels, RecallWeights, ScoreFusion } from './types.js';

// ── Commit discovery ──────────────────────────────────────────────────

export interface ReplayCommit {
  sha: string;
  subject: string;
}

export interface SkippedCommit {
  sha: string;
  subject: string;
  reason: string;
}

export interface DiscoverCommitsOptions {
  repoRoot: string;
  /** `git log --grep` filter (plain --grep semantics). */
  grep?: string | undefined;
  /** Maximum number of commits (newest first, or largest first when `sortByChurn`). */
  limit?: number | undefined;
  /** Explicit commit list; takes precedence over grep/log discovery. */
  commits?: readonly string[] | undefined;
  /** Keep only commits touching at least N files (mines large refactors). */
  minChangedFiles?: number | undefined;
  /** Sort discovered commits by number of changed files descending. */
  sortByChurn?: boolean | undefined;
}

export interface DiscoverCommitsResult {
  commits: ReplayCommit[];
  skipped: SkippedCommit[];
}

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** True when `sha` is a merge commit (two or more parents). */
function isMergeCommit(repoRoot: string, sha: string): boolean {
  const parents = git(repoRoot, ['log', '-1', '--format=%P', sha])
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  return parents.length > 1;
}

/**
 * Discover replay candidates, newest first. Merge commits are skipped (both
 * in log mode via `--no-merges` and for explicit lists, where they land in
 * `skipped` with a reason).
 */
export function discoverReplayCommits(options: DiscoverCommitsOptions): DiscoverCommitsResult {
  const { repoRoot } = options;
  if (options.commits !== undefined) {
    const commits: ReplayCommit[] = [];
    const skipped: SkippedCommit[] = [];
    for (const raw of options.commits) {
      let sha: string;
      let subject: string;
      try {
        sha = git(repoRoot, ['rev-parse', '--verify', `${raw}^{commit}`]).trim();
        subject = git(repoRoot, ['log', '-1', '--format=%s', sha]).trim();
      } catch {
        skipped.push({ sha: raw, subject: '', reason: 'unknown commit' });
        continue;
      }
      if (isMergeCommit(repoRoot, sha)) {
        skipped.push({ sha, subject, reason: 'merge commit' });
        continue;
      }
      commits.push({ sha, subject });
    }
    return {
      commits: options.limit !== undefined ? commits.slice(0, options.limit) : commits,
      skipped,
    };
  }
  const needChurnScan =
    (options.minChangedFiles !== undefined && options.minChangedFiles > 0) ||
    options.sortByChurn === true;
  if (!needChurnScan) {
    const args = ['log', '--no-merges', '--format=%H%x09%s'];
    if (options.grep !== undefined) args.push(`--grep=${options.grep}`);
    if (options.limit !== undefined) args.push('-n', String(options.limit));
    const commits: ReplayCommit[] = [];
    for (const line of git(repoRoot, args).split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const sep = trimmed.indexOf('\t');
      if (sep === -1) continue;
      commits.push({ sha: trimmed.slice(0, sep), subject: trimmed.slice(sep + 1) });
    }
    return { commits, skipped: [] };
  }

  const scanCap = Math.max((options.limit ?? 15) * 20, 200);
  const args = ['log', '--no-merges', '--shortstat', '--format=%H%x09%s', '-n', String(scanCap)];
  if (options.grep !== undefined) args.push(`--grep=${options.grep}`);
  const candidates: { sha: string; subject: string; filesChanged: number }[] = [];
  let current: { sha: string; subject: string } | undefined;
  for (const rawLine of git(repoRoot, args).split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    const sep = line.indexOf('\t');
    if (sep !== -1) {
      if (current) candidates.push({ ...current, filesChanged: 0 });
      current = { sha: line.slice(0, sep), subject: line.slice(sep + 1) };
      continue;
    }
    const m = /^(\d+)\s+files?\s+changed/.exec(line);
    if (m && current) {
      candidates.push({ ...current, filesChanged: Number.parseInt(m[1]!, 10) });
      current = undefined;
    }
  }
  if (current) candidates.push({ ...current, filesChanged: 0 });

  const minFiles = options.minChangedFiles ?? 1;
  let filtered = candidates.filter((c) => c.filesChanged >= minFiles);
  if (options.sortByChurn) {
    filtered = [...filtered].sort((a, b) => b.filesChanged - a.filesChanged);
  }
  if (options.limit !== undefined) {
    filtered = filtered.slice(0, options.limit);
  }
  return {
    commits: filtered.map(({ sha, subject }) => ({ sha, subject })),
    skipped: [],
  };
}

// ── Variants & results ────────────────────────────────────────────────

/** One ablation variant: any subset of channel/fusion/ranking/weight knobs. */
export interface AblationVariant {
  name: string;
  channels?: RecallChannels | undefined;
  weights?: RecallWeights | undefined;
  fusion?: ScoreFusion | undefined;
  ranking?: RankingOptions | undefined;
}

/** Per-commit evaluation of one variant at one budget tier. */
export interface CommitBudgetEval {
  sha: string;
  subject: string;
  /** Changed test files in this commit (the recall target). */
  groundTruth: string[];
  /** True when the selection fell back to the full suite (global). */
  global: boolean;
  globalReasons: string[];
  /** caught / groundTruth (global fallbacks catch everything → 1). */
  recall: number;
  caught: string[];
  missedPruned: string[];
  missedUnrecalled: string[];
  /** Files selected to run (all test files when global). */
  selectedCount: number;
  prunedCount: number;
  /** Wall time of `selectImpactedTests` for this variant. */
  selectionMs: number;
}

/** All per-commit evals of one variant at one budget tier. */
export interface VariantBudgetRow {
  variant: string;
  budgetMs: number;
  evals: CommitBudgetEval[];
}

export interface VariantAggregate {
  variant: string;
  budgetMs: number;
  commits: number;
  /** Mean of per-commit recall. */
  recallMean: number;
  /** Σ caught / Σ ground truth (large commits weigh more). */
  microRecall: number;
  missedPrunedTotal: number;
  missedUnrecalledTotal: number;
  globalFallbackCount: number;
  selectedCountMean: number;
  selectionMsP50: number;
  selectionMsP90: number;
  selectionMsMax: number;
}

export interface ReplayReport {
  repoRoot: string;
  generatedAt: string;
  maskChangedTests: boolean;
  budgetsMs: number[];
  variants: string[];
  commitsEvaluated: number;
  skippedCommits: SkippedCommit[];
  rows: VariantBudgetRow[];
  aggregates: VariantAggregate[];
}

// ── Replay options ────────────────────────────────────────────────────

export interface ReplayResolverContext {
  /** Temp clone root, checked out at the replayed base commit. */
  repoRoot: string;
  /** The repo root the replay was requested for (for node_modules mapping). */
  originalRepoRoot: string;
  /** Resolution universe (tracked files at base + deleted virtual nodes). */
  universe: Set<string>;
}

/**
 * Factory for the import specifier resolver, called per commit (the universe
 * changes with the base state). Defaults to relative-specifier resolution.
 */
export type ReplayResolverFactory = (context: ReplayResolverContext) => Resolver;

export interface ReplayOptions {
  repoRoot: string;
  grep?: string | undefined;
  limit?: number | undefined;
  commits?: readonly string[] | undefined;
  minChangedFiles?: number | undefined;
  sortByChurn?: boolean | undefined;
  /** Budget tiers in ms. Default [10000, 15000, 20000, 30000]. */
  budgetsMs?: readonly number[] | undefined;
  /**
   * Remove changed test files from the selector input so recall measures
   * non-self recall. Default true.
   */
  maskChangedTests?: boolean | undefined;
  /** Ablation variants; default a single `default` variant. */
  variants?: readonly AblationVariant[] | undefined;
  /** Known projects for path affinity (optional). */
  projects?: readonly ProjectInfo[] | undefined;
  createResolver?: ReplayResolverFactory | undefined;
  /** Compute co-change edges at each base commit. Default true. */
  coChange?: boolean | undefined;
  coChangeOptions?: CoChangeOptions | undefined;
  /**
   * Reuse an existing clone directory instead of cloning into a temp dir
   * (debugging; the directory is NOT cleaned up afterwards).
   */
  workDir?: string | undefined;
}

const DEFAULT_BUDGETS_MS = [10_000, 15_000, 20_000, 30_000] as const;

// ── Clone & checkout helpers ──────────────────────────────────────────

function cloneRepo(repoRoot: string, workDir: string): void {
  try {
    execFileSync('git', ['clone', '--quiet', repoRoot, workDir], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(
      `benchmark: failed to clone ${repoRoot}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function checkout(repoRoot: string, ref: string): void {
  // --force: head-content staging (see below) leaves the worktree dirty
  // between commits; the clone is disposable, so force-resetting is safe.
  git(repoRoot, ['checkout', '--quiet', '--force', ref]);
}

function refExists(repoRoot: string, ref: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Symlink the source repo's node_modules into the clone so bare package
 * specifiers resolve. Optional: without it, resolution simply degrades to
 * relative + tsconfig paths (fail open).
 */
function linkNodeModules(originalRoot: string, workDir: string): void {
  try {
    const source = join(originalRoot, 'node_modules');
    const target = join(workDir, 'node_modules');
    if (!existsSync(source) || existsSync(target)) return;
    symlinkSync(source, target, 'dir');
  } catch {
    // Optional optimization — resolution degrades gracefully without it.
  }
}

/**
 * Overwrite the clone's base-state copies of changed parseable files with
 * their `<sha>` (head) content, so `touchedSymbolsOf` attributes diff hunks
 * against the post-change AST spans — matching production, where the working
 * tree is the head. Directories are created for files added in `<sha>`.
 */
function stageHeadContents(workDir: string, sha: string, changedFiles: readonly string[]): void {
  for (const file of changedFiles) {
    if (!PARSEABLE_RE.test(file)) continue;
    let content: Buffer;
    try {
      content = execFileSync('git', ['show', `${sha}:${file}`], {
        cwd: workDir,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      continue; // unreadable at head (e.g. rename source) — keep base content
    }
    try {
      const target = join(workDir, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    } catch {
      // A file we cannot stage degrades to loose identifier attribution.
    }
  }
}

// ── Aggregation ───────────────────────────────────────────────────────

/** Nearest-rank percentile over a copy of the values. */
function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)]!;
}

function computeAggregates(rows: readonly VariantBudgetRow[]): VariantAggregate[] {
  // Latency is measured once per commit per variant; collect it from the
  // first budget row of each variant (identical across budget tiers).
  const latencyByVariant = new Map<string, number[]>();
  for (const row of rows) {
    if (!latencyByVariant.has(row.variant)) {
      latencyByVariant.set(row.variant, []);
    }
    const latencies = latencyByVariant.get(row.variant)!;
    if (latencies.length === 0) {
      for (const evalEntry of row.evals) latencies.push(evalEntry.selectionMs);
    }
  }

  const aggregates: VariantAggregate[] = [];
  for (const row of rows) {
    const latencies = latencyByVariant.get(row.variant) ?? [];
    let recallSum = 0;
    let caughtTotal = 0;
    let groundTruthTotal = 0;
    let missedPrunedTotal = 0;
    let missedUnrecalledTotal = 0;
    let globalFallbackCount = 0;
    let selectedTotal = 0;
    for (const evalEntry of row.evals) {
      recallSum += evalEntry.recall;
      caughtTotal += evalEntry.caught.length;
      groundTruthTotal += evalEntry.groundTruth.length;
      missedPrunedTotal += evalEntry.missedPruned.length;
      missedUnrecalledTotal += evalEntry.missedUnrecalled.length;
      selectedTotal += evalEntry.selectedCount;
      if (evalEntry.global) globalFallbackCount += 1;
    }
    const commits = row.evals.length;
    aggregates.push({
      variant: row.variant,
      budgetMs: row.budgetMs,
      commits,
      recallMean: commits === 0 ? 0 : recallSum / commits,
      microRecall: groundTruthTotal === 0 ? 0 : caughtTotal / groundTruthTotal,
      missedPrunedTotal,
      missedUnrecalledTotal,
      globalFallbackCount,
      selectedCountMean: commits === 0 ? 0 : selectedTotal / commits,
      selectionMsP50: percentile(latencies, 50),
      selectionMsP90: percentile(latencies, 90),
      selectionMsMax: latencies.length === 0 ? 0 : Math.max(...latencies),
    });
  }
  return aggregates;
}

// ── Main replay entry ─────────────────────────────────────────────────

/**
 * Replay historical commits and evaluate every variant × budget tier against
 * the changed-test ground truth. The source repo is only read; all checkouts
 * happen in a disposable local clone (hardlinked objects).
 */
export function replayHistory(options: ReplayOptions): ReplayReport {
  const repoRoot = resolvePath(options.repoRoot);
  const mask = options.maskChangedTests ?? true;
  const budgets = [...(options.budgetsMs ?? DEFAULT_BUDGETS_MS)].sort((a, b) => a - b);
  const variants =
    options.variants !== undefined && options.variants.length > 0
      ? options.variants
      : [{ name: 'default' }];
  const coChangeEnabled = options.coChange ?? true;

  const discovery = discoverReplayCommits({
    repoRoot,
    grep: options.grep,
    limit: options.limit,
    commits: options.commits,
    minChangedFiles: options.minChangedFiles,
    sortByChurn: options.sortByChurn,
  });
  const skipped: SkippedCommit[] = [...discovery.skipped];

  const ownWorkDir = options.workDir === undefined;
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), 'fast-test-prune-replay-'));
  try {
    if (ownWorkDir) cloneRepo(repoRoot, workDir);
    linkNodeModules(repoRoot, workDir);
    // Incremental graph cache shared across commits: checkout only rewrites
    // files that differ between consecutive bases, so unchanged files keep
    // their mtime-keyed cache entries.
    const graphCache = emptyGraphCache();
    const rowsByKey = new Map<string, VariantBudgetRow>();
    for (const variant of variants) {
      for (const budgetMs of budgets) {
        rowsByKey.set(`${variant.name}${budgetMs}`, { variant: variant.name, budgetMs, evals: [] });
      }
    }

    let evaluated = 0;
    for (const commit of discovery.commits) {
      const base = `${commit.sha}~1`;
      if (!refExists(workDir, base)) {
        skipped.push({ ...commit, reason: 'no parent (root commit)' });
        continue;
      }
      checkout(workDir, base);
      const diff = getChangedFilesWithPatch(workDir, { base, head: commit.sha });
      if (diff === null) {
        skipped.push({ ...commit, reason: 'diff unavailable' });
        continue;
      }
      const deleted = new Set(diff.deleted);
      // Ground truth: tests changed in this commit, excluding deletions (a
      // deleted test cannot be run, so it cannot be "caught").
      const groundTruth = diff.changed.filter((f) => isTestFile(f) && !deleted.has(f));
      if (groundTruth.length === 0) {
        skipped.push({ ...commit, reason: 'no changed test files' });
        continue;
      }
      const tracked = listTrackedFiles(workDir);
      if (tracked === null) {
        skipped.push({ ...commit, reason: 'git ls-files unavailable' });
        continue;
      }

      const universe = new Set([...tracked.allFiles, ...diff.deleted]);
      const factory =
        options.createResolver ??
        ((context: ReplayResolverContext) => createRelativeResolver(context.universe));
      const resolve = factory({ repoRoot: workDir, originalRepoRoot: repoRoot, universe });
      // Graph built against the base (<sha>~1) state, incrementally cached.
      const graph = updateGraphCache({
        repoRoot: workDir,
        cache: graphCache,
        parseableFiles: tracked.sourceFiles,
        resolve,
        universe,
      });
      // Touched symbols must see the head content (see stageHeadContents).
      stageHeadContents(workDir, commit.sha, diff.changed);
      const touchedSymbols = touchedSymbolsOf(
        workDir,
        { base, head: commit.sha },
        diff.changed,
        undefined,
        diff.patchByFile,
      );
      // Co-change history walked from the base commit — no future leakage.
      const coChangeEdges = coChangeEnabled
        ? (computeCoChange(workDir, options.coChangeOptions)?.edges ?? undefined)
        : undefined;

      // Tests added in this commit exist at head: they are recall candidates
      // (name mapping can recover them) even though they are masked out of
      // the changed-files input.
      const allTestFiles = [...new Set([...tracked.testFiles, ...groundTruth])];
      const selectorChanged = mask ? diff.changed.filter((f) => !isTestFile(f)) : [...diff.changed];
      const extraGraphCandidates = diff.deleted.filter((f) => !isTestFile(f));

      const estimateMs = (file: string): number => {
        let bytes = 0;
        try {
          bytes = statSync(join(workDir, file)).size;
        } catch {
          // Tests added in <sha> are not on disk at base — static floor.
          bytes = 0;
        }
        return estimateDurationMs(bytes);
      };

      evaluated += 1;
      for (const variant of variants) {
        const start = performance.now();
        const selection = selectImpactedTests({
          changedFiles: selectorChanged,
          allTestFiles,
          graph,
          touchedSymbols,
          extraGraphCandidates,
          coChange: coChangeEdges,
          projects: options.projects ?? [],
          channels: variant.channels,
          weights: variant.weights,
          fusion: variant.fusion,
        });
        const selectionMs = performance.now() - start;

        for (const budgetMs of budgets) {
          const plan = selection.global
            ? null
            : planWithinBudget(selection, estimateMs, budgetMs, { ranking: variant.ranking });
          const reconciliation = reconcileShadow(selection, plan, groundTruth);
          rowsByKey.get(`${variant.name}${budgetMs}`)!.evals.push({
            sha: commit.sha,
            subject: commit.subject,
            groundTruth,
            global: selection.global,
            globalReasons: selection.globalReasons,
            recall: reconciliation.recall ?? 0,
            caught: reconciliation.caught,
            missedPruned: reconciliation.missedPruned,
            missedUnrecalled: reconciliation.missedUnrecalled,
            selectedCount: selection.global ? allTestFiles.length : (plan?.run.length ?? 0),
            prunedCount: plan?.pruned.length ?? 0,
            selectionMs,
          });
        }
      }
    }

    const rows = [...rowsByKey.values()];
    return {
      repoRoot,
      generatedAt: new Date().toISOString(),
      maskChangedTests: mask,
      budgetsMs: budgets,
      variants: variants.map((v) => v.name),
      commitsEvaluated: evaluated,
      skippedCommits: skipped,
      rows,
      aggregates: computeAggregates(rows),
    };
  } finally {
    if (ownWorkDir) rmSync(workDir, { recursive: true, force: true });
  }
}

// ── Report formatting ─────────────────────────────────────────────────

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** Structured JSON report (full per-commit detail). */
export function formatJsonReport(report: ReplayReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** Markdown summary: metadata, the aggregate table, and skipped commits. */
export function formatMarkdownReport(report: ReplayReport): string {
  const lines: string[] = [
    '# Historical replay benchmark',
    '',
    `- Repo: \`${report.repoRoot}\``,
    `- Generated: ${report.generatedAt}`,
    `- Commits evaluated: ${report.commitsEvaluated} (skipped: ${report.skippedCommits.length})`,
    `- Masked changed tests: ${report.maskChangedTests ? 'yes' : 'no'}`,
    `- Budgets (ms): ${report.budgetsMs.join(', ')}`,
    '',
    '| Variant | Budget (ms) | Commits | Recall (mean) | Recall (micro) | Missed pruned | Missed unrecalled | Global fallback | Selected (mean) | Sel ms P50 | Sel ms P90 | Sel ms max |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const agg of report.aggregates) {
    lines.push(
      `| ${agg.variant} | ${agg.budgetMs} | ${agg.commits} | ${percent(agg.recallMean)} | ` +
        `${percent(agg.microRecall)} | ${agg.missedPrunedTotal} | ${agg.missedUnrecalledTotal} | ` +
        `${agg.globalFallbackCount} | ${agg.selectedCountMean.toFixed(1)} | ` +
        `${agg.selectionMsP50.toFixed(1)} | ${agg.selectionMsP90.toFixed(1)} | ` +
        `${agg.selectionMsMax.toFixed(1)} |`,
    );
  }
  if (report.skippedCommits.length > 0) {
    lines.push(
      '',
      '## Skipped commits',
      '',
      '| Commit | Subject | Reason |',
      '| --- | --- | --- |',
    );
    for (const skip of report.skippedCommits) {
      lines.push(`| ${skip.sha.slice(0, 8)} | ${skip.subject} | ${skip.reason} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
