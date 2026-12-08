/**
 * `fastTestPrune(options)`: the Vite/Vitest plugin entry point.
 *
 * The plugin wires the BudgetSequencer into `test.sequence.sequencer` and
 * appends a BudgetReporter to `test.reporters`. Both share one BudgetSession
 * per Vitest run (see session.ts).
 *
 * The plugin intentionally uses no vite/vitest *types* here so the plugin
 * entry stays dependency-light; the sequencer/reporter import their types
 * from `vitest/node` only.
 */

import { BudgetReporter } from './reporter.js';
import { BudgetSequencer } from './sequencer.js';
import { type BudgetPluginOptions, isBudgetModeActive, setActiveOptions } from './session.js';

interface SequenceConfigLike {
  sequencer?: unknown;
  [key: string]: unknown;
}

interface TestConfigLike {
  reporters?: unknown;
  sequence?: SequenceConfigLike;
  passWithNoTests?: boolean;
  [key: string]: unknown;
}

interface ViteConfigLike {
  test?: TestConfigLike;
  [key: string]: unknown;
}

export interface VitestBudgetPlugin {
  name: 'fast-test-prune';
  config(config: ViteConfigLike): void;
}

export function fastTestPrune(options: BudgetPluginOptions = {}): VitestBudgetPlugin {
  setActiveOptions(options);
  const reporter = new BudgetReporter();
  return {
    name: 'fast-test-prune',
    config(config: ViteConfigLike) {
      // Mutate the incoming config: avoids vite merge semantics for the
      // reporters array (concat vs. replace differs across vite versions).
      config.test ??= {};
      const test = config.test;
      const existing = test.reporters;
      // When the user configured no reporters, keep the default one — an
      // explicit reporters array replaces it entirely otherwise.
      const normalized =
        existing == null ? ['default'] : Array.isArray(existing) ? existing : [existing];
      test.reporters = [...normalized, reporter];
      test.sequence ??= {};
      test.sequence.sequencer = BudgetSequencer;
      // An empty budgeted run set (e.g. docs-only diff) should exit 0 rather
      // than failing with Vitest's "No test files found" error.
      if (isBudgetModeActive(options) && test.passWithNoTests === undefined) {
        test.passWithNoTests = true;
      }
    },
  };
}

/** Backwards-compatible alias for the pre-rename plugin entry. */
export const vitestBudget = fastTestPrune;
