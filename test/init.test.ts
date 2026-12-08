/**
 * `fast-test-prune init`: zero-config onboarding — package-manager /
 * Vitest-config / Git-hook / .gitignore detection, idempotent writes, and
 * `--dry-run` previews. All tests run in temporary directories.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { detectPackageManager, runInit, vitestRunCommand } from '../src/commands/init.js';

describe('detectPackageManager / vitestRunCommand', () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-init-pm-'));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('detects each lockfile', () => {
    expect(detectPackageManager(repo)).toBe(null);
    for (const [lockfile, manager] of [
      ['pnpm-lock.yaml', 'pnpm'],
      ['package-lock.json', 'npm'],
      ['yarn.lock', 'yarn'],
      ['bun.lockb', 'bun'],
    ] as const) {
      const probe = mkdtempSync(join(tmpdir(), 'fast-test-prune-init-lock-'));
      writeFileSync(join(probe, lockfile), '');
      expect(detectPackageManager(probe)).toBe(manager);
      rmSync(probe, { recursive: true, force: true });
    }
  });

  it('maps package managers to run commands', () => {
    expect(vitestRunCommand('pnpm')).toBe('pnpm vitest run');
    expect(vitestRunCommand('npm')).toBe('npx vitest run');
    expect(vitestRunCommand('yarn')).toBe('yarn vitest run');
    expect(vitestRunCommand('bun')).toBe('bun vitest run');
    expect(vitestRunCommand(null)).toBe('npx vitest run');
  });
});

describe('runInit', () => {
  let repo: string;

  const run = (argv: string[] = []) => {
    const lines: string[] = [];
    const code = runInit(argv, repo, (line) => lines.push(line));
    return { code, lines, output: lines.join('\n') };
  };

  const read = (file: string): string => readFileSync(join(repo, file), 'utf8');

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-init-'));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('creates .gitignore and a .git/hooks/pre-push hook', () => {
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    const { code, output } = run();
    expect(code).toBe(0);
    expect(read('.gitignore')).toBe('.fast-test-prune/\n');
    const hook = read('.git/hooks/pre-push');
    expect(hook).toContain('#!/bin/sh');
    expect(hook).toContain('# >>> fast-test-prune >>>');
    expect(hook).toContain('VITEST_BUDGET=15s npx vitest run || npx vitest run');
    expect(output).toContain('.git/hooks/pre-push: create');
  });

  it('uses the detected package manager in the hook command', () => {
    writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
    mkdirSync(join(repo, '.husky'));
    const { code } = run();
    expect(code).toBe(0);
    expect(read('.husky/pre-push')).toContain(
      'VITEST_BUDGET=15s pnpm vitest run || pnpm vitest run',
    );
  });

  it('is idempotent: a second run changes nothing', () => {
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    run();
    const gitignoreAfterFirst = read('.gitignore');
    const hookAfterFirst = read('.git/hooks/pre-push');
    const { code, output } = run();
    expect(code).toBe(0);
    expect(read('.gitignore')).toBe(gitignoreAfterFirst);
    expect(read('.git/hooks/pre-push')).toBe(hookAfterFirst);
    expect(output).toContain('already ignores .fast-test-prune/');
    expect(output).toContain('already configured');
  });

  it('appends to an existing .gitignore without a trailing newline', () => {
    writeFileSync(join(repo, '.gitignore'), 'dist');
    run();
    expect(read('.gitignore')).toBe('dist\n.fast-test-prune/\n');
  });

  it('appends to an existing .husky/pre-push without destroying it', () => {
    mkdirSync(join(repo, '.husky'));
    writeFileSync(join(repo, '.husky', 'pre-push'), 'pnpm lint\n');
    run();
    const hook = read('.husky/pre-push');
    expect(hook).toContain('pnpm lint');
    expect(hook).toContain('# >>> fast-test-prune >>>');
    // A hook that already mentions VITEST_BUDGET is left alone.
    const { output } = run();
    expect(output).toContain('.husky/pre-push: already configured');
  });

  it('prefers .husky over .git/hooks when both exist', () => {
    mkdirSync(join(repo, '.husky'));
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    run();
    expect(existsSync(join(repo, '.husky', 'pre-push'))).toBe(true);
    expect(existsSync(join(repo, '.git', 'hooks', 'pre-push'))).toBe(false);
  });

  it('prints a lefthook snippet instead of editing the YAML', () => {
    writeFileSync(join(repo, 'lefthook.yml'), 'pre-commit: {}\n');
    const { code, output } = run();
    expect(code).toBe(0);
    expect(output).toContain('lefthook.yml: detected');
    expect(output).toContain('manual step');
    expect(read('lefthook.yml')).toBe('pre-commit: {}\n');
  });

  it('prints a manual hook snippet when no hook tooling exists', () => {
    const { code, output } = run();
    expect(code).toBe(0);
    expect(output).toContain('no .husky/, lefthook config, or .git/hooks found');
    expect(output).toContain('VITEST_BUDGET=15s npx vitest run || npx vitest run');
  });

  it('prints a config snippet when vitest.config.ts lacks the plugin', () => {
    writeFileSync(
      join(repo, 'vitest.config.ts'),
      "import { defineConfig } from 'vitest/config';\nexport default defineConfig({});\n",
    );
    const before = read('vitest.config.ts');
    const { output } = run();
    expect(output).toContain('vitest.config.ts: plugin import not detected');
    expect(output).toContain("import { fastTestPrune } from 'fast-test-prune';");
    expect(read('vitest.config.ts')).toBe(before);
  });

  it('recognizes an already-configured vitest.config.ts', () => {
    writeFileSync(
      join(repo, 'vitest.config.ts'),
      "import { fastTestPrune } from 'fast-test-prune';\nplugins: [fastTestPrune()]\n",
    );
    const { output } = run();
    expect(output).toContain('vitest.config.ts: fastTestPrune() already configured');
  });

  it('--dry-run previews everything and writes nothing', () => {
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    const { code, output } = run(['--dry-run']);
    expect(code).toBe(0);
    expect(output).toContain('[dry-run]');
    expect(output).toContain('no files were modified');
    expect(existsSync(join(repo, '.gitignore'))).toBe(false);
    expect(existsSync(join(repo, '.git', 'hooks', 'pre-push'))).toBe(false);
  });

  it('--help prints usage and exits 0', () => {
    const { code, output } = run(['--help']);
    expect(code).toBe(0);
    expect(output).toContain('Usage: fast-test-prune init');
  });

  it('unknown flags are a usage error (exit 2)', () => {
    const { code, output } = run(['--nope']);
    expect(code).toBe(2);
    expect(output).toContain('unknown argument');
  });
});
