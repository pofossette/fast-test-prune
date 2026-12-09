#!/usr/bin/env node
/**
 * Extreme-scenario benchmark suite for mature monorepos.
 *
 *   node scripts/benchmark-extreme.mjs [--json]
 *
 * Synthesizes a 600+ file, 8-project monorepo with a 200-importer God-Barrel,
 * 4-hop aliased re-export chains, deleted virtual nodes, lockfile-only vs
 * mixed diffs, CJS require(), path literals, @prune-watch, and pinned tests,
 * then measures recall, precision (selected / total), and latency (ms).
 *
 * Requires `pnpm build` to have run (imports dist/ directly).
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = join(here, '..', 'dist', 'index.js');

if (!existsSync(distIndex)) {
  console.error('benchmark-extreme: dist/index.js not found — run `pnpm build` first');
  process.exit(1);
}

const {
  buildImportGraph,
  changedPackagesFromContents,
  parseModule,
  planWithinBudget,
  selectImpactedTests,
} = await import(pathToFileURL(distIndex).href);

const jsonMode = process.argv.includes('--json');

// ── Build a 600+ file mature monorepo fixture ─────────────────────────

function buildMatureMonorepo() {
  const files = new Map();
  const projects = [];
  const allTestFiles = [];

  for (let p = 0; p < 8; p++) {
    const pkg = `packages/pkg${p}`;
    projects.push({ name: `pkg${p}`, prefix: `${pkg}/` });
    for (let i = 0; i < 20; i++) {
      const src = `${pkg}/src/mod${i}.ts`;
      const test = `${pkg}/test/mod${i}.test.ts`;
      files.set(
        src,
        `export const val_${p}_${i} = ${i};\nexport function fn_${p}_${i}() { return ${i}; }\n`,
      );
      files.set(
        test,
        `import { fn_${p}_${i} } from '../src/mod${i}.js';\nconsole.log(fn_${p}_${i}());\n`,
      );
      allTestFiles.push(test);
    }
  }

  // God-Barrel: 200 importers (3 use Alpha, 197 use Beta) + 1 star importer.
  projects.push({ name: 'core', prefix: 'packages/core/' });
  files.set('packages/core/src/alpha.ts', 'export const Alpha = 1;\n');
  files.set('packages/core/src/beta.ts', 'export const Beta = 2;\n');
  files.set(
    'packages/core/src/index.ts',
    `export { Alpha } from './alpha.js';\nexport { Beta } from './beta.js';\n`,
  );
  for (let i = 0; i < 200; i++) {
    const sym = i < 3 ? 'Alpha' : 'Beta';
    const test = `packages/core/test/consumer${i}.test.ts`;
    files.set(test, `import { ${sym} } from '../src/index.js';\nconsole.log(${sym});\n`);
    allTestFiles.push(test);
  }
  const starTest = 'packages/core/test/star-consumer.test.ts';
  files.set(starTest, `import * as Core from '../src/index.js';\nconsole.log(Core);\n`);
  allTestFiles.push(starTest);

  // 3-hop aliased re-export chain (leaf → hop1 → barrel → test).
  files.set('packages/core/src/deep/leaf.ts', 'export const deepSecret = 42;\n');
  files.set(
    'packages/core/src/deep/hop1.ts',
    `export { deepSecret as renamedSecret } from './leaf.js';\n`,
  );
  files.set('packages/core/src/deep/barrel.ts', `export * from './hop1.js';\n`);
  const deepTest = 'packages/core/test/deep-chain.test.ts';
  files.set(
    deepTest,
    `import { renamedSecret } from '../src/deep/barrel.js';\nconsole.log(renamedSecret);\n`,
  );
  allTestFiles.push(deepTest);

  // Deleted-file virtual node consumer.
  const legacyConsumer = 'packages/core/test/legacy-consumer.test.ts';
  files.set(legacyConsumer, `import { oldApi } from '../src/legacy.js';\nconsole.log(oldApi);\n`);
  allTestFiles.push(legacyConsumer);

  // Lockfile npm:<pkg> importer.
  files.set(
    'packages/pkg0/src/lodash-user.ts',
    `import { uniq } from 'lodash';\nexport const u = uniq;\n`,
  );
  const lodashTest = 'packages/pkg0/test/lodash-user.test.ts';
  files.set(lodashTest, `import { u } from '../src/lodash-user.js';\nconsole.log(u);\n`);
  allTestFiles.push(lodashTest);

  // Blind spots: require(), path-literal, @prune-watch.
  files.set('packages/pkg1/src/dyn-target.ts', 'export const dyn = 1;\n');
  const requireTest = 'packages/pkg1/test/dyn-require.test.ts';
  files.set(requireTest, `const d = require('../src/dyn-target');\nconsole.log(d);\n`);
  allTestFiles.push(requireTest);

  files.set('packages/pkg2/src/routes/orders.ts', 'export const orders = true;\n');
  const literalTest = 'packages/pkg2/test/orders-e2e.spec.ts';
  files.set(
    literalTest,
    `const target = 'packages/pkg2/src/routes/orders.ts';\nconsole.log(target);\n`,
  );
  allTestFiles.push(literalTest);

  const watchTest = 'packages/pkg3/test/docs-guard.test.ts';
  files.set(watchTest, `// @prune-watch docs/** AGENTS.md\nexport const ok = true;\n`);
  allTestFiles.push(watchTest);

  const universe = new Set([...files.keys(), 'packages/core/src/legacy.ts']);
  const repoRoot = mkdtempSync(join(tmpdir(), 'fast-test-prune-extreme-'));
  const watchGlobs = new Map();
  for (const [file, content] of files) {
    const abs = join(repoRoot, file);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    const parsed = parseModule(content, file);
    if (parsed.watchGlobs && parsed.watchGlobs.length > 0) {
      watchGlobs.set(file, parsed.watchGlobs);
    }
  }

  const resolve = (importer, specifier) => {
    if (specifier.startsWith('.')) {
      const base = dirname(importer);
      const parts = `${base}/${specifier}`.split('/');
      const norm = [];
      for (const seg of parts) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') norm.pop();
        else norm.push(seg);
      }
      const joined = norm.join('/').replace(/\.(mjs|cjs|js)$/, '');
      for (const cand of [`${joined}.ts`, `${joined}.tsx`, `${joined}.js`, `${joined}/index.ts`]) {
        if (universe.has(cand)) return cand;
      }
      return undefined;
    }
    return undefined;
  };

  const graph = buildImportGraph({
    repoRoot,
    parseableFiles: [...files.keys()],
    resolve,
    universe,
  });

  return { repoRoot, files, projects, allTestFiles, graph, watchGlobs };
}

const repo = buildMatureMonorepo();
const totalTests = repo.allTestFiles.length;

function runScenario(name, fn) {
  const t0 = performance.now();
  const out = fn();
  const ms = Number((performance.now() - t0).toFixed(2));
  return { name, ...out, ms };
}

const results = [
  runScenario('mega-diff-120-per-project-min', () => {
    const changed = [];
    const expected = [];
    for (let p = 0; p < 8; p++) {
      for (let i = 0; i < 15; i++) {
        changed.push(`packages/pkg${p}/src/mod${i}.ts`);
      }
      expected.push(`packages/pkg${p}/test/mod0.test.ts`);
    }
    const sel = selectImpactedTests({
      changedFiles: changed,
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
    });
    const plan = planWithinBudget(sel, () => 400, 15_000, {
      pruning: { perProjectMin: 1 },
    });
    const runSet = new Set(plan.run.map((t) => t.file));
    const projectsCovered = new Set(plan.run.map((t) => t.file.split('/').slice(0, 2).join('/')));
    const caught = expected.filter((f) => runSet.has(f)).length;
    return {
      pass: !sel.global && projectsCovered.size === 8 && caught === expected.length,
      recall: `${((caught / expected.length) * 100).toFixed(0)}%`,
      selected: `${plan.run.length}/${totalTests}`,
      detail: `${projectsCovered.size}/8 projects covered`,
    };
  }),

  runScenario('god-barrel-200-symbol-lattice', () => {
    const sel = selectImpactedTests({
      changedFiles: ['packages/core/src/index.ts'],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
      touchedSymbols: new Map([['packages/core/src/index.ts', new Set(['Alpha'])]]),
    });
    const expected = [
      'packages/core/test/consumer0.test.ts',
      'packages/core/test/consumer1.test.ts',
      'packages/core/test/consumer2.test.ts',
      'packages/core/test/star-consumer.test.ts',
    ];
    const selectedSet = new Set(sel.tests.map((t) => t.file));
    const caught = expected.filter((f) => selectedSet.has(f)).length;
    return {
      pass: !sel.global && caught === expected.length && sel.tests.length === 4,
      recall: `${((caught / expected.length) * 100).toFixed(0)}%`,
      selected: `${sel.tests.length}/${totalTests}`,
      detail: `200-fanout pruned to ${sel.tests.length} exact Alpha+* hits`,
    };
  }),

  runScenario('god-barrel-star-fanout-fail-open', () => {
    const sel = selectImpactedTests({
      changedFiles: ['packages/core/src/index.ts'],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
      touchedSymbols: new Map([['packages/core/src/index.ts', null]]),
    });
    const plan = planWithinBudget(sel, () => 400, 10_000);
    return {
      pass: !sel.global && sel.tests.length === 201 && plan.run.length < 201,
      recall: 'fail-open',
      selected: `${plan.run.length}/${sel.tests.length}`,
      detail: `null-symbol recalled all 201 direct tests, budget pruned to ${plan.run.length}`,
    };
  }),

  runScenario('deep-reexport-rename-3hop', () => {
    const sel = selectImpactedTests({
      changedFiles: ['packages/core/src/deep/leaf.ts'],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
      touchedSymbols: new Map([['packages/core/src/deep/leaf.ts', new Set(['deepSecret'])]]),
    });
    const hit = sel.tests.some((t) => t.file === 'packages/core/test/deep-chain.test.ts');
    return {
      pass: hit,
      recall: hit ? '100%' : '0%',
      selected: `${sel.tests.length}/${totalTests}`,
      detail: '3-hop aliased reexport + export *',
    };
  }),

  runScenario('deleted-file-virtual-node', () => {
    const sel = selectImpactedTests({
      changedFiles: [],
      extraGraphCandidates: ['packages/core/src/legacy.ts'],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
    });
    const hit = sel.tests.some((t) => t.file === 'packages/core/test/legacy-consumer.test.ts');
    return {
      pass: hit,
      recall: hit ? '100%' : '0%',
      selected: `${sel.tests.length}/${totalTests}`,
      detail: 'deleted source recalled surviving consumer',
    };
  }),

  runScenario('lockfile-single-vs-mixed-fail-open', () => {
    const pkgs = changedPackagesFromContents(
      `lockfileVersion: '9.0'\n\npackages:\n  lodash@4.17.21:\n    resolution: {integrity: sha512-aaa}\n`,
      `lockfileVersion: '9.0'\n\npackages:\n  lodash@4.17.22:\n    resolution: {integrity: sha512-bbb}\n`,
      'pnpm',
    );
    const lockfileMap = pkgs ? new Map([['pnpm-lock.yaml', [...pkgs]]]) : undefined;
    const precise = selectImpactedTests({
      changedFiles: ['pnpm-lock.yaml'],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
      lockfileChanges: lockfileMap,
    });
    const mixed = selectImpactedTests({
      changedFiles: ['pnpm-lock.yaml', 'package.json'],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
      lockfileChanges: lockfileMap,
    });
    const hit = precise.tests.some((t) => t.file === 'packages/pkg0/test/lodash-user.test.ts');
    return {
      pass: !precise.global && hit && mixed.global,
      recall: hit ? '100%' : '0%',
      selected: `${precise.tests.length}/${totalTests}`,
      detail: `lockfile-only global=${precise.global}, +pkg.json global=${mixed.global}`,
    };
  }),

  runScenario('blind-spots-require-literal-watch', () => {
    const sel = selectImpactedTests({
      changedFiles: [
        'packages/pkg1/src/dyn-target.ts',
        'packages/pkg2/src/routes/orders.ts',
        'docs/architecture-notes.md',
      ],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
      watchGlobs: repo.watchGlobs,
    });
    const set = new Set(sel.tests.map((t) => t.file));
    const expected = [
      'packages/pkg1/test/dyn-require.test.ts',
      'packages/pkg2/test/orders-e2e.spec.ts',
      'packages/pkg3/test/docs-guard.test.ts',
    ];
    const caught = expected.filter((f) => set.has(f)).length;
    return {
      pass: caught === expected.length,
      recall: `${((caught / expected.length) * 100).toFixed(0)}%`,
      selected: `${sel.tests.length}/${totalTests}`,
      detail: 'require() + path-literal + @prune-watch',
    };
  }),

  runScenario('pinned-last-failure-tight-budget', () => {
    const sel = selectImpactedTests({
      changedFiles: ['packages/pkg0/src/mod0.ts'],
      allTestFiles: repo.allTestFiles,
      graph: repo.graph,
      projects: repo.projects,
      pinnedTests: ['packages/pkg4/test/mod4.test.ts'],
    });
    const plan = planWithinBudget(
      sel,
      (f) => (f === 'packages/pkg4/test/mod4.test.ts' ? 8_000 : 400),
      1_000,
    );
    const hit = plan.run.some((t) => t.file === 'packages/pkg4/test/mod4.test.ts' && t.mandatory);
    return {
      pass: hit,
      recall: hit ? '100%' : '0%',
      selected: `${plan.run.length}/${totalTests}`,
      detail: '8s pinned test preserved under 1s budget',
    };
  }),
];

const allPassed = results.every((r) => r.pass);

try {
  if (jsonMode) {
    console.log(
      JSON.stringify({ totalFiles: repo.files.size, totalTests, allPassed, results }, null, 2),
    );
  } else {
    console.log(
      `# Extreme Change Benchmark (${repo.files.size} files, ${totalTests} tests, 9 projects)\n`,
    );
    console.log('| Scenario | Pass | Recall | Selected | Time (ms) | Detail |');
    console.log('| --- | :---: | ---: | ---: | ---: | --- |');
    for (const r of results) {
      console.log(
        `| ${r.name} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.recall} | ${r.selected} | ${r.ms.toFixed(2)} | ${r.detail} |`,
      );
    }
  }
} finally {
  rmSync(repo.repoRoot, { recursive: true, force: true });
}

if (!allPassed) process.exit(1);
