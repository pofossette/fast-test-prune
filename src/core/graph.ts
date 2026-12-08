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
 * `mock` / `runtime`) so the reverse traversal can propagate the *affected
 * export symbol set* through re-export barrels instead of dropping it at
 * the first barrel hop.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { TrackedFilesSnapshot } from './diff.js';
import { parseModule } from './parser.js';
import type { EdgeKind, ImportGraph, RepoPath, ReverseEdge } from './types.js';

export type { EdgeKind, ImportGraph, ReverseEdge } from './types.js';

export const PARSEABLE_RE = /\.(?:tsx?|jsx?|mjs)$/;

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
    for (const parsed of parseModule(content, file).imports) {
      const resolved = options.resolve(file, parsed.specifier);
      if (!resolved || resolved === file || !fileSet.has(resolved)) continue;
      const list = reverse.get(resolved) ?? [];
      const edge: ReverseEdge = { importer: file, names: parsed.names, kind: parsed.kind };
      if (parsed.reexports !== undefined) edge.reexports = parsed.reexports;
      list.push(edge);
      reverse.set(resolved, list);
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
}

export interface GraphCache {
  version: 1;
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
  return { version: 1, files: {} };
}

export function loadGraphCache(path: string): GraphCache {
  try {
    if (!existsSync(path)) return emptyGraphCache();
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<GraphCache>;
    if (parsed.version !== 1 || typeof parsed.files !== 'object' || !parsed.files) {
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
      cached.exports !== undefined
    )
      continue;

    let content: string;
    try {
      content = readFileSync(join(repoRoot, file), 'utf8');
    } catch {
      continue;
    }

    const edges: CachedEdge[] = [];
    const parsed = parseModule(content, file);
    for (const parsedImport of parsed.imports) {
      const resolved = options.resolve(file, parsedImport.specifier);
      if (!resolved || resolved === file || !universe.has(resolved)) continue;
      const edge: CachedEdge = {
        target: resolved,
        names: parsedImport.names,
        kind: parsedImport.kind,
      };
      if (parsedImport.reexports !== undefined) edge.reexports = parsedImport.reexports;
      edges.push(edge);
    }
    cache.files[file] = {
      mtimeMs,
      size,
      exports: [...parsed.exports],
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

/** Build the in-memory reverse graph from cache entries. */
export function graphFromCache(cache: GraphCache, universe: Set<string>): ImportGraph {
  const reverse = new Map<string, ReverseEdge[]>();
  for (const [importer, entry] of Object.entries(cache.files)) {
    for (const edge of entry.edges) {
      if (!universe.has(edge.target)) continue;
      const list = reverse.get(edge.target) ?? [];
      const out: ReverseEdge = { importer, names: edge.names, kind: edge.kind };
      if (edge.reexports !== undefined) out.reexports = edge.reexports;
      list.push(out);
      reverse.set(edge.target, list);
    }
  }
  return { reverse, files: universe };
}

/**
 * Merge runtime-observed edges (e.g. from Vitest importDurations) into the
 * cache. These cover dynamic `import()` / `vi.importActual` chains that
 * static analysis cannot see. Edges are marked `runtime` so re-parsing never
 * loses them. Returns the number of new edges added.
 */
export function mergeRuntimeEdges(
  cache: GraphCache,
  edges: readonly { importer: RepoPath; target: RepoPath }[],
  universe: Set<string>,
): number {
  let added = 0;
  for (const { importer, target } of edges) {
    if (importer === target) continue;
    if (!universe.has(importer) || !universe.has(target)) continue;
    const entry = cache.files[importer] ?? { mtimeMs: 0, size: 0, edges: [] };
    const exists = entry.edges.some(
      (e) => e.target === target && (e.kind === 'runtime' || e.names === '*'),
    );
    if (exists) continue;
    entry.edges.push({ target, names: '*', kind: 'runtime', runtime: true });
    cache.files[importer] = entry;
    added += 1;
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

const DEFAULT_TEST_RE = /\.(?:test|spec)\.(?:tsx?|jsx?|mjs)$/;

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
  // import/dynamic/mock/runtime: the module is consumed internally, so any
  // of the consumer's exports may change behavior — cannot stay symbol-precise.
  return '*';
}

function edgeHit(symbols: ActiveSymbols, edge: ReverseEdge): boolean {
  return symbols === '*' || edge.names === '*' || edge.names.some((name) => symbols.has(name));
}

/**
 * BFS over reverse import edges from the changed files, carrying the
 * affected export-symbol set along the path: a touched `{Foo}` in a leaf
 * module stays `{Foo}` through `export * from` barrels, so high-fan-out
 * barrels filter their hundreds of importers by who actually imports `Foo`
 * instead of truncating alphabetically. When symbols are unknown ('*'),
 * fan-out is bounded by capNeighbors; hop count bounds the total depth.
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
    });
  }
  const minHops = new Map<string, number>([...changedFiles].map((f) => [f, 0]));
  // File → hops at which it was expanded with '*' symbols. A later narrow-set
  // visit adds nothing once the unfiltered one ran at no-more hops, and an
  // unfiltered visit must still run even if a narrow one happened first.
  const expandedStarAt = new Map<string, number>();

  while (queue.length > 0) {
    const { file, hops, symbols, filtered, origin } = queue.shift()!;
    if (symbols === '*') {
      const starAt = expandedStarAt.get(file);
      if (starAt !== undefined && starAt <= hops) continue;
    } else {
      // Stale narrow entry: a shorter path, or an unfiltered expansion, won.
      if ((minHops.get(file) ?? 0) < hops) continue;
      const starAt = expandedStarAt.get(file);
      if (starAt !== undefined && starAt <= hops) continue;
    }
    if (hops >= options.maxHops) continue;
    if (symbols === '*') expandedStarAt.set(file, hops);

    let neighbors = graph.reverse.get(file) ?? [];
    let filteredHere = false;
    if (symbols !== '*') {
      neighbors = neighbors.filter((edge) => edgeHit(symbols, edge));
      filteredHere = true;
    }
    if (neighbors.length > options.fanOutThreshold) {
      const before = neighbors.length;
      neighbors = capNeighbors(neighbors, options.fanOutNeighborCap, isTest, bucketOf);
      filteredHere = filteredHere || neighbors.length < before;
    }

    for (const edge of neighbors) {
      const nextHops = hops + 1;
      const known = minHops.get(edge.importer);
      if (known !== undefined && known <= nextHops) continue;
      minHops.set(edge.importer, nextHops);
      const childFiltered = filtered || filteredHere;
      hits.set(edge.importer, {
        file: edge.importer,
        hops: nextHops,
        symbolFiltered: childFiltered,
        origin,
      });
      queue.push({
        file: edge.importer,
        hops: nextHops,
        symbols: propagateSymbols(symbols, edge),
        filtered: childFiltered,
        origin,
      });
    }
  }
  return hits;
}
