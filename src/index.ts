export { type VitestBudgetPlugin, vitestBudget } from './adapter/plugin.js';
export { BudgetReporter } from './adapter/reporter.js';
export {
  type AliasEntry,
  createResolver,
  extractProjectContexts,
  findTsconfigPaths,
  type ProjectContext,
  type SpecifierResolver,
  type TsconfigPaths,
} from './adapter/resolver.js';
export { BudgetSequencer } from './adapter/sequencer.js';
export {
  type BudgetMode,
  type BudgetPluginOptions,
  BudgetSession,
  effectiveBudgetMs,
  type PlannedSession,
} from './adapter/session.js';

// Core, vitest-free building blocks (usable for offline backtests).
export {
  type DiffFiles,
  type DiffWithPatch,
  getChangedFiles,
  getChangedFilesWithPatch,
  isTestFile,
  listTrackedFiles,
  type PrePushRange,
  parseNameStatusDiff,
  parsePatchDiff,
  parsePrePushStdin,
  snapshotTrackedFiles,
  type TrackedFiles,
  type TrackedFilesSnapshot,
  touchedSymbolsOf,
} from './core/diff.js';
export {
  type ExplainTraceInput,
  formatExplainTrace,
} from './core/explain.js';
export {
  buildImportGraph,
  type CollectDependentsOptions,
  cachedExportsOf,
  collectDependents,
  createRelativeResolver,
  DEFAULT_COLLECT_OPTIONS,
  type DependentHit,
  emptyGraphCache,
  type GraphCache,
  graphFromCache,
  loadGraphCache,
  mergeRuntimeEdges,
  resolutionCandidates,
  saveGraphCache,
  updateGraphCache,
} from './core/graph.js';
export {
  extractExportedSymbols,
  extractTouchedExportedSymbols,
  type ParsedImport,
  type ParsedModule,
  parseModule,
} from './core/parser.js';
export {
  type AssociationRule,
  DEFAULT_RULES,
  type PlanOptions,
  type ProjectInfo,
  planWithinBudget,
  type SelectImpactedTestsInput,
  selectImpactedTests,
} from './core/selection.js';
export {
  appendStats,
  type DurationStore,
  durationForMs,
  emptyDurationStore,
  estimateDurationMs,
  loadDurations,
  mergeDurations,
  reconcileShadow,
  type ShadowReconciliation,
  type StatsRecord,
  saveDurations,
} from './core/state.js';
export {
  type BudgetPlan,
  type EdgeKind,
  formatReason,
  type ImportGraph,
  type PruningConstraints,
  parseBudgetMs,
  type RankedTest,
  type RankingOptions,
  type RankingStrategy,
  type RecallChannels,
  type RecallReason,
  type RecallWeights,
  type RepoPath,
  type ReverseEdge,
  type ScoreFusion,
  type SelectedTest,
  type Selection,
} from './core/types.js';
