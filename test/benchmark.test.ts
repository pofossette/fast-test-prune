import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  discoverReplayCommits,
  formatJsonReport,
  formatMarkdownReport,
  replayHistory,
} from '../src/core/benchmark.js';

describe('benchmark replay harness', () => {
  let repo: string;
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  const write = (file: string, content: string): void => {
    const dir = file.split('/').slice(0, -1).join('/');
    if (dir !== '') mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  /** Commit files and return the new HEAD sha. */
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [file, content] of Object.entries(files)) write(file, content);
    git(['add', '.']);
    git(['commit', '--quiet', '-m', message]);
    return git(['rev-parse', 'HEAD']).trim();
  };

  const sha = { initial: '', fixFoo: '', fixBar: '', chore: '', fixTestOnly: '', fixBoth: '' };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-benchmark-'));
    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);

    sha.initial = commit(
      {
        'src/foo.ts': 'export const foo = 1;\n',
        'src/bar.ts': 'export const bar = 1;\n',
        'src/other.ts': 'export const other = 1;\n',
        'test/foo.test.ts': 'import { foo } from "../src/foo";\ntest("foo", () => foo());\n',
        'test/bar.test.ts': 'import { bar } from "../src/bar";\ntest("bar", () => bar());\n',
      },
      'feat: initial',
    );
    // Touches src/foo.ts AND its test: masked input must recover the test via
    // the name-mapping / dependency channels (test/foo.test.ts imports ../src/foo).
    sha.fixFoo = commit(
      {
        'src/foo.ts': 'export const foo = 2;\n',
        'test/foo.test.ts': 'import { foo } from "../src/foo";\ntest("foo v2", () => foo());\n',
      },
      'fix: foo bug',
    );
    // Touches an unimported source and a test: masked input recalls nothing.
    sha.fixBar = commit(
      {
        'src/other.ts': 'export const other = 2;\n',
        'test/bar.test.ts': 'import { bar } from "../src/bar";\ntest("bar v2", () => bar());\n',
      },
      'fix: bar',
    );
    // No test changes at all: must be skipped.
    sha.chore = commit({ 'src/foo.ts': 'export const foo = 3;\n' }, 'chore: bump foo');
    // Test-only change: masked input is empty → non-self recall is 0;
    // unmasked input recalls the test via the changed-test channel.
    sha.fixTestOnly = commit(
      { 'test/foo.test.ts': 'import { foo } from "../src/foo";\ntest("foo v3", () => foo());\n' },
      'fix: test only',
    );
    // Touches both sources and both tests: a tight budget must prune one of
    // the two recalled tests (missedPruned).
    sha.fixBoth = commit(
      {
        'src/foo.ts': 'export const foo = 4;\n',
        'src/bar.ts': 'export const bar = 2;\n',
        'test/foo.test.ts': 'import { foo } from "../src/foo";\ntest("foo v4", () => foo());\n',
        'test/bar.test.ts': 'import { bar } from "../src/bar";\ntest("bar v3", () => bar());\n',
      },
      'fix: both',
    );
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('discovers commits via grep, newest first, honoring limit', () => {
    const found = discoverReplayCommits({ repoRoot: repo, grep: 'fix', limit: 2 });
    expect(found.commits.map((c) => c.sha)).toEqual([sha.fixBoth, sha.fixTestOnly]);
    const all = discoverReplayCommits({ repoRoot: repo, grep: 'fix' });
    expect(all.commits.map((c) => c.sha)).toEqual([
      sha.fixBoth,
      sha.fixTestOnly,
      sha.fixBar,
      sha.fixFoo,
    ]);
  });

  it('skips merge commits in explicit commit lists', () => {
    git(['checkout', '--quiet', '-b', 'side']);
    commit({ 'src/side.ts': 'export const side = 1;\n' }, 'feat: side branch');
    git(['checkout', '--quiet', 'main']);
    commit({ 'src/main.ts': 'export const main = 1;\n' }, 'feat: main branch');
    git(['merge', '--quiet', '--no-ff', 'side', '-m', 'merge side']);
    const mergeSha = git(['rev-parse', 'HEAD']).trim();

    const found = discoverReplayCommits({ repoRoot: repo, commits: [mergeSha, sha.fixFoo] });
    expect(found.commits.map((c) => c.sha)).toEqual([sha.fixFoo]);
    expect(found.skipped).toEqual([
      { sha: mergeSha, subject: 'merge side', reason: 'merge commit' },
    ]);
    // Log discovery also excludes merges via --no-merges.
    const log = discoverReplayCommits({ repoRoot: repo });
    expect(log.commits.map((c) => c.sha)).not.toContain(mergeSha);
  });

  it('computes recall, missed buckets and latency per commit', () => {
    const report = replayHistory({
      repoRoot: repo,
      commits: [sha.fixFoo, sha.fixBar],
      budgetsMs: [5000],
      coChange: false,
    });
    expect(report.commitsEvaluated).toBe(2);
    expect(report.rows).toHaveLength(1);
    const row = report.rows[0]!;
    expect(row.variant).toBe('default');
    expect(row.budgetMs).toBe(5000);
    expect(row.evals).toHaveLength(2);

    // fixFoo: masked input src/foo.ts recalls test/foo.test.ts via the
    // reverse dependency edge (test imports ../src/foo) and name mapping.
    const foo = row.evals.find((e) => e.sha === sha.fixFoo)!;
    expect(foo.groundTruth).toEqual(['test/foo.test.ts']);
    expect(foo.caught).toEqual(['test/foo.test.ts']);
    expect(foo.recall).toBe(1);
    expect(foo.missedPruned).toEqual([]);
    expect(foo.missedUnrecalled).toEqual([]);
    expect(foo.global).toBe(false);
    expect(foo.selectedCount).toBeGreaterThanOrEqual(1);
    expect(foo.selectionMs).toBeGreaterThanOrEqual(0);

    // fixBar: src/other.ts has no importers → the changed test is never
    // recalled (missedUnrecalled), recall 0.
    const bar = row.evals.find((e) => e.sha === sha.fixBar)!;
    expect(bar.groundTruth).toEqual(['test/bar.test.ts']);
    expect(bar.recall).toBe(0);
    expect(bar.caught).toEqual([]);
    expect(bar.missedPruned).toEqual([]);
    expect(bar.missedUnrecalled).toEqual(['test/bar.test.ts']);

    const agg = report.aggregates[0]!;
    expect(agg.commits).toBe(2);
    expect(agg.recallMean).toBeCloseTo(0.5, 5);
    expect(agg.microRecall).toBeCloseTo(0.5, 5);
    expect(agg.missedPrunedTotal).toBe(0);
    expect(agg.missedUnrecalledTotal).toBe(1);
    expect(agg.globalFallbackCount).toBe(0);
    expect(agg.selectionMsP50).toBeGreaterThanOrEqual(0);
    expect(agg.selectionMsP90).toBeGreaterThanOrEqual(agg.selectionMsP50);
    expect(agg.selectionMsMax).toBeGreaterThanOrEqual(agg.selectionMsP90);
  });

  it('masking toggles non-self recall on a test-only commit', () => {
    const masked = replayHistory({
      repoRoot: repo,
      commits: [sha.fixTestOnly],
      budgetsMs: [5000],
      coChange: false,
    });
    const maskedEval = masked.rows[0]!.evals[0]!;
    expect(maskedEval.groundTruth).toEqual(['test/foo.test.ts']);
    // Empty input (the only change was the masked test) recalls nothing.
    expect(maskedEval.recall).toBe(0);
    expect(maskedEval.missedUnrecalled).toEqual(['test/foo.test.ts']);

    const unmasked = replayHistory({
      repoRoot: repo,
      commits: [sha.fixTestOnly],
      budgetsMs: [5000],
      maskChangedTests: false,
      coChange: false,
    });
    const unmaskedEval = unmasked.rows[0]!.evals[0]!;
    // The changed-test channel recalls the test itself.
    expect(unmaskedEval.recall).toBe(1);
    expect(unmaskedEval.caught).toEqual(['test/foo.test.ts']);
  });

  it('attributes budget-pruned recalls to missedPruned across budget tiers', () => {
    // Both tests are recalled; each estimates ≥300ms (the static floor), so
    // an 800ms budget fits exactly one (~501ms each on tiny files).
    const report = replayHistory({
      repoRoot: repo,
      commits: [sha.fixBoth],
      budgetsMs: [800, 5000],
      coChange: false,
    });
    expect(report.rows).toHaveLength(2);
    const tight = report.rows.find((r) => r.budgetMs === 800)!.evals[0]!;
    expect(tight.groundTruth.sort()).toEqual(['test/bar.test.ts', 'test/foo.test.ts']);
    expect(tight.caught).toHaveLength(1);
    expect(tight.missedPruned).toHaveLength(1);
    expect(tight.missedUnrecalled).toEqual([]);
    expect(tight.recall).toBeCloseTo(0.5, 5);
    // The pruned file is exactly the ground-truth file that was not caught.
    const expectedPruned = tight.groundTruth.filter((f) => !tight.caught.includes(f));
    expect(tight.missedPruned.sort()).toEqual(expectedPruned.sort());

    const wide = report.rows.find((r) => r.budgetMs === 5000)!.evals[0]!;
    expect(wide.recall).toBe(1);
    expect(wide.missedPruned).toEqual([]);
    expect(wide.missedUnrecalled).toEqual([]);
  });

  it('skips commits without changed test files and formats both reports', () => {
    const report = replayHistory({
      repoRoot: repo,
      commits: [sha.chore, sha.fixFoo],
      budgetsMs: [5000],
      coChange: false,
    });
    expect(report.commitsEvaluated).toBe(1);
    expect(report.skippedCommits).toEqual([
      { sha: sha.chore, subject: 'chore: bump foo', reason: 'no changed test files' },
    ]);

    const markdown = formatMarkdownReport(report);
    expect(markdown).toContain('# Historical replay benchmark');
    expect(markdown).toContain('| Variant | Budget (ms) |');
    expect(markdown).toContain('| default | 5000 | 1 | 100.0% |');
    expect(markdown).toContain('no changed test files');

    const json = JSON.parse(formatJsonReport(report));
    expect(json.commitsEvaluated).toBe(1);
    expect(json.aggregates).toHaveLength(1);
    expect(json.aggregates[0].variant).toBe('default');
    expect(json.rows[0].evals[0].caught).toEqual(['test/foo.test.ts']);
  });

  it('evaluates ablation variants independently', () => {
    const report = replayHistory({
      repoRoot: repo,
      commits: [sha.fixFoo],
      budgetsMs: [5000],
      coChange: false,
      variants: [
        { name: 'default' },
        // Disable both channels that can recover test/foo.test.ts from the
        // masked src/foo.ts input (name mapping + dependency).
        { name: 'no-dep-no-name', channels: { dependency: false, nameMapping: false } },
      ],
    });
    expect(report.rows).toHaveLength(2);
    const full = report.rows.find((r) => r.variant === 'default')!.evals[0]!;
    const ablated = report.rows.find((r) => r.variant === 'no-dep-no-name')!.evals[0]!;
    expect(full.recall).toBe(1);
    expect(ablated.recall).toBe(0);
    expect(ablated.missedUnrecalled).toEqual(['test/foo.test.ts']);
  });
});
