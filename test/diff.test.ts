import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  getChangedFiles,
  getChangedFilesWithPatch,
  isTestFile,
  parseNameStatusDiff,
  parsePatchDiff,
  parsePrePushStdin,
  snapshotTrackedFiles,
  touchedSymbolsOf,
} from '../src/core/diff.js';
import { parseBudgetMs } from '../src/core/types.js';

describe('parseNameStatusDiff', () => {
  it('splits changed and deleted files', () => {
    const diff = parseNameStatusDiff(
      ['M\tsrc/a.ts', 'A\tsrc/b.ts', 'D\tsrc/c.ts', 'C\tsrc/d.ts\tsrc/e.ts'].join('\n'),
    );
    expect(diff.changed).toEqual(['src/a.ts', 'src/b.ts', 'src/e.ts']);
    expect(diff.deleted).toEqual(['src/c.ts']);
  });

  it('treats renames as changed-new + deleted-old', () => {
    const diff = parseNameStatusDiff('R100\tsrc/old.ts\tsrc/new.ts');
    expect(diff.changed).toEqual(['src/new.ts']);
    expect(diff.deleted).toEqual(['src/old.ts']);
  });

  it('ignores blank lines', () => {
    expect(parseNameStatusDiff('\nM\tsrc/a.ts\n\n')).toEqual({
      changed: ['src/a.ts'],
      deleted: [],
    });
  });
});

describe('parsePatchDiff', () => {
  it('parses modified, added, deleted and renamed blocks', () => {
    const patch = [
      'diff --git a/src/m.ts b/src/m.ts',
      'index 111..222 100644',
      '--- a/src/m.ts',
      '+++ b/src/m.ts',
      '@@ -1 +1 @@ export const m = 1;',
      '-export const m = 1;',
      '+export const m = 2;',
      'diff --git a/src/new.ts b/src/new.ts',
      'new file mode 100644',
      'index 000..333',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1 @@',
      '+export const n = 1;',
      'diff --git a/src/gone.ts b/src/gone.ts',
      'deleted file mode 100644',
      'index 444..000',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-export const g = 1;',
      'diff --git a/src/old.ts b/src/renamed.ts',
      'similarity index 90%',
      'rename from src/old.ts',
      'rename to src/renamed.ts',
      'index 555..666 100644',
      '--- a/src/old.ts',
      '+++ b/src/renamed.ts',
      '@@ -1 +1 @@ export const r = 1;',
      '-export const r = 1;',
      '+export const r = 2;',
      '',
    ].join('\n');
    const parsed = parsePatchDiff(patch);
    expect(parsed).not.toBeNull();
    expect(parsed!.changed.sort()).toEqual(['src/m.ts', 'src/new.ts', 'src/renamed.ts']);
    expect(parsed!.deleted.sort()).toEqual(['src/gone.ts', 'src/old.ts']);
    // Patch text excludes the diff --git header but keeps the hunks.
    expect(parsed!.patchByFile.get('src/m.ts')).toContain('@@ -1 +1 @@');
    expect(parsed!.patchByFile.get('src/m.ts')).not.toContain('diff --git');
    expect(parsed!.patchByFile.get('src/new.ts')).toContain('+export const n = 1;');
    expect(parsed!.patchByFile.get('src/renamed.ts')).toContain('+export const r = 2;');
    // Deleted files carry no patch (nothing on disk to attribute).
    expect(parsed!.patchByFile.has('src/gone.ts')).toBe(false);
  });

  it('handles pure renames (no hunks) and empty diffs', () => {
    const parsed = parsePatchDiff(
      [
        'diff --git a/src/old.ts b/src/new.ts',
        'similarity index 100%',
        'rename from src/old.ts',
        'rename to src/new.ts',
        '',
      ].join('\n'),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.changed).toEqual(['src/new.ts']);
    expect(parsed!.deleted).toEqual(['src/old.ts']);
    expect(parsed!.patchByFile.size).toBe(0);

    expect(parsePatchDiff('')).toEqual({ changed: [], deleted: [], patchByFile: new Map() });
  });

  it('returns null for quoted paths and binary blocks (caller falls back)', () => {
    expect(
      parsePatchDiff(
        [
          'diff --git "a/weird \\"quoted\\".ts" "b/weird \\"quoted\\".ts"',
          'index 111..222 100644',
          '--- "a/weird \\"quoted\\".ts"',
          '+++ "b/weird \\"quoted\\".ts"',
          '@@ -1 +1 @@',
          '-x',
          '+y',
          '',
        ].join('\n'),
      ),
    ).toBeNull();
    expect(
      parsePatchDiff(
        [
          'diff --git a/assets/logo.png b/assets/logo.png',
          'index 111..222 100644',
          'Binary files a/assets/logo.png and b/assets/logo.png differ',
          '',
        ].join('\n'),
      ),
    ).toBeNull();
    // Mode-only change (no ---/+++ lines): rare, take the robust fallback.
    expect(
      parsePatchDiff(
        ['diff --git a/src/mode.ts b/src/mode.ts', 'old mode 100644', 'new mode 100755', ''].join(
          '\n',
        ),
      ),
    ).toBeNull();
  });
});

describe('parsePrePushStdin', () => {
  const ZERO = '0'.repeat(40);

  it('parses a normal push range', () => {
    const stdin = `refs/heads/feature aaaa1111 refs/heads/feature bbbb2222`;
    expect(parsePrePushStdin(stdin, 'origin/main')).toEqual([
      { base: 'bbbb2222', head: 'aaaa1111' },
    ]);
  });

  it('skips branch deletions (local sha all zeros)', () => {
    const stdin = `refs/heads/dead ${ZERO} refs/heads/dead bbbb2222`;
    expect(parsePrePushStdin(stdin, 'origin/main')).toEqual([]);
  });

  it('falls back to the default base for new branches (remote sha zeros)', () => {
    const stdin = `refs/heads/new aaaa1111 refs/heads/new ${ZERO}`;
    expect(parsePrePushStdin(stdin, 'origin/main')).toEqual([
      { base: 'origin/main', head: 'aaaa1111' },
    ]);
  });

  it('handles multiple ref lines', () => {
    const stdin = [
      `refs/heads/a aaaa1111 refs/heads/a bbbb2222`,
      `refs/heads/b cccc3333 refs/heads/b ${ZERO}`,
    ].join('\n');
    expect(parsePrePushStdin(stdin, 'origin/main')).toEqual([
      { base: 'bbbb2222', head: 'aaaa1111' },
      { base: 'origin/main', head: 'cccc3333' },
    ]);
  });
});

describe('parseBudgetMs', () => {
  it('parses seconds, milliseconds and plain numbers', () => {
    expect(parseBudgetMs('15s')).toBe(15_000);
    expect(parseBudgetMs('15000ms')).toBe(15_000);
    expect(parseBudgetMs('500')).toBe(500);
    expect(parseBudgetMs('2.5s')).toBe(2_500);
    expect(parseBudgetMs(15)).toBe(15_000); // number = seconds
  });

  it('rejects invalid input', () => {
    expect(parseBudgetMs('abc')).toBeNull();
    expect(parseBudgetMs('0')).toBeNull();
    expect(parseBudgetMs(-5)).toBeNull();
    expect(parseBudgetMs('10m')).toBeNull();
  });
});

describe('isTestFile', () => {
  it('matches .test/.spec for common extensions', () => {
    expect(isTestFile('test/foo.test.ts')).toBe(true);
    expect(isTestFile('test/foo.spec.tsx')).toBe(true);
    expect(isTestFile('test/foo.test.mjs')).toBe(true);
    expect(isTestFile('packages/react-reconciler/src/__tests__/ReactSuspense-test.js')).toBe(true);
    expect(
      isTestFile('packages/react-reconciler/src/__tests__/ReactSuspense-test.internal.js'),
    ).toBe(true);
    expect(isTestFile('src/foo.ts')).toBe(false);
    expect(isTestFile('src/foo.testing.ts')).toBe(false);
  });
});

// ── Real git repo integration ─────────────────────────────────────────

describe('getChangedFiles / touchedSymbolsOf (real git repo)', () => {
  let repo: string;

  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-diff-'));
    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'b.ts'), 'import { a } from "./a";\nexport const b = a;\n');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'init']);
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('detects worktree modifications vs HEAD', () => {
    writeFileSync(join(repo, 'a.ts'), 'export const a = 2;\n');
    const diff = getChangedFiles(repo, {});
    expect(diff).not.toBeNull();
    expect(diff!.changed).toEqual(['a.ts']);
    expect(diff!.deleted).toEqual([]);
  });

  it('detects staged changes with --staged', () => {
    writeFileSync(join(repo, 'c.ts'), 'export const c = 3;\n');
    git(['add', 'c.ts']);
    const staged = getChangedFiles(repo, { staged: true });
    expect(staged!.changed).toContain('c.ts');
    const unstaged = getChangedFiles(repo, {});
    expect(unstaged!.changed).toContain('c.ts');
  });

  it('detects deletions and base...head ranges', () => {
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'worktree changes']);
    const base = git(['rev-parse', 'HEAD']).trim();
    writeFileSync(join(repo, 'a.ts'), 'export const a = 99;\n');
    rmSync(join(repo, 'b.ts'));
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'delete b']);
    const head = git(['rev-parse', 'HEAD']).trim();
    const diff = getChangedFiles(repo, { base, head });
    expect(diff!.changed).toEqual(['a.ts']);
    expect(diff!.deleted).toEqual(['b.ts']);
  });

  it('attributes touched exported symbols from a diff', () => {
    const before = 'export const a = 1;\nexport const z = 1;\n';
    const after = 'export const a = 42;\nexport const z = 1;\n';
    writeFileSync(join(repo, 'sym.ts'), before);
    git(['add', 'sym.ts']);
    git(['commit', '--quiet', '-m', 'sym before']);
    writeFileSync(join(repo, 'sym.ts'), after);
    const touched = touchedSymbolsOf(repo, {}, ['sym.ts']);
    expect(touched.get('sym.ts')).toEqual(new Set(['a']));
  });

  it('uses cached exports when supplied, sparing the re-parse', () => {
    // sym.ts is still dirty from the previous test (a: 1 → 42).
    const seen: string[] = [];
    const exportsOf = (file: string) => {
      seen.push(file);
      return new Set(['a', 'z']);
    };
    const touched = touchedSymbolsOf(repo, {}, ['sym.ts'], exportsOf);
    expect(seen).toEqual(['sym.ts']);
    expect(touched.get('sym.ts')).toEqual(new Set(['a']));
    // A cache miss falls back to parsing the file from disk.
    const fallback = touchedSymbolsOf(repo, {}, ['sym.ts'], () => undefined);
    expect(fallback.get('sym.ts')).toEqual(new Set(['a']));
  });

  it('reuses the tracked-file snapshot while .git/index is unchanged', () => {
    const first = snapshotTrackedFiles(repo, undefined);
    expect(first).not.toBeNull();
    expect(first!.files.allFiles.length).toBeGreaterThan(0);
    const second = snapshotTrackedFiles(repo, first!);
    expect(second).toBe(first); // same reference: no git spawn
    // Staging a file rewrites the index → snapshot refreshes.
    writeFileSync(join(repo, 'staged.ts'), 'export const s = 1;\n');
    git(['add', 'staged.ts']);
    const third = snapshotTrackedFiles(repo, first!);
    expect(third).not.toBe(first);
    expect(third!.files.allFiles).toContain('staged.ts');
  });

  it('getChangedFilesWithPatch matches getChangedFiles and feeds touchedSymbolsOf', () => {
    // sym.ts is still dirty from the symbol tests (a: 1 → 42).
    const withPatch = getChangedFilesWithPatch(repo, {});
    const basic = getChangedFiles(repo, {});
    expect(withPatch).not.toBeNull();
    expect(withPatch!.changed.sort()).toEqual(basic!.changed.sort());
    expect(withPatch!.deleted.sort()).toEqual(basic!.deleted.sort());
    expect(withPatch!.patchByFile.size).toBeGreaterThan(0);
    const touched = touchedSymbolsOf(
      repo,
      {},
      withPatch!.changed,
      undefined,
      withPatch!.patchByFile,
    );
    expect(touched.get('sym.ts')).toEqual(new Set(['a']));
  });

  it('getChangedFilesWithPatch covers deletions in base...head ranges', () => {
    const base = git(['rev-parse', 'HEAD~2']).trim();
    const head = git(['rev-parse', 'HEAD']).trim();
    const withPatch = getChangedFilesWithPatch(repo, { base, head });
    const basic = getChangedFiles(repo, { base, head });
    expect(withPatch!.changed.sort()).toEqual(basic!.changed.sort());
    expect(withPatch!.deleted.sort()).toEqual(basic!.deleted.sort());
    expect(withPatch!.deleted).toContain('b.ts');
  });

  it('returns null for a non-git directory', () => {
    const notGit = mkdtempSync(join(tmpdir(), 'fast-test-prune-nogit-'));
    try {
      expect(getChangedFiles(notGit, {})).toBeNull();
    } finally {
      rmSync(notGit, { recursive: true, force: true });
    }
  });
});
