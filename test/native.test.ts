/**
 * Parity tests for the optional NAPI-RS native core (`crates/fast-test-prune-core`).
 *
 * Every scenario runs the TS core (`src/core/`) and the native binding over
 * the same inputs and requires identical outcomes. The suite skips wholesale
 * when the native binary is unavailable (e.g. a checkout without a local
 * `napi build`): the TS fallback is the production path there.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { computeCoChange } from '../src/core/cochange.js';
import { getChangedFiles } from '../src/core/diff.js';
import type { ImportGraph } from '../src/core/graph.js';
import { parseModule } from '../src/core/parser.js';
import {
  type AssociationRule,
  planWithinBudget,
  type SelectImpactedTestsInput,
  selectImpactedTests,
} from '../src/core/selection.js';
import {
  type BudgetPlan,
  type CoChangeTarget,
  formatReason,
  type Selection,
} from '../src/core/types.js';
import { getNativeBinding } from '../src/native/binding.js';
import {
  computeCoChangeNative,
  getChangedFilesNative,
  planWithinBudgetNative,
  selectImpactedTestsNative,
} from '../src/native/bridge.js';

const native = getNativeBinding();
const nativeIt = native === null ? it.skip : it;

function normalizeSelection(selection: Selection) {
  return {
    global: selection.global,
    globalReasons: [...selection.globalReasons].sort(),
    hints: [...selection.hints].sort(),
    changedFiles: selection.changedFiles,
    unmatchedFiles: [...selection.unmatchedFiles].sort(),
    tests: Object.fromEntries(
      selection.tests.map((t) => [
        t.file,
        {
          score: t.score,
          mandatory: t.mandatory,
          reasons: t.reasons.map(formatReason).sort(),
        },
      ]),
    ),
  };
}

function normalizePlan(plan: BudgetPlan) {
  return {
    run: plan.run.map((t) => t.file),
    pruned: plan.pruned.map((t) => t.file).sort(),
    estimatedTotalMs: plan.estimatedTotalMs,
    estimatedWallMs: plan.estimatedWallMs,
    budgetMs: plan.budgetMs,
    runDensities: plan.run.map((t) => t.density),
    runEstimates: plan.run.map((t) => t.estimatedMs),
  };
}

const PROJECTS = [
  { name: 'foo', prefix: 'packages/foo/' },
  { name: 'other', prefix: 'packages/other/' },
  { name: 'web', prefix: 'apps/web/' },
];

const ALL_TESTS = [
  'packages/foo/test/bar.test.ts',
  'packages/foo/test/widget.test.ts',
  'packages/foo/test/foo.test.ts',
  'packages/foo/test/other.test.ts',
  'packages/foo/test/direct.test.ts',
  'packages/other/test/bar.test.ts',
  'apps/web/test/widget.test.ts',
];

function multiChannelGraph(): ImportGraph {
  return {
    reverse: new Map([
      [
        'packages/foo/src/widget.ts',
        [
          { importer: 'apps/web/test/widget.test.ts', names: ['widget'], kind: 'import' },
          { importer: 'packages/foo/src/barrel.ts', names: '*', kind: 'reexport-all' },
          // Runtime write-back edge: isolated low-weight channel, never
          // traversed by the dependency channel.
          { importer: 'packages/foo/test/widget.test.ts', names: '*', kind: 'runtime' },
        ],
      ],
      [
        'packages/foo/src/bar.ts',
        // Weak path-literal edge: recalled on its own channel (single hop).
        [{ importer: 'packages/foo/test/other.test.ts', names: '*', kind: 'path-literal' }],
      ],
      [
        'packages/foo/src/barrel.ts',
        [
          { importer: 'packages/foo/test/foo.test.ts', names: ['widget'], kind: 'import' },
          { importer: 'packages/foo/test/other.test.ts', names: ['other'], kind: 'import' },
        ],
      ],
    ]),
    files: new Set(),
  };
}

function baseInput(): SelectImpactedTestsInput {
  return {
    changedFiles: [
      'packages/foo/src/widget.ts',
      'packages/foo/src/bar.ts',
      'packages/foo/fixtures/data.json',
      'README.md',
      'packages/foo/test/direct.test.ts',
    ],
    allTestFiles: ALL_TESTS,
    graph: multiChannelGraph(),
    projects: PROJECTS,
    touchedSymbols: new Map([['packages/foo/src/widget.ts', new Set(['widget'])]]),
  };
}

describe('native parity: selectImpactedTests', () => {
  nativeIt('multi-channel recall matches the TS selector exactly', () => {
    const ts = selectImpactedTests(baseInput());
    const rust = selectImpactedTestsNative(baseInput());
    expect(normalizeSelection(rust)).toEqual(normalizeSelection(ts));
  });

  nativeIt('declarative rules (global / ignore / recall + testMatch) match', () => {
    const rules: AssociationRule[] = [
      {
        rule: 'deploy-config',
        match: /^(?:config\/|k8s\/)/,
        action: 'recall',
        testMatch: /direct/,
        tests: ['packages/foo/test/bar.test.ts', 'does/not/exist.test.ts'],
        hint: 'deploy config changed',
      },
    ];
    const input: SelectImpactedTestsInput = {
      ...baseInput(),
      changedFiles: ['package.json', 'README.md', 'config/grafana/x.yml'],
      rules,
    };
    const ts = selectImpactedTests(input);
    const rust = selectImpactedTestsNative(input);
    expect(ts.global).toBe(true);
    expect(normalizeSelection(rust)).toEqual(normalizeSelection(ts));
  });

  nativeIt('channels, weights and fusion overrides match', () => {
    for (const overrides of [
      { channels: { nameMapping: false } },
      { channels: { dependency: false } },
      { channels: { configRules: false } },
      { channels: { runtimeOnly: false } },
      { channels: { pathLiteral: false } },
      { channels: { coChange: false } },
      { weights: { nameMappingSameDir: 55, nameMappingCrossPkg: 5, dependencyHopDecay: 10 } },
      { weights: { runtimeOnly: 10, pathLiteral: 15, coChange: 99 } },
      { fusion: { mode: 'noisy-or' as const } },
      { fusion: { mode: 'sublinear' as const } },
      { fusion: { mode: 'sum' as const } },
      { fusion: { mode: 'max' as const } },
      { fusion: { mode: 'sublinear' as const, secondChannelFactor: 0.5 } },
      {
        coChange: new Map([
          [
            'packages/foo/src/bar.ts',
            [{ target: 'packages/other/test/bar.test.ts', confidence: 0.5 }],
          ],
        ]),
      },
      // Type-only edges excluded from dependency traversal.
      { ignoreTypeImports: true },
    ] satisfies Partial<SelectImpactedTestsInput>[]) {
      const input: SelectImpactedTestsInput = { ...baseInput(), ...overrides };
      expect(normalizeSelection(selectImpactedTestsNative(input))).toEqual(
        normalizeSelection(selectImpactedTests(input)),
      );
    }
  });

  nativeIt('last-failure pinning and @prune-watch recall match', () => {
    const pinnedAndWatch: Pick<SelectImpactedTestsInput, 'pinnedTests' | 'watchGlobs'> = {
      pinnedTests: ['packages/foo/test/other.test.ts', 'packages/foo/test/gone.test.ts'],
      watchGlobs: new Map([
        ['packages/other/test/bar.test.ts', ['packages/foo/**']],
        ['apps/web/test/widget.test.ts', ['README.md']],
      ]),
    };
    for (const overrides of [
      {},
      { channels: { pinned: false } },
      { channels: { pruneWatch: false } },
      { channels: { pinned: false, pruneWatch: false } },
      { weights: { pinned: 42, pruneWatch: 55 } },
      { fusion: { mode: 'sum' as const } },
    ]) {
      const input: SelectImpactedTestsInput = {
        ...baseInput(),
        ...pinnedAndWatch,
        ...overrides,
      };
      expect(normalizeSelection(selectImpactedTestsNative(input))).toEqual(
        normalizeSelection(selectImpactedTests(input)),
      );
    }
  });

  nativeIt('ignoreTypeImports excludes type-only edges identically', () => {
    const graph: ImportGraph = {
      reverse: new Map([
        [
          'packages/foo/src/types.ts',
          [
            {
              importer: 'packages/foo/test/bar.test.ts',
              names: '*',
              kind: 'import',
              typeOnly: true,
            },
            {
              importer: 'packages/foo/test/baz.test.ts',
              names: ['T'],
              kind: 'import',
            },
          ],
        ],
      ]),
      files: new Set(),
    };
    for (const ignoreTypeImports of [undefined, false, true]) {
      const input: SelectImpactedTestsInput = {
        changedFiles: ['packages/foo/src/types.ts'],
        allTestFiles: ['packages/foo/test/bar.test.ts', 'packages/foo/test/baz.test.ts'],
        graph,
        projects: PROJECTS,
        ...(ignoreTypeImports !== undefined ? { ignoreTypeImports } : {}),
      };
      expect(normalizeSelection(selectImpactedTestsNative(input))).toEqual(
        normalizeSelection(selectImpactedTests(input)),
      );
      if (ignoreTypeImports === true) {
        expect(selectImpactedTests(input).tests.map((t) => t.file)).toEqual([
          'packages/foo/test/baz.test.ts',
        ]);
      }
    }
  });

  nativeIt('lockfileChanges recall npm:<pkg> importers identically', () => {
    const graph: ImportGraph = {
      reverse: new Map([
        ['npm:lodash', [{ importer: 'packages/foo/src/util.ts', names: '*', kind: 'import' }]],
        [
          'packages/foo/src/util.ts',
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
    for (const lockfileChanges of [
      undefined,
      new Map([['pnpm-lock.yaml', ['lodash']]]),
      new Map([['pnpm-lock.yaml', ['left-pad']]]),
    ] satisfies (Map<string, string[]> | undefined)[]) {
      const input: SelectImpactedTestsInput = {
        changedFiles: ['pnpm-lock.yaml'],
        allTestFiles: ALL_TESTS,
        graph,
        projects: PROJECTS,
        ...(lockfileChanges !== undefined ? { lockfileChanges } : {}),
      };
      const ts = selectImpactedTests(input);
      const rust = selectImpactedTestsNative(input);
      expect(normalizeSelection(rust)).toEqual(normalizeSelection(ts));
      if (lockfileChanges !== undefined) {
        // Precise recall never triggers the build-critical global fallback.
        expect(ts.global).toBe(false);
      }
    }
  });
});

describe('native parity: planWithinBudget', () => {
  const estimates: Record<string, number> = {
    'packages/foo/test/bar.test.ts': 400,
    'packages/foo/test/widget.test.ts': 900,
    'packages/foo/test/foo.test.ts': 100,
    'packages/foo/test/other.test.ts': 5000,
    'packages/foo/test/direct.test.ts': 250,
    'packages/other/test/bar.test.ts': 800,
    'apps/web/test/widget.test.ts': 300,
  };
  const estimate = (file: string): number => estimates[file] ?? 500;

  nativeIt('ranking strategies and pruning constraints match', () => {
    const selection = selectImpactedTests(baseInput());
    const selectionNative = selectImpactedTestsNative(baseInput());
    for (const options of [
      {},
      { ranking: { strategy: 'score' as const } },
      { ranking: { strategy: 'duration' as const } },
      { pruning: { minScore: 70 } },
      { pruning: { maxTests: 2 } },
      { pruning: { minTests: 4 } },
      { pruning: { guaranteedScore: 80 } },
      { pruning: { perProjectMin: 1 } },
      { wallCapMs: 450 },
      { pruning: { perProjectMin: 1 }, wallCapMs: 900 },
      { parallelism: { startupMs: 500, workers: 2 } },
      // EMA failure-rate prior: gentle boost for recently failing tests.
      { failureRates: { 'packages/foo/test/other.test.ts': 1 } },
      { failureRates: { 'packages/foo/test/bar.test.ts': 0.6 }, failurePriorWeight: 0.3 },
      { failureRates: { 'packages/foo/test/bar.test.ts': 1 }, failurePriorWeight: 0 },
    ]) {
      const ts = planWithinBudget(selection, estimate, 2500, options);
      const rust = planWithinBudgetNative(selectionNative, estimate, 2500, options);
      expect(normalizePlan(rust)).toEqual(normalizePlan(ts));
    }
  });
});

describe('native parity: parseModule', () => {
  const SOURCES: [string, string][] = [
    [
      'imports.ts',
      "import def, { a, b as c } from './mod';\nimport * as ns from './ns';\nimport './side';\nimport type { T } from './types';",
    ],
    [
      'reexports.ts',
      "export * from './a';\nexport * as ns from './b';\nexport { x as y, z } from './c';",
    ],
    [
      'dynamic.test.ts',
      "const m = await import('./dyn');\nvi.mock('./mocked');\njest.doMock('./other');\nvi.importActual('./actual');",
    ],
    [
      'exports.ts',
      'export const a = 1;\nexport function f() {}\nexport default class {}\nexport { a as b };\nexport type T = string;\nexport interface I {}\nexport enum E { X }',
    ],
    [
      'type-imports.ts',
      "import type { T } from './types';\nimport type Def from './def';\nimport { type A, type B } from './inline';\nimport { type C, v } from './mixed';\nexport type { U } from './rt';\nexport type * from './ra';\nexport { type W } from './rin';\nexport { type X, y } from './rmix';",
    ],
    [
      'literals.test.ts',
      "const p = '../src/util';\nconst q = 'packages/x/src/y';\nconst s = 'no path here';\nimport { z } from './mod';",
    ],
    [
      'watch.test.ts',
      "// @prune-watch docs/** AGENTS.md, packages/foo/src/**\n// @prune-watch docs/**\nimport { x } from './mod';",
    ],
    ['watch-block.test.ts', "/*\n * @prune-watch src/**\n */\nimport { x } from './mod';"],
    ['broken.ts', 'const = ;;; not valid ts {{{'],
  ];

  nativeIt('AST extraction matches the TS parser', () => {
    for (const [filename, source] of SOURCES) {
      const ts = parseModule(source, filename);
      const rust = native!.parseModule({ content: source, filename });
      const tsImports = ts.imports.map((i) => ({
        specifier: i.specifier,
        names: i.names,
        kind: i.kind,
        reexports: i.reexports,
        typeOnly: i.typeOnly ?? false,
      }));
      const rustImports = rust.imports.map((i) => ({
        specifier: i.specifier,
        names: i.names,
        kind: i.kind,
        reexports: i.reexports,
        typeOnly: i.typeOnly ?? false,
      }));
      expect(rustImports, filename).toEqual(tsImports);
      expect([...rust.exports].sort(), filename).toEqual([...ts.exports].sort());
      expect(rust.pathLiterals, filename).toEqual(ts.pathLiterals);
      expect(rust.watchGlobs, filename).toEqual(ts.watchGlobs);
    }
  });
});

describe('native parity: git diff & graph cache', () => {
  let repo: string;
  let baseSha = '';
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const write = (file: string, content: string): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-native-'));
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'commit.gpgsign', 'false']);
    write('src/a.ts', 'export const a = 1;\n');
    write('src/b.ts', 'export const b = 2;\n');
    write('src/c.ts', 'export const c = 3;\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'initial']);
    baseSha = git(['rev-parse', 'HEAD']);
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const sorted = (value: { changed: string[]; deleted: string[] }) => ({
    changed: [...value.changed].sort(),
    deleted: [...value.deleted].sort(),
  });

  nativeIt('worktree / staged / range diffs match the TS git-spawn diff', () => {
    write('src/a.ts', 'export const a = 10;\n');
    git(['add', 'src/a.ts']);
    write('src/a.ts', 'export const a = 11;\n'); // staged + unstaged
    write('src/c.ts', 'export const c = 30;\n');
    git(['add', 'src/c.ts']); // staged only
    rmSync(join(repo, 'src/b.ts')); // unstaged deletion
    write('src/new.ts', 'export const n = 1;\n'); // untracked

    for (const options of [{}, { staged: true }] as const) {
      const ts = getChangedFiles(repo, options);
      const rust = getChangedFilesNative(repo, options);
      expect(rust).not.toBeNull();
      expect(ts).not.toBeNull();
      expect(sorted(rust!)).toEqual(sorted(ts!));
    }

    git(['add', '-A']);
    git(['commit', '-q', '-m', 'second']);
    git(['mv', 'src/c.ts', 'src/c2.ts']);
    git(['commit', '-q', '-m', 'rename']);
    const ts = getChangedFiles(repo, { base: baseSha, head: 'HEAD' });
    const rust = getChangedFilesNative(repo, { base: baseSha, head: 'HEAD' });
    expect(ts).not.toBeNull();
    expect(rust).not.toBeNull();
    expect(sorted(rust!)).toEqual(sorted(ts!));
    expect(rust!.deleted).toContain('src/c.ts');
    expect(rust!.changed).toContain('src/c2.ts');
  });

  nativeIt('updateGraphCache parses with a bincode cache and warm hits', () => {
    const cachePath = join(repo, '.fast-test-prune', 'graph.bin');
    const files = ['src/a.ts', 'src/c2.ts', 'src/new.ts'];
    const first = native!.updateGraphCache({ repoRoot: repo, parseableFiles: files, cachePath });
    expect(first.totalFiles).toBe(3);
    expect(first.reparsedFiles).toBe(3);
    expect(first.cacheSaved).toBe(true);

    const warm = native!.updateGraphCache({ repoRoot: repo, parseableFiles: files, cachePath });
    expect(warm.reparsedFiles).toBe(0);
    expect(warm.cacheHits).toBe(3);

    const a = first.files.find((f) => f.path === 'src/a.ts');
    expect(a?.exports).toEqual(['a']);
  });

  nativeIt('updateGraphCache carries @prune-watch globs through the bincode cache', () => {
    write('src/watched.test.ts', '// @prune-watch docs/**\nexport const w = 1;\n');
    const cachePath = join(repo, '.fast-test-prune', 'graph-watch.bin');
    const files = ['src/watched.test.ts'];
    const first = native!.updateGraphCache({ repoRoot: repo, parseableFiles: files, cachePath });
    expect(first.files[0]?.watchGlobs).toEqual(['docs/**']);
    // Warm round-trip: the globs survive the bincode cache.
    const warm = native!.updateGraphCache({ repoRoot: repo, parseableFiles: files, cachePath });
    expect(warm.reparsedFiles).toBe(0);
    expect(warm.files[0]?.watchGlobs).toEqual(['docs/**']);
  });
});

describe('native parity: computeCoChange', () => {
  let repo: string;
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const write = (file: string, content: string): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };
  const commit = (files: Record<string, string>, message: string): void => {
    for (const [file, content] of Object.entries(files)) write(file, content);
    git(['add', '.']);
    git(['commit', '-q', '-m', message]);
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-native-cochange-'));
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'commit.gpgsign', 'false']);
    commit(
      { 'src/a.ts': 'export const a = 1;\n', 'test/a.test.ts': 'test("a", () => {});\n' },
      'c1',
    );
    commit({ 'src/a.ts': 'export const a = 2;\n' }, 'c2');
    commit(
      { 'src/b.ts': 'export const b = 1;\n', 'test/b.test.ts': 'test("b", () => {});\n' },
      'c3',
    );
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const normalizeEdges = (
    edges: Map<string, CoChangeTarget[]>,
  ): Record<string, { target: string; confidence: number }[]> =>
    Object.fromEntries(
      [...edges]
        .map(([source, targets]): [string, { target: string; confidence: number }[]] => [
          source,
          [...targets]
            .map((t) => ({ target: t.target, confidence: Number(t.confidence.toFixed(5)) }))
            .sort((a, b) => a.target.localeCompare(b.target)),
        ])
        .sort((aEntry, bEntry) => aEntry[0].localeCompare(bEntry[0])),
    );

  nativeIt('co-change edges match the TS git-subprocess fallback', () => {
    const ts = computeCoChange(repo);
    const rust = computeCoChangeNative(repo);
    expect(ts).not.toBeNull();
    expect(rust).not.toBeNull();
    expect(normalizeEdges(rust!.edges)).toEqual(normalizeEdges(ts!.edges));
  });
});
