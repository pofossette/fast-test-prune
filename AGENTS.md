# Agent entry: fast-test-prune

Vitest plugin for budget-based test selection and risk-density fail-fast
ordering. Humans start at [README.md](README.md); architecture details live in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Invariants

- **`src/core/` is vitest-free.** No imports from `vitest`, `vite`, or
  `src/adapter/` — the core must stay independently unit-testable and usable
  for offline backtests. Only `node:*` builtins and `oxc-parser`.
- **No bare `as never` / `as unknown as` assertions, no `@ts-ignore` /
  `@ts-expect-error`.** Narrow with the `oxc-parser` AST type discriminants,
  Zod-style runtime guards, or structural supertypes (see
  [`test/helpers/vitest-double.ts`](test/helpers/vitest-double.ts) for the
  typed test-double factory pattern).
- **Fail open, never silently narrow.** When git, the diff, or the AST is
  unavailable, the selector must fall back to the full suite.
- `VITEST_BUDGET_BASE` / `VITEST_BUDGET_HEAD` env vars must reach **both**
  `getChangedFiles` and `touchedSymbolsOf` (see
  [`test/session-env.test.ts`](test/session-env.test.ts)).
- **The native core is optional.** When the NAPI binding is absent, every
  native call site must fall back to the TS implementation in `src/core/`
  (same inputs, same outputs — `test/native.test.ts` is the parity gate).
  `VITEST_BUDGET_NO_NATIVE=1` forces the fallback.
- **No heavy Rust builds locally.** `cargo check` is fine for syntax/API
  verification; `cargo test` and `napi build` run on GitHub Actions (see
  `.github/workflows/ci.yml`).

## Minimal verification

Run the smallest set covering your change; all of these must pass before
commit (the pre-commit hook runs the first three):

```sh
pnpm check        # biome lint + format + import organization
pnpm typecheck    # tsc --noEmit
pnpm check:docs   # markdownlint + local markdown link validation
pnpm test         # vitest run (pre-push hook)
pnpm build        # tsc -p tsconfig.build.json
pnpm check:pack   # build + publint + npm pack --dry-run
```

Single test file: `pnpm exec vitest run test/<file>.test.ts`.

## Layout

- `src/core/` — pure planner: diff, parser, import graph, selection,
  co-change, state, explain-trace formatting, historical replay benchmark
  (`benchmark.ts`).
- `src/native/` — optional NAPI-RS binding: platform loader with TS fallback
  (`binding.ts`) and rule pre-matching / Map↔object bridging (`bridge.ts`).
- `crates/fast-test-prune-core/` — Rust native core (NAPI-RS + gix + oxc +
  rayon + bincode). Ports `selectImpactedTests` / `planWithinBudget` / git
  diff / module parsing / co-change; the TS core stays the reference
  implementation.
- `src/adapter/` — Vitest integration: plugin entry, sequencer, reporter,
  session, resolver (`vitest/node` types only here).
- `src/cli.ts` — `fast-test-prune` bin: standalone `--explain` runner that
  bypasses Vitest's CLI parser.
- `test/` — vitest unit/integration tests; `test/helpers/` holds shared
  doubles (not a test glob).
