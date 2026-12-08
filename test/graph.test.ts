import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildImportGraph,
  cachedExportsOf,
  collectDependents,
  createRelativeResolver,
  emptyGraphCache,
  type GraphCache,
  loadGraphCache,
  mergeRuntimeEdges,
  npmPackageName,
  saveGraphCache,
  updateGraphCache,
  watchGlobsFromCache,
} from '../src/core/graph.js';

let repo: string;
const write = (file: string, content: string): void => {
  mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
  writeFileSync(join(repo, file), content);
};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-graph-'));
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

function graphOf(files: Record<string, string>, extraUniverse: string[] = []) {
  const entries = Object.entries(files);
  for (const [file, content] of entries) write(file, content);
  const names = entries.map(([file]) => file);
  const universe = [...names, ...extraUniverse];
  const set = new Set(universe);
  return buildImportGraph({
    repoRoot: repo,
    parseableFiles: names,
    resolve: createRelativeResolver(set),
    universe: set,
  });
}

describe('buildImportGraph', () => {
  it('builds reverse edges with resolution candidates', () => {
    const graph = graphOf({
      'src/leaf.ts': 'export const x = 1;',
      'src/mid.ts': 'import { x } from "./leaf";\nexport const y = x;',
      'test/leaf.test.ts': 'import { y } from "../src/mid";\ntest("t", () => {});',
    });
    const mid = graph.reverse.get('src/mid.ts');
    expect(mid).toHaveLength(1);
    expect(mid![0]!.importer).toBe('test/leaf.test.ts');
    const leaf = graph.reverse.get('src/leaf.ts');
    expect(leaf![0]!.names).toEqual(['x']);
  });

  it('keeps deleted files as virtual resolution nodes', () => {
    // 'src/gone.ts' is in the universe but not on disk — importers still resolve.
    const graph = graphOf(
      {
        'src/consumer.ts': 'import { g } from "./gone";\nexport const c = g;',
      },
      ['src/gone.ts'],
    );
    expect(graph.reverse.get('src/gone.ts')![0]!.importer).toBe('src/consumer.ts');
  });

  it('resolves index barrels and .js→.ts specifiers', () => {
    const graph = graphOf({
      'src/barrel/index.ts': 'export * from "../leaf";',
      'src/user.ts': 'import { x } from "./barrel/index.js";\nexport const u = x;',
    });
    expect(graph.reverse.get('src/barrel/index.ts')).toHaveLength(1);
  });

  it('collects path-literal weak edges from test files', () => {
    const graph = graphOf({
      'src/util.ts': 'export const u = 1;',
      'test/it.test.ts':
        'const p = "../src/util";\nimport { test } from "vitest";\ntest("t", () => {});',
    });
    const edges = graph.reverse.get('src/util.ts');
    expect(edges?.some((e) => e.kind === 'path-literal' && e.importer === 'test/it.test.ts')).toBe(
      true,
    );
  });

  it('never duplicates a literal edge when a static import covers the target', () => {
    const graph = graphOf({
      'src/util.ts': 'export const u = 1;',
      'test/it.test.ts':
        'import { u } from "../src/util";\nconst p = "../src/util";\nimport { test } from "vitest";\ntest("t", () => {});',
    });
    const edges = graph.reverse.get('src/util.ts');
    expect(edges?.filter((e) => e.importer === 'test/it.test.ts')).toHaveLength(1);
    expect(edges?.[0]?.kind).toBe('import');
  });
});

describe('collectDependents: barrel symbol propagation', () => {
  it('propagates touched symbols through export * from barrels', () => {
    const graph = graphOf({
      'src/leaf.ts': 'export const Foo = 1;\nexport const Bar = 2;',
      'src/barrel.ts': 'export * from "./leaf";',
      'test/foo.test.ts': 'import { Foo } from "../src/barrel";\ntest("f", () => {});',
      'test/bar.test.ts': 'import { Bar } from "../src/barrel";\ntest("b", () => {});',
    });
    const hits = collectDependents(graph, ['src/leaf.ts'], {
      maxHops: 3,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map([['src/leaf.ts', new Set(['Foo'])]]),
    });
    expect(hits.has('test/foo.test.ts')).toBe(true);
    expect(hits.has('test/bar.test.ts')).toBe(false);
    // The barrel itself is a hit (symbols propagate through it).
    expect(hits.get('src/barrel.ts')?.hops).toBe(1);
  });

  it('maps re-export renames: export { a as b } from', () => {
    const graph = graphOf({
      'src/leaf.ts': 'export const a = 1;',
      'src/named.ts': 'export { a as renamed } from "./leaf";',
      'test/user.test.ts': 'import { renamed } from "../src/named";\ntest("u", () => {});',
      'test/other.test.ts': 'import { other } from "../src/other";\ntest("o", () => {});',
    });
    const hits = collectDependents(graph, ['src/leaf.ts'], {
      maxHops: 3,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map([['src/leaf.ts', new Set(['a'])]]),
    });
    expect(hits.has('test/user.test.ts')).toBe(true);
  });

  it('drops the symbol filter at plain import consumers', () => {
    const graph = graphOf({
      'src/leaf.ts': 'export const Foo = 1;\nexport const Bar = 2;',
      'src/consumer.ts': 'import { Foo } from "./leaf";\nexport const c = Foo;',
      'test/consumer.test.ts': 'import { c } from "../src/consumer";\ntest("c", () => {});',
    });
    const hits = collectDependents(graph, ['src/leaf.ts'], {
      maxHops: 3,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map([['src/leaf.ts', new Set(['Foo'])]]),
    });
    expect(hits.has('src/consumer.ts')).toBe(true);
    expect(hits.has('test/consumer.test.ts')).toBe(true);
    expect(hits.get('test/consumer.test.ts')?.symbolFiltered).toBe(true);
  });

  it('honours the hop limit', () => {
    const graph = graphOf({
      'src/a.ts': 'export const a = 1;',
      'src/b.ts': 'import { a } from "./a"; export const b = a;',
      'src/c.ts': 'import { b } from "./b"; export const c = b;',
      'test/c.test.ts': 'import { c } from "../src/c"; test("c", () => {});',
    });
    const hits = collectDependents(graph, ['src/a.ts'], {
      maxHops: 2,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map(),
    });
    expect(hits.has('src/b.ts')).toBe(true);
    expect(hits.has('src/c.ts')).toBe(true);
    expect(hits.has('test/c.test.ts')).toBe(false); // hop 3 exceeds limit
  });

  it('caps high fan-out round-robin across project buckets, tests exempt', () => {
    const files: Record<string, string> = { 'src/hot.ts': 'export const hot = 1;' };
    for (let i = 0; i < 8; i++) {
      files[`pkg-a/file-${i}.ts`] = `import { hot } from "../src/hot"; export const x${i} = hot;`;
      files[`pkg-b/file-${i}.ts`] = `import { hot } from "../src/hot"; export const y${i} = hot;`;
    }
    files['pkg-z/hot.test.ts'] = 'import { hot } from "../src/hot"; test("h", () => {});';
    const graph = graphOf(files);
    const hits = collectDependents(graph, ['src/hot.ts'], {
      maxHops: 1,
      fanOutThreshold: 3,
      fanOutNeighborCap: 4,
      touchedSymbols: new Map(),
    });
    const pkgA = [...hits.keys()].filter((f) => f.startsWith('pkg-a/')).length;
    const pkgB = [...hits.keys()].filter((f) => f.startsWith('pkg-b/')).length;
    // Round-robin: both buckets get a share, total capped at 4.
    expect(pkgA).toBe(2);
    expect(pkgB).toBe(2);
    // Test files are never capped away.
    expect(hits.has('pkg-z/hot.test.ts')).toBe(true);
  });

  it('merges multi-source arrivals as a symbol lattice, not min-hops only', () => {
    // Two changed files hit the same barrel: a narrow {Foo} arrival and a '*'
    // arrival. The second arrival carries unseen symbols ('*' vs {Foo}) and
    // must re-expand the barrel even though its hops are not shorter.
    const graph = graphOf({
      'src/leaf.ts': 'export const Foo = 1;',
      'src/other.ts': 'export const Baz = 3;',
      'src/barrel.ts': 'export * from "./leaf";\nexport * from "./other";',
      'test/foo.test.ts': 'import { Foo } from "../src/barrel";\ntest("f", () => {});',
      'test/baz.test.ts': 'import { Baz } from "../src/barrel";\ntest("b", () => {});',
    });
    const hits = collectDependents(graph, ['src/leaf.ts', 'src/other.ts'], {
      maxHops: 3,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map<string, Set<string> | null>([
        ['src/leaf.ts', new Set(['Foo'])],
        ['src/other.ts', null],
      ]),
    });
    expect(hits.has('test/foo.test.ts')).toBe(true);
    expect(hits.has('test/baz.test.ts')).toBe(true);
  });

  it('merges disjoint symbol sets ({Foo} + {Bar}) hitting the same barrel', () => {
    // {Foo} then {Bar} arriving at the barrel: neither arrival is redundant,
    // and only the delta symbols propagate downstream.
    const graph = graphOf({
      'src/leaf-a.ts': 'export const Foo = 1;',
      'src/leaf-b.ts': 'export const Bar = 2;',
      'src/barrel.ts': 'export * from "./leaf-a";\nexport * from "./leaf-b";',
      'test/foo.test.ts': 'import { Foo } from "../src/barrel";\ntest("f", () => {});',
      'test/bar.test.ts': 'import { Bar } from "../src/barrel";\ntest("b", () => {});',
    });
    const hits = collectDependents(graph, ['src/leaf-a.ts', 'src/leaf-b.ts'], {
      maxHops: 3,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map([
        ['src/leaf-a.ts', new Set(['Foo'])],
        ['src/leaf-b.ts', new Set(['Bar'])],
      ]),
    });
    expect(hits.has('test/foo.test.ts')).toBe(true);
    expect(hits.has('test/bar.test.ts')).toBe(true);
  });

  it('never traverses runtime edges (isolated runtime-only channel)', () => {
    // Even with a '*' symbol set, runtime edges must not participate in the
    // dependency traversal — they would destroy barrel symbol denoising.
    const graph: ReturnType<typeof graphOf> = {
      reverse: new Map([
        [
          'src/leaf.ts',
          [
            { importer: 'test/a.test.ts', names: ['Foo'], kind: 'import' },
            { importer: 'test/b.test.ts', names: '*', kind: 'runtime' },
          ],
        ],
      ]),
      files: new Set(),
    };
    const hits = collectDependents(graph, ['src/leaf.ts'], {
      maxHops: 3,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map(),
    });
    expect(hits.has('test/a.test.ts')).toBe(true);
    expect(hits.has('test/b.test.ts')).toBe(false);
  });

  it('traverses path-literal edges once (terminal, no literal→literal chaining)', () => {
    const graph: ReturnType<typeof graphOf> = {
      reverse: new Map([
        [
          'src/helper.ts',
          [
            { importer: 'test/it.test.ts', names: '*', kind: 'path-literal' },
            { importer: 'src/consumer.ts', names: ['h'], kind: 'import' },
          ],
        ],
        ['test/it.test.ts', [{ importer: 'test/other.test.ts', names: '*', kind: 'path-literal' }]],
        ['src/consumer.ts', [{ importer: 'test/consumer.test.ts', names: ['c'], kind: 'import' }]],
      ]),
      files: new Set(),
    };
    const hits = collectDependents(graph, ['src/helper.ts'], {
      maxHops: 3,
      fanOutThreshold: 25,
      fanOutNeighborCap: 50,
      touchedSymbols: new Map(),
    });
    // Literal hop lands and is marked terminal.
    expect(hits.get('test/it.test.ts')?.viaLiteral).toBe(true);
    // A literal arrival may still traverse a static import hop.
    expect(hits.has('src/consumer.ts')).toBe(true);
    expect(hits.has('test/consumer.test.ts')).toBe(true);
    // ...but never another literal edge (literal→literal chaining).
    expect(hits.has('test/other.test.ts')).toBe(false);
  });
});

describe('incremental cache', () => {
  it('reuses unchanged entries and re-parses on mtime/size change', () => {
    write('cache/a.ts', 'import { x } from "./leaf-x";\nexport const a = x;');
    write('cache/leaf-x.ts', 'export const x = 1;');
    const files = ['cache/a.ts', 'cache/leaf-x.ts'];
    const universe = new Set(files);
    const resolve = createRelativeResolver(universe);
    const cache = emptyGraphCache();
    updateGraphCache({ repoRoot: repo, cache, parseableFiles: files, resolve, universe });

    expect(cache.files['cache/a.ts']?.edges).toHaveLength(1);
    const mtimeBefore = cache.files['cache/a.ts']?.mtimeMs;

    // No change → entry reused (mtimes equal after re-write of same content
    // forced with new mtime triggers re-parse).
    const again = updateGraphCache({
      repoRoot: repo,
      cache,
      parseableFiles: files,
      resolve,
      universe,
    });
    expect(again.reverse.get('cache/leaf-x.ts')).toHaveLength(1);

    // Content change → re-parse picks up new edge.
    write(
      'cache/a.ts',
      'import { x } from "./leaf-x";\nimport { y } from "./leaf-y";\nexport const a = x + y;',
    );
    write('cache/leaf-y.ts', 'export const y = 2;');
    universe.add('cache/leaf-y.ts');
    updateGraphCache({
      repoRoot: repo,
      cache,
      parseableFiles: [...files, 'cache/leaf-y.ts'],
      resolve,
      universe,
    });
    expect(cache.files['cache/a.ts']?.edges).toHaveLength(2);
    expect(cache.files['cache/a.ts']?.mtimeMs).not.toBe(mtimeBefore);
  });

  it('caches exported symbols and backfills entries missing them', () => {
    write('exp/a.ts', 'export const a = 1;\nexport const z = 2;');
    const files = ['exp/a.ts'];
    const universe = new Set(files);
    const resolve = createRelativeResolver(universe);
    const cache = emptyGraphCache();
    updateGraphCache({ repoRoot: repo, cache, parseableFiles: files, resolve, universe });

    expect(cache.files['exp/a.ts']?.exports).toEqual(['a', 'z']);
    const exportsOf = cachedExportsOf(cache);
    expect(exportsOf('exp/a.ts')).toEqual(new Set(['a', 'z']));
    expect(exportsOf('exp/missing.ts')).toBeUndefined();

    // Entries written by older versions lack exports: they re-parse once
    // (even with matching mtime/size) and stay warm afterwards.
    const entry = cache.files['exp/a.ts']!;
    delete entry.exports;
    updateGraphCache({ repoRoot: repo, cache, parseableFiles: files, resolve, universe });
    expect(cache.files['exp/a.ts']?.exports).toEqual(['a', 'z']);
  });

  it('caches @prune-watch globs and backfills entries missing them', () => {
    write('watch/watched.test.ts', '// @prune-watch docs/** AGENTS.md\nexport const w = 1;');
    write('watch/plain.ts', 'export const p = 1;');
    const files = ['watch/watched.test.ts', 'watch/plain.ts'];
    const universe = new Set(files);
    const resolve = createRelativeResolver(universe);
    const cache = emptyGraphCache();
    updateGraphCache({ repoRoot: repo, cache, parseableFiles: files, resolve, universe });

    expect(cache.files['watch/watched.test.ts']?.watchGlobs).toEqual(['docs/**', 'AGENTS.md']);
    expect(cache.files['watch/plain.ts']?.watchGlobs).toEqual([]);
    expect(watchGlobsFromCache(cache)).toEqual(
      new Map([['watch/watched.test.ts', ['docs/**', 'AGENTS.md']]]),
    );

    // Entries written by older versions lack watchGlobs: they re-parse once
    // (even with matching mtime/size) and stay warm afterwards.
    const entry = cache.files['watch/watched.test.ts']!;
    delete entry.watchGlobs;
    updateGraphCache({ repoRoot: repo, cache, parseableFiles: files, resolve, universe });
    expect(cache.files['watch/watched.test.ts']?.watchGlobs).toEqual(['docs/**', 'AGENTS.md']);
  });

  it('runtime edges survive re-parsing and load/save round-trip', () => {
    write('rt/test.ts', 'import "./base";\ntest("t", () => {});');
    write('rt/base.ts', 'export const base = 1;');
    write('rt/dyn.ts', 'export const dyn = 2;');
    const files = ['rt/test.ts', 'rt/base.ts', 'rt/dyn.ts'];
    const universe = new Set(files);
    const cache: GraphCache = emptyGraphCache();
    updateGraphCache({
      repoRoot: repo,
      cache,
      parseableFiles: files,
      resolve: createRelativeResolver(universe),
      universe,
    });
    const added = mergeRuntimeEdges(
      cache,
      [{ importer: 'rt/test.ts', target: 'rt/dyn.ts' }],
      universe,
    );
    expect(added).toBe(1);

    const graph = updateGraphCache({
      repoRoot: repo,
      cache,
      parseableFiles: files,
      resolve: createRelativeResolver(universe),
      universe,
    });
    const dynEdge = graph.reverse.get('rt/dyn.ts')?.find((e) => e.kind === 'runtime');
    expect(dynEdge?.importer).toBe('rt/test.ts');

    // Round-trip through disk.
    const cachePath = join(repo, 'graph.json');
    saveGraphCache(cachePath, cache);
    const loaded = loadGraphCache(cachePath);
    expect(loaded.files['rt/test.ts']?.edges.some((e) => e.runtime)).toBe(true);
  });

  it('runtime edges are overwritten per importer on each run', () => {
    const cache: GraphCache = emptyGraphCache();
    const universe = new Set(['a.ts', 'b.ts', 'c.ts']);
    cache.files['a.ts'] = { mtimeMs: 1, size: 1, edges: [] };
    const edge = { importer: 'a.ts', target: 'b.ts' };
    expect(mergeRuntimeEdges(cache, [edge], universe)).toBe(1);
    // Re-recorded wholesale per importer: the same edge counts as added
    // again, and stale observations for that importer are dropped.
    expect(mergeRuntimeEdges(cache, [edge], universe)).toBe(1);
    expect(mergeRuntimeEdges(cache, [{ importer: 'a.ts', target: 'c.ts' }], universe)).toBe(1);
    expect(cache.files['a.ts']?.edges.filter((e) => e.runtime).map((e) => e.target)).toEqual([
      'c.ts',
    ]);
  });

  it('mergeRuntimeEdges skips targets already covered by static edges', () => {
    const cache: GraphCache = emptyGraphCache();
    const universe = new Set(['a.ts', 'b.ts']);
    cache.files['a.ts'] = {
      mtimeMs: 1,
      size: 1,
      edges: [{ target: 'b.ts', names: ['b'], kind: 'import' }],
    };
    expect(mergeRuntimeEdges(cache, [{ importer: 'a.ts', target: 'b.ts' }], universe)).toBe(0);
    expect(cache.files['a.ts']?.edges.some((e) => e.runtime)).toBe(false);
  });

  it('caches path-literal edges alongside static edges', () => {
    write(
      'lit/test/it.test.ts',
      'const p = "../helper";\nimport { test } from "vitest";\ntest("t", () => {});',
    );
    write('lit/helper.ts', 'export const h = 1;');
    const files = ['lit/test/it.test.ts', 'lit/helper.ts'];
    const universe = new Set(files);
    const cache: GraphCache = emptyGraphCache();
    updateGraphCache({
      repoRoot: repo,
      cache,
      parseableFiles: files,
      resolve: createRelativeResolver(universe),
      universe,
    });
    expect(
      cache.files['lit/test/it.test.ts']?.edges.some(
        (e) => e.kind === 'path-literal' && e.target === 'lit/helper.ts',
      ),
    ).toBe(true);
  });

  it('a corrupt cache file degrades to an empty cache', () => {
    const cachePath = join(repo, 'corrupt.json');
    writeFileSync(cachePath, '{not json');
    expect(loadGraphCache(cachePath)).toEqual(emptyGraphCache());
  });
});

describe('npm:<pkg> virtual edges', () => {
  it('records bare external imports as npm virtual nodes', () => {
    const graph = graphOf({
      'src/util.ts': 'import _ from "lodash";\nexport const u = 1;',
      'test/it.test.ts':
        'import { core } from "@scope/core/sub";\nimport { test } from "vitest";\ntest("t", () => {});',
    });
    const lodash = graph.reverse.get('npm:lodash');
    expect(lodash?.map((e) => e.importer)).toEqual(['src/util.ts']);
    const scoped = graph.reverse.get('npm:@scope/core');
    expect(scoped?.map((e) => e.importer)).toEqual(['test/it.test.ts']);
    expect(scoped?.[0]?.names).toBe('*');
    expect(graph.reverse.get('npm:vitest')?.map((e) => e.importer)).toEqual(['test/it.test.ts']);
    // Relative imports never become npm edges.
    expect([...graph.reverse.keys()].filter((k) => k.startsWith('npm:./')).length).toBe(0);
  });

  it('marks type-only package imports as typeOnly npm edges', () => {
    const graph = graphOf({
      'src/types.ts': 'import type { T } from "lodash";\nexport type { T };',
    });
    expect(graph.reverse.get('npm:lodash')?.[0]?.typeOnly).toBe(true);
  });

  it('survives the incremental cache round-trip (graphFromCache keeps npm nodes)', () => {
    write('npm/a.ts', 'import _ from "lodash";\nexport const a = 1;');
    const files = ['npm/a.ts'];
    const universe = new Set(files);
    const cache: GraphCache = emptyGraphCache();
    const resolve = createRelativeResolver(universe);
    updateGraphCache({ repoRoot: repo, cache, parseableFiles: files, resolve, universe });
    expect(cache.files['npm/a.ts']?.edges.some((e) => e.target === 'npm:lodash')).toBe(true);

    const cachePath = join(repo, 'npm-graph.json');
    saveGraphCache(cachePath, cache);
    const loaded = loadGraphCache(cachePath);
    const graph = updateGraphCache({
      repoRoot: repo,
      cache: loaded,
      parseableFiles: files,
      resolve,
      universe,
    });
    expect(graph.reverse.get('npm:lodash')?.[0]?.importer).toBe('npm/a.ts');
  });

  it('npmPackageName splits bare specifiers and rejects non-packages', () => {
    expect(npmPackageName('lodash')).toBe('lodash');
    expect(npmPackageName('lodash/fp')).toBe('lodash');
    expect(npmPackageName('@scope/pkg')).toBe('@scope/pkg');
    expect(npmPackageName('@scope/pkg/sub/path')).toBe('@scope/pkg');
    expect(npmPackageName('./rel')).toBeNull();
    expect(npmPackageName('../rel')).toBeNull();
    expect(npmPackageName('/abs')).toBeNull();
    expect(npmPackageName('node:fs')).toBeNull();
    expect(npmPackageName('#internal')).toBeNull();
    expect(npmPackageName('https://x/y')).toBeNull();
    expect(npmPackageName('@scope')).toBeNull();
  });
});
