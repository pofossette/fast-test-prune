/**
 * `fast-test-prune init`: zero-config onboarding for a repository.
 *
 * Detects the package manager, Vitest config, Git hook setup, and
 * `.gitignore`, then idempotently:
 * - appends `.fast-test-prune/` to `.gitignore`,
 * - installs a fail-open `VITEST_BUDGET=15s ... || ...` pre-push hook.
 *
 * Existing files are never rewritten destructively: config/hook files that
 * need manual edits (Vitest plugin import, lefthook YAML) produce a printed
 * snippet instead. `--dry-run` previews every change without touching disk.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export class InitUsageError extends Error {}

export interface InitOptions {
  dryRun: boolean;
}

const HOOK_BLOCK_START = '# >>> fast-test-prune >>>';
const HOOK_BLOCK_END = '# <<< fast-test-prune <<<';
const GITIGNORE_ENTRY = '.fast-test-prune/';

const USAGE = `Usage: fast-test-prune init [--dry-run]

Detects the package manager, Vitest config, Git hooks, and .gitignore, then
idempotently wires fast-test-prune into the repository.

Options:
  --dry-run   Print the planned changes without writing anything
  -h, --help  Show this help
`;

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
];

export function detectPackageManager(root: string): PackageManager | null {
  for (const [file, manager] of LOCKFILES) {
    if (existsSync(join(root, file))) return manager;
  }
  return null;
}

/** Shell command used to run the Vitest suite for a package manager. */
export function vitestRunCommand(manager: PackageManager | null): string {
  switch (manager) {
    case 'pnpm':
      return 'pnpm vitest run';
    case 'yarn':
      return 'yarn vitest run';
    case 'bun':
      return 'bun vitest run';
    default:
      return 'npx vitest run';
  }
}

const VITEST_CONFIG_NAMES = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs',
] as const;

export function findVitestConfig(root: string): string | null {
  for (const name of VITEST_CONFIG_NAMES) {
    if (existsSync(join(root, name))) return name;
  }
  return null;
}

function configAlreadyConfigured(source: string): boolean {
  return source.includes('fastTestPrune') || source.includes('vitestBudget');
}

/** The pre-push hook body: budgeted selection, fail-open to the full suite. */
function hookBlock(runCommand: string): string {
  return [
    HOOK_BLOCK_START,
    `VITEST_BUDGET=15s ${runCommand} || ${runCommand}`,
    HOOK_BLOCK_END,
    '',
  ].join('\n');
}

function hookAlreadyConfigured(source: string): boolean {
  return source.includes(HOOK_BLOCK_START) || source.includes('VITEST_BUDGET');
}

interface Fs {
  write(path: string, content: string): void;
  append(path: string, content: string): void;
  chmod(path: string, mode: number): void;
}

function realFs(): Fs {
  return {
    write: (path, content) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, 'utf8');
    },
    append: (path, content) => appendFileSync(path, content, 'utf8'),
    chmod: (path, mode) => chmodSync(path, mode),
  };
}

function dryRunFs(): Fs {
  return { write: () => {}, append: () => {}, chmod: () => {} };
}

function readText(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

function manualStep(log: (line: string) => void, title: string, lines: readonly string[]): void {
  log(`  manual step — ${title}:`);
  for (const line of lines) log(`    ${line}`);
}

/**
 * Run `fast-test-prune init` against `cwd`. Returns the process exit code
 * (0 = done or nothing to do, 2 = usage error).
 */
export function runInit(argv: readonly string[], cwd: string, log: (line: string) => void): number {
  let options: InitOptions | null;
  try {
    options = parseInitArgs(argv);
  } catch (error) {
    if (error instanceof InitUsageError) {
      log(`error: ${error.message}`);
      log(USAGE);
      return 2;
    }
    throw error;
  }
  if (options === null) {
    log(USAGE);
    return 0;
  }

  const { dryRun } = options;
  const fs = dryRun ? dryRunFs() : realFs();
  const tag = dryRun ? '[dry-run] ' : '';
  const manager = detectPackageManager(cwd);
  const runCommand = vitestRunCommand(manager);

  log(`${tag}package manager: ${manager ?? 'unknown (falling back to npx)'}`);

  // ── .gitignore ──────────────────────────────────────────────────────
  const gitignorePath = join(cwd, '.gitignore');
  const gitignore = readText(gitignorePath);
  const gitignoreLines = gitignore === null ? [] : gitignore.split('\n');
  if (gitignoreLines.some((line) => line.trim() === GITIGNORE_ENTRY)) {
    log(`${tag}.gitignore: already ignores ${GITIGNORE_ENTRY}`);
  } else if (gitignore === null) {
    log(`${tag}.gitignore: create with ${GITIGNORE_ENTRY}`);
    fs.write(gitignorePath, `${GITIGNORE_ENTRY}\n`);
  } else {
    log(`${tag}.gitignore: append ${GITIGNORE_ENTRY}`);
    const separator = gitignore.endsWith('\n') || gitignore.length === 0 ? '' : '\n';
    fs.append(gitignorePath, `${separator}${GITIGNORE_ENTRY}\n`);
  }

  // ── Vitest config ───────────────────────────────────────────────────
  const configName = findVitestConfig(cwd);
  if (configName === null) {
    log(`${tag}vitest.config: none found`);
    manualStep(log, 'create vitest.config.ts', [
      `import { defineConfig } from 'vitest/config';`,
      `import { fastTestPrune } from 'fast-test-prune';`,
      ``,
      `export default defineConfig({`,
      `  plugins: [fastTestPrune()],`,
      `});`,
    ]);
  } else {
    const source = readText(join(cwd, configName)) ?? '';
    if (configAlreadyConfigured(source)) {
      log(`${tag}${configName}: fastTestPrune() already configured`);
    } else {
      log(`${tag}${configName}: plugin import not detected`);
      manualStep(log, `add the plugin to ${configName}`, [
        `import { fastTestPrune } from 'fast-test-prune';`,
        `// …`,
        `plugins: [fastTestPrune()],`,
      ]);
    }
  }

  // ── Git hooks ───────────────────────────────────────────────────────
  const huskyDir = join(cwd, '.husky');
  const huskyHook = join(huskyDir, 'pre-push');
  const lefthook = ['lefthook.yml', '.lefthook.yml'].find((name) => existsSync(join(cwd, name)));
  const gitHooksDir = join(cwd, '.git', 'hooks');
  const gitHook = join(gitHooksDir, 'pre-push');

  if (existsSync(huskyDir)) {
    const existing = readText(huskyHook);
    if (existing !== null && hookAlreadyConfigured(existing)) {
      log(`${tag}.husky/pre-push: already configured`);
    } else if (existing === null) {
      log(`${tag}.husky/pre-push: create with budgeted run`);
      fs.write(huskyHook, hookBlock(runCommand));
    } else {
      log(`${tag}.husky/pre-push: append budgeted run`);
      const separator = existing.endsWith('\n') ? '' : '\n';
      fs.append(huskyHook, `${separator}${hookBlock(runCommand)}`);
    }
  } else if (lefthook !== undefined) {
    log(`${tag}${lefthook}: detected`);
    const existing = readText(join(cwd, lefthook)) ?? '';
    if (hookAlreadyConfigured(existing)) {
      log(`${tag}${lefthook}: already configured`);
    } else {
      manualStep(log, `add a pre-push hook to ${lefthook}`, [
        `pre-push:`,
        `  commands:`,
        `    fast-test-prune:`,
        `      run: VITEST_BUDGET=15s ${runCommand} || ${runCommand}`,
      ]);
    }
  } else if (existsSync(gitHooksDir)) {
    const existing = readText(gitHook);
    if (existing !== null && hookAlreadyConfigured(existing)) {
      log(`${tag}.git/hooks/pre-push: already configured`);
    } else if (existing === null) {
      log(`${tag}.git/hooks/pre-push: create with budgeted run`);
      fs.write(gitHook, `#!/bin/sh\n${hookBlock(runCommand)}`);
      fs.chmod(gitHook, 0o755);
    } else {
      log(`${tag}.git/hooks/pre-push: append budgeted run`);
      const separator = existing.endsWith('\n') ? '' : '\n';
      fs.append(gitHook, `${separator}${hookBlock(runCommand)}`);
      fs.chmod(gitHook, 0o755);
    }
  } else {
    log(`${tag}git hooks: no .husky/, lefthook config, or .git/hooks found`);
    manualStep(log, 'add a pre-push hook once hooks are set up', [
      `VITEST_BUDGET=15s ${runCommand} || ${runCommand}`,
    ]);
  }

  if (dryRun) log('[dry-run] no files were modified');
  return 0;
}

/** Parse `init` flags. Returns null for `--help`. */
export function parseInitArgs(argv: readonly string[]): InitOptions | null {
  const options: InitOptions = { dryRun: false };
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    switch (flag) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '-h':
      case '--help':
        help = true;
        break;
      case '--':
        break;
      default:
        throw new InitUsageError(`unknown argument: ${arg}`);
    }
  }
  return help ? null : options;
}
