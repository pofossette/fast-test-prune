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
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { extractExportedSymbols, extractTouchedExportedSymbols } from './parser.js';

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
      if (!options.staged) {
        git(repoRoot, ['rev-parse', '--verify', '--quiet', `${range.head}^{commit}`]);
        if (range.base !== undefined) {
          git(repoRoot, ['rev-parse', '--verify', '--quiet', `${range.base}^{commit}`]);
        }
      }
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

export interface TrackedFiles {
  /** Parseable TS/TSX/JS/JSX/MJS files. */
  sourceFiles: string[];
  testFiles: string[];
  /** Every tracked file — the import resolution universe. */
  allFiles: string[];
}

const SOURCE_RE = /\.(?:tsx?|jsx?|mjs)$/;
const TEST_RE = /\.(?:test|spec)\.(?:tsx?|jsx?|mjs)$/;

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

/**
 * Touched exported symbols per changed TS file (null = cannot attribute,
 * fail open). Uses `git diff -U0` over the given diff options.
 */
export function touchedSymbolsOf(
  repoRoot: string,
  options: GitDiffOptions,
  changedFiles: readonly string[],
): Map<string, Set<string> | null> {
  const touched = new Map<string, Set<string> | null>();
  const tsFiles = changedFiles.filter((f) => /\.tsx?$/.test(f) && existsSync(resolve(repoRoot, f)));
  if (tsFiles.length === 0) return touched;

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
  const perFile = new Map<string, string>();
  let current: string | undefined;
  for (const line of diffText.split('\n')) {
    const header = /^diff --git a\/(.+?) b\/.+$/.exec(line);
    if (header) {
      current = header[1]!;
      perFile.set(current, '');
      continue;
    }
    if (current !== undefined) {
      perFile.set(current, `${perFile.get(current)}\n${line}`);
    }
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
    touched.set(file, extractTouchedExportedSymbols(text, extractExportedSymbols(content, file)));
  }
  return touched;
}
