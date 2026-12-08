/**
 * `fast-test-prune` CLI: parses its own flags (Vitest's CLI rejects unknown
 * flags like `--explain`) and runs the pure core planner against a repo.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseCliArgs, runCli } from '../src/cli.js';
import type { JsonPlanOutput } from '../src/core/types.js';

describe('parseCliArgs', () => {
  it('parses flags and separate/inline values', () => {
    expect(
      parseCliArgs(['--explain', '--budget', '15s', '--base=origin/main', '--staged']),
    ).toEqual({
      explain: true,
      json: false,
      list: false,
      format: undefined,
      execCmd: undefined,
      budget: '15s',
      base: 'origin/main',
      head: undefined,
      staged: true,
      help: false,
      channels: {},
      weights: {},
      fusion: {},
      ranking: {},
      pruning: {},
    });
    expect(parseCliArgs(['--head', 'HEAD~2']).head).toBe('HEAD~2');
  });

  it('parses tuning flags', () => {
    const options = parseCliArgs([
      '--disable-channel=nameMapping',
      '--disable-channel',
      'configRules',
      '--disable-channel',
      'coChange',
      '--weight',
      'dependencyBase=120',
      '--weight=changedTest=90',
      '--weight=coChange=70',
      '--fusion',
      'sum',
      '--fusion-factor=0.5',
      '--ranking',
      'score',
      '--min-tests=3',
      '--max-tests',
      '50',
      '--min-score=30',
      '--guaranteed-score',
      '95',
      '--per-project-min=2',
    ]);
    expect(options.channels).toEqual({ nameMapping: false, configRules: false, coChange: false });
    expect(options.weights).toEqual({ dependencyBase: 120, changedTest: 90, coChange: 70 });
    expect(options.fusion).toEqual({ mode: 'sum', secondChannelFactor: 0.5 });
    expect(options.ranking).toEqual({ strategy: 'score' });
    expect(options.pruning).toEqual({
      minTests: 3,
      maxTests: 50,
      minScore: 30,
      guaranteedScore: 95,
      perProjectMin: 2,
    });
  });

  it('accepts noisy-or fusion (the default mode)', () => {
    expect(parseCliArgs(['--fusion', 'noisy-or']).fusion).toEqual({ mode: 'noisy-or' });
  });

  it('parses the --json flag', () => {
    expect(parseCliArgs(['--json']).json).toBe(true);
    expect(parseCliArgs([]).json).toBe(false);
  });

  it('rejects invalid tuning values', () => {
    expect(() => parseCliArgs(['--disable-channel', 'bogus'])).toThrowError(/unknown channel/);
    expect(() => parseCliArgs(['--weight', 'bogus=1'])).toThrowError(/unknown weight/);
    expect(() => parseCliArgs(['--weight', 'changedTest=abc'])).toThrowError(/invalid number/);
    expect(() => parseCliArgs(['--fusion', 'bogus'])).toThrowError(/unknown fusion mode/);
    expect(() => parseCliArgs(['--ranking', 'bogus'])).toThrowError(/unknown ranking strategy/);
    expect(() => parseCliArgs(['--min-tests', 'x'])).toThrowError(/invalid number/);
  });

  it('rejects unknown arguments and missing values', () => {
    expect(() => parseCliArgs(['--bogus'])).toThrowError(/unknown argument/);
    expect(() => parseCliArgs(['--budget'])).toThrowError(/missing value/);
  });
});

describe('runCli', () => {
  let repo: string;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'VITEST_BUDGET',
    'VITEST_BUDGET_BASE',
    'VITEST_BUDGET_HEAD',
    'FAST_TEST_PRUNE_JSON',
  ] as const;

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
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-cli-'));
    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    write('src/foo.ts', 'export const foo = 1;\n');
    write('src/bar.ts', 'export const bar = 2;\n');
    write(
      'test/foo.test.ts',
      'import { foo } from "../src/foo";\nimport { test, expect } from "vitest";\ntest("foo", () => expect(foo).toBe(1));\n',
    );
    write(
      'test/bar.test.ts',
      'import { bar } from "../src/bar";\nimport { test, expect } from "vitest";\ntest("bar", () => expect(bar).toBe(2));\n',
    );
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'init']);
    // Change src/foo.ts → foo.test.ts is impacted; bar.test.ts only via the
    // capped co-change channel (everything shares the init commit).
    write('src/foo.ts', 'export const foo = 42;\n');
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(repo, { recursive: true, force: true });
  });

  it('--explain prints the trace with the impacted test selected', () => {
    const { code, output } = run(['--explain', '--budget', '15s', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    expect(output).toContain('[fast-test-prune:explain] mode=budget');
    expect(output).toContain('run    score=');
    expect(output).toContain('test/foo.test.ts');
    // bar.test.ts is not impacted and must not appear in the plan.
    expect(output).not.toContain('test/bar.test.ts');
  });

  it('co-change recall includes historically co-committed tests', () => {
    const { code, output } = run(['--explain', '--budget', '15s']);
    expect(code).toBe(0);
    expect(output).toContain('test/bar.test.ts');
    expect(output).toContain('cochange:src/foo.ts');
  });

  it('without --explain prints only the summary line', () => {
    const { code, output } = run(['--budget', '15s', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    expect(output).toContain('[fast-test-prune] selected=1');
    expect(output).not.toContain('[fast-test-prune:explain]');
  });

  it('--help prints usage and exits 0', () => {
    const { code, output } = run(['--help']);
    expect(code).toBe(0);
    expect(output).toContain('Usage: fast-test-prune');
  });

  it('unknown flags are a usage error (exit 2), not a crash', () => {
    const { code, output } = run(['--nope']);
    expect(code).toBe(2);
    expect(output).toContain('unknown argument');
  });

  it('a build-critical change reports the global fallback', () => {
    write('package.json', '{"name":"x"}\n');
    const { code, output } = run(['--explain']);
    expect(code).toBe(0);
    expect(output).toContain('global fallback: package.json');
  });

  it('never writes to the state directory (read-only)', async () => {
    const { existsSync } = await import('node:fs');
    run(['--explain']);
    expect(existsSync(join(repo, '.fast-test-prune'))).toBe(false);
  });

  it('--json prints a valid machine-readable plan', () => {
    const { code, output } = run(['--json', '--budget', '15s', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    const plan = JSON.parse(output) as JsonPlanOutput;
    expect(plan.version).toBe(1);
    expect(plan.global).toBe(false);
    expect(plan.globalReasons).toEqual([]);
    expect(typeof plan.selectionDurationMs).toBe('number');
    expect(typeof plan.estimatedWallMs).toBe('number');
    expect(plan.selected).toHaveLength(1);
    expect(plan.selected[0]).toMatchObject({
      file: 'test/foo.test.ts',
      mandatory: false,
    });
    expect(typeof plan.selected[0]!.score).toBe('number');
    expect(typeof plan.selected[0]!.estimatedMs).toBe('number');
    expect(plan.selected[0]!.reasons.length).toBeGreaterThan(0);
    expect(Array.isArray(plan.pruned)).toBe(true);
    expect(Array.isArray(plan.hints)).toBe(true);
    // No text output alongside the JSON payload.
    expect(output).not.toContain('[fast-test-prune]');
  });

  it('--json supersedes --explain (JSON output only)', () => {
    const { code, output } = run(['--json', '--explain']);
    expect(code).toBe(0);
    expect(output).not.toContain('[fast-test-prune:explain]');
    expect(() => JSON.parse(output)).not.toThrow();
  });

  it('--json still emits valid JSON on the global fallback (exit 0)', () => {
    write('package.json', '{"name":"x"}\n');
    const { code, output } = run(['--json']);
    expect(code).toBe(0);
    const plan = JSON.parse(output) as JsonPlanOutput;
    expect(plan.global).toBe(true);
    expect(plan.globalReasons.join(' ')).toContain('package.json');
    expect(plan.selected).toEqual([]);
    expect(plan.pruned).toEqual([]);
  });

  it('FAST_TEST_PRUNE_JSON=1 enables JSON output without the flag', () => {
    process.env.FAST_TEST_PRUNE_JSON = '1';
    const { code, output } = run(['--budget', '15s', '--disable-channel', 'coChange']);
    expect(code).toBe(0);
    const plan = JSON.parse(output) as JsonPlanOutput;
    expect(plan.version).toBe(1);
    expect(plan.selected.map((t) => t.file)).toContain('test/foo.test.ts');
  });

  it('--json never writes to the state directory (read-only)', async () => {
    const { existsSync } = await import('node:fs');
    run(['--json']);
    expect(existsSync(join(repo, '.fast-test-prune'))).toBe(false);
  });

  it('routes the init subcommand', () => {
    const { code, output } = run(['init', '--dry-run']);
    expect(code).toBe(0);
    expect(output).toContain('[dry-run]');
  });

  it('routes the report subcommand', () => {
    const { code, output } = run(['report']);
    expect(code).toBe(0);
    expect(output).toContain('no stats found');
  });
});
