/**
 * Explain-trace formatting: renders a selection + budget plan as the
 * human-readable trace shared by the sequencer's `--explain` output and the
 * `fast-test-prune` CLI. Pure core — no vitest imports.
 */

import type { BudgetPlan, Selection } from './types.js';
import { formatReason } from './types.js';

export interface ExplainTraceInput {
  mode: string;
  selection: Selection | null;
  plan: BudgetPlan | null;
  budgetMs: number | null;
}

export function formatExplainTrace(input: ExplainTraceInput): string[] {
  const { mode, selection, plan, budgetMs } = input;
  const lines: string[] = [`[fast-test-prune:explain] mode=${mode} budget=${budgetMs ?? 'n/a'}ms`];
  if (selection === null) {
    lines.push('  no selection (inactive)');
  } else if (selection.global) {
    lines.push(`  global fallback: ${selection.globalReasons.join(', ')}`);
  } else if (plan) {
    for (const test of plan.run) {
      lines.push(
        `  ${test.mandatory ? '*' : ' '} run    score=${test.score.toFixed(1)} ` +
          `est=${(test.estimatedMs / 1000).toFixed(2)}s density=${test.density.toFixed(3)} ` +
          `${test.file}  [${test.reasons.map(formatReason).join(', ')}]`,
      );
    }
    for (const test of plan.pruned) {
      lines.push(
        `    pruned score=${test.score.toFixed(1)} est=${(test.estimatedMs / 1000).toFixed(2)}s ` +
          `${test.file}  [${test.reasons.map(formatReason).join(', ')}]`,
      );
    }
  } else {
    for (const test of selection.tests) {
      lines.push(`  candidate ${test.file}  [${test.reasons.map(formatReason).join(', ')}]`);
    }
  }
  return lines;
}
