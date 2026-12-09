import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverReplayCommits } from '../src/core/benchmark.js';

describe('extreme change benchmark & churn discovery', () => {
  it('discovers high-churn commits with minChangedFiles and sortByChurn', () => {
    const repoRoot = join(process.cwd());
    const result = discoverReplayCommits({
      repoRoot,
      limit: 3,
      minChangedFiles: 2,
      sortByChurn: true,
    });
    expect(result.commits.length).toBeGreaterThan(0);
    expect(result.commits.length).toBeLessThanOrEqual(3);
  });

  it('passes all 8 extreme-scenario benchmarks under 100ms each', () => {
    const dist = join(process.cwd(), 'dist', 'index.js');
    if (!existsSync(dist)) {
      execFileSync('pnpm', ['build'], { cwd: process.cwd(), stdio: 'pipe' });
    }
    const raw = execFileSync('node', ['scripts/benchmark-extreme.mjs', '--json'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(raw) as {
      allPassed: boolean;
      results: { name: string; pass: boolean; ms: number }[];
    };
    expect(parsed.allPassed).toBe(true);
    expect(parsed.results).toHaveLength(8);
    for (const r of parsed.results) {
      expect(r.pass).toBe(true);
      expect(r.ms).toBeLessThan(100);
    }
  });
});
