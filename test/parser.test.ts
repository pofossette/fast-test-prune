import { describe, expect, it } from 'vitest';

import {
  extractExportedSymbols,
  extractTouchedBySpans,
  extractTouchedExportedSymbols,
  extractWatchGlobs,
  parseModule,
  topLevelStatementSpans,
} from '../src/core/parser.js';

describe('parseModule: static imports', () => {
  it('extracts default, named, aliased and namespace imports', () => {
    const parsed = parseModule(`
import defaultExport from './a';
import { b } from './b';
import { c as d } from './c';
import * as ns from './ns';
import './side-effect';
    `);
    const bySpec = new Map(parsed.imports.map((i) => [i.specifier, i]));
    expect(bySpec.get('./a')?.names).toEqual(['default']);
    expect(bySpec.get('./a')?.kind).toBe('import');
    expect(bySpec.get('./b')?.names).toEqual(['b']);
    expect(bySpec.get('./c')?.names).toEqual(['c']);
    expect(bySpec.get('./ns')?.names).toBe('*');
    expect(bySpec.get('./side-effect')?.names).toBe('*');
  });

  it('handles combined default + named imports', () => {
    const parsed = parseModule(`import def, { x, y as z } from './combo';`);
    expect(parsed.imports[0]?.names).toEqual(['default', 'x', 'y']);
  });

  it('ignores imports inside comments and string fixtures', () => {
    const parsed = parseModule(`
// import { ghost } from './ghost';
/* import { ghost2 } from './ghost2'; */
const fixture = "import { ghost3 } from './ghost3'";
import { real } from './real';
    `);
    expect(parsed.imports).toHaveLength(1);
    expect(parsed.imports[0]?.specifier).toBe('./real');
  });
});

describe('parseModule: dynamic import and mocks', () => {
  it('extracts dynamic import() specifiers', () => {
    const parsed = parseModule(`
export async function load() {
  const mod = await import('./lazy');
  return mod.default;
}
    `);
    expect(parsed.imports).toEqual([{ specifier: './lazy', names: '*', kind: 'dynamic' }]);
  });

  it('extracts vi.mock / vi.importActual / jest.mock', () => {
    const parsed = parseModule(`
import { vi } from 'vitest';
vi.mock('./mocked');
vi.importActual('./actual');
jest.mock('./jest-mocked');
vi.doMock('./do-mocked');
vi.importMock('./import-mocked');
    `);
    const specs = parsed.imports.map((i) => [i.specifier, i.kind]);
    expect(specs).toEqual([
      ['vitest', 'import'],
      ['./mocked', 'mock'],
      ['./actual', 'mock'],
      ['./jest-mocked', 'mock'],
      ['./do-mocked', 'mock'],
      ['./import-mocked', 'mock'],
    ]);
  });
});

describe('parseModule: re-exports', () => {
  it('handles export * from (barrel)', () => {
    const parsed = parseModule(`export * from './leaf';`);
    expect(parsed.imports).toEqual([{ specifier: './leaf', names: '*', kind: 'reexport-all' }]);
  });

  it('handles export * as ns from', () => {
    const parsed = parseModule(`export * as ns from './leaf';`);
    expect(parsed.imports).toEqual([{ specifier: './leaf', names: '*', kind: 'reexport-all' }]);
  });

  it('handles export { a as b } from with imported→exported mapping', () => {
    const parsed = parseModule(`export { a as b, c } from './leaf';`);
    expect(parsed.imports).toHaveLength(1);
    expect(parsed.imports[0]?.kind).toBe('reexport');
    expect(parsed.imports[0]?.names).toEqual(['a', 'c']);
    expect(parsed.imports[0]?.reexports).toEqual({ a: 'b', c: 'c' });
  });

  it('handles type re-exports', () => {
    const parsed = parseModule(`export type { Foo } from './types';`);
    expect(parsed.imports[0]?.kind).toBe('reexport');
    expect(parsed.imports[0]?.names).toEqual(['Foo']);
  });

  it('extracts static require() and jest.requireActual() calls', () => {
    const parsed = parseModule(`
      const React = require('react');
      const helper = require('./helper');
      const actual = jest.requireActual('./actual');
    `);
    expect(parsed.imports).toEqual([
      { specifier: 'react', names: '*', kind: 'dynamic' },
      { specifier: './helper', names: '*', kind: 'dynamic' },
      { specifier: './actual', names: '*', kind: 'mock' },
    ]);
  });
});

describe('extractExportedSymbols', () => {
  it('collects declarations, export lists and default', () => {
    const symbols = extractExportedSymbols(`
export const a = 1;
export function b() {}
export class C {}
export interface I {}
export type T = string;
export enum E { A }
const d = 1;
export { d as renamed };
export default function main() {}
    `);
    expect(symbols).toEqual(new Set(['a', 'b', 'C', 'I', 'T', 'E', 'renamed', 'default']));
  });

  it('collects destructured variable exports', () => {
    const symbols = extractExportedSymbols(`export const { x, y } = point();`);
    expect(symbols).toEqual(new Set(['x', 'y']));
  });

  it('returns empty set for a pure re-export barrel', () => {
    expect(extractExportedSymbols(`export * from './leaf';`)).toEqual(new Set());
  });
});

describe('extractTouchedExportedSymbols', () => {
  const exported = new Set(['foo', 'bar']);

  it('attributable diff narrows to mentioned exports', () => {
    const diff = `@@ -1,3 +1,3 @@\n-const x = foo(1)\n+const x = foo(2)`;
    expect(extractTouchedExportedSymbols(diff, exported)).toEqual(new Set(['foo']));
  });

  it('returns null when no exported identifier appears', () => {
    const diff = `@@ -1 +1 @@\n-const a = 1\n+const a = 2`;
    expect(extractTouchedExportedSymbols(diff, exported)).toBeNull();
  });

  it('returns null when a hunk context names a private declaration', () => {
    const diff = `@@ -10,2 +10,2 @@ function helper() {\n-foo()\n+foo(2)`;
    expect(extractTouchedExportedSymbols(diff, exported)).toBeNull();
  });

  it('returns null for an empty export set (pure barrel)', () => {
    expect(extractTouchedExportedSymbols('anything', new Set())).toBeNull();
  });
});

describe('extractWatchGlobs (`// @prune-watch` header annotations)', () => {
  it('extracts space- and comma-separated globs from one line', () => {
    const parsed = parseModule(`// @prune-watch docs/** AGENTS.md, packages/foo/src/**
import { x } from './mod';
    `);
    expect(parsed.watchGlobs).toEqual(['docs/**', 'AGENTS.md', 'packages/foo/src/**']);
  });

  it('supports multiple annotation lines and dedupes in first-seen order', () => {
    const parsed = parseModule(`// @prune-watch docs/**
// @prune-watch docs/** src/**
import { x } from './mod';
    `);
    expect(parsed.watchGlobs).toEqual(['docs/**', 'src/**']);
  });

  it('reads block-comment headers (incl. JSDoc-style continuations)', () => {
    expect(
      extractWatchGlobs(`/* @prune-watch docs/**, AGENTS.md */
export const a = 1;
    `),
    ).toEqual(['docs/**', 'AGENTS.md']);
    expect(
      extractWatchGlobs(`/*
 * @prune-watch src/**
 */
export const a = 1;
    `),
    ).toEqual(['src/**']);
  });

  it('stops at the first statement and skips shebang lines', () => {
    expect(
      extractWatchGlobs(`#!/usr/bin/env node
// @prune-watch bin/**
console.log('x');
    `),
    ).toEqual(['bin/**']);
    expect(
      extractWatchGlobs(`import { x } from './mod';
// @prune-watch docs/**
    `),
    ).toEqual([]);
  });

  it('returns no globs for files without annotations', () => {
    expect(
      parseModule(`// just a comment
export const a = 1;
    `).watchGlobs,
    ).toEqual([]);
    expect(parseModule('const = ;;; not valid ts {{{').watchGlobs).toEqual([]);
  });
});

describe('parseModule: path string literals', () => {
  it('collects path-like literals, excluding import specifiers', () => {
    const parsed = parseModule(`
import { x } from './mod';
const rel = '../src/util';
const pkg = 'packages/foo/src/bar';
const plain = 'hello world';
const url = 'https://example.com/x';
call(resolvePath('./scripts/migrate.ts'));
    `);
    expect(parsed.pathLiterals).toEqual([
      '../src/util',
      'packages/foo/src/bar',
      './scripts/migrate.ts',
    ]);
  });

  it('skips non-path literals and dynamic import specifiers stay imports', () => {
    const parsed = parseModule(`
const plain = 'just a string';
const m = await import('./lazy');
    `);
    expect(parsed.pathLiterals).toEqual([]);
    expect(parsed.imports[0]?.specifier).toBe('./lazy');
  });
});

describe('AST-span diff attribution (topLevelStatementSpans + extractTouchedBySpans)', () => {
  const content = [
    'import { dep } from "./dep";', // line 1
    '', // line 2
    'export const foo = dep();', // line 3
    '', // line 4
    'const helper = 1;', // line 5
    '', // line 6
    'export function bar() {', // line 7
    '  return helper;', // line 8
    '}', // line 9
    '',
  ].join('\n');
  const spans = topLevelStatementSpans(content);

  it('collects spans with their declared exports', () => {
    expect(spans).toHaveLength(4);
    expect(spans[0]!.exports).toEqual([]);
    expect(spans[1]!.exports).toEqual(['foo']);
    expect(spans[2]!.exports).toEqual([]);
    expect(spans[3]!.exports).toEqual(['bar']);
  });

  it('attributes hunks to exactly the touched exported statements', () => {
    // Hunk covers line 3 only (export const foo).
    const diff = '@@ -3,1 +3,1 @@\n-export const foo = dep();\n+export const foo = dep(2);';
    expect(extractTouchedBySpans(diff, content, spans)).toEqual(new Set(['foo']));
  });

  it('fails open (null) when a hunk touches a private top-level statement', () => {
    // Hunk covers line 5 (const helper) — a private statement can alter any
    // exported caller.
    const diff = '@@ -5,1 +5,1 @@\n-const helper = 1;\n+const helper = 2;';
    expect(extractTouchedBySpans(diff, content, spans)).toBeNull();
  });

  it('returns null when a hunk touches the import statement (private top-level)', () => {
    // Import-line changes intersect the (private) import statement span and
    // conservatively fail open — a changed dependency can alter every export.
    const diff = '@@ -1,1 +1,1 @@\n-import { dep } from "./dep";\n+import { dep2 } from "./dep2";';
    expect(extractTouchedBySpans(diff, content, spans)).toBeNull();
  });

  it('a multi-line hunk attributes every intersected exported statement', () => {
    // Hunk covers lines 3-9 → foo + helper(private) → fails open.
    const diff = '@@ -3,7 +3,7 @@\n x';
    expect(extractTouchedBySpans(diff, content, spans)).toBeNull();
    // Hunk covers lines 3-4 only (foo + the blank line) → exactly {foo}.
    const narrow = '@@ -3,2 +3,2 @@\n x';
    expect(extractTouchedBySpans(narrow, content, spans)).toEqual(new Set(['foo']));
  });
});

describe('parseModule: type-only imports and re-exports', () => {
  it('marks `import type` declarations as typeOnly', () => {
    const parsed = parseModule(`
import type { T } from './types';
import type Def from './def';
import type * as ns from './ns';
    `);
    expect(parsed.imports.map((i) => [i.specifier, i.typeOnly])).toEqual([
      ['./types', true],
      ['./def', true],
      ['./ns', true],
    ]);
    expect(parsed.imports[1]?.names).toEqual(['default']);
  });

  it('marks declarations whose specifiers are all inline `type`', () => {
    const parsed = parseModule(`import { type A, type B } from './x';`);
    expect(parsed.imports[0]?.typeOnly).toBe(true);
    expect(parsed.imports[0]?.names).toEqual(['A', 'B']);
  });

  it('keeps mixed value/type imports as value edges', () => {
    const parsed = parseModule(`
import { type A, b } from './y';
import def, { type C } from './z';
import { d } from './w';
    `);
    expect(parsed.imports.map((i) => i.typeOnly ?? false)).toEqual([false, false, false]);
  });

  it('marks `export type … from` and `export type *` re-exports', () => {
    const parsed = parseModule(`
export type { T } from './a';
export type * from './b';
export type * as ns from './c';
export { type U } from './d';
export { type V, w } from './e';
export { x } from './f';
    `);
    const bySpec = new Map(parsed.imports.map((i) => [i.specifier, i]));
    expect(bySpec.get('./a')).toMatchObject({ kind: 'reexport', typeOnly: true });
    expect(bySpec.get('./b')).toMatchObject({ kind: 'reexport-all', typeOnly: true });
    expect(bySpec.get('./c')).toMatchObject({ kind: 'reexport-all', typeOnly: true });
    expect(bySpec.get('./d')).toMatchObject({ kind: 'reexport', typeOnly: true });
    // Mixed value/type re-export stays a value edge.
    expect(bySpec.get('./e')?.typeOnly ?? false).toBe(false);
    expect(bySpec.get('./f')?.typeOnly ?? false).toBe(false);
  });
});
