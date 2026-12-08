/**
 * AST-based import/export extraction on top of `oxc-parser`.
 *
 * Extracts:
 *   - static `import` (side-effect, default, named, namespace)
 *   - dynamic `import()`
 *   - `vi.mock` / `vi.importActual` / `jest.mock` / `jest.doMock`
 *   - `export * from` and `export * as ns from`
 *   - `export { a as b } from`
 *   - the module's own exported symbol set (including 'default')
 *
 * All node handling uses the AST types exported by `oxc-parser`
 * (`@oxc-project/types`); narrowing happens through the `type` discriminant
 * and small type guards — no `as unknown as` bridges.
 */

import type {
  Argument,
  BindingPattern,
  BindingProperty,
  BindingRestElement,
  Declaration,
  Expression,
  ModuleExportName,
  Node,
  Program,
  StringLiteral,
} from 'oxc-parser';
import { parseSync } from 'oxc-parser';

import type { EdgeKind } from './types.js';

export interface ParsedImport {
  specifier: string;
  names: '*' | string[];
  kind: EdgeKind;
  /** For kind 'reexport': imported name → re-exported name. */
  reexports?: Record<string, string>;
  /**
   * True when the whole declaration is type-only (`import type …`,
   * `export type … from`, or every specifier is an inline `type`). Mixed
   * value/type declarations stay value edges.
   */
  typeOnly?: boolean;
}

export interface ParsedModule {
  imports: ParsedImport[];
  /** Exported names; contains 'default' when a default export exists. */
  exports: Set<string>;
  /**
   * Relative/package path string literals (excluding import specifiers) —
   * weak `path-literal` edge candidates for test files.
   */
  pathLiterals: string[];
  /**
   * Self-declared `// @prune-watch <glob...>` annotations from the file
   * header (see `extractWatchGlobs`).
   */
  watchGlobs: string[];
}

/**
 * A top-level statement span with the exported symbols it declares
 * (empty = private statement). Offsets are char positions in the source.
 */
export interface TopLevelSpan {
  start: number;
  end: number;
  exports: string[];
}

// ── Narrowing helpers ─────────────────────────────────────────────────

/**
 * Structural guard for the recursive whole-AST walk: every oxc AST node is a
 * member of the exported `Node` union, and every member carries a string
 * `type` discriminant.
 */
function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  );
}

/** Identifier or string-literal module export name (`a`, `'a-b'`). */
function moduleExportName(node: ModuleExportName): string {
  return node.type === 'Identifier' ? node.name : node.value;
}

function stringLiteralValue(
  node: Expression | Argument | StringLiteral | null | undefined,
): string | undefined {
  if (node === null || node === undefined) return undefined;
  return node.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

const MOCK_OBJECTS = new Set(['vi', 'jest']);
const MOCK_METHODS = new Set(['mock', 'doMock', 'importActual', 'importMock', 'requireActual']);

/** A string literal that looks like a relative or package path. */
function isPathLiteral(value: string): boolean {
  if (value.length < 3 || value.length > 200) return false;
  if (value.includes('://') || /\s/.test(value)) return false;
  return value.startsWith('./') || value.startsWith('../') || value.includes('/');
}

// ── `// @prune-watch` header annotations ──────────────────────────────

const PRUNE_WATCH_MARKER = '@prune-watch';

/**
 * Extract self-declared `// @prune-watch <glob...>` annotations from the file
 * header: the run of line/block comments (and blank lines) at the very top of
 * the file, before the first statement. Globs are space- or comma-separated,
 * may span multiple annotation lines, and are deduplicated in first-seen
 * order. Extraction is purely textual (no AST), so it works even on files the
 * parser cannot handle. Kept algorithm-identical to the Rust port
 * (`extract_watch_globs` in crates/fast-test-prune-core/src/parser.rs).
 */
export function extractWatchGlobs(content: string): string[] {
  const globs: string[] = [];
  const seen = new Set<string>();
  const collect = (body: string): void => {
    let rest = body.trimStart();
    // JSDoc-style block continuation lines start with '*'.
    if (rest.startsWith('*')) rest = rest.slice(1).trimStart();
    for (const segment of rest.split(PRUNE_WATCH_MARKER).slice(1)) {
      for (const token of segment.split(/[\s,]+/)) {
        if (token !== '' && !seen.has(token)) {
          seen.add(token);
          globs.push(token);
        }
      }
    }
  };

  const lines = content.split('\n');
  let inBlock = false;
  const start = lines[0]?.startsWith('#!') ? 1 : 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (inBlock) {
      const end = line.indexOf('*/');
      collect(end === -1 ? line : line.slice(0, end));
      if (end !== -1) inBlock = false;
      continue;
    }
    if (line === '') continue;
    if (line.startsWith('//')) {
      collect(line.slice(2));
      continue;
    }
    if (line.startsWith('/*')) {
      const rest = line.slice(2);
      const end = rest.indexOf('*/');
      collect(end === -1 ? rest : rest.slice(0, end));
      if (end === -1) inBlock = true;
      continue;
    }
    // First non-comment, non-blank line ends the header.
    break;
  }
  return globs;
}

function parseProgram(content: string, filename: string): Program | null {
  try {
    const result = parseSync(filename, content, {
      sourceType: 'module',
      // Parse everything, even non-TS files; errors are non-fatal for us.
      preserveParens: false,
    });
    return result.program;
  } catch {
    return null;
  }
}

// ── Pattern helpers for export name collection ────────────────────────

function collectPatternNames(
  pattern: BindingPattern | BindingProperty | BindingRestElement | null,
  out: Set<string>,
): void {
  if (pattern === null) return;
  switch (pattern.type) {
    case 'Identifier':
      out.add(pattern.name);
      return;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'Property') collectPatternNames(prop.value, out);
        else collectPatternNames(prop, out); // BindingRestElement
      }
      return;
    case 'ArrayPattern':
      for (const el of pattern.elements) collectPatternNames(el, out);
      return;
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, out);
      return;
    case 'RestElement':
      collectPatternNames(pattern.argument, out);
      return;
  }
}

function collectDeclarationNames(declaration: Declaration, out: Set<string>): void {
  switch (declaration.type) {
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      if (declaration.id !== null) out.add(declaration.id.name);
      return;
    case 'TSInterfaceDeclaration':
    case 'TSTypeAliasDeclaration':
    case 'TSEnumDeclaration':
      out.add(declaration.id.name);
      return;
    case 'TSModuleDeclaration': {
      const id = declaration.id;
      if (id.type === 'Identifier') out.add(id.name);
      // `declare module 'name'` string-literal ids carry no exported symbol.
      return;
    }
    case 'VariableDeclaration':
      for (const declarator of declaration.declarations) {
        collectPatternNames(declarator.id, out);
      }
      return;
  }
}

// ── Main entry ────────────────────────────────────────────────────────

/**
 * Parse a TS/TSX (or JS/JSX) module. On parser errors the module is treated
 * as unparsable: callers should fail open (star edges / full export surface),
 * never silently drop edges — this function therefore never throws.
 */
export function parseModule(content: string, filename = 'module.ts'): ParsedModule {
  const imports: ParsedImport[] = [];
  const exports = new Set<string>();
  // Header annotations are extracted textually, independent of the AST, so
  // even an unparsable file keeps its self-declared watch globs.
  const watchGlobs = extractWatchGlobs(content);

  const program = parseProgram(content, filename);
  if (program === null) {
    // Unparsable file: no edges. Callers fail open (treat changed files as
    // fully-touched), so dropping edges here is safe — it only affects the
    // recall of *other* files' changes via this module.
    return { imports: [], exports: new Set(), pathLiterals: [], watchGlobs };
  }

  for (const stmt of program.body) {
    switch (stmt.type) {
      case 'ImportDeclaration': {
        const specifier = stringLiteralValue(stmt.source);
        if (specifier === undefined) break;
        const names: string[] = [];
        let namespace = false;
        for (const spec of stmt.specifiers) {
          if (spec.type === 'ImportDefaultSpecifier') {
            names.push('default');
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            namespace = true;
          } else {
            // ImportSpecifier: imported name is an Identifier or string literal.
            names.push(moduleExportName(spec.imported));
          }
        }
        // `import type …` at the declaration level, or every named specifier
        // carrying an inline `type` modifier (`import { type A, type B }`).
        const typeOnly =
          stmt.importKind === 'type' ||
          (stmt.specifiers.length > 0 &&
            stmt.specifiers.every(
              (spec) => spec.type === 'ImportSpecifier' && spec.importKind === 'type',
            ));
        imports.push({
          specifier,
          names: namespace || names.length === 0 ? '*' : names,
          kind: 'import',
          ...(typeOnly ? { typeOnly: true } : {}),
        });
        break;
      }
      case 'ExportAllDeclaration': {
        const specifier = stringLiteralValue(stmt.source);
        if (specifier === undefined) break;
        // Covers both `export * from` and `export * as ns from` — the
        // namespace re-export makes the concrete names unknowable anyway.
        imports.push({
          specifier,
          names: '*',
          kind: 'reexport-all',
          ...(stmt.exportKind === 'type' ? { typeOnly: true } : {}),
        });
        break;
      }
      case 'ExportNamedDeclaration': {
        const specifier = stringLiteralValue(stmt.source);
        if (specifier !== undefined) {
          const names: string[] = [];
          const reexports: Record<string, string> = {};
          for (const spec of stmt.specifiers) {
            const imported = moduleExportName(spec.local);
            names.push(imported);
            reexports[imported] = moduleExportName(spec.exported);
          }
          const typeOnly =
            stmt.exportKind === 'type' ||
            (stmt.specifiers.length > 0 &&
              stmt.specifiers.every((spec) => spec.exportKind === 'type'));
          imports.push({
            specifier,
            names: names.length > 0 ? names : '*',
            kind: 'reexport',
            reexports,
            ...(typeOnly ? { typeOnly: true } : {}),
          });
        } else if (stmt.declaration !== null) {
          collectDeclarationNames(stmt.declaration, exports);
        } else {
          // `export { a as b }` (local bindings)
          for (const spec of stmt.specifiers) {
            exports.add(moduleExportName(spec.exported));
          }
        }
        break;
      }
      case 'ExportDefaultDeclaration':
        exports.add('default');
        break;
    }
  }

  // Whole-AST walk for dynamic import() and vi.mock()/vi.importActual(),
  // also collecting path-like string literals (weak-edge candidates).
  const literals = new Set<string>();
  const visit = (node: Node): void => {
    if (node.type === 'ImportExpression') {
      const specifier = stringLiteralValue(node.source);
      if (specifier !== undefined) {
        imports.push({ specifier, names: '*', kind: 'dynamic' });
      }
    } else if (node.type === 'CallExpression') {
      // oxc-parser always emits `import()` as an ImportExpression, so a
      // CallExpression here is a regular call: look for require() and vi.mock & friends.
      const specifier = stringLiteralValue(node.arguments[0]);
      if (specifier !== undefined) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          imports.push({ specifier, names: '*', kind: 'dynamic' });
        } else if (node.callee.type === 'MemberExpression') {
          const callee = node.callee;
          const object = callee.object.type === 'Identifier' ? callee.object.name : undefined;
          const property = callee.property.type === 'Identifier' ? callee.property.name : undefined;
          if (
            object !== undefined &&
            MOCK_OBJECTS.has(object) &&
            property !== undefined &&
            MOCK_METHODS.has(property)
          ) {
            imports.push({ specifier, names: '*', kind: 'mock' });
          }
        }
      }
    } else if (node.type === 'Literal' && typeof node.value === 'string') {
      if (isPathLiteral(node.value)) literals.add(node.value);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) visit(item);
      } else if (isNode(value)) {
        visit(value);
      }
    }
  };
  visit(program);

  // Path literals exclude the module specifiers themselves (those are
  // already static/dynamic/mock edges).
  const specifiers = new Set(imports.map((i) => i.specifier));
  const pathLiterals = [...literals].filter((literal) => !specifiers.has(literal));

  return { imports, exports, pathLiterals, watchGlobs };
}

/** Names a module exports; 'default' included when it has a default export. */
export function extractExportedSymbols(content: string, filename = 'module.ts'): Set<string> {
  return parseModule(content, filename).exports;
}

/**
 * Top-level statement spans ([start, end] char offsets) with the exported
 * symbols each statement declares. Used by AST-span diff attribution:
 * intersecting diff hunk line ranges with these spans attributes touched
 * exports precisely instead of scanning identifiers loosely. Returns an
 * empty list when the file is unparsable (callers fail open).
 */
export function topLevelStatementSpans(content: string, filename = 'module.ts'): TopLevelSpan[] {
  const program = parseProgram(content, filename);
  if (program === null) return [];
  const spans: TopLevelSpan[] = [];
  for (const stmt of program.body) {
    const exports = new Set<string>();
    switch (stmt.type) {
      case 'ExportNamedDeclaration':
        if (stmt.declaration !== null) {
          collectDeclarationNames(stmt.declaration, exports);
        } else {
          for (const spec of stmt.specifiers) exports.add(moduleExportName(spec.exported));
        }
        break;
      case 'ExportDefaultDeclaration':
        exports.add('default');
        break;
    }
    spans.push({ start: stmt.start, end: stmt.end, exports: [...exports] });
  }
  return spans;
}

// ── Touched-symbol attribution from a unified diff ────────────────────

const IDENTIFIER_RE = /[A-Za-z_$][\w$]*/g;
const HUNK_CONTEXT_RE = /^@@[^@]*@@\s*(.*)$/;
const CONTEXT_DECL_RE =
  /\b(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;

/**
 * Exported symbols of a file that its diff touches, or null when attribution
 * is impossible and the caller must treat *every* export as touched:
 *
 *  - the file has no attributable exports (e.g. a pure `export *` barrel);
 *  - no exported identifier appears anywhere in the diff;
 *  - a hunk header names an enclosing declaration that is NOT exported
 *    (a touched private helper can alter any exported caller).
 */
export function extractTouchedExportedSymbols(
  diffText: string,
  exportedSymbols: ReadonlySet<string>,
): Set<string> | null {
  if (exportedSymbols.size === 0 || diffText === '') return null;

  for (const line of diffText.split('\n')) {
    const context = HUNK_CONTEXT_RE.exec(line)?.[1];
    if (!context) continue;
    const declared = CONTEXT_DECL_RE.exec(context)?.[1];
    if (declared && !exportedSymbols.has(declared)) return null;
  }

  const touched = new Set<string>();
  for (const match of diffText.matchAll(IDENTIFIER_RE)) {
    const word = match[0];
    if (exportedSymbols.has(word)) touched.add(word);
  }
  return touched.size > 0 ? touched : null;
}

const HUNK_HEADER_RE = /^@@\s*-\d+(?:,\d+)?\s*\+(\d+)(?:,(\d+))?\s*@@/;

/**
 * AST-span diff attribution: intersect the diff's added-line ranges with the
 * top-level statement spans of the *new* file. A hunk touching a private
 * top-level statement fails open (null — a touched private helper or import
 * line can alter any exported caller); hunks touching exported statements
 * contribute exactly their declared exports. Returns undefined when no span
 * is intersected at all — the caller falls back to the loose identifier
 * scan.
 */
export function extractTouchedBySpans(
  diffText: string,
  content: string,
  spans: readonly TopLevelSpan[],
): Set<string> | null | undefined {
  if (diffText === '' || spans.length === 0) return undefined;

  // Char offset of each line start (1-based lines).
  const lineStarts: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') lineStarts.push(i + 1);
  }
  const lineRange = (startLine: number, count: number): [number, number] | undefined => {
    if (count <= 0) return undefined;
    const first = lineStarts[startLine - 1];
    const lastStart = lineStarts[startLine + count - 1 - 1];
    if (first === undefined || lastStart === undefined) return undefined;
    const nextLineStart = lineStarts[startLine + count - 1];
    const end = nextLineStart ?? content.length;
    return [first, end];
  };

  let sawHunk = false;
  let sawIntersection = false;
  const touched = new Set<string>();
  for (const line of diffText.split('\n')) {
    const match = HUNK_HEADER_RE.exec(line);
    if (!match) continue;
    sawHunk = true;
    const startLine = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    const range = lineRange(startLine, count);
    if (range === undefined) continue;
    const [rangeStart, rangeEnd] = range;
    for (const span of spans) {
      if (span.start < rangeEnd && rangeStart < span.end) {
        sawIntersection = true;
        // Private top-level statement touched: cannot attribute — fail open.
        if (span.exports.length === 0) return null;
        for (const name of span.exports) touched.add(name);
      }
    }
  }
  if (!sawHunk || !sawIntersection) return undefined;
  return touched;
}
