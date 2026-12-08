import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BudgetReporter } from '../src/adapter/reporter.js';
import {
  createResolver,
  extractProjectContexts,
  type ProjectContext,
} from '../src/adapter/resolver.js';
import { BudgetSequencer } from '../src/adapter/sequencer.js';
import { setActiveOptions } from '../src/adapter/session.js';
import type { JsonPlanOutput } from '../src/core/types.js';
import {
  createSpecDouble,
  createTestModuleDouble,
  createVitestDouble,
} from './helpers/vitest-double.js';

// ── Resolver (no vitest needed) ───────────────────────────────────────

describe('createResolver: aliases and tsconfig paths', () => {
  let repo: string;
  const write = (file: string, content = ''): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-resolver-'));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const universe = () =>
    new Set([
      'src/lib/util.ts',
      'src/alias-target/index.ts',
      'src/tsconfig/mapped.ts',
      'src/other/file.ts',
      'packages/pkg/src/index.ts',
      'packages/pkg/src/deep/thing.ts',
    ]);

  function contexts(overrides?: Partial<ProjectContext>): ProjectContext[] {
    return [
      {
        name: '(root)',
        root: repo,
        rootPrefix: '',
        aliases: [],
        tsconfigPaths: null,
        ...overrides,
      },
    ];
  }

  it('resolves relative specifiers', () => {
    const resolve = createResolver(repo, contexts(), universe());
    expect(resolve('src/any.ts', './other/file')).toBe('src/other/file.ts');
    expect(resolve('src/any.ts', './lib/util')).toBe('src/lib/util.ts');
  });

  it('resolves string aliases (exact and prefix)', () => {
    const resolve = createResolver(
      repo,
      contexts({ aliases: [{ find: '@lib', replacement: `${repo}/src/lib` }] }),
      universe(),
    );
    expect(resolve('src/any.ts', '@lib/util')).toBe('src/lib/util.ts');
  });

  it('resolves RegExp aliases', () => {
    const resolve = createResolver(
      repo,
      contexts({
        aliases: [{ find: /^@src\/(.*)$/, replacement: `${repo}/src/$1` }],
      }),
      universe(),
    );
    expect(resolve('test/any.test.ts', '@src/other/file')).toBe('src/other/file.ts');
  });

  it('resolves array-form aliases with mixed finds', () => {
    const projectLike = {
      name: 'root',
      config: { root: repo },
      vite: {
        config: {
          root: repo,
          resolve: {
            alias: [
              { find: '@lib', replacement: `${repo}/src/lib` },
              { find: /^@regex\/(.*)$/, replacement: `${repo}/src/$1` },
            ],
          },
        },
      },
    };
    const ctx = {
      config: { root: repo },
      projects: [projectLike],
    };
    const extracted = extractProjectContexts(ctx);
    expect(extracted[0]?.aliases).toHaveLength(2);
    const resolve = createResolver(repo, extracted, universe());
    expect(resolve('x.ts', '@lib/util')).toBe('src/lib/util.ts');
    expect(resolve('x.ts', '@regex/other/file')).toBe('src/other/file.ts');
  });

  it('resolves object-form aliases from a vite config', () => {
    const ctx = {
      config: { root: repo },
      projects: [
        {
          name: 'root',
          config: { root: repo },
          vite: {
            config: { root: repo, resolve: { alias: { '@lib': `${repo}/src/lib` } } },
          },
        },
      ],
    };
    const extracted = extractProjectContexts(ctx);
    const resolve = createResolver(repo, extracted, universe());
    expect(resolve('x.ts', '@lib/util')).toBe('src/lib/util.ts');
  });

  it('resolves tsconfig paths mappings', () => {
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '~/*': ['src/tsconfig/*'],
            '@exact': ['src/other/file.ts'],
          },
        },
      }),
    );
    const ctx = { config: { root: repo }, projects: [] };
    const extracted = extractProjectContexts(ctx);
    expect(extracted[0]?.tsconfigPaths?.baseUrl).toBe(repo);
    const resolve = createResolver(repo, extracted, universe());
    expect(resolve('x.ts', '~/mapped')).toBe('src/tsconfig/mapped.ts');
    expect(resolve('x.ts', '@exact')).toBe('src/other/file.ts');
  });

  it('returns undefined for out-of-repo node_modules packages', () => {
    const resolve = createResolver(repo, contexts(), universe());
    expect(resolve('x.ts', 'lodash')).toBeUndefined();
    expect(resolve('x.ts', 'vitest')).toBeUndefined();
  });

  it('derives repo-relative root prefixes per project', () => {
    const pkgRoot = join(repo, 'packages', 'pkg');
    mkdirSync(pkgRoot, { recursive: true });
    const ctx = {
      config: { root: repo },
      projects: [{ name: 'pkg', config: { root: pkgRoot }, vite: { config: { root: pkgRoot } } }],
    };
    const extracted = extractProjectContexts(ctx);
    expect(extracted[0]?.name).toBe('pkg');
    expect(extracted[0]?.rootPrefix).toBe('packages/pkg/');
  });
});

// ── Sequencer / Reporter against a real git repo ──────────────────────

describe('BudgetSequencer + BudgetReporter', () => {
  let repo: string;

  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  const write = (file: string, content: string): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  function fakeCtx() {
    return createVitestDouble({ root: repo });
  }

  function fakeSpec(file: string, projectName = '(root)') {
    return createSpecDouble(join(repo, file), projectName);
  }

  const ENV_KEYS = [
    'VITEST_BUDGET',
    'VITEST_BUDGET_SHADOW',
    'VITEST_BUDGET_SKIP',
    'VITEST_BUDGET_EXPLAIN',
    'VITEST_BUDGET_BASE',
    'VITEST_BUDGET_HEAD',
    'FAST_TEST_PRUNE_JSON',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-adapter-'));
    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    write('src/foo.ts', 'export const foo = 1;\n');
    write('src/bar.ts', 'export const bar = 2;\n');
    write(
      'test/foo.test.ts',
      'import { foo } from "../src/foo";\nimport { test, expect } from "vitest";\ntest("foo", () => expect(foo).toBe(1));\n',
    );
    write(
      'test/bar.test.ts',
      'import { bar } from "../src/bar";\nimport { test, expect } from "vitest";\ntest("bar", () => expect(bar).toBe(2));\n',
    );
    write(
      'test/unrelated.test.ts',
      'import { test, expect } from "vitest";\ntest("ok", () => expect(true).toBe(true));\n',
    );
    write('src/dyn.ts', 'export const dyn = 1;\n');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'init']);
    // Change src/foo.ts → foo.test.ts is impacted; bar/unrelated are not.
    write('src/foo.ts', 'export const foo = 42;\n');
    // These tests assert exact run sets; pin the co-change channel off (it is
    // covered by a dedicated test below — the single init commit would
    // otherwise recall every co-committed file).
    setActiveOptions({ workers: 1, coChange: { enabled: false } });
  });

  afterEach(() => {
    setActiveOptions({});
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(repo, { recursive: true, force: true });
  });

  it('prunes non-impacted specs in budget mode and keeps impacted ones', async () => {
    process.env.VITEST_BUDGET = '5s';
    const ctx = fakeCtx();
    const sequencer = new BudgetSequencer(ctx);
    const specs = [
      fakeSpec('test/foo.test.ts'),
      fakeSpec('test/bar.test.ts'),
      fakeSpec('test/unrelated.test.ts'),
    ];
    const sorted = await sequencer.sort(specs);
    const files = sorted.map((s) => s.moduleId);
    expect(files).toEqual([join(repo, 'test/foo.test.ts')]);
  });

  it('co-change recall includes historically co-committed tests when enabled', async () => {
    process.env.VITEST_BUDGET = '60s';
    // Everything was committed together in the init commit, so changing
    // src/foo.ts recalls bar/unrelated via capped co-change edges.
    setActiveOptions({ workers: 1 });
    const ctx = fakeCtx();
    const sequencer = new BudgetSequencer(ctx);
    const specs = [
      fakeSpec('test/foo.test.ts'),
      fakeSpec('test/bar.test.ts'),
      fakeSpec('test/unrelated.test.ts'),
    ];
    const sorted = await sequencer.sort(specs);
    expect(sorted.map((s) => s.moduleId)).toContain(join(repo, 'test/foo.test.ts'));
    expect(sorted.map((s) => s.moduleId)).toContain(join(repo, 'test/bar.test.ts'));
    // The init commit holds 6 files, so src/foo.ts has 5 equal-confidence
    // co-change targets — topK = 4 caps the tail (test/unrelated.test.ts).
    expect(sorted.map((s) => s.moduleId)).not.toContain(join(repo, 'test/unrelated.test.ts'));
  });

  it('keeps all specs when a build-critical config changed (global fallback)', async () => {
    process.env.VITEST_BUDGET = '5s';
    write('package.json', '{"name":"x"}\n');
    const ctx = fakeCtx();
    const sequencer = new BudgetSequencer(ctx);
    const specs = [
      fakeSpec('test/foo.test.ts'),
      fakeSpec('test/bar.test.ts'),
      fakeSpec('test/unrelated.test.ts'),
    ];
    const sorted = await sequencer.sort(specs);
    expect(sorted).toHaveLength(3);
  });

  it('orders by risk density descending (fail-fast)', async () => {
    process.env.VITEST_BUDGET = '60s';
    // Both foo and bar changed; give bar a longer history duration so foo
    // (same score, shorter estimate) wins the density race.
    write('src/bar.ts', 'export const bar = 3;\n');
    const ctx = fakeCtx();
    // Seed durations: bar.test.ts slow, foo.test.ts fast.
    mkdirSync(join(repo, '.fast-test-prune'), { recursive: true });
    writeFileSync(
      join(repo, '.fast-test-prune', 'durations.json'),
      JSON.stringify({
        version: 1,
        updatedAt: '',
        durations: { 'test/bar.test.ts': 9000, 'test/foo.test.ts': 200 },
      }),
    );
    const sequencer = new BudgetSequencer(ctx);
    const specs = [fakeSpec('test/bar.test.ts'), fakeSpec('test/foo.test.ts')];
    const sorted = await sequencer.sort(specs);
    expect(sorted.map((s) => s.moduleId)).toEqual([
      join(repo, 'test/foo.test.ts'),
      join(repo, 'test/bar.test.ts'),
    ]);
  });

  it('shadow mode runs everything while computing the budgeted set', async () => {
    process.env.VITEST_BUDGET_SHADOW = '1';
    process.env.VITEST_BUDGET = '5s';
    const ctx = fakeCtx();
    const sequencer = new BudgetSequencer(ctx);
    const specs = [
      fakeSpec('test/foo.test.ts'),
      fakeSpec('test/bar.test.ts'),
      fakeSpec('test/unrelated.test.ts'),
    ];
    const sorted = await sequencer.sort(specs);
    expect(sorted).toHaveLength(3); // nothing pruned in shadow mode
  });

  it('is a pass-through when VITEST_BUDGET_SKIP=1', async () => {
    process.env.VITEST_BUDGET = '5s';
    process.env.VITEST_BUDGET_SKIP = '1';
    const ctx = fakeCtx();
    const sequencer = new BudgetSequencer(ctx);
    const specs = [fakeSpec('test/foo.test.ts'), fakeSpec('test/bar.test.ts')];
    const sorted = await sequencer.sort(specs);
    expect(sorted).toHaveLength(2);
  });

  it('reporter writes durations, runtime edges and stats; shadow recall is computed', () => {
    process.env.VITEST_BUDGET_SHADOW = '1';
    process.env.VITEST_BUDGET = '5s';
    const ctx = fakeCtx();

    const reporter = new BudgetReporter();
    reporter.onInit(ctx);

    const dynDep = join(repo, 'src', 'dyn.ts');
    // fooDep is statically reachable from foo.test.ts (it imports src/foo.ts
    // directly) — the reporter must filter it out of the runtime channel.
    const fooDep = join(repo, 'src', 'foo.ts');
    // fooModule simulates a failing module with a dynamic-import observation.
    const fooModule = createTestModuleDouble({
      moduleId: join(repo, 'test/foo.test.ts'),
      durationMs: 321,
      ok: false,
      importDurations: {
        [dynDep]: { selfTime: 1, totalTime: 2 },
        [fooDep]: { selfTime: 1, totalTime: 2 },
      },
    });
    const barModule = createTestModuleDouble({
      moduleId: join(repo, 'test/bar.test.ts'),
      durationMs: 654,
    });

    reporter.onTestRunStart();
    reporter.onTestModuleStart(fooModule);
    reporter.onTestModuleEnd(fooModule);
    reporter.onTestModuleStart(barModule);
    reporter.onTestModuleEnd(barModule);
    reporter.onTestRunEnd([fooModule, barModule]);

    // durations.json: both modules recorded (EMA write-back).
    const durations = JSON.parse(
      readFileSync(join(repo, '.fast-test-prune', 'durations.json'), 'utf8'),
    ) as { durations: Record<string, number> };
    expect(durations.durations['test/foo.test.ts']).toBeGreaterThan(0);
    expect(durations.durations['test/bar.test.ts']).toBeGreaterThan(0);

    // graph.json: runtime edge from the test module to src/dyn.ts only —
    // src/foo.ts is statically reachable and must stay out of the runtime
    // channel (importDurations is the transitive module-load closure).
    const graph = JSON.parse(
      readFileSync(join(repo, '.fast-test-prune', 'graph.json'), 'utf8'),
    ) as {
      files: Record<string, { edges: { target: string; runtime?: boolean }[] }>;
    };
    expect(
      graph.files['test/foo.test.ts']?.edges.some((e) => e.runtime && e.target === 'src/dyn.ts'),
    ).toBe(true);
    expect(
      graph.files['test/foo.test.ts']?.edges.some((e) => e.runtime && e.target === 'src/foo.ts'),
    ).toBe(false);

    // stats.jsonl: shadow record with recall of the failed foo module.
    const statsLines = readFileSync(join(repo, '.fast-test-prune', 'stats.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(statsLines).toHaveLength(1);
    const record = JSON.parse(statsLines[0]!) as {
      mode: string;
      totalFailed: number;
      caught: string[];
      shadowRecall: number | null;
    };
    expect(record.mode).toBe('shadow');
    expect(record.totalFailed).toBe(1);
    expect(record.caught).toEqual(['test/foo.test.ts']);
    expect(record.shadowRecall).toBe(1);
  });

  it('reporter pins failed test files and unpins them once they pass', () => {
    process.env.VITEST_BUDGET = '5s';
    const pinnedPath = join(repo, '.fast-test-prune', 'pinned.json');
    const readPinned = (): string[] =>
      (JSON.parse(readFileSync(pinnedPath, 'utf8')) as { pinned: string[] }).pinned;

    // Run 1: foo fails, bar passes → foo is pinned.
    const ctx1 = fakeCtx();
    const reporter1 = new BudgetReporter();
    reporter1.onInit(ctx1);
    const failing = createTestModuleDouble({
      moduleId: join(repo, 'test/foo.test.ts'),
      durationMs: 100,
      ok: false,
    });
    const passing = createTestModuleDouble({
      moduleId: join(repo, 'test/bar.test.ts'),
      durationMs: 100,
    });
    reporter1.onTestRunStart();
    reporter1.onTestModuleStart(failing);
    reporter1.onTestModuleEnd(failing);
    reporter1.onTestModuleStart(passing);
    reporter1.onTestModuleEnd(passing);
    reporter1.onTestRunEnd([failing, passing]);
    expect(readPinned()).toEqual(['test/foo.test.ts']);

    // Run 2: foo passes now → the pin is removed.
    const ctx2 = fakeCtx();
    const reporter2 = new BudgetReporter();
    reporter2.onInit(ctx2);
    const fixed = createTestModuleDouble({
      moduleId: join(repo, 'test/foo.test.ts'),
      durationMs: 100,
    });
    reporter2.onTestRunStart();
    reporter2.onTestModuleStart(fixed);
    reporter2.onTestModuleEnd(fixed);
    reporter2.onTestRunEnd([fixed]);
    expect(readPinned()).toEqual([]);
  });

  it('prunes pins whose test file was deleted', () => {
    process.env.VITEST_BUDGET = '5s';
    // Seed a pin for a file that no longer exists on disk.
    mkdirSync(join(repo, '.fast-test-prune'), { recursive: true });
    writeFileSync(
      join(repo, '.fast-test-prune', 'pinned.json'),
      JSON.stringify({ version: 1, updatedAt: '', pinned: ['test/deleted.test.ts'] }),
    );
    const ctx = fakeCtx();
    const reporter = new BudgetReporter();
    reporter.onInit(ctx);
    const mod = createTestModuleDouble({
      moduleId: join(repo, 'test/foo.test.ts'),
      durationMs: 100,
    });
    reporter.onTestRunStart();
    reporter.onTestModuleStart(mod);
    reporter.onTestModuleEnd(mod);
    reporter.onTestRunEnd([mod]);
    const pinned = JSON.parse(
      readFileSync(join(repo, '.fast-test-prune', 'pinned.json'), 'utf8'),
    ) as { pinned: string[] };
    expect(pinned.pinned).toEqual([]);
  });

  it('pinned tests run mandatory even when nothing changed', async () => {
    process.env.VITEST_BUDGET = '5s';
    // Commit everything so the diff is empty, then pin bar.test.ts.
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'fix']);
    mkdirSync(join(repo, '.fast-test-prune'), { recursive: true });
    writeFileSync(
      join(repo, '.fast-test-prune', 'pinned.json'),
      JSON.stringify({ version: 1, updatedAt: '', pinned: ['test/bar.test.ts'] }),
    );
    const ctx = fakeCtx();
    const sequencer = new BudgetSequencer(ctx);
    const specs = [
      fakeSpec('test/foo.test.ts'),
      fakeSpec('test/bar.test.ts'),
      fakeSpec('test/unrelated.test.ts'),
    ];
    const sorted = await sequencer.sort(specs);
    expect(sorted.map((s) => s.moduleId)).toEqual([join(repo, 'test/bar.test.ts')]);
  });

  it('budget mode stats record captures selection counts', () => {
    process.env.VITEST_BUDGET = '5s';
    const ctx = fakeCtx();
    const reporter = new BudgetReporter();
    reporter.onInit(ctx);
    const mod = createTestModuleDouble({
      moduleId: join(repo, 'test/foo.test.ts'),
      durationMs: 100,
    });
    reporter.onTestModuleStart(mod);
    reporter.onTestModuleEnd(mod);
    reporter.onTestRunEnd([mod]);
    const record = JSON.parse(
      readFileSync(join(repo, '.fast-test-prune', 'stats.jsonl'), 'utf8').trim(),
    ) as { mode: string; selectedCount: number; changedCount: number };
    expect(record.mode).toBe('budget');
    expect(record.selectedCount).toBeGreaterThanOrEqual(1);
    expect(record.changedCount).toBe(1);
  });

  it('prints the JSON plan with firstFailure when FAST_TEST_PRUNE_JSON=1', () => {
    process.env.VITEST_BUDGET = '5s';
    process.env.FAST_TEST_PRUNE_JSON = '1';
    const ctx = fakeCtx();
    const reporter = new BudgetReporter();
    reporter.onInit(ctx);

    const fooModule = createTestModuleDouble({
      moduleId: join(repo, 'test/foo.test.ts'),
      durationMs: 321,
      ok: false,
    });
    const barModule = createTestModuleDouble({
      moduleId: join(repo, 'test/bar.test.ts'),
      durationMs: 654,
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    reporter.onTestRunStart();
    reporter.onTestModuleStart(fooModule);
    reporter.onTestModuleEnd(fooModule);
    reporter.onTestModuleStart(barModule);
    reporter.onTestModuleEnd(barModule);
    reporter.onTestRunEnd([fooModule, barModule]);
    // Read the calls before mockRestore (restore resets the mock state).
    const jsonLines = logSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('{'));
    logSpy.mockRestore();
    expect(jsonLines).toHaveLength(1);
    const plan = JSON.parse(jsonLines[0]!) as JsonPlanOutput;
    expect(plan.version).toBe(1);
    expect(plan.global).toBe(false);
    expect(plan.selected.map((t) => t.file)).toContain('test/foo.test.ts');
    expect(plan.firstFailure).toBe('test/foo.test.ts');
    expect(typeof plan.timeToFirstFailureMs).toBe('number');
    expect(plan.timeToFirstFailureMs!).toBeGreaterThanOrEqual(0);
    expect(typeof plan.selectionDurationMs).toBe('number');

    // stats.jsonl still written (JSON mode does not change behavior).
    const record = JSON.parse(
      readFileSync(join(repo, '.fast-test-prune', 'stats.jsonl'), 'utf8').trim(),
    ) as { mode: string };
    expect(record.mode).toBe('budget');
  });

  it('prints no JSON plan when FAST_TEST_PRUNE_JSON is unset', () => {
    process.env.VITEST_BUDGET = '5s';
    const ctx = fakeCtx();
    const reporter = new BudgetReporter();
    reporter.onInit(ctx);
    const mod = createTestModuleDouble({
      moduleId: join(repo, 'test/foo.test.ts'),
      durationMs: 100,
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    reporter.onTestRunStart();
    reporter.onTestModuleStart(mod);
    reporter.onTestModuleEnd(mod);
    reporter.onTestRunEnd([mod]);
    const jsonLines = logSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('{'));
    logSpy.mockRestore();
    expect(jsonLines).toEqual([]);
  });
});
