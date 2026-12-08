/**
 * Reverse dependency graph with barrel symbol propagation, incremental
 * caching and runtime edge merge support.
 *
 * The graph is built from parsed module edges resolved against a caller-
 * supplied resolver (relative paths, aliases, tsconfig paths — see the
 * adapter). Deleted files stay in the resolution universe as virtual nodes:
 * a surviving import of a deleted module is exactly the breakage the
 * selector must recall.
 *
 * Edges carry a kind (`import` / `reexport` / `reexport-all` / `dynamic` /
 * `mock` / `runtime` / `path-literal`) so the reverse traversal can
 * propagate the *affected export symbol set* through re-export barrels
 * instead of dropping it at the first barrel hop. `runtime` edges never
 * join traversal (isolated runtime-only recall channel); `path-literal`
 * edges are weak single-hop edges derived from path string literals in test
 * files.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { TrackedFilesSnapshot } from './diff.js';
import { parseModule } from './parser.js';
import type { EdgeKind, ImportGraph, RepoPath, ReverseEdge } from './types.js';

export type { EdgeKind, ImportGraph, ReverseEdge } from './types.js';

export const PARSEABLE_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

// ── Resolution ────────────────────────────────────────────────────────

const EXTENSION_CANDIDATES = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.json'];

/** Candidate file bases for a specifier base, in resolution order. */
export function resolutionCandidates(base: string): string[] {
  const candidates = [base];
  for (const ext of EXTENSION_CANDIDATES) candidates.push(`${base}${ext}`);
  for (const ext of ['.ts', '.tsx', '.js', '.jsx']) candidates.push(`${base}/index${ext}`);
  // ESM transpiled-JS style specifiers: `./foo.js` → `./foo.ts`.
  if (base.endsWith('.js') || base.endsWith('.jsx')) {
    candidates.push(`${base.slice(0, base.lastIndexOf('.'))}.ts`);
    candidates.push(`${base.slice(0, base.lastIndexOf('.'))}.tsx`);
  }
  return candidates;
}

function resolveCandidate(base: string, files: Set<string>): string | undefined {
  return resolutionCandidates(base).find((c) => files.has(c));
}

/**
 * The resolver maps (importer, specifier) to a repo-relative target path.
 * Returns undefined when the specifier resolves outside the repo (e.g. a
 * node_modules package).
 */
export type Resolver = (importer: RepoPath, specifier: string) => RepoPath | undefined;

/** Default resolver: relative specifiers only. */
export function createRelativeResolver(universe: Set<string>): Resolver {
  return (importer, specifier) => {
    if (!specifier.startsWith('.')) return undefined;
    const base = posix.normalize(posix.join(posix.dirname(importer), specifier));
    return resolveCandidate(base, universe);
  };
}

// ── External package (npm:) virtual nodes ─────────────────────────────

/**
 * Virtual graph-node prefix for bare external package imports: a test
 * importing `lodash` produces a reverse edge from `npm:lodash`. These nodes
 * only act as traversal roots when a lockfile change confidently names the
 * changed packages (see `lockfile.ts`); they never join ordinary traversal.
 */
export const NPM_NODE_PREFIX = 'npm:';

/**
 * The npm package name behind a bare import specifier (`lodash/fp` →
 * `lodash`, `@scope/pkg/sub` → `@scope/pkg`), or null when the specifier is
 * relative/absolute/builtin/URL/`#imports`-style — i.e. not an external
 * package reference.
 */
export function npmPackageName(specifier: string): string | null {
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.startsWith('node:') ||
    specifier.includes('://')
  ) {
    return null;
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 && parts[0]!.length > 1 && parts[1]!.length > 0
      ? `${parts[0]}/${parts[1]}`
      : null;
  }
  const first = specifier.split('/')[0]!;
  return first.length > 0 ? first : null;
}

// ── Path-literal weak edges ───────────────────────────────────────────

const TEST_FILE_RE = /\.(?:test|spec|e2e)\.(?:[cm]?tsx?|[cm]?jsx?)$/;

/**
 * Resolve path-like string literals found in a test file against the
 * universe: relative to the test file's directory and repo-root-relative.
 * At most 1 literal hop is ever traversed (see collectDependents).
 */
function resolvePathLiterals(
  file: string,
  literals: readonly string[],
  universe: Set<string>,
): string[] {
  const targets = new Set<string>();
  for (const literal of literals) {
    const candidates = literal.startsWith('.')
      ? [posix.normalize(posix.join(posix.dirname(file), literal))]
      : // Root-absolute web paths (`/src/pages/login` in page.goto-style
        // literals) are retried relative to the repo root.
        [literal.startsWith('/') ? literal.slice(1) : literal];
    for (const base of candidates) {
      const hit = resolveCandidate(base, universe);
      if (hit !== undefined && hit !== file) targets.add(hit);
    }
  }
  return [...targets];
}

// ── Graph construction ────────────────────────────────────────────────

export interface BuildGraphOptions {
  /** Absolute repo root used to read file contents. */
  repoRoot: string;
  /** Files whose contents are parsed for edges. */
  parseableFiles: readonly string[];
  /** Resolver for import specifiers. */
  resolve: Resolver;
  /**
   * Resolution universe; defaults to `parseableFiles`. Pass the full
   * tracked-file list (plus deleted files as virtual nodes) so non-TS
   * imports and dangling imports still resolve.
   */
  universe?: Iterable<string>;
}

export function buildImportGraph(options: BuildGraphOptions): ImportGraph {
  const fileSet = new Set(options.universe ?? options.parseableFiles);
  const reverse = new Map<string, ReverseEdge[]>();

  for (const file of options.parseableFiles) {
    if (!PARSEABLE_RE.test(file)) continue;
    let content: string;
    try {
      content = readFileSync(join(options.repoRoot, file), 'utf8');
    } catch {
      // Deleted or unreadable file: it stays in the universe as a resolution
      // target so surviving importers still light up.
      continue;
    }
    const parsed = parseModule(content, file);
    const staticTargets = new Set<string>();
    const npmTargets = new Set<string>();
    for (const parsedImport of parsed.imports) {
      const resolved = options.resolve(file, parsedImport.specifier);
      if (resolved === undefined) {
        // Unresolved bare specifier: an external package. Record the
        // `npm:<pkg>` virtual edge so a precise lockfile diff can recall
        // exactly the tests that (transitively) import the changed package.
        const pkg = npmPackageName(parsedImport.specifier);
        if (pkg !== null) {
          const target = `${NPM_NODE_PREFIX}${pkg}`;
          if (!npmTargets.has(target)) {
            npmTargets.add(target);
            const list = reverse.get(target) ?? [];
            const edge: ReverseEdge = { importer: file, names: '*', kind: 'import' };
            if (parsedImport.typeOnly === true) edge.typeOnly = true;
            list.push(edge);
            reverse.set(target, list);
          }
        }
        continue;
      }
      if (resolved === file || !fileSet.has(resolved)) continue;
      staticTargets.add(resolved);
      const list = reverse.get(resolved) ?? [];
      const edge: ReverseEdge = {
        importer: file,
        names: parsedImport.names,
        kind: parsedImport.kind,
      };
      if (parsedImport.reexports !== undefined) edge.reexports = parsedImport.reexports;
      if (parsedImport.typeOnly === true) edge.typeOnly = true;
      list.push(edge);
      reverse.set(resolved, list);
    }
    // Weak path-literal edges: only in test files, and never duplicating a
    // static edge to the same target.
    if (TEST_FILE_RE.test(file) && parsed.pathLiterals.length > 0) {
      for (const target of resolvePathLiterals(file, parsed.pathLiterals, fileSet)) {
        if (staticTargets.has(target)) continue;
        const list = reverse.get(target) ?? [];
        list.push({ importer: file, names: '*', kind: 'path-literal' });
        reverse.set(target, list);
      }
    }
  }
  return { reverse, files: fileSet };
}

// ── Incremental cache ─────────────────────────────────────────────────

interface CachedEdge {
  target: string;
  names: '*' | string[];
  kind: EdgeKind;
  reexports?: Record<string, string>;
  /** Runtime-observed edges (importDurations); not invalidated by mtime. */
  runtime?: boolean;
  /** Type-only edge (`import type` / `export type … from`). */
  typeOnly?: boolean;
}

interface CachedFile {
  mtimeMs: number;
  size: number;
  edges: CachedEdge[];
  /**
   * Exported symbol names of this file at parse time. Lets the selector
   * attribute touched symbols without re-parsing unchanged files. Absent in
   * entries written by older plugin versions or runtime-edge-only entries —
   * callers fall back to parsing the file.
   */
  exports?: string[];
  /**
   * Self-declared `// @prune-watch` globs extracted from the file header at
   * parse time (empty when absent). Absent in entries written by older
   * plugin versions — those re-parse once and stay warm afterwards.
   */
  watchGlobs?: string[];
}

export interface GraphCache {
  /**
   * Cache format version. Version 2 introduced `npm:<pkg>` virtual edges and
   * per-edge `typeOnly` flags — entries written by older versions lack them,
   * so they are discarded and re-parsed once.
   */
  version: 2;
  /** Repo-relative file → parse metadata and forward (outgoing) edges. */
  files: Record<string, CachedFile>;
  /** Cross-run memoization unrelated to individual file entries. */
  meta?: {
    /**
     * Tracked-file list snapshot keyed by `.git/index` fingerprint — lets a
     * warm run skip the `git ls-files` spawn. See `snapshotTrackedFiles`.
     */
    tracked?: TrackedFilesSnapshot;
  };
}

export function emptyGraphCache(): GraphCache {
  return { version: 2, files: {} };
}

export function loadGraphCache(path: string): GraphCache {
  try {
    if (!existsSync(path)) return emptyGraphCache();
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<GraphCache>;
    if (parsed.version !== 2 || typeof parsed.files !== 'object' || !parsed.files) {
      return emptyGraphCache();
    }
    return parsed as GraphCache;
  } catch {
    // A corrupt cache must safely degrade to a full rebuild.
    return emptyGraphCache();
  }
}

export function saveGraphCache(path: string, cache: GraphCache): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cache)}\n`, 'utf8');
}

export interface UpdateGraphCacheOptions {
  repoRoot: string;
  cache: GraphCache;
  parseableFiles: readonly string[];
  resolve: Resolver;
  universe?: Iterable<string>;
}

/**
 * Update the cache incrementally: files whose mtime+size changed since the
 * last run are re-parsed, untouched files reuse their cached edges, and
 * files that vanished from the parse set keep only runtime edges (they may
 * be deleted-file virtual nodes). Returns the in-memory reverse graph.
 */
export function updateGraphCache(options: UpdateGraphCacheOptions): ImportGraph {
  const { cache, repoRoot } = options;
  const universe = new Set(options.universe ?? options.parseableFiles);
  const parseSet = new Set(options.parseableFiles);

  for (const [file, entry] of Object.entries(cache.files)) {
    // Most entries have no runtime edges; skip the filter allocation then.
    if (entry.edges.some((e) => e.runtime)) {
      entry.edges = entry.edges.filter((e) => !(e.runtime && !universe.has(e.target)));
    }
    if (!parseSet.has(file) && entry.edges.every((e) => e.runtime)) {
      // File left the parse set entirely; drop unless a deleted virtual node.
      if (!universe.has(file)) delete cache.files[file];
    }
  }

  for (const file of options.parseableFiles) {
    if (!PARSEABLE_RE.test(file)) continue;
    let mtimeMs = 0;
    let size = 0;
    try {
      const stat = statSync(join(repoRoot, file));
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    } catch {
      // Deleted/unreadable: keep the cached entry (virtual node semantics).
      continue;
    }
    const cached = cache.files[file];
    // Fast path: stat only. Reading every source file on a warm cache
    // dominates selection time on large repos. Entries without export data
    // (written by older versions) re-parse once and stay warm afterwards.
    if (
      cached &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size &&
      cached.exports !== undefined &&
      cached.watchGlobs !== undefined
    )
      continue;

    let content: string;
    try {
      content = readFileSync(join(repoRoot, file), 'utf8');
    } catch {
      continue;
    }

    const edges: CachedEdge[] = [];
    const staticTargets = new Set<string>();
    const npmTargets = new Set<string>();
    const parsed = parseModule(content, file);
    for (const parsedImport of parsed.imports) {
      const resolved = options.resolve(file, parsedImport.specifier);
      if (resolved === undefined) {
        // Unresolved bare specifier: external package → `npm:<pkg>` virtual
        // edge (see buildImportGraph).
        const pkg = npmPackageName(parsedImport.specifier);
        if (pkg !== null) {
          const target = `${NPM_NODE_PREFIX}${pkg}`;
          if (!npmTargets.has(target)) {
            npmTargets.add(target);
            const edge: CachedEdge = { target, names: '*', kind: 'import' };
            if (parsedImport.typeOnly === true) edge.typeOnly = true;
            edges.push(edge);
          }
        }
        continue;
      }
      if (resolved === file || !universe.has(resolved)) continue;
      staticTargets.add(resolved);
      const edge: CachedEdge = {
        target: resolved,
        names: parsedImport.names,
        kind: parsedImport.kind,
      };
      if (parsedImport.reexports !== undefined) edge.reexports = parsedImport.reexports;
      if (parsedImport.typeOnly === true) edge.typeOnly = true;
      edges.push(edge);
    }
    // Weak path-literal edges (test files only; never duplicating a static
    // edge to the same target).
    if (TEST_FILE_RE.test(file)) {
      for (const target of resolvePathLiterals(file, parsed.pathLiterals, universe)) {
        if (staticTargets.has(target)) continue;
        edges.push({ target, names: '*', kind: 'path-literal' });
      }
    }
    cache.files[file] = {
      mtimeMs,
      size,
      exports: [...parsed.exports],
      watchGlobs: parsed.watchGlobs,
      // Runtime edges survive re-parsing; they come from observation.
      edges: [...edges, ...(cached?.edges.filter((e) => e.runtime) ?? [])],
    };
  }

  return graphFromCache(cache, universe);
}

/**
 * Exported-symbol lookup backed by the graph cache (populated by
 * `updateGraphCache`). Returns undefined for files the cache has no export
 * data for — callers should fall back to parsing the file from disk.
 * Results are memoized; safe to call per changed file.
 */
export function cachedExportsOf(
  cache: GraphCache,
): (file: string) => ReadonlySet<string> | undefined {
  const memo = new Map<string, ReadonlySet<string> | undefined>();
  return (file) => {
    if (!memo.has(file)) {
      const exports = cache.files[file]?.exports;
      memo.set(file, exports === undefined ? undefined : new Set(exports));
    }
    return memo.get(file);
  };
}

/**
 * Self-declared `// @prune-watch` globs per file, read from the graph cache
 * (populated by `updateGraphCache`). Only files with at least one glob are
 * included.
 */
export function watchGlobsFromCache(cache: GraphCache): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [file, entry] of Object.entries(cache.files)) {
    if (entry.watchGlobs !== undefined && entry.watchGlobs.length > 0) {
      out.set(file, entry.watchGlobs);
    }
  }
  return out;
}

/** Build the in-memory reverse graph from cache entries. */
export function graphFromCache(cache: GraphCache, universe: Set<string>): ImportGraph {
  const reverse = new Map<string, ReverseEdge[]>();
  for (const [importer, entry] of Object.entries(cache.files)) {
    for (const edge of entry.edges) {
      // `npm:<pkg>` virtual nodes are never part of the on-disk universe.
      if (!universe.has(edge.target) && !edge.target.startsWith(NPM_NODE_PREFIX)) continue;
      const list = reverse.get(edge.target) ?? [];
      const out: ReverseEdge = { importer, names: edge.names, kind: edge.kind };
      if (edge.reexports !== undefined) out.reexports = edge.reexports;
      if (edge.typeOnly === true) out.typeOnly = true;
      list.push(out);
      reverse.set(edge.target, list);
    }
  }
  return { reverse, files: universe };
}

/**
 * All files reachable from `start` through static AST edges only (runtime
 * edges excluded), ignoring symbol filtering. Used to isolate runtime-
 * observed edges: an `importDurations` target already reachable statically
 * must not become a `runtime` edge (the static path already covers it).
 */
export function staticReachableFrom(cache: GraphCache, start: string): Set<string> {
  const reachable = new Set<string>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const file = stack.pop()!;
    for (const edge of cache.files[file]?.edges ?? []) {
      if (edge.runtime) continue;
      if (reachable.has(edge.target)) continue;
      reachable.add(edge.target);
      stack.push(edge.target);
    }
  }
  return reachable;
}

/**
 * Merge runtime-observed edges (e.g. from Vitest importDurations) into the
 * cache, covering dynamic `import()` / `vi.importActual` chains that static
 * analysis cannot see. Vitest's importDurations is the transitive module-load
 * closure, so callers must pre-filter targets already reachable statically
 * (see `staticReachableFrom`) — every entry is stored in the isolated
 * `runtime` channel, never as a symbol '*' dependency edge.
 *
 * Runtime edges are overwritten per importer on each run (stale observations
 * for that test file are replaced wholesale).
 */
export function mergeRuntimeEdges(
  cache: GraphCache,
  edges: readonly { importer: RepoPath; target: RepoPath }[],
  universe: Set<string>,
): number {
  const byImporter = new Map<string, string[]>();
  for (const { importer, target } of edges) {
    if (importer === target) continue;
    if (!universe.has(importer) || !universe.has(target)) continue;
    const list = byImporter.get(importer) ?? [];
    if (!list.includes(target)) list.push(target);
    byImporter.set(importer, list);
  }

  let added = 0;
  for (const [importer, targets] of byImporter) {
    const entry = cache.files[importer] ?? { mtimeMs: 0, size: 0, edges: [] };
    // Per-test overwrite: drop stale runtime edges before re-recording.
    const staticEdges = entry.edges.filter((e) => !e.runtime);
    const seen = new Set<string>();
    entry.edges = staticEdges;
    for (const target of targets) {
      if (seen.has(target)) continue;
      // A static edge to the same target already covers it.
      if (staticEdges.some((e) => e.target === target)) continue;
      seen.add(target);
      entry.edges.push({ target, names: '*', kind: 'runtime', runtime: true });
      added += 1;
    }
    if (entry.edges.length > 0 || cache.files[importer] !== undefined) {
      cache.files[importer] = entry;
    }
  }
  return added;
}

// ── Reverse traversal with symbol propagation & fan-out denoise ───────

/** '*' = the module's whole export surface is (possibly) affected. */
export type ActiveSymbols = '*' | ReadonlySet<string>;

export interface DependentHit {
  file: string;
  /** Shortest number of import edges from a changed file. */
  hops: number;
  /** True when a symbol filter or cap decided at least one edge on the path. */
  symbolFiltered: boolean;
  /** The changed file this dependent was reached from. */
  origin: string;
  /** True when the path traversed a `path-literal` weak edge (terminal). */
  viaLiteral: boolean;
}

export interface CollectDependentsOptions {
  /** Maximum import edges traversed from a changed file. */
  maxHops: number;
  /** Neighbor count above which the per-node cap kicks in. */
  fanOutThreshold: number;
  /** Cap on non-test neighbors expanded from one node (tests never capped). */
  fanOutNeighborCap: number;
  /** changed file → its touched exported symbols (null/absent = unknown). */
  touchedSymbols: Map<string, Set<string> | null>;
  /**
   * Exclude type-only edges (`import type` / `export type … from`) from the
   * traversal. Default false (type changes recall exactly like value changes).
   */
  ignoreTypeImports?: boolean;
  /** Bucket key used for round-robin sampling of high-fan-out nodes. */
  bucketOf?: (path: string) => string;
  /** Predicate marking test files (never capped). */
  isTest?: (path: string) => boolean;
}

export const DEFAULT_COLLECT_OPTIONS: Omit<
  CollectDependentsOptions,
  'touchedSymbols' | 'bucketOf' | 'isTest'
> = {
  maxHops: 3,
  fanOutThreshold: 25,
  fanOutNeighborCap: 50,
};

const DEFAULT_TEST_RE = /[.-](?:test|spec|e2e)(?:\.[a-zA-Z0-9_-]+)*\.(?:[cm]?tsx?|[cm]?jsx?)$/;

/** Default project bucket: the first two *directory* segments (e.g. `packages/foo`). */
export function defaultBucketOf(path: string): string {
  const parts = path.split('/');
  const dirs = parts.slice(0, -1);
  if (dirs.length >= 2) return `${dirs[0]}/${dirs[1]}`;
  return dirs[0] ?? parts[0] ?? path;
}

/**
 * Cap high-fan-out expansion without starving whole areas: direct test-file
 * importers always survive (they are terminal nodes and the actual recall
 * targets); non-test neighbors are sampled round-robin across project
 * buckets so an alphabetically early area cannot eat the whole quota.
 */
function capNeighbors(
  neighbors: ReverseEdge[],
  cap: number,
  isTest: (path: string) => boolean,
  bucketOf: (path: string) => string,
): ReverseEdge[] {
  const tests = neighbors.filter((n) => isTest(n.importer));
  const rest = neighbors.filter((n) => !isTest(n.importer));
  if (rest.length <= cap) return neighbors;

  const buckets = new Map<string, ReverseEdge[]>();
  for (const edge of [...rest].sort((a, b) => a.importer.localeCompare(b.importer))) {
    const bucket = buckets.get(bucketOf(edge.importer)) ?? [];
    bucket.push(edge);
    buckets.set(bucketOf(edge.importer), bucket);
  }
  const keys = [...buckets.keys()].sort();
  const sampled: ReverseEdge[] = [];
  while (sampled.length < cap) {
    let progressed = false;
    for (const key of keys) {
      const bucket = buckets.get(key)!;
      const next = bucket.shift();
      if (next) {
        sampled.push(next);
        progressed = true;
        if (sampled.length >= cap) break;
      }
    }
    if (!progressed) break;
  }
  return [...tests, ...sampled];
}

/**
 * Which of the node's affected exports survive into this edge's importer,
 * expressed in the importer's own export space.
 */
function propagateSymbols(symbols: ActiveSymbols, edge: ReverseEdge): ActiveSymbols {
  if (symbols === '*') return '*';
  if (edge.kind === 'reexport-all') return symbols;
  if (edge.kind === 'reexport' && edge.names !== '*') {
    const mapped = new Set<string>();
    for (const name of edge.names) {
      if (symbols.has(name)) mapped.add(edge.reexports?.[name] ?? name);
    }
    return mapped;
  }
  // import/dynamic/mock/path-literal: the module is consumed internally, so
  // any of the consumer's exports may change behavior — cannot stay
  // symbol-precise. (runtime edges are never traversed; see below.)
  return '*';
}

function edgeHit(symbols: ActiveSymbols, edge: ReverseEdge): boolean {
  return symbols === '*' || edge.names === '*' || edge.names.some((name) => symbols.has(name));
}

/** Per-node lattice state: shortest hops and the union of expanded symbols. */
interface VisitState {
  minHops: number;
  symbols: '*' | Set<string>;
}

/**
 * Would an arrival carrying `symbols` at `hops` add anything to the visited
 * lattice? Returns (shorter, delta): `shorter` when hops improve the recorded
 * minimum, `delta` = the symbols not yet expanded (null when fully covered).
 * An arrival is redundant iff !shorter && delta === null.
 */
function arrivalDelta(
  visited: Map<string, VisitState>,
  file: string,
  hops: number,
  symbols: ActiveSymbols,
): { shorter: boolean; delta: ActiveSymbols | null } {
  const state = visited.get(file);
  if (!state) return { shorter: true, delta: symbols };
  const shorter = hops < state.minHops;
  let delta: ActiveSymbols | null = null;
  if (symbols === '*') {
    if (state.symbols !== '*') delta = '*';
  } else if (state.symbols !== '*') {
    // Hoist to a local: TS narrowing of property accesses is not preserved
    // inside closures.
    const seen: Set<string> = state.symbols;
    const diff = new Set([...symbols].filter((name) => !seen.has(name)));
    if (diff.size > 0) delta = diff;
  }
  return { shorter, delta };
}

/** Merge an arrival into the visited lattice state. */
function recordVisit(
  visited: Map<string, VisitState>,
  file: string,
  hops: number,
  symbols: ActiveSymbols,
): void {
  const state = visited.get(file);
  if (!state) {
    visited.set(file, { minHops: hops, symbols: symbols === '*' ? '*' : new Set(symbols) });
    return;
  }
  state.minHops = Math.min(state.minHops, hops);
  if (symbols === '*' || state.symbols === '*') {
    state.symbols = '*';
  } else {
    for (const name of symbols) state.symbols.add(name);
  }
}

/**
 * BFS over reverse import edges from the changed files, carrying the
 * affected export-symbol set along the path: a touched `{Foo}` in a leaf
 * module stays `{Foo}` through `export * from` barrels, so high-fan-out
 * barrels filter their hundreds of importers by who actually imports `Foo`
 * instead of truncating alphabetically.
 *
 * The visited state is a per-node lattice `(minHops, expandedSymbols)`:
 * arrivals are expanded only when they carry strictly shorter hops or unseen
 * symbols (e.g. `{Foo}` then `{Bar}` from two changed leaves hitting the same
 * barrel), and only the delta symbols propagate downstream. `runtime` edges
 * are never traversed (they live in the isolated runtime-only recall
 * channel); `path-literal` edges are traversable once (at most one literal
 * hop per path) and mark their arrival terminal.
 */
export function collectDependents(
  graph: ImportGraph,
  changedFiles: readonly string[],
  options: CollectDependentsOptions,
): Map<string, DependentHit> {
  const isTest = options.isTest ?? ((p) => DEFAULT_TEST_RE.test(p));
  const bucketOf = options.bucketOf ?? defaultBucketOf;

  interface QueueEntry {
    file: string;
    hops: number;
    symbols: ActiveSymbols;
    filtered: boolean;
    origin: string;
    viaLiteral: boolean;
  }

  const hits = new Map<string, DependentHit>();
  const queue: QueueEntry[] = [];
  for (const file of new Set(changedFiles)) {
    const touched = options.touchedSymbols.get(file);
    queue.push({
      file,
      hops: 0,
      symbols: touched != null && touched.size > 0 ? touched : '*',
      filtered: false,
      origin: file,
      viaLiteral: false,
    });
  }
  const changedSet = new Set(changedFiles);
  const visited = new Map<string, VisitState>();

  while (queue.length > 0) {
    const { file, hops, symbols, filtered, origin, viaLiteral } = queue.shift()!;
    const { shorter, delta } = arrivalDelta(visited, file, hops, symbols);
    if (!shorter && delta === null) continue;
    recordVisit(visited, file, hops, symbols);
    if (hops >= options.maxHops) continue;
    // A shorter arrival re-expands its full symbol set (children may need
    // the hop improvement); otherwise only the unseen delta propagates.
    const propagate = shorter ? symbols : (delta ?? symbols);

    let neighbors = (graph.reverse.get(file) ?? []).filter(
      // `runtime` edges belong to the isolated runtime-only channel; they
      // must never participate in dependency traversal (their '*' names
      // would destroy barrel denoising). `path-literal` edges may only be
      // traversed once per path (no literal→literal chaining). Type-only
      // edges are excluded when `ignoreTypeImports` is enabled.
      (edge) =>
        edge.kind !== 'runtime' &&
        !(options.ignoreTypeImports === true && edge.typeOnly === true) &&
        (!viaLiteral || edge.kind !== 'path-literal'),
    );
    let filteredHere = false;
    if (propagate !== '*') {
      neighbors = neighbors.filter((edge) => edgeHit(propagate, edge));
      filteredHere = true;
    }
    if (neighbors.length > options.fanOutThreshold) {
      const before = neighbors.length;
      neighbors = capNeighbors(neighbors, options.fanOutNeighborCap, isTest, bucketOf);
      filteredHere = filteredHere || neighbors.length < before;
    }

    for (const edge of neighbors) {
      const nextHops = hops + 1;
      const nextSymbols = propagateSymbols(propagate, edge);
      const nextViaLiteral = viaLiteral || edge.kind === 'path-literal';
      const child = arrivalDelta(visited, edge.importer, nextHops, nextSymbols);
      if (!child.shorter && child.delta === null) continue;
      const childFiltered = filtered || filteredHere;
      // Changed files are traversal roots, not dependents.
      if (!changedSet.has(edge.importer)) {
        const existing = hits.get(edge.importer);
        if (!existing || nextHops < existing.hops) {
          hits.set(edge.importer, {
            file: edge.importer,
            hops: nextHops,
            symbolFiltered: childFiltered,
            origin,
            viaLiteral: nextViaLiteral,
          });
        }
      }
      queue.push({
        file: edge.importer,
        hops: nextHops,
        symbols: nextSymbols,
        filtered: childFiltered,
        origin,
        viaLiteral: nextViaLiteral,
      });
    }
  }
  return hits;
}
