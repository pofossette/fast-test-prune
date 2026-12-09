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

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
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
  --min-changed <n>   Only replay commits touching at least N files
  --extreme           Mine extreme high-churn commits (implies --min-changed 10
                      when unset and sorts largest diffs first)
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
  for (const durationExponent of [1, 0.5, 0.35, 0.15]) {
    variants.push({
      name: durationExponent === 1 ? 'rank-linear' : `rank-damped-${durationExponent}`,
      ranking: { strategy: 'density', durationExponent },
    });
  }
  return variants;
}

function parseArgs(argv) {
  const options = {
    repo: undefined,
    grep: undefined,
    commits: undefined,
    limit: undefined,
    minChanged: undefined,
    extreme: false,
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
      case '--min-changed': {
        const raw = readValue(flag, inline, next);
        const value = Number(raw);
        if (!Number.isInteger(value) || value <= 0) {
          throw new UsageError(`invalid --min-changed: ${raw}`);
        }
        options.minChanged = value;
        break;
      }
      case '--extreme':
        options.extreme = true;
        break;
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
 * Zero-install workspace package map: scans package.json files in the clone
 * universe and maps `pkgName` / `pkgName/subpath` via `exports`, `main`,
 * `module`, or `src/index` fallback into source files present in `universe`.
 */
function buildWorkspacePackageMap(repoRoot, universe) {
  const exactMap = new Map();
  const wildcardRules = [];
  const pickTarget = (entry) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') {
      for (const key of ['import', 'module', 'development', 'default', 'types', 'require']) {
        const hit = pickTarget(entry[key]);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  const resolveInPkg = (pkgDir, relTarget) => {
    const clean = relTarget.replace(/^\.\//, '');
    const joined = pkgDir ? `${pkgDir}/${clean}` : clean;
    // Map dist/build outputs back to src/ when evaluating unbuilt clones.
    const candidates = [
      joined,
      joined.replace(/\/(dist|build|lib)\//, '/src/').replace(/\.(mjs|cjs|js|d\.ts)$/, ''),
      joined.replace(/\.(mjs|cjs|js|d\.ts)$/, ''),
    ];
    for (const c of candidates) {
      const hit = resolutionCandidates(c).find((cand) => universe.has(cand));
      if (hit) return hit;
    }
    return undefined;
  };

  for (const file of universe) {
    if (file !== 'package.json' && !file.endsWith('/package.json')) continue;
    if (file.split('/').length > 4) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(repoRoot, file), 'utf8'));
    } catch {
      continue;
    }
    if (!pkg || typeof pkg.name !== 'string') continue;
    const pkgDir = file === 'package.json' ? '' : dirname(file);
    const exps = pkg.exports;
    if (typeof exps === 'string') {
      const hit = resolveInPkg(pkgDir, exps);
      if (hit) exactMap.set(pkg.name, hit);
    } else if (exps && typeof exps === 'object') {
      for (const [sub, target] of Object.entries(exps)) {
        if (!sub.startsWith('.')) continue;
        const resolved = pickTarget(target);
        if (!resolved) continue;
        const spec = sub === '.' ? pkg.name : `${pkg.name}/${sub.slice(2)}`;
        if (spec.includes('*') && resolved.includes('*')) {
          const star = spec.indexOf('*');
          wildcardRules.push({
            prefix: spec.slice(0, star),
            suffix: spec.slice(star + 1),
            pkgDir,
            target: resolved,
          });
          continue;
        }
        if (resolved.includes('*')) continue;
        const hit = resolveInPkg(pkgDir, resolved);
        if (hit) exactMap.set(spec, hit);
      }
    }
    if (!exactMap.has(pkg.name)) {
      const fallback =
        (typeof pkg.module === 'string' && resolveInPkg(pkgDir, pkg.module)) ||
        (typeof pkg.main === 'string' && resolveInPkg(pkgDir, pkg.main)) ||
        resolveInPkg(pkgDir, 'src/index');
      if (fallback) exactMap.set(pkg.name, fallback);
    }
  }
  return (specifier) => {
    const exact = exactMap.get(specifier);
    if (exact !== undefined) return exact;
    for (const rule of wildcardRules) {
      if (
        specifier.startsWith(rule.prefix) &&
        specifier.endsWith(rule.suffix) &&
        specifier.length >= rule.prefix.length + rule.suffix.length
      ) {
        const captured = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
        const hit = resolveInPkg(rule.pkgDir, rule.target.replace(/\*/g, captured));
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  };
}

/**
 * Resolver factory for the temp clone: relative specifiers + root & sub-package
 * tsconfig paths, zero-install workspace package.json exports (incl. wildcards),
 * plus bare package specifiers resolved through node_modules.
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
    for (const file of universe) {
      if (!file.endsWith('/tsconfig.json') || file.split('/').length > 4) continue;
      const pkgDir = dirname(file);
      const tsconfigPaths = findTsconfigPaths(join(repoRoot, pkgDir), repoRoot);
      if (tsconfigPaths) {
        contexts.push({
          name: pkgDir,
          root: join(repoRoot, pkgDir),
          rootPrefix: `${pkgDir}/`,
          aliases: [],
          tsconfigPaths,
        });
      }
    }
    const inner = createResolver(repoRoot, contexts, universe);
    const resolveWorkspace = buildWorkspacePackageMap(repoRoot, universe);
    const cloneReal = cloneRealOf(repoRoot);
    const requires = new Map();
    const resolvePackageTranslated = (importer, specifier) => {
      const wsHit = resolveWorkspace(specifier);
      if (wsHit !== undefined) return wsHit;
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
    minChangedFiles: options.extreme ? (options.minChanged ?? 10) : options.minChanged,
    sortByChurn: options.extreme,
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
