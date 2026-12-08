/**
 * VITEST_BUDGET_BASE / VITEST_BUDGET_HEAD must reach BOTH the file-list diff
 * (getChangedFiles) and the touched-symbol extraction (touchedSymbolsOf) —
 * the two diffs must describe the same range or symbol attribution is
 * computed against a different change set than the selection.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetSession } from '../src/adapter/session.js';
import type { GitDiffOptions } from '../src/core/diff.js';
import { createVitestDouble } from './helpers/vitest-double.js';

const captured = vi.hoisted(() => ({
  getChangedFilesWithPatch: [] as (GitDiffOptions | undefined)[],
  touchedSymbolsOf: [] as GitDiffOptions[],
}));

vi.mock('../src/core/diff.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/core/diff.js')>();
  return {
    ...mod,
    getChangedFilesWithPatch: (repoRoot: string, options?: GitDiffOptions) => {
      captured.getChangedFilesWithPatch.push(options);
      return mod.getChangedFilesWithPatch(repoRoot, options);
    },
    touchedSymbolsOf: (
      repoRoot: string,
      options: GitDiffOptions,
      changedFiles: readonly string[],
    ) => {
      captured.touchedSymbolsOf.push(options);
      return mod.touchedSymbolsOf(repoRoot, options, changedFiles);
    },
  };
});

const ENV_KEYS = [
  'VITEST_BUDGET',
  'VITEST_BUDGET_SHADOW',
  'VITEST_BUDGET_SKIP',
  'VITEST_BUDGET_BASE',
  'VITEST_BUDGET_HEAD',
  'VITEST_BUDGET_NO_NATIVE',
] as const;

describe('BudgetSession diff env propagation', () => {
  let repo: string;
  const savedEnv: Record<string, string | undefined> = {};

  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  const write = (file: string, content: string): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    // The propagation assertions below spy on the TS diff module; force the
    // TS fallback so they also hold when the native binding is built
    // (the CI verify job builds it before running this suite).
    process.env.VITEST_BUDGET_NO_NATIVE = '1';
    captured.getChangedFilesWithPatch.length = 0;
    captured.touchedSymbolsOf.length = 0;

    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-env-'));
    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    write('src/foo.ts', 'export const foo = 1;\n');
    write(
      'test/foo.test.ts',
      'import { foo } from "../src/foo";\nimport { test, expect } from "vitest";\ntest("foo", () => expect(foo).toBe(1));\n',
    );
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'init']);
    // Second commit, so the HEAD~1...HEAD range diff is non-empty.
    write('src/foo.ts', 'export const foo = 42;\n');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'bump foo']);
    // Dirty worktree as well, so the default worktree diff is non-empty too.
    write('src/foo.ts', 'export const foo = 43;\n');
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(repo, { recursive: true, force: true });
  });

  it('passes VITEST_BUDGET_BASE/HEAD to both getChangedFiles and touchedSymbolsOf', () => {
    process.env.VITEST_BUDGET = '5s';
    process.env.VITEST_BUDGET_BASE = 'HEAD~1';
    process.env.VITEST_BUDGET_HEAD = 'HEAD';
    const session = new BudgetSession(createVitestDouble({ root: repo }), {
      base: 'option-base-must-lose',
      head: 'option-head-must-lose',
      workers: 1,
    });

    const planned = session.plan(['test/foo.test.ts']);
    expect(planned).not.toBeNull();

    expect(captured.getChangedFilesWithPatch).toHaveLength(1);
    expect(captured.touchedSymbolsOf).toHaveLength(1);
    // Env wins over plugin options, identically for both diff consumers.
    expect(captured.getChangedFilesWithPatch[0]).toMatchObject({ base: 'HEAD~1', head: 'HEAD' });
    expect(captured.touchedSymbolsOf[0]).toMatchObject({ base: 'HEAD~1', head: 'HEAD' });
  });

  it('falls back to plugin options when the env vars are unset', () => {
    process.env.VITEST_BUDGET = '5s';
    const session = new BudgetSession(createVitestDouble({ root: repo }), {
      base: 'HEAD~1',
      head: 'HEAD',
      workers: 1,
    });

    const planned = session.plan(['test/foo.test.ts']);
    expect(planned).not.toBeNull();

    expect(captured.getChangedFilesWithPatch[0]).toMatchObject({ base: 'HEAD~1', head: 'HEAD' });
    expect(captured.touchedSymbolsOf[0]).toMatchObject({ base: 'HEAD~1', head: 'HEAD' });
  });
});
