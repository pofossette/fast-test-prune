/**
 * Exact npm package extraction from lockfile changes (`pnpm-lock.yaml`,
 * `package-lock.json`).
 *
 * When only a lockfile changed, the selector would normally fall back to the
 * full suite (build-critical-config rule). If the changed package names can
 * be extracted *confidently*, the caller instead recalls exactly the tests
 * that transitively import those packages via the `npm:<pkg>` virtual graph
 * nodes (see graph.ts). Any doubt — unparseable content, an unexplained
 * content delta, missing git objects — fails open: the caller gets
 * `undefined` and the build-critical global rule stays in charge.
 *
 * The extraction compares full before/after contents (structural scan for
 * pnpm, `JSON.parse` for npm) rather than diff lines: with zero-context
 * diffs, version-bump lines (`version: 4.17.22`) cannot be attributed to
 * their package, and the before/after compare is far more robust.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RepoPath } from './types.js';

export type LockfileKind = 'pnpm' | 'npm';

/** Lockfile kind by basename (matches at any depth, like the config rules). */
export function lockfileKindOf(path: string): LockfileKind | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (base === 'pnpm-lock.yaml') return 'pnpm';
  if (base === 'package-lock.json') return 'npm';
  return null;
}

// ── pnpm-lock.yaml (indentation-aware line scan) ──────────────────────

const PNPM_IMPORTER_NAME_RE = /^(?:@[\w.-]+\/)?[\w.-]+$/;

/**
 * Split a `packages:`/`snapshots:` key into (name, version identity).
 * Handles v6 (`/lodash@4.17.21`), v9 (`lodash@4.17.21`,
 * `'@babel/core@7.23.0'`), peer suffixes (`foo@1.0.0(bar@2.0.0)` — kept as
 * part of the identity) and aliased installs (`x@npm:y@1.0.0` — the alias is
 * the import-relevant name). Returns null for non-package keys.
 */
function splitPnpmPackageKey(key: string): [string, string] | null {
  const at = key.indexOf('@', 1);
  if (at <= 0) return null;
  const name = key.slice(0, at).replace(/^\//, '');
  const version = key.slice(at + 1);
  if (!PNPM_IMPORTER_NAME_RE.test(name) || version === '') return null;
  return [name, version];
}

function indentOf(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === ' ') i++;
  return i;
}

/** Strip one pair of surrounding single quotes from a YAML key. */
function unquote(key: string): string {
  return key.startsWith("'") && key.endsWith("'") ? key.slice(1, -1) : key;
}

/**
 * Extract package name → resolved-version identities from pnpm-lock.yaml
 * content: `packages:`/`snapshots:` section keys (2-space indent), plus
 * `importers:` dependency entries (`name:` at 6 spaces followed by
 * `version:` at 8, or inline `name: <version>`). Returns null when the
 * content does not look like a pnpm lockfile at all.
 */
function pnpmPackageVersions(content: string): Map<string, Set<string>> | null {
  const versions = new Map<string, Set<string>>();
  let section: 'importers' | 'packages' | 'other' = 'other';
  let importerName: string | null = null;
  let sawLockfileVersion = false;

  const add = (name: string, version: string): void => {
    const set = versions.get(name) ?? new Set<string>();
    set.add(version);
    versions.set(name, set);
  };

  for (const line of content.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const indent = indentOf(line);
    const trimmed = line.trim();

    if (indent === 0) {
      if (trimmed.startsWith('lockfileVersion:')) sawLockfileVersion = true;
      section =
        trimmed === 'importers:'
          ? 'importers'
          : trimmed === 'packages:' || trimmed === 'snapshots:'
            ? 'packages'
            : 'other';
      importerName = null;
      continue;
    }

    if (section === 'packages') {
      // Package keys sit at exactly 2-space indent, ending with ':' (or an
      // inline empty body `: {}`). Deeper lines are per-package metadata.
      if (indent === 2) {
        const keyMatch = /^(.+?):\s*(?:\{\})?\s*$/.exec(trimmed);
        if (keyMatch) {
          const split = splitPnpmPackageKey(unquote(keyMatch[1]!));
          if (split !== null) add(split[0], split[1]);
        }
      }
      continue;
    }

    if (section === 'importers') {
      if (indent === 6) {
        // `      lodash:` (block entry) or `      lodash: 4.17.21` (inline).
        importerName = null;
        const entryMatch = /^(?:'((?:@[\w./-]+))'|((?:@[\w.-]+\/)?[\w.-]+)):\s*(\S.*?)?\s*$/.exec(
          trimmed,
        );
        if (entryMatch) {
          const name = entryMatch[1] ?? entryMatch[2]!;
          if (
            name !== 'dependencies' &&
            name !== 'devDependencies' &&
            name !== 'optionalDependencies'
          ) {
            const inline = entryMatch[3];
            if (inline !== undefined && inline !== '') {
              add(name, unquote(inline));
            } else {
              importerName = name;
            }
          }
        }
        continue;
      }
      if (indent === 8 && importerName !== null) {
        const versionMatch = /^version:\s*(\S+)\s*$/.exec(trimmed);
        if (versionMatch) add(importerName, unquote(versionMatch[1]!));
      }
    }
  }
  return sawLockfileVersion || versions.size > 0 ? versions : null;
}

// ── package-lock.json (JSON.parse) ────────────────────────────────────

interface NpmLockPackageEntry {
  version?: unknown;
  resolved?: unknown;
  dependencies?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function addNpmVersion(
  versions: Map<string, Set<string>>,
  name: string,
  entry: NpmLockPackageEntry,
): void {
  const identity =
    typeof entry.version === 'string'
      ? entry.version
      : typeof entry.resolved === 'string'
        ? `resolved:${entry.resolved}`
        : '?';
  const set = versions.get(name) ?? new Set<string>();
  set.add(identity);
  versions.set(name, set);
}

/**
 * Extract package name → version identities from package-lock.json content:
 * the `packages` map (lockfileVersion ≥ 2; nested `node_modules/a/…/b` keys
 * attribute to the deepest segment) and, recursively, the legacy
 * `dependencies` tree (lockfileVersion 1). Returns null when neither section
 * is present or the JSON is invalid.
 */
function npmPackageVersions(content: string): Map<string, Set<string>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const versions = new Map<string, Set<string>>();

  if (isRecord(parsed.packages)) {
    for (const [key, entry] of Object.entries(parsed.packages)) {
      if (key === '' || !isRecord(entry)) continue;
      const segments = key.split('node_modules/');
      const name = segments[segments.length - 1]!;
      if (name === '' || name.includes('/node_modules')) continue;
      addNpmVersion(versions, name, entry);
    }
  }

  const walkLegacy = (deps: Record<string, unknown>): void => {
    for (const [name, entry] of Object.entries(deps)) {
      if (!isRecord(entry)) continue;
      addNpmVersion(versions, name, entry);
      if (isRecord(entry.dependencies)) walkLegacy(entry.dependencies);
    }
  };
  if (isRecord(parsed.dependencies)) walkLegacy(parsed.dependencies);

  return versions.size > 0 ? versions : null;
}

// ── Public API ────────────────────────────────────────────────────────

/**
 * The set of npm package names whose resolved version identity changed
 * between two lockfile contents (bump, add, remove).
 *
 * Returns null — fail open — when either side cannot be parsed, or when the
 * contents differ but no package identity changed (an unexplained delta,
 * e.g. a `settings:`/`lockfileVersion` edit: narrowing precisely would risk
 * silently dropping tests).
 */
export function changedPackagesFromContents(
  before: string,
  after: string,
  kind: LockfileKind,
): Set<string> | null {
  if (before === after) return null;
  const extract = kind === 'pnpm' ? pnpmPackageVersions : npmPackageVersions;
  const beforeMap = extract(before);
  const afterMap = extract(after);
  if (beforeMap === null || afterMap === null) return null;

  const names = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  const changed = new Set<string>();
  for (const name of names) {
    const beforeVersions = beforeMap.get(name);
    const afterVersions = afterMap.get(name);
    if (beforeVersions === undefined || afterVersions === undefined) {
      changed.add(name);
      continue;
    }
    if (
      beforeVersions.size !== afterVersions.size ||
      ![...beforeVersions].every((v) => afterVersions.has(v))
    ) {
      changed.add(name);
    }
  }
  // An empty delta over differing contents means the change is something our
  // scan does not model (settings, lockfileVersion, ...) — fail open.
  return changed.size > 0 ? changed : null;
}

export interface LockfileDiffOptions {
  /** Diff the staged index instead of a range/worktree diff. */
  staged?: boolean | undefined;
  /** Diff base ref; combined with `head` as `<base>...<head>`. */
  base?: string | undefined;
  /** Diff head ref (default 'HEAD'). */
  head?: string | undefined;
}

function git(repoRoot: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Read the before/after contents of one lockfile for the given diff mode.
 * Mirrors the diff semantics of `getChangedFiles`: worktree (HEAD vs disk),
 * staged (HEAD vs index), or a `<base>...<head>` range (merge-base vs head).
 * Returns null when either side cannot be read (e.g. a newly added lockfile)
 * — the caller fails open.
 */
function readLockfilePair(
  repoRoot: string,
  file: string,
  options: LockfileDiffOptions,
): { before: string; after: string } | null {
  let before: string | null;
  let after: string | null;
  if (options.staged) {
    before = git(repoRoot, ['show', `HEAD:${file}`]);
    after = git(repoRoot, ['show', `:${file}`]);
  } else if (options.base !== undefined) {
    const head = options.head ?? 'HEAD';
    const mergeBase = git(repoRoot, ['merge-base', options.base, head])?.trim();
    if (!mergeBase) return null;
    before = git(repoRoot, ['show', `${mergeBase}:${file}`]);
    after = git(repoRoot, ['show', `${head}:${file}`]);
  } else {
    before = git(repoRoot, ['show', `HEAD:${file}`]);
    try {
      after = readFileSync(join(repoRoot, file), 'utf8');
    } catch {
      after = null;
    }
  }
  return before === null || after === null ? null : { before, after };
}

/**
 * Changed npm package names per changed lockfile, for precise `npm:<pkg>`
 * recall. Returns undefined — fail open to the build-critical global rule —
 * when no lockfile changed, when any changed lockfile cannot be read or
 * parsed, or when the extracted package set is empty.
 *
 * A simultaneous `package.json` change needs no special handling here: the
 * selection rules mark it global on their own.
 */
export function lockfilePackageChanges(
  repoRoot: string,
  options: LockfileDiffOptions,
  changedFiles: readonly RepoPath[],
): Map<RepoPath, string[]> | undefined {
  const lockfiles = changedFiles.filter((file) => lockfileKindOf(file) !== null);
  if (lockfiles.length === 0) return undefined;

  const out = new Map<RepoPath, string[]>();
  for (const file of lockfiles) {
    const kind = lockfileKindOf(file)!;
    const pair = readLockfilePair(repoRoot, file, options);
    if (pair === null) return undefined;
    const changed = changedPackagesFromContents(pair.before, pair.after, kind);
    if (changed === null) return undefined;
    out.set(file, [...changed].sort());
  }
  return out;
}
