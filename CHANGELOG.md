# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `vitest-budget` CLI bin (`--explain`, `--budget`, `--base`, `--head`,
  `--staged`) running the pure core planner without Vitest's CLI parser.
- Shared `formatExplainTrace` in the pure core, consumed by both the
  sequencer and the CLI.
- Biome (`lint` / `format` / `check`), husky pre-commit/pre-push hooks,
  markdownlint + local-link docs checking (`check:docs`), and `publint` +
  `npm pack --dry-run` packaging check (`check:pack`).
- GitHub Actions CI (checks on push/PR to `main`) and tag-based release
  pipeline with npm Trusted Publishing (OIDC).
- `AGENTS.md` agent entry, `CHANGELOG.md`, MIT `LICENSE`.

### Fixed

- `VITEST_BUDGET_BASE` / `VITEST_BUDGET_HEAD` now reach touched-symbol
  extraction (`touchedSymbolsOf`) identically to the file-list diff —
  previously symbol attribution was computed against the plugin options
  while the diff used the env overrides.

### Changed

- `src/core/parser.ts` now narrows with the AST types exported by
  `oxc-parser` instead of `as unknown as` casts to local ESTree interfaces.
- Tests use typed Vitest test-double factories
  (`test/helpers/vitest-double.ts`) instead of `as never` /
  `as unknown as Vitest` casts.
