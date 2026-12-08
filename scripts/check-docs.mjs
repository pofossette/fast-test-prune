#!/usr/bin/env node
/**
 * `pnpm check:docs`: documentation guard.
 *
 *   1. markdownlint (via markdownlint-cli2) over all repo markdown.
 *   2. Local relative markdown link validation: every `](...)` target that
 *      is not a URL / mailto / pure anchor must resolve to an existing file
 *      or directory relative to the linking document.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const IGNORED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.fast-test-prune']);

/** Recursively collect *.md files, skipping ignored directories. */
function collectMarkdown(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...collectMarkdown(path));
    else if (/\.mdx?$/i.test(entry)) out.push(path);
  }
  return out;
}

// ── 1. markdownlint ───────────────────────────────────────────────────

const cli2 = join(root, 'node_modules', 'markdownlint-cli2', 'markdownlint-cli2-bin.mjs');
try {
  execFileSync(process.execPath, [cli2, '**/*.md', '#node_modules'], {
    cwd: root,
    stdio: 'inherit',
  });
} catch {
  console.error('check-docs: markdownlint failed');
  process.exit(1);
}

// ── 2. local relative link validation ─────────────────────────────────

const LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const SKIP_RE = /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i; // URLs, mailto:, anchors, protocol-relative

let broken = 0;
for (const file of collectMarkdown(root)) {
  const content = readFileSync(file, 'utf8');
  for (const match of content.matchAll(LINK_RE)) {
    const rawTarget = match[1];
    if (SKIP_RE.test(rawTarget)) continue;
    const target = decodeURIComponent(rawTarget.split('#')[0].split('?')[0]);
    if (target === '') continue; // anchor-only after stripping
    if (!existsSync(resolve(dirname(file), target))) {
      console.error(`check-docs: broken link in ${relative(root, file)}: ${rawTarget}`);
      broken += 1;
    }
  }
}

if (broken > 0) {
  console.error(`check-docs: ${broken} broken link(s)`);
  process.exit(1);
}
console.log('check-docs: markdownlint clean, all local links resolve');
