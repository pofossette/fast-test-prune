/**
 * BudgetSequencer: global test pruning and risk-density fail-fast ordering
 * across all `test.projects`.
 *
 * - Inactive (no `VITEST_BUDGET` / plugin `budget`, or `VITEST_BUDGET_SKIP`):
 *   passes through to Vitest's default ordering — zero intrusion.
 * - Budget mode: prunes the collected specs down to the planned `run` set
 *   and orders them by risk density descending (the most likely failure per
 *   invested second runs first).
 * - Shadow mode (`VITEST_BUDGET_SHADOW=1`): runs everything while computing
 *   the budgeted `run` set in the background for the reporter's
 *   reconciliation.
 *
 * Every spec keeps its own TestProject context (environment, aliases): we
 * only filter and reorder, never rebuild specs.
 */

import { BaseSequencer, type TestSpecification, type Vitest } from 'vitest/node';

import { formatExplainTrace } from '../core/explain.js';
import { getSession } from './session.js';

export class BudgetSequencer extends BaseSequencer {
  constructor(ctx: Vitest) {
    super(ctx);
  }

  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const session = getSession(this.ctx);
    const relFiles = files.map((spec) => toRel(session.repoRoot, spec.moduleId));
    const planned = session.plan(relFiles);

    if (planned === null) return super.sort(files);

    if (planned.explain) {
      for (const line of formatExplainTrace(planned)) {
        console.log(line);
      }
    }

    const selection = planned.selection;
    const plan = planned.plan;

    // Global fallback (diff unavailable or build-critical change) and shadow
    // mode keep everything in the default order.
    if (planned.mode === 'shadow' || selection?.global || plan === null) {
      return super.sort(files);
    }

    const order = new Map<string, number>();
    plan.run.forEach((test, index) => {
      // Same file may appear in multiple projects: first occurrence wins.
      if (!order.has(test.file)) order.set(test.file, index);
    });

    const kept: { spec: TestSpecification; orderIndex: number }[] = [];
    for (const [index, spec] of files.entries()) {
      const orderIndex = order.get(relFiles[index]!);
      if (orderIndex !== undefined) kept.push({ spec, orderIndex });
    }
    // Plan order is fail-fast; sort is stable, so multiple projects covering
    // the same file keep their relative order.
    kept.sort((a, b) => a.orderIndex - b.orderIndex);
    return kept.map((k) => k.spec);
  }
}

function toRel(repoRoot: string, absPath: string): string {
  const root = repoRoot.replace(/\\/g, '/');
  const posixPath = absPath.replace(/\\/g, '/');
  return posixPath.startsWith(`${root}/`) ? posixPath.slice(root.length + 1) : posixPath;
}
