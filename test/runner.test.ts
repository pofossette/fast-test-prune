/**
 * Cross-runner bridge (`src/core/runner.ts`) and the CLI `--list` / `--exec`
 * flags: list formatting, exec pass-through / global fallback / zero-match
 * skip, and Playwright `.spec.ts` / `.e2e.ts` recall (path-literal weak
 * edges, changed-test self-recall, dependency recall, co-change recall).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseCliArgs, runCli } from '../src/cli.js';
import {
  buildExecArgs,
  CommandLineError,
  formatTestList,
  runExternalRunner,
  splitCommandLine,
} from '../src/core/runner.js';

describe('formatTestList', () => {
  const plan = {
    global: false,
    globalReasons: [],
    selected: ['e2e/smoke.spec.ts', 'test/foo.test.ts'],
    all: ['e2e/smoke.spec.ts', 'test/foo.test.ts', 'test/bar.test.ts'],
  };

  it('lines (default): one file per line, risk-density order preserved', () => {
    expect(formatTestList(plan, 'lines')).toBe('e2e/smoke.spec.ts\ntest/foo.test.ts');
  });

  it('space: single-line, space separated', () => {
    expect(formatTestList(plan, 'space')).toBe('e2e/smoke.spec.ts test/foo.test.ts');
  });

  it('json: machine-readable object with the selected files', () => {
    const parsed = JSON.parse(formatTestList(plan, 'json'));
    expect(parsed).toEqual({
      version: 1,
      global: false,
      globalReasons: [],
      files: ['e2e/smoke.spec.ts', 'test/foo.test.ts'],
    });
  });

  it('global fallback lists the full test universe, never silently empty', () => {
    const global = {
      global: true,
      globalReasons: ['package.json (build-critical-config)'],
      selected: [],
      all: ['test/foo.test.ts', 'e2e/smoke.spec.ts'],
    };
    expect(formatTestList(global, 'lines')).toBe('e2e/smoke.spec.ts\ntest/foo.test.ts');
    const parsed = JSON.parse(formatTestList(global, 'json'));
    expect(parsed.global).toBe(true);
    expect(parsed.globalReasons).toEqual(['package.json (build-critical-config)']);
    expect(parsed.files).toEqual(['e2e/smoke.spec.ts', 'test/foo.test.ts']);
  });

  it('zero selected (non-global) is an empty lines/space list', () => {
    const empty = { global: false, globalReasons: [], selected: [], all: ['test/foo.test.ts'] };
    expect(formatTestList(empty, 'lines')).toBe('');
    expect(formatTestList(empty, 'space')).toBe('');
    expect(JSON.parse(formatTestList(empty, 'json')).files).toEqual([]);
  });
});

describe('splitCommandLine', () => {
  it('splits on whitespace and keeps quoted segments together', () => {
    expect(splitCommandLine('npx playwright test --reporter=line')).toEqual([
      'npx',
      'playwright',
      'test',
      '--reporter=line',
    ]);
    expect(splitCommandLine('node -e "process.exit(3)"')).toEqual([
      'node',
      '-e',
      'process.exit(3)',
    ]);
    expect(splitCommandLine("node -e 'console.log(1)'")).toEqual(['node', '-e', 'console.log(1)']);
  });

  it('handles escapes and adjacent quotes', () => {
    expect(splitCommandLine('cmd "a \\"b\\" c" d')).toEqual(['cmd', 'a "b" c', 'd']);
    expect(splitCommandLine('cmd a""b')).toEqual(['cmd', 'ab']);
  });

  it('rejects empty commands and unterminated quotes', () => {
    expect(() => splitCommandLine('   ')).toThrowError(CommandLineError);
    expect(() => splitCommandLine('node -e "oops')).toThrowError(/unterminated/);
  });
});

describe('buildExecArgs', () => {
  it('appends the selected files in risk-density order', () => {
    expect(
      buildExecArgs({
        command: 'npx playwright test',
        selected: ['e2e/smoke.spec.ts', 'e2e/admin.spec.ts'],
        global: false,
      }),
    ).toEqual({
      argv: ['npx', 'playwright', 'test', 'e2e/smoke.spec.ts', 'e2e/admin.spec.ts'],
      skip: false,
    });
  });

  it('global fallback runs the bare command (full suite)', () => {
    expect(buildExecArgs({ command: 'npx jest', selected: ['x.test.ts'], global: true })).toEqual({
      argv: ['npx', 'jest'],
      skip: false,
    });
  });

  it('zero selected (non-global) skips execution', () => {
    expect(buildExecArgs({ command: 'npx jest', selected: [], global: false })).toEqual({
      argv: ['npx', 'jest'],
      skip: true,
    });
  });
});

describe('runExternalRunner', () => {
  it("forwards the child's exit code", () => {
    const result = runExternalRunner({
      command: 'node -e "process.exit(3)"',
      selected: ['x.test.ts'],
      global: false,
    });
    expect(result).toEqual({ code: 3, skipped: false });
  });

  it('passes the selected files to the child in order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fast-test-prune-runner-'));
    try {
      const result = runExternalRunner(
        {
          command:
            "node -e \"require('node:fs').writeFileSync('argv.txt', process.argv.slice(1).join(' '))\"",
          selected: ['e2e/smoke.spec.ts', 'e2e/admin.spec.ts'],
          global: false,
        },
        { cwd: dir },
      );
      expect(result.code).toBe(0);
      expect(readFileSync(join(dir, 'argv.txt'), 'utf8')).toBe(
        'e2e/smoke.spec.ts e2e/admin.spec.ts',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('global fallback appends no file arguments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fast-test-prune-runner-'));
    try {
      const result = runExternalRunner(
        {
          command:
            "node -e \"require('node:fs').writeFileSync('argv.txt', JSON.stringify(process.argv.slice(1)))\"",
          selected: ['e2e/smoke.spec.ts'],
          global: true,
        },
        { cwd: dir },
      );
      expect(result.code).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, 'argv.txt'), 'utf8'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('zero selected (non-global) skips the command and exits 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fast-test-prune-runner-'));
    try {
      const result = runExternalRunner(
        {
          command: "node -e \"require('node:fs').writeFileSync('ran.txt', 'yes')\"",
          selected: [],
          global: false,
        },
        { cwd: dir },
      );
      expect(result).toEqual({ code: 0, skipped: true });
      expect(existsSync(join(dir, 'ran.txt'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports spawn failures as exit 127', () => {
    const result = runExternalRunner({
      command: 'fast-test-prune-definitely-not-a-real-binary --run',
      selected: ['x.test.ts'],
      global: false,
    });
    expect(result.code).toBe(127);
    expect(result.error).toContain('fast-test-prune-definitely-not-a-real-binary');
  });
});

describe('parseCliArgs: --list / --exec', () => {
  it('parses --list, --format and --exec', () => {
    const options = parseCliArgs(['--list', '--format', 'json', '--exec', 'npx playwright test']);
    expect(options.list).toBe(true);
    expect(options.format).toBe('json');
    expect(options.execCmd).toBe('npx playwright test');
    expect(parseCliArgs(['--list']).format).toBeUndefined();
    expect(parseCliArgs(['--format=space']).format).toBe('space');
    expect(parseCliArgs(['--exec=node --test']).execCmd).toBe('node --test');
  });

  it('rejects an unknown --format', () => {
    expect(() => parseCliArgs(['--format', 'yaml'])).toThrowError(/unknown list format/);
    expect(() => parseCliArgs(['--exec'])).toThrowError(/missing value/);
  });
});

describe('runCli: --list / --exec / cross-runner recall', () => {
  let repo: string;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ['VITEST_BUDGET', 'VITEST_BUDGET_BASE', 'VITEST_BUDGET_HEAD'] as const;

  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  const write = (file: string, content: string): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  const run = (argv: string[]) => {
    const lines: string[] = [];
    const code = runCli(argv, repo, (line) => lines.push(line));
    return { code, lines, output: lines.join('\n') };
  };

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-runner-cli-'));
    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    write('src/pages/login.ts', 'export const loginPage = "/login";\n');
    write('src/checkout.ts', 'export const checkout = 1;\n');
    write('src/flow.ts', 'export const flow = 1;\n');
    // Playwright-style specs: no static import of the page module, only a
    // route/page path string literal (repo-relative and root-absolute).
    write(
      'e2e/smoke.spec.ts',
      'import { test, expect } from "@playwright/test";\n' +
        'test("smoke", async ({ page }) => {\n' +
        '  await page.goto("src/pages/login");\n' +
        '  await expect(page).toHaveTitle(/Login/);\n' +
        '});\n',
    );
    write(
      'e2e/admin.spec.ts',
      'import { test, expect } from "@playwright/test";\n' +
        'test("admin", async ({ page }) => {\n' +
        '  await page.goto("/src/pages/login");\n' +
        '  await expect(page).toHaveTitle(/Login/);\n' +
        '});\n',
    );
    // `.e2e.ts` naming with a real static import.
    write(
      'e2e/checkout.e2e.ts',
      'import { checkout } from "../src/checkout";\n' +
        'import { test, expect } from "@playwright/test";\n' +
        'test("checkout", () => expect(checkout).toBe(1));\n',
    );
    // Unrelated spec: no name/dependency/literal relation to src/flow.ts.
    write(
      'e2e/regression.spec.ts',
      'import { test, expect } from "@playwright/test";\n' +
        'test("regression", async ({ page }) => {\n' +
        '  await page.goto("/login");\n' +
        '  await expect(page).toHaveTitle(/Login/);\n' +
        '});\n',
    );
    write('docs/guide.md', '# Guide\n');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'init']);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(repo, { recursive: true, force: true });
  });

  it('--list prints the selected tests one per line', () => {
    write('src/checkout.ts', 'export const checkout = 2;\n');
    const { code, output } = run(['--list', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    expect(output).toBe('e2e/checkout.e2e.ts');
  });

  it('--list --format json prints a machine-readable plan', () => {
    write('src/checkout.ts', 'export const checkout = 2;\n');
    const { code, output } = run(['--list', '--format', 'json', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    const parsed = JSON.parse(output);
    expect(parsed.global).toBe(false);
    expect(parsed.files).toEqual(['e2e/checkout.e2e.ts']);
  });

  it('--list --format space prints a single space-separated line', () => {
    write('src/pages/login.ts', 'export const loginPage = "/signin";\n');
    const { code, output } = run(['--list', '--format=space', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    const files = output.split(' ');
    expect(files).toContain('e2e/smoke.spec.ts');
    expect(files).toContain('e2e/admin.spec.ts');
  });

  it('--list on a build-critical change lists the full test universe (global)', () => {
    write('package.json', '{"name":"x"}\n');
    const { code, output } = run(['--list', '--format', 'json']);
    expect(code).toBe(0);
    const parsed = JSON.parse(output);
    expect(parsed.global).toBe(true);
    expect(parsed.globalReasons.join(' ')).toContain('package.json');
    expect(parsed.files).toEqual([
      'e2e/admin.spec.ts',
      'e2e/checkout.e2e.ts',
      'e2e/regression.spec.ts',
      'e2e/smoke.spec.ts',
    ]);
  });

  it('--format without --list is a usage error', () => {
    const { code, output } = run(['--format', 'json']);
    expect(code).toBe(2);
    expect(output).toContain('--format requires --list');
  });

  it('--exec appends the selected files and forwards the exit code', () => {
    write('src/checkout.ts', 'export const checkout = 2;\n');
    const { code } = run([
      '--exec',
      "node -e \"require('node:fs').writeFileSync('argv.txt', process.argv.slice(1).join(' '))\"",
      '--disable-channel',
      'coChange',
    ]);
    expect(code).toBe(0);
    expect(readFileSync(join(repo, 'argv.txt'), 'utf8')).toBe('e2e/checkout.e2e.ts');
  });

  it("--exec forwards the child's failure exit code", () => {
    write('src/checkout.ts', 'export const checkout = 2;\n');
    const { code } = run(['--exec', 'node -e "process.exit(4)"', '--disable-channel', 'coChange']);
    expect(code).toBe(4);
  });

  it('--exec on a global fallback runs the bare command (full suite)', () => {
    write('package.json', '{"name":"x"}\n');
    const { code } = run([
      '--exec',
      "node -e \"require('node:fs').writeFileSync('argv.txt', JSON.stringify(process.argv.slice(1)))\"",
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, 'argv.txt'), 'utf8'))).toEqual([]);
  });

  it('--exec with zero selected tests skips the command and exits 0', () => {
    // docs/* changes are rule-ignored: no recall at all.
    write('docs/guide.md', '# Guide v2\n');
    const { code, output } = run([
      '--exec',
      "node -e \"require('node:fs').writeFileSync('ran.txt', 'yes')\"",
    ]);
    expect(code).toBe(0);
    expect(output).toContain('skipping --exec');
    expect(existsSync(join(repo, 'ran.txt'))).toBe(false);
  });

  it('recalls Playwright .spec.ts files via path-literal weak edges', () => {
    write('src/pages/login.ts', 'export const loginPage = "/signin";\n');
    const { code, output } = run(['--explain', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    // Both the repo-relative and the root-absolute route literal resolve to
    // the changed page module.
    expect(output).toContain('e2e/smoke.spec.ts');
    expect(output).toContain('e2e/admin.spec.ts');
    expect(output).toContain('literal:src/pages/login.ts');
    // No name/dependency/co-change relation to these: they stay out.
    expect(output).not.toContain('e2e/regression.spec.ts');
    expect(output).not.toContain('e2e/checkout.e2e.ts');
  });

  it('recalls .e2e.ts files: changed-test self-recall and dependency recall', () => {
    // The .e2e.ts file itself changed → mandatory changed-test recall.
    write(
      'e2e/checkout.e2e.ts',
      'import { checkout } from "../src/checkout";\n' +
        'import { test, expect } from "@playwright/test";\n' +
        'test("checkout v2", () => expect(checkout).toBe(1));\n',
    );
    const selfRecall = run(['--list', '--disable-channel', 'coChange']);
    expect(selfRecall.output).toBe('e2e/checkout.e2e.ts');

    // A change in its static import target → dependency-channel recall.
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'tweak the checkout e2e title']);
    write('src/checkout.ts', 'export const checkout = 2;\n');
    const dependency = run(['--explain', '--disable-channel', 'coChange']);
    expect(dependency.code).toBe(0);
    expect(dependency.output).toContain('e2e/checkout.e2e.ts');
    expect(dependency.output).toContain('dep:src/checkout.ts');
  });

  it('recalls .spec.ts files via capped git co-change', () => {
    // regression.spec.ts has no name/dependency/literal relation to
    // src/flow.ts — only the shared init commit.
    write('src/flow.ts', 'export const flow = 2;\n');
    const { code, output } = run(['--explain']);
    expect(code).toBe(0);
    expect(output).toContain('e2e/regression.spec.ts');
    expect(output).toContain('cochange:src/flow.ts');
  });
});
