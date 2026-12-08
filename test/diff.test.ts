import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  getChangedFiles,
  isTestFile,
  parseNameStatusDiff,
  parsePrePushStdin,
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
    expect(isTestFile('src/foo.ts')).toBe(false);
    expect(isTestFile('src/foo.testing.ts')).toBe(false);
  });
});

// ── Real git repo integration ─────────────────────────────────────────

describe('getChangedFiles / touchedSymbolsOf (real git repo)', () => {
  let repo: string;

  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'vitest-budget-diff-'));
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

  it('returns null for a non-git directory', () => {
    const notGit = mkdtempSync(join(tmpdir(), 'vitest-budget-nogit-'));
    try {
      expect(getChangedFiles(notGit, {})).toBeNull();
    } finally {
      rmSync(notGit, { recursive: true, force: true });
    }
  });
});
