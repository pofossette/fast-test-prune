import { describe, expect, it } from 'vitest';

import type { ImportGraph } from '../src/core/graph.js';
import {
  type AssociationRule,
  matchWatchGlob,
  planWithinBudget,
  selectImpactedTests,
} from '../src/core/selection.js';
import { formatReason } from '../src/core/types.js';

function emptyGraph(files: string[] = []): ImportGraph {
  return { reverse: new Map(), files: new Set(files) };
}

const ALL_TESTS = [
  'packages/foo/test/bar.test.ts',
  'packages/foo/test/nested/bar.test.ts',
  'packages/foo/test/baz.test.ts',
  'packages/other/test/bar.test.ts',
  'apps/web/test/bar.test.ts',
];

const PROJECTS = [
  { name: 'foo', prefix: 'packages/foo/' },
  { name: 'other', prefix: 'packages/other/' },
  { name: 'web', prefix: 'apps/web/' },
];

describe('selectImpactedTests: path-affinity tiers', () => {
  const input = {
    allTestFiles: ALL_TESTS,
    graph: emptyGraph(),
    projects: PROJECTS,
  };

  it('same project + same relative dir outranks same project outranks cross-project', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['packages/foo/src/bar.ts'],
    });
    const byFile = new Map(selection.tests.map((t) => [t.file, t]));
    // Same project: 'src/bar' inner dir '' matches test dir '' for
    // packages/foo/test/bar.test.ts → same-path tier.
    expect(byFile.get('packages/foo/test/bar.test.ts')?.score).toBe(85);
    expect(byFile.get('packages/foo/test/nested/bar.test.ts')?.score).toBe(70);
    // Cross-project tiers.
    expect(byFile.get('packages/other/test/bar.test.ts')?.score).toBe(25);
    expect(byFile.get('apps/web/test/bar.test.ts')?.score).toBe(25);
    // 'baz' test not recalled by name.
    expect(byFile.has('packages/foo/test/baz.test.ts')).toBe(false);
  });

  it('skips generic basenames like index', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['packages/foo/src/index.ts'],
    });
    expect(selection.tests).toHaveLength(0);
  });

  it('changed test files recall themselves as mandatory', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['packages/foo/test/baz.test.ts'],
    });
    expect(selection.tests).toHaveLength(1);
    expect(selection.tests[0]?.mandatory).toBe(true);
    expect(selection.tests[0]?.reasons[0]?.kind).toBe('changed-test');
  });
});

describe('selectImpactedTests: fusion scoring', () => {
  const widgetGraph: ImportGraph = {
    reverse: new Map([
      [
        'packages/foo/src/widget.ts',
        [
          {
            importer: 'apps/web/test/widget.test.ts',
            names: ['widget'],
            kind: 'import',
          },
        ],
      ],
    ]),
    files: new Set(),
  };
  const widgetInput = {
    changedFiles: ['packages/foo/src/widget.ts'],
    allTestFiles: ['apps/web/test/widget.test.ts'],
    graph: widgetGraph,
    projects: PROJECTS,
    touchedSymbols: new Map<string, Set<string> | null>(),
  };

  it('default noisy-or fuses cross-channel hits probabilistically', () => {
    // A dependency hit plus a name-mapping hit fuse to
    // 100 × (1 - (1-0.8)(1-0.25)) = 85 (dependency hop1 = 80, cross = 25).
    const selection = selectImpactedTests(widgetInput);
    expect(selection.tests).toHaveLength(1);
    const test = selection.tests[0]!;
    expect(test.score).toBeCloseTo(85, 6);
    expect(test.reasons.map((r) => r.kind).sort()).toEqual(['dependency', 'name-mapping']);
  });

  it('sublinear mode keeps the 0.25 × second-channel bonus', () => {
    const selection = selectImpactedTests({ ...widgetInput, fusion: { mode: 'sublinear' } });
    expect(selection.tests[0]?.score).toBe(80 + 0.25 * 25);
  });
});

describe('selectImpactedTests: runtime-only channel', () => {
  // A runtime write-back edge (importDurations closure) on the barrel must
  // not flood unrelated tests into the dependency channel; it only fires
  // when the runtime *target* itself changed.
  const barrelGraph: ImportGraph = {
    reverse: new Map([
      ['src/leaf.ts', [{ importer: 'src/barrel.ts', names: '*', kind: 'reexport-all' }]],
      [
        'src/barrel.ts',
        [
          { importer: 'test/foo.test.ts', names: ['Foo'], kind: 'import' },
          { importer: 'test/bar.test.ts', names: ['Bar'], kind: 'import' },
          { importer: 'test/unrelated.test.ts', names: '*', kind: 'runtime' },
        ],
      ],
    ]),
    files: new Set(),
  };
  const barrelTests = ['test/foo.test.ts', 'test/bar.test.ts', 'test/unrelated.test.ts'];

  it('keeps barrel symbol denoising after a runtime write-back', () => {
    const selection = selectImpactedTests({
      changedFiles: ['src/leaf.ts'],
      allTestFiles: barrelTests,
      graph: barrelGraph,
      touchedSymbols: new Map([['src/leaf.ts', new Set(['Foo'])]]),
    });
    const files = selection.tests.map((t) => t.file);
    expect(files).toContain('test/foo.test.ts');
    expect(files).not.toContain('test/bar.test.ts');
    expect(files).not.toContain('test/unrelated.test.ts');
  });

  it('recalls runtime observers at the isolated low weight when the target changed', () => {
    const selection = selectImpactedTests({
      changedFiles: ['src/barrel.ts'],
      allTestFiles: barrelTests,
      graph: barrelGraph,
      touchedSymbols: new Map([['src/barrel.ts', new Set(['Foo'])]]),
    });
    const byFile = new Map(selection.tests.map((t) => [t.file, t]));
    expect(byFile.get('test/unrelated.test.ts')?.score).toBeCloseTo(40, 6);
    expect(byFile.get('test/unrelated.test.ts')?.reasons[0]?.kind).toBe('runtime-only');
    expect(byFile.get('test/bar.test.ts')).toBeUndefined();
  });

  it('channels.runtimeOnly: false disables the isolated channel', () => {
    const selection = selectImpactedTests({
      changedFiles: ['src/barrel.ts'],
      allTestFiles: barrelTests,
      graph: barrelGraph,
      touchedSymbols: new Map([['src/barrel.ts', new Set(['Foo'])]]),
      channels: { runtimeOnly: false },
    });
    expect(selection.tests.map((t) => t.file)).not.toContain('test/unrelated.test.ts');
  });
});

describe('selectImpactedTests: co-change & path-literal channels', () => {
  it('co-change recalls test targets confidence-scaled and boosts source candidates', () => {
    const selection = selectImpactedTests({
      changedFiles: ['packages/foo/src/util.ts'],
      allTestFiles: ALL_TESTS,
      graph: emptyGraph(),
      projects: PROJECTS,
      coChange: new Map([
        [
          'packages/foo/src/util.ts',
          [
            { target: 'packages/foo/test/baz.test.ts', confidence: 0.8 },
            { target: 'packages/foo/src/other.ts', confidence: 0.5 },
          ],
        ],
      ]),
    });
    const byFile = new Map(selection.tests.map((t) => [t.file, t]));
    expect(byFile.get('packages/foo/test/baz.test.ts')?.score).toBeCloseTo(60 * 0.8, 6);
    expect(byFile.get('packages/foo/test/baz.test.ts')?.reasons[0]).toEqual({
      kind: 'co-change',
      source: 'packages/foo/src/util.ts',
    });
  });

  it('channels.coChange: false disables co-change recall', () => {
    const selection = selectImpactedTests({
      changedFiles: ['packages/foo/src/util.ts'],
      allTestFiles: ALL_TESTS,
      graph: emptyGraph(),
      projects: PROJECTS,
      channels: { coChange: false },
      coChange: new Map([
        [
          'packages/foo/src/util.ts',
          [{ target: 'packages/foo/test/baz.test.ts', confidence: 0.8 }],
        ],
      ]),
    });
    expect(selection.tests).toHaveLength(0);
  });

  it('path-literal hits score on their own channel', () => {
    const graph: ImportGraph = {
      reverse: new Map([
        ['src/deep/util.ts', [{ importer: 'test/it.test.ts', names: '*', kind: 'path-literal' }]],
      ]),
      files: new Set(),
    };
    const selection = selectImpactedTests({
      changedFiles: ['src/deep/util.ts'],
      allTestFiles: ['test/it.test.ts'],
      graph,
      touchedSymbols: new Map(),
    });
    expect(selection.tests).toHaveLength(1);
    expect(selection.tests[0]?.score).toBeCloseTo(40, 6);
    expect(selection.tests[0]?.reasons[0]).toEqual({
      kind: 'path-literal',
      source: 'src/deep/util.ts',
    });

    const disabled = selectImpactedTests({
      changedFiles: ['src/deep/util.ts'],
      allTestFiles: ['test/it.test.ts'],
      graph,
      touchedSymbols: new Map(),
      channels: { pathLiteral: false },
    });
    expect(disabled.tests).toHaveLength(0);
  });
});

describe('selectImpactedTests: declarative rules', () => {
  const input = {
    allTestFiles: ALL_TESTS,
    graph: emptyGraph(),
    projects: PROJECTS,
  };

  it('build-critical config marks the run global', () => {
    for (const file of ['package.json', 'tsconfig.json', 'pnpm-lock.yaml', 'vitest.config.ts']) {
      const selection = selectImpactedTests({ ...input, changedFiles: [file] });
      expect(selection.global).toBe(true);
      expect(selection.globalReasons[0]).toContain('build-critical-config');
    }
  });

  it('docs are ignored', () => {
    const selection = selectImpactedTests({ ...input, changedFiles: ['README.md'] });
    expect(selection.global).toBe(false);
    expect(selection.tests).toHaveLength(0);
  });

  it('custom rule recalls its targeted tests as mandatory', () => {
    const rule: AssociationRule = {
      rule: 'deploy-config',
      match: /^(?:config\/|k8s\/)/,
      action: 'recall',
      testMatch: /dockerfile|compose/,
      hint: 'deploy config changed',
    };
    const tests = ['packages/foo/test/dockerfile.test.ts', 'packages/foo/test/bar.test.ts'];
    const selection = selectImpactedTests({
      ...input,
      allTestFiles: tests,
      changedFiles: ['config/grafana/x.yml'],
      rules: [rule],
    });
    expect(selection.tests).toHaveLength(1);
    expect(selection.tests[0]?.file).toBe('packages/foo/test/dockerfile.test.ts');
    expect(selection.tests[0]?.mandatory).toBe(true);
    expect(selection.hints).toEqual(['deploy config changed']);
  });

  it('custom rule with explicit test list', () => {
    const rule: AssociationRule = {
      rule: 'go-contract',
      match: /^services\//,
      action: 'recall',
      tests: ['packages/foo/test/bar.test.ts'],
    };
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['services/go/main.go'],
      rules: [rule],
    });
    expect(selection.tests.map((t) => t.file)).toEqual(['packages/foo/test/bar.test.ts']);
  });

  it('non-source file in a known project falls back to project tests', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['packages/foo/fixtures/data.json'],
    });
    const files = selection.tests.map((t) => t.file);
    expect(files).toContain('packages/foo/test/bar.test.ts');
    expect(files).not.toContain('packages/other/test/bar.test.ts');
    expect(selection.tests[0]?.reasons[0]).toEqual({ kind: 'rule', rule: 'project-tests' });
  });
});

describe('planWithinBudget: risk density ordering & pruning', () => {
  const selection = {
    global: false,
    globalReasons: [],
    changedFiles: ['x.ts'],
    unmatchedFiles: [],
    hints: [],
    tests: [
      { file: 'fast.test.ts', score: 80, mandatory: false, reasons: [] },
      { file: 'slow.test.ts', score: 90, mandatory: false, reasons: [] },
      { file: 'must.test.ts', score: 10, mandatory: true, reasons: [] },
      { file: 'mid.test.ts', score: 60, mandatory: false, reasons: [] },
    ],
  };

  const estimates: Record<string, number> = {
    'fast.test.ts': 100, // density 0.8
    'slow.test.ts': 9000, // density 0.01
    'must.test.ts': 5000, // mandatory
    'mid.test.ts': 300, // density 0.2
  };

  it('mandatory tests are kept even when they alone exceed the budget', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 1000);
    expect(plan.run.map((t) => t.file)).toContain('must.test.ts');
  });

  it('greedy prune keeps the densest tests and orders run by density desc', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 5200);
    // must(5000) + fast(100) = 5100 fits; mid(300) would break the budget; slow pruned.
    const files = plan.run.map((t) => t.file);
    expect(files).toContain('fast.test.ts');
    expect(files).not.toContain('mid.test.ts');
    expect(files).not.toContain('slow.test.ts');
    // Fail-fast ordering: mandatory first by density order — must has
    // density 0.002 < fast 0.8, so fast runs first.
    expect(files[0]).toBe('fast.test.ts');
    expect(plan.pruned.map((t) => t.file).sort()).toEqual(['mid.test.ts', 'slow.test.ts']);
    expect(plan.estimatedTotalMs).toBe(5100);
  });

  it('slow high-score tests lose to fast mid-score tests', () => {
    const plan = planWithinBudget(
      {
        ...selection,
        tests: selection.tests.filter((t) => !t.mandatory),
      },
      (f) => estimates[f]!,
      500,
    );
    expect(plan.run.map((t) => t.file)).toEqual(['fast.test.ts', 'mid.test.ts']);
  });

  it('minScore drops weak tests before budgeting', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 100_000, {
      pruning: { minScore: 70 },
    });
    const files = plan.run.map((t) => t.file);
    expect(files).toContain('fast.test.ts');
    expect(files).toContain('slow.test.ts');
    expect(files).toContain('must.test.ts'); // mandatory survives the filter
    expect(files).not.toContain('mid.test.ts');
    expect(plan.pruned.map((t) => t.file)).toEqual(['mid.test.ts']);
  });

  it('guaranteedScore makes high scorers unprunable', () => {
    const plan = planWithinBudget(
      { ...selection, tests: selection.tests.filter((t) => !t.mandatory) },
      (f) => estimates[f]!,
      100, // fits nothing on its own
      { pruning: { guaranteedScore: 85 } },
    );
    expect(plan.run.map((t) => t.file)).toEqual(['slow.test.ts']); // score 90 ≥ 85
    expect(plan.pruned.map((t) => t.file).sort()).toEqual(['fast.test.ts', 'mid.test.ts']);
  });

  it('minTests keeps the top-N ranked tests even over budget', () => {
    const plan = planWithinBudget(
      { ...selection, tests: selection.tests.filter((t) => !t.mandatory) },
      (f) => estimates[f]!,
      100,
      { pruning: { minTests: 2 } },
    );
    // Density order: fast (0.8), mid (0.2), slow (0.01).
    expect(plan.run.map((t) => t.file)).toEqual(['fast.test.ts', 'mid.test.ts']);
    expect(plan.pruned.map((t) => t.file)).toEqual(['slow.test.ts']);
  });

  it('maxTests hard-caps the selected files', () => {
    const plan = planWithinBudget(
      { ...selection, tests: selection.tests.filter((t) => !t.mandatory) },
      (f) => estimates[f]!,
      100_000,
      { pruning: { maxTests: 2 } },
    );
    expect(plan.run.map((t) => t.file)).toEqual(['fast.test.ts', 'mid.test.ts']);
    expect(plan.pruned.map((t) => t.file)).toEqual(['slow.test.ts']);
  });

  it('perProjectMin reserves tests per project before the budget fills', () => {
    const crossProject = {
      ...selection,
      tests: [
        { file: 'packages/a/x.test.ts', score: 90, mandatory: false, reasons: [] },
        { file: 'packages/a/y.test.ts', score: 85, mandatory: false, reasons: [] },
        { file: 'packages/b/z.test.ts', score: 80, mandatory: false, reasons: [] },
      ],
    };
    const cost: Record<string, number> = {
      'packages/a/x.test.ts': 600,
      'packages/a/y.test.ts': 600,
      'packages/b/z.test.ts': 600,
    };
    const plan = planWithinBudget(crossProject, (f) => cost[f]!, 1250, {
      pruning: { perProjectMin: 1 },
    });
    const files = plan.run.map((t) => t.file);
    // Without the reserve, x (600) + y (600) fill the 1250 budget and z never runs.
    expect(files).toContain('packages/b/z.test.ts');
  });

  it('perProjectMin counts mandatory tests toward the quota and respects the budget', () => {
    const crossProject = {
      ...selection,
      tests: [
        { file: 'packages/a/must.test.ts', score: 10, mandatory: true, reasons: [] },
        { file: 'packages/a/x.test.ts', score: 90, mandatory: false, reasons: [] },
        { file: 'packages/b/z.test.ts', score: 80, mandatory: false, reasons: [] },
      ],
    };
    const cost: Record<string, number> = {
      'packages/a/must.test.ts': 500,
      'packages/a/x.test.ts': 600,
      'packages/b/z.test.ts': 600,
    };
    // must(500) + z(600) fits 1150; x(600) would break the budget.
    const plan = planWithinBudget(crossProject, (f) => cost[f]!, 1150, {
      pruning: { perProjectMin: 1 },
    });
    const files = plan.run.map((t) => t.file);
    // The mandatory test already fills packages/a's quota → x is not
    // reserved; z wins packages/b's slot within budget.
    expect(files).toContain('packages/a/must.test.ts');
    expect(files).toContain('packages/b/z.test.ts');
    expect(files).not.toContain('packages/a/x.test.ts');
  });

  it('wallCapMs prunes single files that can never fit', () => {
    // slow.test.ts (9000ms) alone exceeds the 8000ms wall cap: one file
    // cannot be split across workers, so it is pruned up front even with a
    // huge summed budget.
    const plan = planWithinBudget(
      { ...selection, tests: selection.tests.filter((t) => !t.mandatory) },
      (f) => estimates[f]!,
      100_000,
      { wallCapMs: 8000 },
    );
    const files = plan.run.map((t) => t.file);
    expect(files).toContain('fast.test.ts');
    expect(files).toContain('mid.test.ts');
    expect(files).not.toContain('slow.test.ts');
  });

  it('wallCapMs does not touch mandatory tests', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 100_000, { wallCapMs: 1000 });
    expect(plan.run.map((t) => t.file)).toContain('must.test.ts');
  });

  it('estimatedWallMs uses startup overhead and worker parallelism', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 100_000, {
      parallelism: { startupMs: 2000, workers: 4 },
    });
    // run: must(5000) + slow(9000) + fast(100) + mid(300) = 14400;
    // wall = 2000 + max(9000, 14400/4=3600) = 11000.
    expect(plan.estimatedWallMs).toBe(11_000);
  });

  it('ranking strategies change the budget-claim order', () => {
    const noMandatory = { ...selection, tests: selection.tests.filter((t) => !t.mandatory) };
    const byScore = planWithinBudget(noMandatory, (f) => estimates[f]!, 100_000, {
      ranking: { strategy: 'score' },
    });
    expect(byScore.run.map((t) => t.file)).toEqual(['slow.test.ts', 'fast.test.ts', 'mid.test.ts']);
    const byDuration = planWithinBudget(noMandatory, (f) => estimates[f]!, 100_000, {
      ranking: { strategy: 'duration' },
    });
    expect(byDuration.run.map((t) => t.file)).toEqual([
      'fast.test.ts',
      'mid.test.ts',
      'slow.test.ts',
    ]);
  });
});

describe('selectImpactedTests: configurable channels, weights, fusion', () => {
  const input = {
    allTestFiles: ALL_TESTS,
    graph: emptyGraph(),
    projects: PROJECTS,
  };

  it('channels.nameMapping: false disables name recall', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['packages/foo/src/bar.ts'],
      channels: { nameMapping: false },
    });
    expect(selection.tests).toHaveLength(0);
  });

  it('channels.changedTest: false disables self-recall', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['packages/foo/test/baz.test.ts'],
      channels: { changedTest: false },
    });
    expect(selection.tests).toHaveLength(0);
  });

  it('channels.configRules: false disables build-critical global fallback', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['package.json'],
      channels: { configRules: false },
    });
    expect(selection.global).toBe(false);
  });

  it('channels.dependency: false skips graph traversal', () => {
    const graph: ImportGraph = {
      reverse: new Map([
        [
          'packages/foo/src/widget.ts',
          [{ importer: 'packages/foo/test/baz.test.ts', names: ['widget'], kind: 'import' }],
        ],
      ]),
      files: new Set(),
    };
    const selection = selectImpactedTests({
      changedFiles: ['packages/foo/src/widget.ts'],
      allTestFiles: ALL_TESTS,
      graph,
      projects: PROJECTS,
      touchedSymbols: new Map(),
      channels: { dependency: false },
    });
    expect(selection.tests).toHaveLength(0);
  });

  it('weights override the channel scores', () => {
    const selection = selectImpactedTests({
      ...input,
      changedFiles: ['packages/foo/src/bar.ts'],
      weights: { nameMappingSameDir: 55, nameMappingCrossPkg: 5 },
    });
    const byFile = new Map(selection.tests.map((t) => [t.file, t]));
    expect(byFile.get('packages/foo/test/bar.test.ts')?.score).toBeCloseTo(55, 6);
    expect(byFile.get('packages/other/test/bar.test.ts')?.score).toBeCloseTo(5, 6);
  });

  it('fusion modes: noisy-or default, sum adds channels, max keeps only the top', () => {
    const graph: ImportGraph = {
      reverse: new Map([
        [
          'packages/foo/src/widget.ts',
          [{ importer: 'apps/web/test/widget.test.ts', names: ['widget'], kind: 'import' }],
        ],
      ]),
      files: new Set(),
    };
    const base = {
      changedFiles: ['packages/foo/src/widget.ts'],
      allTestFiles: ['apps/web/test/widget.test.ts'],
      graph,
      projects: PROJECTS,
      touchedSymbols: new Map<string, Set<string> | null>(),
    };
    // dependency hop1 = 80, name-mapping cross = 25.
    // Default noisy-or: 100 × (1 - 0.2 × 0.75) = 85.
    expect(selectImpactedTests(base).tests[0]?.score).toBeCloseTo(85, 6);
    expect(selectImpactedTests({ ...base, fusion: { mode: 'sum' } }).tests[0]?.score).toBe(105);
    expect(selectImpactedTests({ ...base, fusion: { mode: 'max' } }).tests[0]?.score).toBe(80);
    expect(selectImpactedTests({ ...base, fusion: { mode: 'sublinear' } }).tests[0]?.score).toBe(
      80 + 0.25 * 25,
    );
    expect(
      selectImpactedTests({ ...base, fusion: { mode: 'sublinear', secondChannelFactor: 0.5 } })
        .tests[0]?.score,
    ).toBe(80 + 0.5 * 25);
  });
});

describe('matchWatchGlob', () => {
  it('matches literals exactly and crosses segments only with **', () => {
    expect(matchWatchGlob('AGENTS.md', 'AGENTS.md')).toBe(true);
    expect(matchWatchGlob('AGENTS.md', 'docs/AGENTS.md')).toBe(false);
    expect(matchWatchGlob('docs/**', 'docs/a/b/c.md')).toBe(true);
    expect(matchWatchGlob('docs/**', 'docs/')).toBe(true);
    expect(matchWatchGlob('docs/**', 'docsx/a.md')).toBe(false);
    expect(matchWatchGlob('src/*', 'src/a.ts')).toBe(true);
    expect(matchWatchGlob('src/*', 'src/a/b.ts')).toBe(false);
    expect(matchWatchGlob('src/*.test.ts', 'src/foo.test.ts')).toBe(true);
    expect(matchWatchGlob('src/?.ts', 'src/a.ts')).toBe(true);
    expect(matchWatchGlob('src/?.ts', 'src/ab.ts')).toBe(false);
    expect(matchWatchGlob('**/*.test.ts', 'a/b/c.test.ts')).toBe(true);
  });
});

describe('selectImpactedTests: last-failure pinning', () => {
  const input = {
    changedFiles: [] as string[],
    allTestFiles: ALL_TESTS,
    graph: emptyGraph(),
    projects: PROJECTS,
  };

  it('pinned tests are recalled mandatory with a pinned reason', () => {
    const selection = selectImpactedTests({
      ...input,
      pinnedTests: ['packages/foo/test/baz.test.ts', 'packages/foo/test/gone.test.ts'],
    });
    expect(selection.tests).toHaveLength(1);
    const pinned = selection.tests[0]!;
    expect(pinned.file).toBe('packages/foo/test/baz.test.ts');
    expect(pinned.mandatory).toBe(true);
    // noisy-or caps single-channel evidence at 0.99 → 100 fuses to 99.
    expect(pinned.score).toBeCloseTo(99, 6);
    expect(pinned.reasons).toEqual([{ kind: 'pinned' }]);
    expect(formatReason(pinned.reasons[0]!)).toBe('pinned');
  });

  it('channels.pinned = false disables the recall', () => {
    const selection = selectImpactedTests({
      ...input,
      pinnedTests: ['packages/foo/test/baz.test.ts'],
      channels: { pinned: false },
    });
    expect(selection.tests).toHaveLength(0);
  });

  it('weights.pinned overrides the channel score', () => {
    const selection = selectImpactedTests({
      ...input,
      pinnedTests: ['packages/foo/test/baz.test.ts'],
      weights: { pinned: 42 },
    });
    expect(selection.tests[0]?.score).toBeCloseTo(42, 6);
  });
});

describe('selectImpactedTests: `// @prune-watch` annotations', () => {
  const watchGlobs = new Map([
    ['packages/foo/test/baz.test.ts', ['scripts/**', 'docs/**']],
    // Not a collected test file — must be ignored.
    ['packages/foo/test/gone.test.ts', ['scripts/**']],
  ]);

  it('a changed file matching a glob recalls the declaring test', () => {
    const selection = selectImpactedTests({
      changedFiles: ['scripts/tool.yaml'],
      allTestFiles: ALL_TESTS,
      graph: emptyGraph(),
      projects: PROJECTS,
      watchGlobs,
    });
    expect(selection.tests).toHaveLength(1);
    const recalled = selection.tests[0]!;
    expect(recalled.file).toBe('packages/foo/test/baz.test.ts');
    expect(recalled.mandatory).toBe(false);
    expect(recalled.score).toBeCloseTo(80, 6);
    expect(recalled.reasons).toEqual([
      { kind: 'prune-watch', source: 'scripts/tool.yaml', pattern: 'scripts/**' },
    ]);
    expect(formatReason(recalled.reasons[0]!)).toBe('watch:scripts/tool.yaml(scripts/**)');
    // The match counts as a recall — the file is not reported unmatched.
    expect(selection.unmatchedFiles).toEqual([]);
  });

  it('one matching glob per changed file produces one reason', () => {
    const selection = selectImpactedTests({
      changedFiles: ['docs/guide.md'],
      allTestFiles: ALL_TESTS,
      graph: emptyGraph(),
      projects: PROJECTS,
      watchGlobs,
    });
    // The docs 'ignore' rule does not suppress an explicit self-declared
    // annotation.
    expect(selection.tests.map((t) => t.file)).toEqual(['packages/foo/test/baz.test.ts']);
    expect(selection.tests[0]?.reasons).toHaveLength(1);
  });

  it('channels.pruneWatch = false and weight overrides work', () => {
    const base = {
      changedFiles: ['scripts/tool.yaml'],
      allTestFiles: ALL_TESTS,
      graph: emptyGraph(),
      projects: PROJECTS,
      watchGlobs,
    };
    expect(selectImpactedTests({ ...base, channels: { pruneWatch: false } }).tests).toHaveLength(0);
    expect(
      selectImpactedTests({ ...base, weights: { pruneWatch: 55 } }).tests[0]?.score,
    ).toBeCloseTo(55, 6);
  });
});

describe('selectImpactedTests: precise lockfile recall (npm:<pkg> virtual nodes)', () => {
  // src/util.ts imports lodash (bare specifier → npm:lodash edge);
  // packages/foo/test/baz.test.ts imports src/util.ts.
  const npmGraph: ImportGraph = {
    reverse: new Map([
      ['npm:lodash', [{ importer: 'src/util.ts', names: '*', kind: 'import' }]],
      [
        'src/util.ts',
        [
          {
            importer: 'packages/foo/test/baz.test.ts',
            names: ['util'],
            kind: 'import',
          },
        ],
      ],
    ]),
    files: new Set(),
  };

  it('recalls transitive importers of changed packages instead of going global', () => {
    const selection = selectImpactedTests({
      changedFiles: ['pnpm-lock.yaml'],
      allTestFiles: ALL_TESTS,
      graph: npmGraph,
      projects: PROJECTS,
      lockfileChanges: new Map([['pnpm-lock.yaml', ['lodash']]]),
    });
    expect(selection.global).toBe(false);
    expect(selection.tests.map((t) => t.file)).toEqual(['packages/foo/test/baz.test.ts']);
    // hop 2: dependencyBase(100) − 2 × hopDecay(20).
    expect(selection.tests[0]?.score).toBeCloseTo(60, 6);
    expect(selection.tests[0]?.reasons[0]).toMatchObject({
      kind: 'dependency',
      source: 'npm:lodash',
    });
    expect(selection.unmatchedFiles).not.toContain('pnpm-lock.yaml');
  });

  it('fails open to global without confidently extracted packages', () => {
    const selection = selectImpactedTests({
      changedFiles: ['pnpm-lock.yaml'],
      allTestFiles: ALL_TESTS,
      graph: npmGraph,
      projects: PROJECTS,
    });
    expect(selection.global).toBe(true);
    expect(selection.globalReasons[0]).toContain('build-critical-config');
  });

  it('recalls nothing (and stays non-global) when no test imports the changed packages', () => {
    const selection = selectImpactedTests({
      changedFiles: ['pnpm-lock.yaml'],
      allTestFiles: ALL_TESTS,
      graph: npmGraph,
      projects: PROJECTS,
      lockfileChanges: new Map([['pnpm-lock.yaml', ['left-pad']]]),
    });
    expect(selection.global).toBe(false);
    expect(selection.tests).toHaveLength(0);
  });

  it('package.json changing alongside still forces the full suite', () => {
    const selection = selectImpactedTests({
      changedFiles: ['pnpm-lock.yaml', 'package.json'],
      allTestFiles: ALL_TESTS,
      graph: npmGraph,
      projects: PROJECTS,
      lockfileChanges: new Map([['pnpm-lock.yaml', ['lodash']]]),
    });
    expect(selection.global).toBe(true);
    expect(selection.globalReasons[0]).toContain('package.json');
  });
});

describe('selectImpactedTests: ignoreTypeImports', () => {
  const typeGraph: ImportGraph = {
    reverse: new Map([
      [
        'src/types.ts',
        [
          { importer: 'test/type-consumer.test.ts', names: '*', kind: 'import', typeOnly: true },
          { importer: 'test/value-consumer.test.ts', names: ['T'], kind: 'import' },
        ],
      ],
    ]),
    files: new Set(),
  };
  const typeInput = {
    changedFiles: ['src/types.ts'],
    allTestFiles: ['test/type-consumer.test.ts', 'test/value-consumer.test.ts'],
    graph: typeGraph,
    touchedSymbols: new Map<string, Set<string> | null>(),
  };

  it('excludes type-only edges from dependency traversal when enabled', () => {
    const selection = selectImpactedTests({ ...typeInput, ignoreTypeImports: true });
    const files = selection.tests.map((t) => t.file);
    expect(files).not.toContain('test/type-consumer.test.ts');
    expect(files).toContain('test/value-consumer.test.ts');
  });

  it('traverses type-only edges by default (safe)', () => {
    const selection = selectImpactedTests(typeInput);
    expect(selection.tests.map((t) => t.file)).toContain('test/type-consumer.test.ts');
  });
});

describe('planWithinBudget: EMA failure-rate prior', () => {
  const selection = {
    global: false,
    globalReasons: [],
    changedFiles: ['x.ts'],
    unmatchedFiles: [],
    hints: [],
    tests: [
      { file: 'fast.test.ts', score: 80, mandatory: false, reasons: [] },
      { file: 'slow.test.ts', score: 80, mandatory: false, reasons: [] },
    ],
  };
  const estimates: Record<string, number> = {
    'fast.test.ts': 100,
    'slow.test.ts': 400,
  };

  it('boosts recently failing tests without changing the estimated durations', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 100_000, {
      failureRates: { 'slow.test.ts': 1 },
      ranking: { durationExponent: 1 },
    });
    // With linear density (durationExponent: 1): slow: 80 × 1.5 = 120 →
    // density 0.3; fast: 80/100 = 0.8. Order by density keeps fast first,
    // while the boosted score is reported.
    const slow = plan.run.find((t) => t.file === 'slow.test.ts');
    expect(slow?.score).toBeCloseTo(120, 6);
    expect(slow?.density).toBeCloseTo(0.3, 6);
    expect(slow?.estimatedMs).toBe(400);
    const fast = plan.run.find((t) => t.file === 'fast.test.ts');
    expect(fast?.score).toBe(80);
  });

  it('default damped density (0.2) keeps high-score larger tests ahead of weak tiny ones', () => {
    const dampedSelection = {
      global: false,
      globalReasons: [],
      changedFiles: ['src/core.ts'],
      unmatchedFiles: [],
      hints: [],
      tests: [
        { file: 'weak-tiny.test.ts', score: 25, mandatory: false, reasons: [] },
        { file: 'strong-large.test.ts', score: 90, mandatory: false, reasons: [] },
      ],
    };
    const dampedEstimates: Record<string, number> = {
      'weak-tiny.test.ts': 100,
      'strong-large.test.ts': 2000,
    };
    const plan = planWithinBudget(dampedSelection, (f) => dampedEstimates[f]!, 100_000);
    expect(plan.run.map((t) => t.file)).toEqual(['strong-large.test.ts', 'weak-tiny.test.ts']);
  });

  it('lets a failing test overtake an equal-score peer in claim order', () => {
    const tie = {
      ...selection,
      tests: [
        { file: 'a.test.ts', score: 50, mandatory: false, reasons: [] },
        { file: 'b.test.ts', score: 50, mandatory: false, reasons: [] },
      ],
    };
    const plan = planWithinBudget(tie, () => 100, 100_000, {
      failureRates: { 'b.test.ts': 0.8 },
    });
    expect(plan.run.map((t) => t.file)).toEqual(['b.test.ts', 'a.test.ts']);
  });

  it('failurePriorWeight: 0 disables the boost entirely', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 100_000, {
      failureRates: { 'slow.test.ts': 1 },
      failurePriorWeight: 0,
    });
    expect(plan.run.find((t) => t.file === 'slow.test.ts')?.score).toBe(80);
  });

  it('ignores out-of-range and unknown rates', () => {
    const plan = planWithinBudget(selection, (f) => estimates[f]!, 100_000, {
      failureRates: { 'slow.test.ts': Number.NaN, 'other.test.ts': 1 },
    });
    expect(plan.run.find((t) => t.file === 'slow.test.ts')?.score).toBe(80);
  });
});
