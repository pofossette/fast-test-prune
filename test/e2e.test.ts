/**
 * End-to-end: a real Vitest run inside a fixture git repo, with the plugin
 * wired as `plugins: [vitestBudget({ workers: 1 })]`.
 *
 * Verifies:
 * - budget mode prunes the run down to the impacted test file;
 * - `.fast-test-prune/` state (durations + stats) is written by the reporter;
 * - shadow mode runs everything while computing the budgeted set.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const VITEST_BIN = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');

let fixture: string;

function write(file: string, content: string): void {
  mkdirSync(join(fixture, file.split('/').slice(0, -1).join('/')), { recursive: true });
  writeFileSync(join(fixture, file), content);
}

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: fixture, encoding: 'utf8' });
}

function runVitest(env: Record<string, string>): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    CI: 'true',
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...env,
  };
  const result = spawnSync(process.execPath, [VITEST_BIN, 'run', '--root', fixture], {
    cwd: fixture,
    encoding: 'utf8',
    env: childEnv,
    timeout: 120_000,
  });
  // Vitest's logger writes the default reporter output to stderr; our own
  // console.log lines go to stdout. Assert against the union.
  const strip = (s: string): string =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI colors requires matching the ESC control character
    s.replace(/\u001b\[[0-9;]*m/g, '');
  return {
    status: result.status,
    stdout: strip(result.stdout ?? ''),
    stderr: strip(`${result.stderr ?? ''}${result.error ? `\n${result.error.message}` : ''}`),
  };
}

beforeAll(() => {
  fixture = mkdtempSync(join(tmpdir(), 'fast-test-prune-e2e-'));
  // Give the fixture its own node_modules link so `vitest/config` imports in
  // the config file resolve.
  mkdirSync(join(fixture, 'node_modules'), { recursive: true });
  symlinkSync(
    join(REPO_ROOT, 'node_modules', 'vitest'),
    join(fixture, 'node_modules', 'vitest'),
    'dir',
  );

  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.email', 'e2e@example.com']);
  git(['config', 'user.name', 'E2E']);

  write(
    'vitest.config.ts',
    `import { defineConfig } from 'vitest/config';
import { vitestBudget } from ${JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'))};

export default defineConfig({
  // These tests assert exact run sets; pin the co-change channel off (the
  // single init commit would otherwise recall every co-committed file).
  plugins: [vitestBudget({ workers: 1, coChange: { enabled: false } })],
});
`,
  );
  write('src/foo.ts', 'export const foo = 1;\n');
  write('src/bar.ts', 'export const bar = 2;\n');
  write(
    'test/foo.test.ts',
    `import { foo } from '../src/foo';
import { test, expect } from 'vitest';
test('foo works', () => expect(foo).toBe(1));
`,
  );
  write(
    'test/bar.test.ts',
    `import { bar } from '../src/bar';
import { test, expect } from 'vitest';
test('bar works', () => expect(bar).toBe(2));
`,
  );
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'init']);
  // Worktree change that keeps the test green: only foo is impacted, no
  // behavior change (value unchanged).
  write('src/foo.ts', 'export const foo = 1; // touched\n');
});

afterAll(() => {
  rmSync(fixture, { recursive: true, force: true });
});

describe('e2e: real vitest run with the plugin', () => {
  it('budget mode runs only the impacted test file', () => {
    const result = runVitest({ VITEST_BUDGET: '10s' });
    const out = `${result.stdout}\n${result.stderr}`;
    expect(out).toMatch(/Test Files\s+1 passed \(1\)/);
    expect(out).toContain('foo.test.ts');
    expect(out).not.toContain('bar.test.ts');

    // Reporter state write-back.
    const durationsPath = join(fixture, '.fast-test-prune', 'durations.json');
    expect(existsSync(durationsPath)).toBe(true);
    const durations = JSON.parse(readFileSync(durationsPath, 'utf8')) as {
      durations: Record<string, number>;
    };
    expect(durations.durations['test/foo.test.ts']).toBeGreaterThan(0);

    const statsPath = join(fixture, '.fast-test-prune', 'stats.jsonl');
    const records = readFileSync(statsPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { mode: string; selectedCount: number });
    const record = records[records.length - 1]!;
    expect(record.mode).toBe('budget');
    expect(record.selectedCount).toBeGreaterThanOrEqual(1);

    // graph.json cache exists after the run.
    expect(existsSync(join(fixture, '.fast-test-prune', 'graph.json'))).toBe(true);
  });

  it('shadow mode runs everything while reconciling the budgeted set', () => {
    // Break foo so the full run has exactly one failed file, which the
    // budgeted set must catch (recall = 100%).
    write('src/foo.ts', 'export const foo = 42;\n');
    const result = runVitest({ VITEST_BUDGET_SHADOW: '1', VITEST_BUDGET: '10s' });
    const out = `${result.stdout}\n${result.stderr}`;
    expect(out).toMatch(/Test Files\s+.*\(2\)/);
    expect(out).toContain('foo.test.ts');
    expect(out).toContain('bar.test.ts');
    expect(out).toContain('[fast-test-prune:shadow]');
    expect(out).toContain('recall=100.0%');

    const statsPath = join(fixture, '.fast-test-prune', 'stats.jsonl');
    const records = readFileSync(statsPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { mode: string; shadowRecall?: number | null });
    const last = records[records.length - 1]!;
    expect(last.mode).toBe('shadow');
    expect(last.shadowRecall).toBe(1);
  });

  it('exits 0 on docs-only changes when budget mode prunes the run set to empty', () => {
    git(['checkout', '--', 'src/foo.ts']);
    write('docs/README.md', '# Docs\n');
    const result = runVitest({ VITEST_BUDGET: '10s' });
    expect(result.status).toBe(0);
  });
});
