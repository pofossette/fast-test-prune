# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Package renamed from `vitest-plugin-budget` to `fast-test-prune`.** The
  npm package, `fast-test-prune` CLI bin, platform packages
  (`fast-test-prune-<triple>`), the Rust crate (`fast-test-prune-core`), the
  plugin name and the state directory (`.fast-test-prune/`) all use the new
  name. `vitestBudget` stays as an exported alias of `fastTestPrune`, the
  `vitest-budget` bin alias and the `VITEST_BUDGET_*` env vars keep working
  for a smooth transition.
- Multi-channel score fusion now defaults to **noisy-or**
  (`100 × (1 - ∏(1 - min(0.99, s/100)))`); `sublinear`, `sum` and `max` stay
  configurable. Applies to both the TS core and the Rust native core.
- Parseable-file detection relaxed from `.ts/.tsx` to the full set
  `.ts/.tsx/.js/.jsx/.mts/.cts/.mjs/.cjs` (`PARSEABLE_RE`) across diff,
  graph, selection and the native core.
- CI matrix: `aarch64-apple-darwin` builds on `macos-latest`,
  `x86_64-apple-darwin` on `macos-13` (the `macos-14` runner pool name is
  unsupported), with `rustup target add` per matrix target.

### Added

- `fast-test-prune` CLI bin (`--explain`, `--budget`, `--base`, `--head`,
  `--staged`) running the pure core planner without Vitest's CLI parser.
- Shared `formatExplainTrace` in the pure core, consumed by both the
  sequencer and the CLI.
- Biome (`lint` / `format` / `check`), husky pre-commit/pre-push hooks,
  markdownlint + local-link docs checking (`check:docs`), and `publint` +
  `npm pack --dry-run` packaging check (`check:pack`).
- GitHub Actions CI (checks on push/PR to `main`) and tag-based release
  pipeline with npm Trusted Publishing (OIDC).
- `AGENTS.md` agent entry, `CHANGELOG.md`, MIT `LICENSE`.
- **Path-literal weak edges** (`kind: 'path-literal'`): relative/package path
  string literals inside test files are collected in the single-pass AST walk
  and resolved against the universe; traversal is constrained to one literal
  hop (plus at most one static import hop, no literal→literal chaining) to
  prevent multi-hop noise.
- **Capped git co-change recall** (native gix rev-walk with TS git-subprocess
  fallback): mega-commits (> 25 changed files) and merge commits are skipped;
  per-pair confidence is the asymmetric smoothed time-decayed
  `Σ exp(-λ·Δd)/|commit_files| ÷ (Σ_s exp(-λ·Δd) + 1.5)`; at most `topK = 4`
  targets per source file; edges are cached by `HEAD` sha at
  `.fast-test-prune/cochange.json`.
- **AST-span diff attribution** (`extractTouchedBySpans`): diff hunk line
  ranges are intersected with the new file's top-level statement spans;
  hunks touching private top-level statements fail open (`null`), exported
  statements contribute exactly their declared exports, and no-intersection
  falls back to the loose identifier scan.
- `BudgetPlan.estimatedWallMs`: `startupMs + max(maxFileMs, sumMs / workers)`,
  computed when parallelism info is supplied to `planWithinBudget`.
- New recall channels `runtimeOnly` / `pathLiteral` / `coChange` (all on by
  default) with matching score weights (`--weight` overrides) and CLI
  `--disable-channel` / `--fusion noisy-or` flags.

### Fixed

- **Multi-source symbol-lattice BFS** (`collectDependents`): `minHops`-only
  pruning broke `expandedStarAt` and multi-source barrel merges. The visited
  state is now a per-node lattice `(minHops, expandedSymbols)` — arrivals
  expand only with shorter hops or unseen symbols, and only the delta
  symbols propagate downstream. Ports in both Rust and TS.
- **Runtime-edge isolation (importDurations write-back)**: Vitest's
  `importDurations` is the transitive module-load closure, so storing every
  entry as a `names='*'` 1-hop edge destroyed barrel symbol denoising after
  one full run. Runtime edges are now recorded only for targets NOT already
  statically reachable from the test, stored in the isolated low-weight
  `runtime-only` channel (score 40, configurable), and overwritten per test
  on each run.
- **Single-file wall-clock cap**: a non-mandatory test whose estimate alone
  exceeds `wallBudgetMs - startupMs` is pruned up front (one file cannot be
  split across workers). `perProjectMin` now counts already-selected
  mandatory tests toward their project's quota and never pushes the total
  past the budget.
- Native bincode cache round-trip: the custom `Names` deserializer and
  `skip_serializing_if` on `reexports` broke bincode 2 sequential decoding,
  and freshly defaulted cache files carried `version: 0` so warm runs
  rejected them (the `cache::tests` CI failure). Edge names now serialize as
  `{star, names}` and the cache version is stamped on load.
- `VITEST_BUDGET_BASE` / `VITEST_BUDGET_HEAD` now reach touched-symbol
  extraction (`touchedSymbolsOf`) identically to the file-list diff —
  previously symbol attribution was computed against the plugin options
  while the diff used the env overrides.

### Changed (internal)

- `src/core/parser.ts` now narrows with the AST types exported by
  `oxc-parser` instead of `as unknown as` casts to local ESTree interfaces.
- Tests use typed Vitest test-double factories
  (`test/helpers/vitest-double.ts`) instead of `as never` /
  `as unknown as Vitest` casts.
