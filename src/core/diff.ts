/**
 * Git diff parsing for the budget selector.
 *
 * Supports:
 *   - worktree diff (`git diff HEAD`, covers staged + unstaged)
 *   - `--staged` index diff (`git diff --cached`)
 *   - `<base>...<head>` range diffs
 *   - `pre-push` stdin ref lines (`<local ref> <local sha> <remote ref> <remote sha>`),
 *     skipping branch/tag deletions and falling back to a default base for
 *     newly pushed branches (remote sha is all zeros)
 *
 * Deletions (`D`) are returned separately: the caller keeps them as virtual
 * nodes in the resolution universe so surviving imports light up. Renames
 * (`R`) contribute their new path to `changed` and their old path to
 * `deleted` (importers of the old path are equally suspect).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  extractExportedSymbols,
  extractTouchedBySpans,
  extractTouchedExportedSymbols,
  topLevelStatementSpans,
} from './parser.js';

export interface DiffFiles {
  /** Added/copied/modified/renamed-to files that exist on disk. */
  changed: string[];
  /** Deleted (or renamed-from) files — kept as virtual graph nodes. */
  deleted: string[];
}

/** Parse `git diff --name-status` output. */
export function parseNameStatusDiff(output: string): DiffFiles {
  const changed: string[] = [];
  const deleted: string[] = [];
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const [status, ...paths] = trimmed.split('\t');
    const file = paths[paths.length - 1];
    if (file === undefined) continue;
    if (status === 'D') {
      deleted.push(file);
    } else if (status?.startsWith('R')) {
      // R100 <old> <new>: importers of the old path are suspect too.
      const oldPath = paths[0];
      if (oldPath !== undefined && oldPath !== file) deleted.push(oldPath);
      changed.push(file);
    } else {
      changed.push(file);
    }
  }
  return { changed, deleted };
}

const ZERO_SHA = /^0+$/;

export interface PrePushRange {
  base: string;
  head: string;
}

/**
 * Parse `pre-push` stdin ref lines into diff ranges. Lines whose local sha is
 * all zeros are branch/tag deletions and are skipped. When the remote sha is
 * all zeros (newly pushed branch), `defaultBase` is used as the diff base.
 */
export function parsePrePushStdin(stdin: string, defaultBase: string): PrePushRange[] {
  const ranges: PrePushRange[] = [];
  for (const line of stdin.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [, localSha, , remoteSha] = parts as [string, string, string, string];
    if (ZERO_SHA.test(localSha)) continue; // deleted branch/tag
    const base = ZERO_SHA.test(remoteSha) ? defaultBase : remoteSha;
    ranges.push({ base, head: localSha });
  }
  return ranges;
}

export interface GitDiffOptions {
  /** Diff the staged index instead of a range/worktree diff. */
  staged?: boolean | undefined;
  /** Diff base ref; combined with `head` as `<base>...<head>`. */
  base?: string | undefined;
  /** Diff head ref (default 'HEAD'). */
  head?: string | undefined;
  /** Raw pre-push stdin content; takes precedence over base/head. */
  prePushStdin?: string | undefined;
  /** Base fallback for newly pushed branches (default 'origin/HEAD'). */
  defaultBase?: string | undefined;
}

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

interface ResolvedRange {
  /** undefined = worktree diff against HEAD (staged + unstaged). */
  base: string | undefined;
  head: string;
}

function diffArgs(options: GitDiffOptions, base: string | undefined, head: string): string[] {
  if (options.staged) return ['--cached'];
  return base !== undefined ? [`${base}...${head}`] : ['HEAD'];
}

/**
 * Compute the changed/deleted file lists for the requested diff mode.
 * Returns null when the diff cannot be computed — the caller must run the
 * full suite (fail open, never silently narrow).
 */
export function getChangedFiles(repoRoot: string, options: GitDiffOptions = {}): DiffFiles | null {
  try {
    const ranges: ResolvedRange[] =
      options.prePushStdin !== undefined
        ? parsePrePushStdin(options.prePushStdin, options.defaultBase ?? 'origin/HEAD')
        : [{ base: options.base, head: options.head ?? 'HEAD' }];
    if (ranges.length === 0) return { changed: [], deleted: [] };

    const changed = new Set<string>();
    const deleted = new Set<string>();
    for (const range of ranges) {
      // No upfront rev-parse validation: `git diff` fails on unresolvable
      // refs anyway, and the catch below fails open — the extra spawns cost
      // ~10ms per run on macOS.
      const output = git(repoRoot, [
        'diff',
        '--name-status',
        '--diff-filter=ACMRD',
        ...diffArgs(options, range.base, range.head),
      ]);
      const parsed = parseNameStatusDiff(output);
      for (const f of parsed.changed) changed.add(f);
      for (const f of parsed.deleted) deleted.add(f);
    }
    // Worktree mode misses untracked files; add them (they are brand-new
    // changes the selector must see).
    if (!options.staged && options.prePushStdin === undefined && options.base === undefined) {
      const untracked = git(repoRoot, ['ls-files', '--others', '--exclude-standard'])
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      for (const f of untracked) changed.add(f);
    }
    // A file both changed and deleted (rename target deleted later) is not a
    // virtual node — the deletion view wins for reporting, but both matter;
    // keep it in both sets, matching TrapMap's rename handling.
    return { changed: [...changed], deleted: [...deleted] };
  } catch {
    return null;
  }
}

export interface DiffWithPatch extends DiffFiles {
  /**
   * Per-file `-U0` patch text keyed by the file's new path (renames included).
   * Empty when the fast single-spawn parse was unsafe and the caller must
   * fall back to a separate `git diff -U0` spawn in `touchedSymbolsOf`.
   */
  patchByFile: Map<string, string>;
}

/**
 * Parse combined `git diff -U0` output into changed/deleted file lists plus
 * per-file patch text. Returns null when any path looks quoted or a block
 * shape is unrecognized — the caller falls back to the `--name-status`
 * spawn, which parses tab-separated paths robustly.
 */
export function parsePatchDiff(output: string): DiffWithPatch | null {
  const changed = new Set<string>();
  const deleted = new Set<string>();
  const patchByFile = new Map<string, string>();

  // Block boundaries by line offsets; block text is sliced lazily (avoids
  // split('\n') + join over the whole multi-hundred-KB output).
  let blockStart = -1;
  let lineStart = 0;
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let sawDevNull = false;
  let sawHunk = false;
  let uncertain = false;

  const stripPrefix = (line: string, prefix: string): string | undefined => {
    const rest = line.slice(prefix.length);
    if (rest.startsWith('"') || rest.includes('\\')) {
      uncertain = true;
      return undefined;
    }
    return rest;
  };

  const closeBlock = (endOffset: number): void => {
    if (blockStart < 0) return;
    if (!uncertain) {
      if (oldPath === undefined && newPath === undefined && !sawDevNull) {
        // Mode-only change or binary file: no ---/+++ lines. Rare enough
        // that the robust fallback is cheaper than parsing the header.
        uncertain = true;
      } else if (oldPath === undefined && newPath !== undefined) {
        changed.add(newPath); // new file: every line is an addition
        if (sawHunk) patchByFile.set(newPath, output.slice(blockStart, endOffset));
      } else if (newPath === undefined && oldPath !== undefined) {
        deleted.add(oldPath); // deleted file
      } else if (oldPath !== undefined && newPath !== undefined) {
        changed.add(newPath);
        if (oldPath !== newPath) deleted.add(oldPath); // rename
        if (sawHunk) patchByFile.set(newPath, output.slice(blockStart, endOffset));
      }
    }
    blockStart = -1;
    oldPath = undefined;
    newPath = undefined;
    sawDevNull = false;
    sawHunk = false;
  };

  while (lineStart <= output.length) {
    let lineEnd = output.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = output.length;
    const line = output.slice(lineStart, lineEnd);
    if (line.startsWith('diff --git ')) {
      closeBlock(lineStart);
      if (uncertain) return null;
      // Patch text starts after the header line: path segments in the header
      // must not feed the touched-symbol identifier scan.
      blockStart = lineEnd + 1;
    } else if (blockStart >= 0) {
      if (line.startsWith('--- ')) {
        const rest = line.slice(4);
        if (rest === '/dev/null') {
          sawDevNull = true;
        } else if (rest.startsWith('a/')) {
          oldPath = stripPrefix(line, '--- a/');
        } else {
          uncertain = true;
        }
      } else if (line.startsWith('+++ ')) {
        const rest = line.slice(4);
        if (rest === '/dev/null') {
          sawDevNull = true;
        } else if (rest.startsWith('b/')) {
          newPath = stripPrefix(line, '+++ b/');
        } else {
          uncertain = true;
        }
      } else if (line.startsWith('@@ ')) {
        sawHunk = true;
      } else if (line.startsWith('rename from ')) {
        oldPath = stripPrefix(line, 'rename from ');
      } else if (line.startsWith('rename to ')) {
        newPath = stripPrefix(line, 'rename to ');
      } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        uncertain = true;
      }
    }
    if (uncertain) return null;
    lineStart = lineEnd + 1;
  }
  closeBlock(output.length);
  if (uncertain) return null;
  return { changed: [...changed], deleted: [...deleted], patchByFile };
}

/**
 * `getChangedFiles` + the `-U0` patch text in a single git spawn, saving one
 * ~10–15ms subprocess per run. Falls back to the robust `--name-status`
 * parse (leaving `patchByFile` empty) when the patch output contains quoted
 * paths or unrecognized blocks. Returns null on any git failure (fail open).
 */
export function getChangedFilesWithPatch(
  repoRoot: string,
  options: GitDiffOptions = {},
): DiffWithPatch | null {
  try {
    const ranges: ResolvedRange[] =
      options.prePushStdin !== undefined
        ? parsePrePushStdin(options.prePushStdin, options.defaultBase ?? 'origin/HEAD')
        : [{ base: options.base, head: options.head ?? 'HEAD' }];
    if (ranges.length === 0) return { changed: [], deleted: [], patchByFile: new Map() };

    const changed = new Set<string>();
    const deleted = new Set<string>();
    const patchByFile = new Map<string, string>();
    for (const range of ranges) {
      const output = git(repoRoot, [
        'diff',
        '-U0',
        '--diff-filter=ACMRD',
        ...diffArgs(options, range.base, range.head),
      ]);
      const parsed = parsePatchDiff(output);
      if (parsed === null) {
        // Robust fallback: name-status for the lists, empty patch map (the
        // caller's touchedSymbolsOf spawns its own -U0 diff).
        const basic = getChangedFiles(repoRoot, options);
        return basic === null ? null : { ...basic, patchByFile: new Map() };
      }
      for (const f of parsed.changed) changed.add(f);
      for (const f of parsed.deleted) deleted.add(f);
      for (const [file, patch] of parsed.patchByFile) patchByFile.set(file, patch);
    }
    // Worktree mode misses untracked files; add them (same as getChangedFiles).
    if (!options.staged && options.prePushStdin === undefined && options.base === undefined) {
      const untracked = git(repoRoot, ['ls-files', '--others', '--exclude-standard'])
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      for (const f of untracked) changed.add(f);
    }
    return { changed: [...changed], deleted: [...deleted], patchByFile };
  } catch {
    return null;
  }
}

export interface TrackedFiles {
  /** Parseable TS/TSX/JS/JSX/MJS files. */
  sourceFiles: string[];
  testFiles: string[];
  /** Every tracked file — the import resolution universe. */
  allFiles: string[];
}

const SOURCE_RE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const TEST_RE = /[.-](?:test|spec|e2e)(?:\.[a-zA-Z0-9_-]+)*\.(?:[cm]?tsx?|[cm]?jsx?)$/;

export function isTestFile(path: string): boolean {
  return TEST_RE.test(path);
}

/** List the repo's tracked files via `git ls-files`; null when unavailable. */
export function listTrackedFiles(repoRoot: string): TrackedFiles | null {
  try {
    const allFiles = git(repoRoot, ['ls-files'])
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const sourceFiles = allFiles.filter((f) => SOURCE_RE.test(f));
    return {
      sourceFiles,
      testFiles: sourceFiles.filter((f) => TEST_RE.test(f)),
      allFiles,
    };
  } catch {
    return null;
  }
}

export interface TrackedFilesSnapshot {
  /** `.git/index` fingerprint (`ino:mtimeMs:size`); null = never reuse. */
  stamp: string | null;
  files: TrackedFiles;
}

function gitIndexStamp(repoRoot: string): string | null {
  try {
    // `.git` is a directory in plain clones; in linked worktrees/submodules
    // it is a file, so the stamp (and reuse) silently disables itself there.
    const stat = statSync(join(repoRoot, '.git', 'index'));
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/**
 * `listTrackedFiles` with reuse: `git ls-files` output is a pure function of
 * the git index, so when the `.git/index` fingerprint matches the previous
 * snapshot the spawn (~6ms on macOS) is skipped. Returns null when git is
 * unavailable (fail open, same as `listTrackedFiles`).
 */
export function snapshotTrackedFiles(
  repoRoot: string,
  previous: TrackedFilesSnapshot | undefined,
): TrackedFilesSnapshot | null {
  const stamp = gitIndexStamp(repoRoot);
  if (stamp !== null && previous !== undefined && previous.stamp === stamp) {
    return previous;
  }
  const files = listTrackedFiles(repoRoot);
  if (files === null) return null;
  return { stamp, files };
}

/**
 * Touched exported symbols per changed TS file (null = cannot attribute,
 * fail open). Uses `git diff -U0` over the given diff options.
 *
 * Attribution is AST-span based first: diff hunk line ranges are intersected
 * with the new file's top-level statement spans (`extractTouchedBySpans`),
 * failing open (null) on touched private top-level statements; when no span
 * is intersected (e.g. import-line-only changes) the loose identifier scan
 * (`extractTouchedExportedSymbols`) takes over.
 *
 * `exportsOf` optionally supplies a file's current exported symbols from the
 * graph cache (populated by `updateGraphCache`), avoiding a full re-parse of
 * every changed file on warm runs; files it misses are parsed from disk.
 *
 * `patchByFile` optionally supplies per-file `-U0` patch text already
 * captured by `getChangedFilesWithPatch`, avoiding a second git spawn;
 * when absent (or empty) the diff is spawned here as before.
 */
export function touchedSymbolsOf(
  repoRoot: string,
  options: GitDiffOptions,
  changedFiles: readonly string[],
  exportsOf?: (file: string) => ReadonlySet<string> | undefined,
  patchByFile?: ReadonlyMap<string, string>,
): Map<string, Set<string> | null> {
  const touched = new Map<string, Set<string> | null>();
  const tsFiles = changedFiles.filter((f) => SOURCE_RE.test(f) && existsSync(resolve(repoRoot, f)));
  if (tsFiles.length === 0) return touched;

  let perFile: ReadonlyMap<string, string>;
  if (patchByFile !== undefined && patchByFile.size > 0) {
    perFile = patchByFile;
  } else {
    let diffText = '';
    try {
      diffText = git(repoRoot, [
        'diff',
        '-U0',
        ...diffArgs(options, options.base, options.head ?? 'HEAD'),
        '--',
        ...tsFiles,
      ]);
    } catch {
      return touched;
    }
    // Split the combined diff back into per-file hunks.
    const split = new Map<string, string[]>();
    let current: string | undefined;
    for (const line of diffText.split('\n')) {
      const header = /^diff --git a\/(.+?) b\/.+$/.exec(line);
      if (header) {
        current = header[1]!;
        split.set(current, []);
        continue;
      }
      if (current !== undefined) {
        split.get(current)!.push(line);
      }
    }
    perFile = new Map([...split].map(([file, lines]) => [file, lines.join('\n')]));
  }
  for (const file of tsFiles) {
    const text = perFile.get(file);
    if (text === undefined) continue;
    let content: string;
    try {
      content = readFileSync(resolve(repoRoot, file), 'utf8');
    } catch {
      continue;
    }
    const exported = exportsOf?.(file) ?? extractExportedSymbols(content, file);
    // AST-span attribution first; fall back to the loose identifier scan
    // when no top-level span intersects any hunk.
    const bySpans = extractTouchedBySpans(text, content, topLevelStatementSpans(content, file));
    touched.set(
      file,
      bySpans === undefined ? extractTouchedExportedSymbols(text, exported) : bySpans,
    );
  }
  return touched;
}
