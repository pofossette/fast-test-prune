import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  computeCoChange,
  computeCoChangeCached,
  loadCoChangeCache,
  saveCoChangeCache,
} from '../src/core/cochange.js';

describe('computeCoChange: capped git co-change edges', () => {
  let repo: string;
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  const write = (file: string, content: string): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  const commit = (files: Record<string, string>, message: string): void => {
    for (const [file, content] of Object.entries(files)) write(file, content);
    git(['add', '.']);
    git(['commit', '--quiet', '-m', message]);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-cochange-'));
    git(['init', '--quiet', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('links files committed together with smoothed time-decayed confidence', () => {
    // src/a.ts touched in both commits; test/a.test.ts only in the first.
    commit(
      { 'src/a.ts': 'export const a = 1;\n', 'test/a.test.ts': 'test("a", () => {});\n' },
      'c1',
    );
    commit({ 'src/a.ts': 'export const a = 2;\n' }, 'c2');

    const output = computeCoChange(repo);
    expect(output).not.toBeNull();
    const targets = output!.edges.get('src/a.ts');
    expect(targets?.map((t) => t.target)).toEqual(['test/a.test.ts']);
    // conf = (w/2) / (2w + 1.5) ≈ 0.1429 for same-day commits.
    expect(targets![0]!.confidence).toBeCloseTo(0.5 / 3.5, 2);
    // Asymmetry: the test file also points back at src/a.ts.
    expect(output!.edges.get('test/a.test.ts')?.map((t) => t.target)).toEqual(['src/a.ts']);
  });

  it('caps targets per source at topK', () => {
    const files: Record<string, string> = { 'src/s.ts': 'export const s = 1;\n' };
    for (let i = 0; i < 5; i++) files[`src/t${i}.ts`] = `export const t${i} = ${i};\n`;
    commit(files, 'fan-out');

    const output = computeCoChange(repo);
    const targets = output!.edges.get('src/s.ts') ?? [];
    expect(targets.length).toBeLessThanOrEqual(4);
  });

  it('skips mega-commits beyond the changed-file limit', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 26; i++) files[`src/m${i}.ts`] = `export const m${i} = ${i};\n`;
    commit(files, 'mega');

    const output = computeCoChange(repo, { megaCommitLimit: 25 });
    expect(output!.edges.size).toBe(0);
  });

  it('caches edges by HEAD sha and invalidates on new commits', () => {
    commit(
      { 'src/a.ts': 'export const a = 1;\n', 'test/a.test.ts': 'test("a", () => {});\n' },
      'c1',
    );

    const cachePath = join(repo, '.fast-test-prune', 'cochange.json');
    const first = computeCoChangeCached(repo, cachePath, {}, true);
    expect(first).not.toBeNull();
    expect(existsSync(cachePath)).toBe(true);
    // Round-trip: the cache file loads back identically.
    const loaded = loadCoChangeCache(cachePath);
    expect(loaded).not.toBeNull();
    expect([...loaded!.edges.keys()].sort()).toEqual([...first!.edges.keys()].sort());

    // Second call at the same HEAD is a cache hit (same output).
    const second = computeCoChangeCached(repo, cachePath, {}, true);
    expect(second!.headSha).toBe(first!.headSha);

    // A new commit invalidates the HEAD-keyed cache.
    commit({ 'src/b.ts': 'export const b = 1;\n' }, 'c2');
    const third = computeCoChangeCached(repo, cachePath, {}, true);
    expect(third!.headSha).not.toBe(first!.headSha);
  });

  it('saveCoChangeCache persists the edges map as JSON', () => {
    commit({ 'src/a.ts': 'export const a = 1;\n' }, 'c1');
    const output = computeCoChange(repo);
    expect(output).not.toBeNull();
    const cachePath = join(repo, 'cache', 'cochange.json');
    saveCoChangeCache(cachePath, output!);
    expect(existsSync(cachePath)).toBe(true);
    const loaded = loadCoChangeCache(cachePath);
    expect(loaded!.headSha).toBe(output!.headSha);
  });
});
