/**
 * Capped git co-change recall (TS fallback of the native `computeCoChange`).
 *
 * Walks recent history (`git log --no-merges --name-only`), skips mega-commits
 * (more than `megaCommitLimit` touched files), and computes an asymmetric
 * smoothed time-decayed confidence per (source, target) pair:
 *
 *   confidence = Σ_c exp(-λ·Δd_c) / |commit_files|  ÷  (Σ_s exp(-λ·Δd_s) + 1.5)
 *
 * where the numerator sums over commits touching both files and the
 * denominator over commits touching the source. Each source keeps at most
 * `topK` targets. Results are cached by HEAD sha — a cache hit skips the
 * whole history walk.
 *
 * Semantics mirror `crates/fast-test-prune-core/src/diff.rs::compute_co_change`
 * (the native.test.ts parity gate compares both).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CoChangeTarget } from './types.js';

export interface CoChangeOptions {
  /** Only commits newer than this many days are considered. Default 180. */
  windowDays?: number;
  /** Maximum number of commits walked. Default 2000. */
  maxCommits?: number;
  /** Commits touching more files than this are skipped (mega-commits). Default 25. */
  megaCommitLimit?: number;
  /** Time-decay factor per day. Default 0.05. */
  lambda?: number;
  /** Max targets kept per source file. Default 4. */
  topK?: number;
}

export interface CoChangeOutput {
  headSha: string;
  /** source file → capped, confidence-ranked targets. */
  edges: Map<string, CoChangeTarget[]>;
}

const DAY_SECONDS = 86_400;

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Compute co-change edges from git history. Returns null when git is
 * unavailable (fail open: the channel simply recalls nothing).
 */
export function computeCoChange(
  repoRoot: string,
  options?: CoChangeOptions,
): CoChangeOutput | null {
  const windowDays = options?.windowDays ?? 180;
  const maxCommits = options?.maxCommits ?? 2_000;
  const megaCommitLimit = options?.megaCommitLimit ?? 25;
  const lambda = options?.lambda ?? 0.05;
  const topK = options?.topK ?? 4;

  const now = Math.floor(Date.now() / 1000);
  const cutoffIso = new Date((now - windowDays * DAY_SECONDS) * 1000).toISOString();

  let headSha: string;
  let raw: string;
  try {
    headSha = git(repoRoot, ['rev-parse', 'HEAD']).trim();
    raw = git(repoRoot, [
      'log',
      '--no-merges',
      `--since=${cutoffIso}`,
      '-n',
      String(maxCommits),
      '--format=commit\t%H\t%at',
      '--name-only',
    ]);
  } catch {
    return null;
  }

  const numerator = new Map<string, Map<string, number>>();
  const denominator = new Map<string, number>();

  let timestamp = 0;
  let files: string[] = [];
  const flush = (): void => {
    if (files.length === 0 || files.length > megaCommitLimit) {
      files = [];
      return;
    }
    const weight = Math.exp(-lambda * ((now - timestamp) / DAY_SECONDS));
    const perFile = weight / files.length;
    for (const source of files) {
      denominator.set(source, (denominator.get(source) ?? 0) + weight);
      for (const target of files) {
        if (target === source) continue;
        const targets = numerator.get(source) ?? new Map<string, number>();
        targets.set(target, (targets.get(target) ?? 0) + perFile);
        numerator.set(source, targets);
      }
    }
    files = [];
  };

  for (const line of raw.split('\n')) {
    if (line.startsWith('commit\t')) {
      flush();
      const parts = line.split('\t');
      timestamp = Number(parts[2]);
      continue;
    }
    if (line.length > 0) files.push(line);
  }
  flush();

  const edges = new Map<string, CoChangeTarget[]>();
  for (const [source, targets] of numerator) {
    const sourceDenominator = denominator.get(source) ?? 0;
    const ranked = [...targets.entries()]
      .map(([target, sum]) => ({ target, confidence: sum / (sourceDenominator + 1.5) }))
      .sort((a, b) => b.confidence - a.confidence || a.target.localeCompare(b.target))
      .slice(0, topK);
    if (ranked.length > 0) edges.set(source, ranked);
  }

  return { headSha, edges };
}

// ── HEAD-keyed cache ──────────────────────────────────────────────────

interface CoChangeCacheFile {
  headSha: string;
  edges: Record<string, CoChangeTarget[]>;
}

export function loadCoChangeCache(path: string): CoChangeOutput | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<CoChangeCacheFile>;
    if (typeof parsed.headSha !== 'string' || typeof parsed.edges !== 'object' || !parsed.edges) {
      return null;
    }
    return { headSha: parsed.headSha, edges: new Map(Object.entries(parsed.edges)) };
  } catch {
    // A corrupt cache must safely degrade to a fresh computation.
    return null;
  }
}

export function saveCoChangeCache(path: string, output: CoChangeOutput): void {
  const file: CoChangeCacheFile = {
    headSha: output.headSha,
    edges: Object.fromEntries(output.edges),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file)}\n`, 'utf8');
}

/**
 * HEAD-keyed cache wrapper: a cache written at the same HEAD sha is reused
 * verbatim, otherwise the edges are recomputed (and persisted when `save`).
 */
export function computeCoChangeCached(
  repoRoot: string,
  cachePath: string,
  options?: CoChangeOptions,
  save?: boolean,
): CoChangeOutput | null {
  let headSha: string;
  try {
    headSha = git(repoRoot, ['rev-parse', 'HEAD']).trim();
  } catch {
    return null;
  }
  const cached = loadCoChangeCache(cachePath);
  if (cached !== null && cached.headSha === headSha) return cached;
  const output = computeCoChange(repoRoot, options);
  if (output !== null && save) saveCoChangeCache(cachePath, output);
  return output;
}
