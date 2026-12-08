/**
 * Bridge between the TS core shapes and the native NAPI boundary.
 *
 * Two things cannot cross the boundary and are pre-computed here:
 *   - rule matchers (RegExp / function): evaluated per changed file into
 *     `NativeRuleDecision`s, exactly as `selectImpactedTests` would apply them;
 *   - callback parameters (`estimateMs`, `projectOf`): evaluated per test
 *     into plain lookup maps.
 *
 * Everything else is a straight Map/Set → plain-object conversion.
 */

import type { GitDiffOptions } from '../core/diff.js';
import { defaultBucketOf } from '../core/graph.js';
import {
  type AssociationRule,
  DEFAULT_RULES,
  isTestFile,
  type PlanOptions,
  type SelectImpactedTestsInput,
} from '../core/selection.js';
import type { BudgetPlan, CoChangeTarget, ReverseEdge, Selection } from '../core/types.js';
import {
  getNativeBinding,
  type NativeBinding,
  type NativeCoChangeOptions,
  type NativeDiffFiles,
  type NativeReverseEdge,
  type NativeRuleDecision,
} from './binding.js';

function ruleMatches(rule: AssociationRule, path: string): boolean {
  return typeof rule.match === 'function' ? rule.match(path) : rule.match.test(path);
}

/**
 * Evaluate the declarative rules against the changed files on the JS side.
 * At most one decision per file — the first matching rule wins, matching
 * `rules.find(...)` in the TS selector.
 */
export function preMatchRuleDecisions(
  rules: readonly AssociationRule[],
  changedFiles: readonly string[],
  allTestFiles: readonly string[],
): NativeRuleDecision[] {
  const testSet = new Set(allTestFiles);
  const decisions: NativeRuleDecision[] = [];
  for (const file of changedFiles) {
    if (isTestFile(file)) continue;
    const rule = rules.find((r) => ruleMatches(r, file));
    if (!rule) continue;
    const decision: NativeRuleDecision = {
      changedFile: file,
      rule: rule.rule,
      action: rule.action,
      tests:
        rule.action === 'recall'
          ? [
              ...(rule.tests ?? []).filter((t) => testSet.has(t)),
              ...(rule.testMatch ? [...testSet].filter((t) => rule.testMatch?.test(t)) : []),
            ]
          : [],
    };
    if (rule.hint !== undefined) decision.hint = rule.hint;
    if (rule.score !== undefined) decision.score = rule.score;
    if (rule.mandatory !== undefined) decision.mandatory = rule.mandatory;
    decisions.push(decision);
  }
  return decisions;
}

function edgesToNative(edges: readonly ReverseEdge[]): NativeReverseEdge[] {
  return edges.map((edge) => {
    const out: NativeReverseEdge = {
      importer: edge.importer,
      names: edge.names,
      kind: edge.kind,
    };
    if (edge.reexports !== undefined) out.reexports = edge.reexports;
    if (edge.typeOnly !== undefined) out.typeOnly = edge.typeOnly;
    return out;
  });
}

/**
 * Native `selectImpactedTests`. Throws when the binding is unavailable —
 * callers must check `getNativeBinding()` first.
 */
export function selectImpactedTestsNative(input: SelectImpactedTestsInput): Selection {
  const binding = getNativeBinding();
  if (binding === null) throw new Error('native binding unavailable');
  const configRulesEnabled = input.channels?.configRules ?? true;
  const rules: readonly AssociationRule[] = configRulesEnabled
    ? [...(input.rules ?? []), ...DEFAULT_RULES]
    : [];
  return binding.planSelection({
    changedFiles: [...input.changedFiles],
    allTestFiles: [...input.allTestFiles],
    graph: {
      reverse: Object.fromEntries(
        [...input.graph.reverse].map(([file, edges]) => [file, edgesToNative(edges)]),
      ),
      files: [...input.graph.files],
    },
    touchedSymbols: Object.fromEntries(
      [...(input.touchedSymbols ?? new Map())].map(([file, symbols]) => [
        file,
        symbols === null ? null : [...symbols],
      ]),
    ),
    extraGraphCandidates: [...(input.extraGraphCandidates ?? [])],
    coChange: Object.fromEntries(input.coChange ?? new Map<string, CoChangeTarget[]>()),
    pinnedTests: [...(input.pinnedTests ?? [])],
    watchGlobs: Object.fromEntries(
      [...(input.watchGlobs ?? new Map<string, readonly string[]>())].map(([file, globs]) => [
        file,
        [...globs],
      ]),
    ),
    projects: [...(input.projects ?? [])],
    ruleDecisions: preMatchRuleDecisions(rules, input.changedFiles, input.allTestFiles),
    collectOptions: input.collectOptions ?? {},
    channels: input.channels ?? {},
    weights: input.weights ?? {},
    fusion: input.fusion ?? {},
    lockfileChanges: Object.fromEntries(
      [...(input.lockfileChanges ?? new Map<string, readonly string[]>())].map(([file, pkgs]) => [
        file,
        [...pkgs],
      ]),
    ),
    ...(input.ignoreTypeImports !== undefined
      ? { ignoreTypeImports: input.ignoreTypeImports }
      : {}),
  });
}

/** Native `planWithinBudget` (callbacks pre-evaluated into maps). */
export function planWithinBudgetNative(
  selection: Selection,
  estimateMs: (file: string) => number,
  budgetMs: number,
  options: PlanOptions = {},
): BudgetPlan {
  const binding = getNativeBinding();
  if (binding === null) throw new Error('native binding unavailable');
  const projectOf = options.projectOf ?? defaultBucketOf;
  const estimates: Record<string, number> = {};
  const projectBuckets: Record<string, string> = {};
  for (const test of selection.tests) {
    estimates[test.file] = estimateMs(test.file);
    projectBuckets[test.file] = projectOf(test.file) ?? '';
  }
  return binding.planWithinBudget({
    selection,
    estimates,
    budgetMs,
    ranking: options.ranking ?? {},
    pruning: options.pruning ?? {},
    projectBuckets,
    ...(options.wallCapMs !== undefined ? { wallCapMs: options.wallCapMs } : {}),
    ...(options.parallelism?.startupMs !== undefined
      ? { startupMs: options.parallelism.startupMs }
      : {}),
    ...(options.parallelism?.workers !== undefined ? { workers: options.parallelism.workers } : {}),
    ...(options.failureRates !== undefined ? { failureRates: options.failureRates } : {}),
    ...(options.failurePriorWeight !== undefined
      ? { failurePriorWeight: options.failurePriorWeight }
      : {}),
  });
}

/**
 * Native zero-subprocess git diff. Returns null when the binding is missing
 * or the diff cannot be computed (fail open, same contract as the TS
 * `getChangedFiles`). Pre-push stdin ranges stay on the TS path (the caller
 * falls back when this returns null for that reason).
 */
export function getChangedFilesNative(
  repoRoot: string,
  options: GitDiffOptions = {},
): NativeDiffFiles | null {
  if (options.prePushStdin !== undefined) return null;
  const binding = getNativeBinding();
  if (binding === null) return null;
  const nativeOptions: { staged?: boolean; base?: string; head?: string } = {};
  if (options.staged !== undefined) nativeOptions.staged = options.staged;
  if (options.base !== undefined) nativeOptions.base = options.base;
  if (options.head !== undefined) nativeOptions.head = options.head;
  return binding.getChangedFiles({ repoRoot, options: nativeOptions });
}

/**
 * Native capped git co-change edges (gix rev-walk). Returns null when the
 * binding is missing or git is unavailable — the caller falls back to the TS
 * `computeCoChange` (same semantics, git subprocess based).
 */
export function computeCoChangeNative(
  repoRoot: string,
  options: NativeCoChangeOptions = {},
): { headSha: string; edges: Map<string, CoChangeTarget[]> } | null {
  const binding = getNativeBinding();
  if (binding === null) return null;
  const output = binding.computeCoChange({ repoRoot, options });
  if (output === null) return null;
  return { headSha: output.headSha, edges: new Map(Object.entries(output.edges)) };
}

/** Exposed for tests/diagnostics. */
export function nativeBindingForTests(): NativeBinding | null {
  return getNativeBinding();
}
