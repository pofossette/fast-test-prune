#!/usr/bin/env node
/**
 * Offline historical replay & ablation benchmark runner.
 *
 *   node scripts/benchmark-replay.mjs --repo <path> [options]
 *
 * Replays historical commits of any git repository against the compiled
 * planner (dist/core) and reports recall / missed / latency metrics as a
 * Markdown summary table (default) or structured JSON (--json).
 *
 * Requires `pnpm build` to have run (imports dist/ directly). The source repo
 * is only read; the replay itself runs in a disposable local clone.
 */

import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const distCore = (name) => pathToFileURL(join(here, '..', 'dist', 'core', name)).href;
const distAdapter = (name) => pathToFileURL(join(here, '..', 'dist', 'adapter', name)).href;

if (!existsSync(join(here, '..', 'dist', 'core', 'benchmark.js'))) {
  console.error('benchmark-replay: dist/core/benchmark.js not found — run `pnpm build` first');
  process.exit(1);
}

const { formatJsonReport, formatMarkdownReport, replayHistory } = await import(
  distCore('benchmark.js')
);
const { parseBudgetMs } = await import(distCore('types.js'));
const { resolutionCandidates } = await import(distCore('graph.js'));
const { createResolver, findTsconfigPaths } = await import(distAdapter('resolver.js'));

const USAGE = `Usage: node scripts/benchmark-replay.mjs --repo <path> [options]

Options:
  --repo <path>       Repository to replay (default: current directory)
  --grep <pattern>    git log --grep filter for commit discovery (e.g. 'fix')
  --commits <list>    Comma-separated explicit commit shas (overrides --grep)
  --limit <n>         Max number of commits to replay
  --budgets <list>    Comma-separated budget tiers: '15s,30s,5000ms'
                      (default: 10000,15000,20000,30000 ms)
  --ablation          Run channel/fusion/ranking ablation variants
  --no-mask           Do not mask changed test files from the selector input
                      (default masks them to measure non-self recall)
  --no-cochange       Skip co-change edge computation
  --json              Emit the structured JSON report instead of Markdown
  --out <file>        Write the report to a file (.json implies --json)
  --workdir <dir>     Reuse an existing clone directory (not cleaned up)
  -h, --help          Show this help
`;

class UsageError extends Error {}

const CHANNELS = [
  'changedTest',
  'nameMapping',
  'dependency',
  'configRules',
  'runtimeOnly',
  'pathLiteral',
  'coChange',
];

/** Channel-disable, fusion-mode and ranking-strategy ablation variants. */
function ablationVariants() {
  const variants = [{ name: 'default' }];
  for (const channel of CHANNELS) {
    variants.push({ name: `no-${channel}`, channels: { [channel]: false } });
  }
  for (const mode of ['sublinear', 'sum', 'max']) {
    variants.push({ name: `fusion-${mode}`, fusion: { mode } });
  }
  for (const strategy of ['score', 'duration']) {
    variants.push({ name: `rank-${strategy}`, ranking: { strategy } });
  }
  return variants;
}

function parseArgs(argv) {
  const options = {
    repo: undefined,
    grep: undefined,
    commits: undefined,
    limit: undefined,
    budgets: undefined,
    ablation: false,
    mask: true,
    cochange: true,
    json: false,
    out: undefined,
    workdir: undefined,
    help: false,
  };
  const readValue = (flag, inline, next) => {
    if (inline !== undefined) return inline;
    const value = next();
    if (value === undefined) throw new UsageError(`missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const next = () => argv[++i];
    switch (flag) {
      case '--repo':
        options.repo = readValue(flag, inline, next);
        break;
      case '--grep':
        options.grep = readValue(flag, inline, next);
        break;
      case '--commits':
        options.commits = readValue(flag, inline, next).split(',').filter(Boolean);
        break;
      case '--limit': {
        const raw = readValue(flag, inline, next);
        const value = Number(raw);
        if (!Number.isInteger(value) || value <= 0) {
          throw new UsageError(`invalid --limit: ${raw}`);
        }
        options.limit = value;
        break;
      }
      case '--budgets': {
        const raw = readValue(flag, inline, next);
        const tiers = [];
        for (const piece of raw.split(',')) {
          const ms = parseBudgetMs(piece.trim());
          if (ms === null) throw new UsageError(`unparseable budget: ${piece}`);
          tiers.push(ms);
        }
        if (tiers.length === 0) throw new UsageError('--budgets needs at least one tier');
        options.budgets = tiers;
        break;
      }
      case '--ablation':
        options.ablation = true;
        break;
      case '--no-mask':
        options.mask = false;
        break;
      case '--no-cochange':
        options.cochange = false;
        break;
      case '--json':
        options.json = true;
        break;
      case '--out':
        options.out = readValue(flag, inline, next);
        break;
      case '--workdir':
        options.workdir = readValue(flag, inline, next);
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--':
        break;
      default:
        throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return options;
}

/**
 * Resolver factory for the temp clone: relative specifiers + tsconfig paths
 * (read from the checked-out base), plus bare package specifiers resolved
 * through a node_modules symlink into the source repo. pnpm/npm workspace
 * symlinks realpath into the *source* repo, so package hits are translated
 * back into the clone before being matched against the base-state universe.
 */
function makeResolverFactory(originalRoot) {
  const originalReal = realpathSync(originalRoot).replace(/\\/g, '/');
  const cloneRealOf = (repoRoot) => realpathSync(repoRoot).replace(/\\/g, '/');
  return ({ repoRoot, universe }) => {
    const contexts = [
      {
        name: '(root)',
        root: repoRoot,
        rootPrefix: '',
        aliases: [],
        tsconfigPaths: findTsconfigPaths(repoRoot, repoRoot),
      },
    ];
    const inner = createResolver(repoRoot, contexts, universe);
    const cloneReal = cloneRealOf(repoRoot);
    const requires = new Map();
    const resolvePackageTranslated = (importer, specifier) => {
      try {
        const dir = join(repoRoot, dirname(importer));
        let req = requires.get(dir);
        if (!req) {
          req = createRequire(join(dir, 'benchmark-replay-require.js'));
          requires.set(dir, req);
        }
        const resolved = req.resolve(specifier);
        let real = realpathSync(resolved).replace(/\\/g, '/');
        if (real.startsWith(`${originalReal}/`)) {
          real = `${cloneReal}${real.slice(originalReal.length)}`;
        }
        if (!real.startsWith(`${cloneReal}/`)) return undefined;
        const rel = real.slice(cloneReal.length + 1);
        return resolutionCandidates(rel).find((candidate) => universe.has(candidate));
      } catch {
        return undefined;
      }
    };
    return (importer, specifier) => {
      const hit = inner(importer, specifier);
      if (hit !== undefined) return hit;
      if (specifier.startsWith('.')) return undefined;
      return resolvePackageTranslated(importer, specifier);
    };
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}`);
      console.error(USAGE);
      process.exit(2);
    }
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const repoRoot = resolvePath(options.repo ?? process.cwd());
  if (!existsSync(join(repoRoot, '.git'))) {
    console.error(`error: not a git repository: ${repoRoot}`);
    process.exit(2);
  }

  console.error(
    `[benchmark-replay] replaying ${repoRoot}` +
      (options.grep ? ` (grep: ${options.grep})` : '') +
      (options.limit ? ` limit=${options.limit}` : ''),
  );

  const report = replayHistory({
    repoRoot,
    grep: options.grep,
    commits: options.commits,
    limit: options.limit,
    budgetsMs: options.budgets,
    maskChangedTests: options.mask,
    variants: options.ablation ? ablationVariants() : undefined,
    coChange: options.cochange,
    workDir: options.workdir,
    createResolver: makeResolverFactory(repoRoot),
  });

  const jsonMode = options.json || (options.out ?? '').endsWith('.json');
  const output = jsonMode ? formatJsonReport(report) : formatMarkdownReport(report);
  if (options.out !== undefined) {
    mkdirSync(dirname(resolvePath(options.out)), { recursive: true });
    writeFileSync(options.out, output, 'utf8');
    console.error(`[benchmark-replay] report written to ${options.out}`);
  } else {
    process.stdout.write(output);
  }
  console.error(
    `[benchmark-replay] evaluated=${report.commitsEvaluated} skipped=${report.skippedCommits.length}`,
  );
}

main().catch((error) => {
  console.error(`benchmark-replay: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
