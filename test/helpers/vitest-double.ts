/**
 * Typed test doubles for the Vitest API surface the adapter reads.
 *
 * The real `Vitest` / `TestSpecification` / `TestModule` classes cannot be
 * constructed outside a Vitest run, so tests build structural doubles. Each
 * double interface is a *supertype* of the real class (proven at compile time
 * by the `AssertSupertype` statements below), which makes the single-step
 * narrowing assertion inside each factory sound — no `as never`, no
 * `as unknown as` anywhere.
 */

import type { TestModule, TestSpecification, Vitest } from 'vitest/node';

type AssertSupertype<T extends U, U> = T;

// ── Vitest context ────────────────────────────────────────────────────

export interface VitestDoubleProject {
  name: string;
  config?: { root?: string };
  vite?: { config?: { root?: string; resolve?: { alias?: unknown } } };
}

export interface VitestDouble {
  config: { root: string };
  projects: readonly VitestDoubleProject[];
  cache: {
    getFileTestResults(...args: never[]): unknown;
    getFileStats(...args: never[]): unknown;
  };
}

type _VitestFitsDouble = AssertSupertype<Vitest, VitestDouble>;

export interface VitestDoubleInit {
  root: string;
  projects?: VitestDoubleProject[];
}

export function createVitestDouble(init: VitestDoubleInit): Vitest {
  const double: VitestDouble = {
    config: { root: init.root },
    projects: init.projects ?? [],
    cache: {
      getFileTestResults: () => undefined,
      getFileStats: () => ({ size: 0 }),
    },
  };
  return double as Vitest;
}

// ── Test specifications ───────────────────────────────────────────────

export interface TestSpecDouble {
  readonly moduleId: string;
  readonly project: { readonly name: string };
}

type _TestSpecFitsDouble = AssertSupertype<TestSpecification, TestSpecDouble>;

export function createSpecDouble(moduleId: string, projectName = '(root)'): TestSpecification {
  const double: TestSpecDouble = { moduleId, project: { name: projectName } };
  return double as TestSpecification;
}

// ── Test modules ──────────────────────────────────────────────────────

export interface ImportDurationDouble {
  selfTime?: number;
  totalTime?: number;
}

export interface ModuleDiagnosticDouble {
  duration: number;
  importDurations?: Record<string, ImportDurationDouble>;
}

export interface TestModuleDouble {
  readonly moduleId: string;
  diagnostic(): ModuleDiagnosticDouble;
  ok(): boolean;
}

type _TestModuleFitsDouble = AssertSupertype<TestModule, TestModuleDouble>;

export interface TestModuleDoubleInit {
  moduleId: string;
  durationMs: number;
  ok?: boolean;
  importDurations?: Record<string, ImportDurationDouble>;
}

export function createTestModuleDouble(init: TestModuleDoubleInit): TestModule {
  const double: TestModuleDouble = {
    moduleId: init.moduleId,
    diagnostic: () =>
      init.importDurations === undefined
        ? { duration: init.durationMs }
        : { duration: init.durationMs, importDurations: init.importDurations },
    ok: () => init.ok ?? true,
  };
  return double as TestModule;
}
