import { describe, expect, it } from 'vitest';

import type { ImportGraph } from '../src/core/graph.js';
import {
  type AssociationRule,
  planWithinBudget,
  selectImpactedTests,
} from '../src/core/selection.js';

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
  it('adds 0.25 × second channel score for cross-channel hits', () => {
    // A dependency hit (100 at hop... dependencyBase - hopPenalty×hops) plus a
    // name-mapping hit (25 cross-project) fuses to 100 + 0.25×25.
    const graph: ImportGraph = {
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
    const selection = selectImpactedTests({
      changedFiles: ['packages/foo/src/widget.ts'],
      allTestFiles: ['apps/web/test/widget.test.ts'],
      graph,
      projects: PROJECTS,
      touchedSymbols: new Map(),
    });
    expect(selection.tests).toHaveLength(1);
    const test = selection.tests[0]!;
    // dependency hop1 = 80; name-mapping cross = 25; fused = 80 + 0.25×25.
    expect(test.score).toBe(80 + 0.25 * 25);
    expect(test.reasons.map((r) => r.kind).sort()).toEqual(['dependency', 'name-mapping']);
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
});
