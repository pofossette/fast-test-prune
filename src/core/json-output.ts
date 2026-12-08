/**
 * Machine-readable plan output: renders a selection + budget plan as the
 * stable `JsonPlanOutput` schema shared by the `fast-test-prune --json` CLI
 * and the Vitest reporter's FAST_TEST_PRUNE_JSON mode. Pure core — no
 * vitest imports.
 */

import type {
  BudgetPlan,
  JsonPlanOutput,
  JsonPrunedTest,
  JsonSelectedTest,
  Selection,
} from './types.js';
import { formatReason } from './types.js';

export interface JsonPlanInput {
  /** null marks the inactive branch (plugin off / no selection computed). */
  selection: Selection | null;
  plan: BudgetPlan | null;
  selectionDurationMs: number;
  /** First failing test file (reporter mode only). */
  firstFailure?: string | undefined;
  /** Milliseconds from run start to the first failure (reporter mode only). */
  timeToFirstFailureMs?: number | undefined;
}

/**
 * Build the JSON plan. Fail open: a null selection (or a global fallback)
 * yields valid output with `global: true` and empty lists, never a throw.
 */
export function formatJsonPlan(input: JsonPlanInput): JsonPlanOutput {
  const { selection, plan, selectionDurationMs, firstFailure, timeToFirstFailureMs } = input;

  const output: JsonPlanOutput = {
    version: 1,
    global: selection === null ? true : selection.global,
    globalReasons: selection === null ? ['no selection'] : selection.globalReasons,
    selectionDurationMs,
    estimatedWallMs: plan?.estimatedWallMs ?? plan?.estimatedTotalMs ?? 0,
    selected: [],
    pruned: [],
    hints: selection?.hints ?? [],
  };

  if (plan !== null) {
    output.selected = plan.run.map((test): JsonSelectedTest => {
      return {
        file: test.file,
        score: round2(test.score),
        estimatedMs: test.estimatedMs,
        mandatory: test.mandatory,
        reasons: test.reasons.map(formatReason),
      };
    });
    output.pruned = plan.pruned.map((test): JsonPrunedTest => {
      return {
        file: test.file,
        score: round2(test.score),
        estimatedMs: test.estimatedMs,
        reasons: test.reasons.map(formatReason),
      };
    });
  } else if (selection !== null && !selection.global) {
    // Selection computed but no budget plan (e.g. explain-only callers):
    // report candidates as selected with unknown duration.
    output.selected = selection.tests.map((test) => ({
      file: test.file,
      score: round2(test.score),
      estimatedMs: 0,
      mandatory: test.mandatory,
      reasons: test.reasons.map(formatReason),
    }));
  }

  if (firstFailure !== undefined) output.firstFailure = firstFailure;
  if (timeToFirstFailureMs !== undefined) output.timeToFirstFailureMs = timeToFirstFailureMs;
  return output;
}

/** Keep scores compact and diff-stable in JSON output. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Serialize a JSON plan to a single stdout-safe string. */
export function renderJsonPlan(input: JsonPlanInput): string {
  return JSON.stringify(formatJsonPlan(input), null, 2);
}
