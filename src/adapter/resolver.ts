/**
 * Module specifier resolution for the import graph, derived entirely from
 * the live Vitest/Vite configuration — zero hardcoded repo paths.
 *
 * Resolution sources, in order:
 *   1. relative specifiers (`./foo`, `../bar`)
 *   2. the owning project's `resolve.alias` (object and array form, string
 *      and RegExp `find`)
 *   3. the nearest `tsconfig.json`'s `compilerOptions.paths` (one-level
 *      `extends` support)
 *   4. bare package specifiers via `require.resolve`, mapped back into the
 *      repo when they land inside it (covers pnpm/npm workspace symlinks)
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, posix, resolve as resolvePath } from 'node:path';

import { resolutionCandidates } from '../core/graph.js';

export interface AliasEntry {
  find: string | RegExp;
  replacement: string;
}

export interface TsconfigPaths {
  /** Absolute base directory for path targets. */
  baseUrl: string;
  paths: Record<string, string[]>;
}

export interface ProjectContext {
  name: string;
  /** Absolute project root. */
  root: string;
  /** Repo-relative root prefix ('' for the repo root itself, else trailing '/'). */
  rootPrefix: string;
  aliases: AliasEntry[];
  tsconfigPaths: TsconfigPaths | null;
}

function toPosix(path: string): string {
  return path.replace(/\\/g, '/');
}

function repoRelative(absPath: string, repoRoot: string): string {
  const rel = toPosix(posix.relative(toPosix(repoRoot), toPosix(absPath)));
  return rel;
}

function rootPrefixOf(root: string, repoRoot: string): string {
  const rel = repoRelative(root, repoRoot);
  return rel === '' || rel === '.' ? '' : `${rel}/`;
}

// ── tsconfig paths ────────────────────────────────────────────────────

function stripJsonComments(text: string): string {
  return text.replace(
    /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('/') ? ' '.repeat(match.length) : match),
  );
}

interface TsconfigShape {
  extends?: string;
  compilerOptions?: {
    baseUrl?: string;
    paths?: Record<string, string[]>;
  };
}

function readTsconfig(path: string): TsconfigShape | null {
  try {
    return JSON.parse(stripJsonComments(readFileSync(path, 'utf8'))) as TsconfigShape;
  } catch {
    return null;
  }
}

/**
 * Find the nearest tsconfig.json walking up from `root` to (and including)
 * `repoRoot`, and extract `compilerOptions.paths`. One level of `extends`
 * is followed.
 */
export function findTsconfigPaths(root: string, repoRoot: string): TsconfigPaths | null {
  let dir = root;
  const stop = dirname(repoRoot);
  while (true) {
    const candidate = join(dir, 'tsconfig.json');
    if (existsSync(candidate)) {
      const shape = readTsconfig(candidate);
      const baseShape = resolveExtends(shape, dirname(candidate));
      const effective: TsconfigShape = {
        compilerOptions: {
          ...(baseShape?.compilerOptions ?? {}),
          ...(shape?.compilerOptions ?? {}),
        },
      };
      const paths = effective.compilerOptions?.paths;
      if (!paths) return null;
      const baseUrl = resolvePath(dirname(candidate), effective.compilerOptions?.baseUrl ?? '.');
      return { baseUrl, paths };
    }
    if (dir === stop || dir === dirname(dir)) return null;
    dir = dirname(dir);
  }
}

function resolveExtends(shape: TsconfigShape | null, dir: string): TsconfigShape | null {
  if (!shape?.extends || typeof shape.extends !== 'string') return null;
  const target = resolvePath(
    dir,
    shape.extends.endsWith('.json') ? shape.extends : `${shape.extends}.json`,
  );
  return readTsconfig(target);
}

// ── Alias handling ────────────────────────────────────────────────────

/** Vite's string-pattern alias matching: exact or `<find>/` prefix. */
function stringAliasMatches(find: string, importee: string): boolean {
  return importee === find || importee.startsWith(`${find}/`);
}

function applyAlias(entry: AliasEntry, importee: string): string | undefined {
  if (entry.find instanceof RegExp) {
    return entry.find.test(importee) ? importee.replace(entry.find, entry.replacement) : undefined;
  }
  return stringAliasMatches(entry.find, importee)
    ? importee.replace(entry.find, entry.replacement)
    : undefined;
}

// ── Resolver ──────────────────────────────────────────────────────────

export type SpecifierResolver = (importer: string, specifier: string) => string | undefined;

/**
 * Create the specifier resolver for a run. `universe` is the set of
 * repo-relative files that can resolve (the graph resolution universe).
 */
export function createResolver(
  repoRoot: string,
  projects: readonly ProjectContext[],
  universe: Set<string>,
): SpecifierResolver {
  // Order projects by rootPrefix length descending so the most specific
  // project wins when roots nest.
  const sorted = [...projects].sort((a, b) => b.rootPrefix.length - a.rootPrefix.length);
  const repoRootReal = toPosix(realpathSafe(repoRoot));

  const resolveToFile = (base: string): string | undefined => {
    const rel = repoRelative(base, repoRoot);
    return resolutionCandidates(rel).find((c) => universe.has(c));
  };

  const resolveRelative = (importer: string, specifier: string): string | undefined => {
    const base = posix.normalize(posix.join(posix.dirname(importer), specifier));
    return resolutionCandidates(base).find((c) => universe.has(c));
  };

  const resolveAlias = (project: ProjectContext, specifier: string): string | undefined => {
    for (const entry of project.aliases) {
      const replaced = applyAlias(entry, specifier);
      if (replaced === undefined) continue;
      const abs = isAbsolute(replaced) ? replaced : resolvePath(project.root, replaced);
      const hit = resolveToFile(abs);
      if (hit) return hit;
    }
    return undefined;
  };

  const resolveTsPaths = (project: ProjectContext, specifier: string): string | undefined => {
    const ts = project.tsconfigPaths;
    if (!ts) return undefined;
    for (const [pattern, targets] of Object.entries(ts.paths)) {
      const star = pattern.indexOf('*');
      let matchedPart: string | undefined;
      if (star === -1) {
        if (specifier !== pattern) continue;
        matchedPart = '';
      } else {
        const prefix = pattern.slice(0, star);
        const suffix = pattern.slice(star + 1);
        if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
        matchedPart = specifier.slice(prefix.length, specifier.length - suffix.length);
      }
      for (const target of targets) {
        const substituted = matchedPart === '' ? target : target.replace('*', matchedPart);
        const hit = resolveToFile(join(ts.baseUrl, substituted));
        if (hit) return hit;
      }
    }
    return undefined;
  };

  const requireCache = new Map<string, NodeRequire>();

  const resolvePackage = (importer: string, specifier: string): string | undefined => {
    // Scoped / bare package specifiers: resolve via Node's algorithm and map
    // back into the repo. Covers workspace packages linked through
    // node_modules (pnpm/npm/yarn) without any hardcoded package mapping.
    try {
      const importerDir = dirname(join(repoRoot, importer));
      let req = requireCache.get(importerDir);
      if (!req) {
        req = createRequire(join(importerDir, 'budget-require.js'));
        requireCache.set(importerDir, req);
      }
      const resolved = req.resolve(specifier);
      const real = toPosix(realpathSafe(resolved));
      const prefix = `${repoRootReal}/`;
      if (!real.startsWith(prefix)) return undefined;
      const rel = real.slice(prefix.length);
      return resolutionCandidates(rel).find((c) => universe.has(c)) ?? undefined;
    } catch {
      return undefined;
    }
  };

  return (importer, specifier) => {
    if (specifier.startsWith('.')) return resolveRelative(importer, specifier);
    const project =
      sorted.find((p) => p.rootPrefix === '' || importer.startsWith(p.rootPrefix)) ??
      sorted[sorted.length - 1];
    if (project === undefined) return resolvePackage(importer, specifier);
    return (
      resolveAlias(project, specifier) ??
      resolveTsPaths(project, specifier) ??
      resolvePackage(importer, specifier)
    );
  };
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// ── Project context extraction from a live Vitest instance ────────────

interface ViteAliasLike {
  find: string | RegExp;
  replacement: string;
}

interface ProjectLike {
  name: string;
  config?: { root?: string };
  vite?: { config?: { root?: string; resolve?: { alias?: unknown } } };
}

interface VitestLike {
  config: { root: string };
  projects: readonly ProjectLike[];
}

function normalizeAliases(alias: unknown): AliasEntry[] {
  if (!alias) return [];
  if (Array.isArray(alias)) {
    const out: AliasEntry[] = [];
    for (const entry of alias as ViteAliasLike[]) {
      if (entry && (typeof entry.find === 'string' || entry.find instanceof RegExp)) {
        out.push({ find: entry.find, replacement: String(entry.replacement) });
      }
    }
    return out;
  }
  if (typeof alias === 'object') {
    return Object.entries(alias as Record<string, string>).map(([find, replacement]) => ({
      find,
      replacement: String(replacement),
    }));
  }
  return [];
}

/**
 * Extract per-project resolution contexts from a Vitest instance: each
 * project's root, name, `resolve.alias` (both object and array form,
 * including RegExp finds) and the nearest tsconfig `paths`.
 */
export function extractProjectContexts(ctx: VitestLike): ProjectContext[] {
  const repoRoot = ctx.config.root;
  const seen = new Set<string>();
  const out: ProjectContext[] = [];
  for (const project of ctx.projects) {
    const root = project.vite?.config?.root ?? project.config?.root ?? repoRoot;
    const rootPrefix = rootPrefixOf(root, repoRoot);
    if (seen.has(rootPrefix)) continue;
    seen.add(rootPrefix);
    out.push({
      name: project.name || rootPrefix || '(root)',
      root,
      rootPrefix,
      aliases: normalizeAliases(project.vite?.config?.resolve?.alias),
      tsconfigPaths: findTsconfigPaths(root, repoRoot),
    });
  }
  if (out.length === 0) {
    out.push({
      name: '(root)',
      root: repoRoot,
      rootPrefix: '',
      aliases: [],
      tsconfigPaths: findTsconfigPaths(repoRoot, repoRoot),
    });
  }
  return out;
}
