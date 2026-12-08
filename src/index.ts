export {
  fastTestPrune,
  type VitestBudgetPlugin,
  vitestBudget,
} from './adapter/plugin.js';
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
  type AblationVariant,
  type CommitBudgetEval,
  type DiscoverCommitsOptions,
  type DiscoverCommitsResult,
  discoverReplayCommits,
  formatJsonReport,
  formatMarkdownReport,
  type ReplayCommit,
  type ReplayOptions,
  type ReplayReport,
  type ReplayResolverContext,
  type ReplayResolverFactory,
  replayHistory,
  type SkippedCommit,
  type VariantAggregate,
  type VariantBudgetRow,
} from './core/benchmark.js';
export {
  type CoChangeOptions,
  type CoChangeOutput,
  computeCoChange,
  computeCoChangeCached,
  loadCoChangeCache,
  saveCoChangeCache,
} from './core/cochange.js';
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
  NPM_NODE_PREFIX,
  npmPackageName,
  PARSEABLE_RE,
  resolutionCandidates,
  saveGraphCache,
  staticReachableFrom,
  updateGraphCache,
} from './core/graph.js';
export {
  formatJsonPlan,
  type JsonPlanInput,
  renderJsonPlan,
} from './core/json-output.js';
export {
  changedPackagesFromContents,
  type LockfileDiffOptions,
  type LockfileKind,
  lockfileKindOf,
  lockfilePackageChanges,
} from './core/lockfile.js';
export {
  extractExportedSymbols,
  extractTouchedBySpans,
  extractTouchedExportedSymbols,
  type ParsedImport,
  type ParsedModule,
  parseModule,
  type TopLevelSpan,
  topLevelStatementSpans,
} from './core/parser.js';
export {
  buildExecArgs,
  CommandLineError,
  type ExecPlan,
  type ExecRequest,
  type ExecResult,
  formatTestList,
  LIST_FORMATS,
  type ListFormat,
  type RunnerPlan,
  runExternalRunner,
  splitCommandLine,
} from './core/runner.js';
export {
  type AssociationRule,
  DEFAULT_FAILURE_PRIOR_WEIGHT,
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
  mergeFailureRates,
  reconcileShadow,
  type ShadowReconciliation,
  type StatsRecord,
  saveDurations,
} from './core/state.js';
export {
  type BudgetPlan,
  type CoChangeTarget,
  type EdgeKind,
  formatReason,
  type ImportGraph,
  type JsonPlanOutput,
  type JsonPrunedTest,
  type JsonSelectedTest,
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
