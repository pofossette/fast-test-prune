# fast-test-prune: AI Agent workflow

Budget-based test selection for Vitest. Use it in your edit → test → fix loop
to run only the tests that matter for the current diff, instead of the full
suite on every change.

## The loop

1. After making code edits, run the impacted tests first:

   ```sh
   VITEST_BUDGET=15s npx vitest run
   ```

   With the `fastTestPrune()` plugin installed in `vitest.config.ts`, this
   prunes the collected specs to the riskiest set that fits the 15-second
   wall-clock budget, ordered fail-fast by risk density.

2. Prefer the machine-readable plan when you want to see the selection
   without running Vitest (read-only, writes nothing):

   ```sh
   npx fast-test-prune --json
   ```

   The JSON output contains:
   - `global: false` — `selected` is the budgeted run set; run those files
     and fix failures starting at `firstFailure`.
   - `global: true` — a build-critical change (e.g. `package.json`,
     `tsconfig*.json`, `vitest.config.*`) requires the **full suite**; do not
     prune, run everything.
   - `globalReasons`, `selectionDurationMs`, `estimatedWallMs`, `hints` —
     context for your own reporting.

3. In a Vitest run, set `FAST_TEST_PRUNE_JSON=1` to get the same JSON plan on
   stdout after the run, extended with:
   - `firstFailure` — the first failing test file. **Fix this one first**;
     later failures are often cascade effects of it.
   - `timeToFirstFailureMs` — milliseconds from run start to that failure.

4. Iterate: edit → run budgeted tests → fix `firstFailure` → repeat.

5. Before pushing, trust the gate, not the loop: the `pre-push` hook (or CI)
   runs the **full suite** without a budget. The budgeted loop is for fast
   feedback only, never for final validation.

## Rules of thumb

- The planner **fails open**: if git or the diff is unavailable it selects
  the full suite (`global: true`) rather than silently dropping tests.
- `--json` / `FAST_TEST_PRUNE_JSON=1` never changes which tests run; it only
  changes how the plan is reported.
- `npx fast-test-prune --json` is always read-only (never writes
  `.fast-test-prune/`) and exits 0 even when `global: true`.
