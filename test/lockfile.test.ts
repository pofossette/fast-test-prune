import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  changedPackagesFromContents,
  lockfileKindOf,
  lockfilePackageChanges,
} from '../src/core/lockfile.js';

const PNPM_BEFORE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:
  .:
    dependencies:
      lodash:
        specifier: ^4.17.20
        version: 4.17.21
      '@scope/core':
        specifier: ^7.0.0
        version: 7.1.0

packages:
  lodash@4.17.21:
    resolution: {integrity: sha512-aaa}
  '@scope/core@7.1.0':
    resolution: {integrity: sha512-bbb}

snapshots:
  lodash@4.17.21: {}
  '@scope/core@7.1.0': {}
`;

const PNPM_BUMPED = PNPM_BEFORE.replaceAll('4.17.21', '4.17.22').replace(
  'specifier: ^4.17.20',
  'specifier: ^4.17.22',
);

const NPM_BEFORE = JSON.stringify(
  {
    name: 'fixture',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'fixture' },
      'node_modules/lodash': { version: '4.17.21', resolved: 'https://r/lodash.tgz' },
      'node_modules/@scope/core': { version: '7.1.0' },
      'node_modules/app/node_modules/nested-dep': { version: '1.0.0' },
    },
  },
  null,
  2,
);

describe('lockfileKindOf', () => {
  it('recognizes pnpm-lock.yaml and package-lock.json at any depth', () => {
    expect(lockfileKindOf('pnpm-lock.yaml')).toBe('pnpm');
    expect(lockfileKindOf('packages/app/pnpm-lock.yaml')).toBe('pnpm');
    expect(lockfileKindOf('package-lock.json')).toBe('npm');
    expect(lockfileKindOf('apps/web/package-lock.json')).toBe('npm');
    expect(lockfileKindOf('package.json')).toBeNull();
    expect(lockfileKindOf('yarn.lock')).toBeNull();
  });
});

describe('changedPackagesFromContents: pnpm-lock.yaml', () => {
  it('detects a version bump', () => {
    const changed = changedPackagesFromContents(PNPM_BEFORE, PNPM_BUMPED, 'pnpm');
    expect(changed).toEqual(new Set(['lodash']));
  });

  it('detects added and removed packages', () => {
    const added = `${PNPM_BEFORE}  react@19.0.0:\n    resolution: {integrity: sha512-ccc}\n`;
    expect(changedPackagesFromContents(PNPM_BEFORE, added, 'pnpm')).toEqual(new Set(['react']));
    expect(changedPackagesFromContents(added, PNPM_BEFORE, 'pnpm')).toEqual(new Set(['react']));
  });

  it('keeps scoped and peer-suffixed identities intact', () => {
    const peered = PNPM_BEFORE.replace(
      "'@scope/core@7.1.0':",
      "'@scope/core@7.1.0(react@19.0.0)':",
    );
    expect(changedPackagesFromContents(PNPM_BEFORE, peered, 'pnpm')).toEqual(
      new Set(['@scope/core']),
    );
  });

  it('fails open when contents differ but no package identity changed', () => {
    const settings = PNPM_BEFORE.replace('autoInstallPeers: true', 'autoInstallPeers: false');
    expect(changedPackagesFromContents(PNPM_BEFORE, settings, 'pnpm')).toBeNull();
  });

  it('fails open on identical contents and on unparseable input', () => {
    expect(changedPackagesFromContents(PNPM_BEFORE, PNPM_BEFORE, 'pnpm')).toBeNull();
    expect(
      changedPackagesFromContents('{{{ not a lockfile', 'lockfileVersion: 1', 'pnpm'),
    ).toBeNull();
  });
});

describe('changedPackagesFromContents: package-lock.json', () => {
  it('detects a version bump', () => {
    const after = NPM_BEFORE.replace('"version": "4.17.21"', '"version": "4.17.22"');
    expect(changedPackagesFromContents(NPM_BEFORE, after, 'npm')).toEqual(new Set(['lodash']));
  });

  it('detects added/removed packages including nested node_modules', () => {
    const parsed = JSON.parse(NPM_BEFORE) as { packages: Record<string, unknown> };
    delete parsed.packages['node_modules/app/node_modules/nested-dep'];
    const after = JSON.stringify(parsed, null, 2);
    expect(changedPackagesFromContents(NPM_BEFORE, after, 'npm')).toEqual(new Set(['nested-dep']));
  });

  it('supports the legacy dependencies tree (lockfileVersion 1)', () => {
    const before = JSON.stringify({
      lockfileVersion: 1,
      dependencies: { lodash: { version: '4.17.21' } },
    });
    const after = JSON.stringify({
      lockfileVersion: 1,
      dependencies: { lodash: { version: '4.17.22' } },
    });
    expect(changedPackagesFromContents(before, after, 'npm')).toEqual(new Set(['lodash']));
  });

  it('fails open on invalid JSON and on unexplained deltas', () => {
    expect(changedPackagesFromContents(NPM_BEFORE, '{not json', 'npm')).toBeNull();
    const renamed = NPM_BEFORE.replace('"name": "fixture"', '"name": "renamed"');
    // Same package versions, different content → unexplained → fail open.
    expect(changedPackagesFromContents(NPM_BEFORE, renamed, 'npm')).toBeNull();
  });
});

describe('lockfilePackageChanges (git integration)', () => {
  let repo: string;
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const write = (file: string, content: string): void => {
    mkdirSync(join(repo, file.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'fast-test-prune-lockfile-'));
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'commit.gpgsign', 'false']);
    write('pnpm-lock.yaml', PNPM_BEFORE);
    write('package-lock.json', NPM_BEFORE);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'initial']);
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('returns undefined when no lockfile changed', () => {
    expect(lockfilePackageChanges(repo, {}, ['src/a.ts'])).toBeUndefined();
  });

  it('extracts changed packages from a worktree diff', () => {
    write('pnpm-lock.yaml', PNPM_BUMPED);
    const changes = lockfilePackageChanges(repo, {}, ['pnpm-lock.yaml']);
    expect(changes?.get('pnpm-lock.yaml')).toEqual(['lodash']);
  });

  it('extracts changed packages from the staged index', () => {
    write('package-lock.json', NPM_BEFORE.replace('"version": "7.1.0"', '"version": "7.2.0"'));
    git(['add', 'package-lock.json']);
    const changes = lockfilePackageChanges(repo, { staged: true }, ['package-lock.json']);
    expect(changes?.get('package-lock.json')).toEqual(['@scope/core']);
    git(['reset', '-q']);
    write('package-lock.json', NPM_BEFORE);
  });

  it('extracts changed packages across a base...head range', () => {
    const base = git(['rev-parse', 'HEAD']);
    write('pnpm-lock.yaml', PNPM_BUMPED);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'bump lodash']);
    const changes = lockfilePackageChanges(repo, { base, head: 'HEAD' }, ['pnpm-lock.yaml']);
    expect(changes?.get('pnpm-lock.yaml')).toEqual(['lodash']);
  });

  it('fails open (undefined) for a newly added lockfile', () => {
    write('apps/web/pnpm-lock.yaml', PNPM_BUMPED);
    expect(lockfilePackageChanges(repo, {}, ['apps/web/pnpm-lock.yaml'])).toBeUndefined();
    rmSync(join(repo, 'apps'), { recursive: true, force: true });
  });

  it('fails open (undefined) when the change is not attributable to packages', () => {
    // HEAD holds PNPM_BUMPED (committed by the range test above).
    write(
      'pnpm-lock.yaml',
      PNPM_BUMPED.replace('autoInstallPeers: true', 'autoInstallPeers: false'),
    );
    expect(lockfilePackageChanges(repo, {}, ['pnpm-lock.yaml'])).toBeUndefined();
    write('pnpm-lock.yaml', PNPM_BUMPED);
  });
});
