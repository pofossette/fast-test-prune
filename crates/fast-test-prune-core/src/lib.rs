//! Native core for `fast-test-prune`, exposed to Node via NAPI-RS.
//!
//! The TS core (`src/core/`) stays the reference implementation and runtime
//! fallback; these exports accelerate the hot paths:
//!   - `planSelection` / `planWithinBudget`: multi-channel recall, fusion,
//!     risk-density ranking and budget pruning
//!   - `getChangedFiles`: zero-subprocess git diffs via gitoxide
//!   - `computeCoChange`: capped, time-decayed git co-change recall edges
//!   - `updateGraphCache` / `parseModule`: parallel oxc AST parsing with a
//!     compact bincode cache (`.fast-test-prune/graph.bin`)
//!
//! All functions exchange plain JSON values (napi `serde-json` feature):
//! inputs mirror the TS core shapes with camelCase fields.

pub mod cache;
pub mod diff;
pub mod graph;
pub mod parser;
pub mod plan;
pub mod selection;
pub mod types;

#[cfg(feature = "napi")]
mod napi_exports {
    use napi::{Env, JsUnknown};
    use napi_derive::napi;

    use crate::{cache, diff, parser, plan, selection, types};

    /// Multi-channel impacted-test selection. `ruleDecisions` are pre-matched on
    /// the JS side (function/RegExp matchers cannot cross the boundary).
    #[napi]
    pub fn plan_selection(env: Env, input: JsUnknown) -> napi::Result<JsUnknown> {
        let input: types::PlanSelectionInput = env.from_js_value(input)?;
        env.to_js_value(&selection::select_impacted_tests(&input))
    }

    /// Risk-density ranking + budget pruning over a selection.
    #[napi]
    pub fn plan_within_budget(env: Env, input: JsUnknown) -> napi::Result<JsUnknown> {
        let input: types::PlanWithinBudgetInput = env.from_js_value(input)?;
        env.to_js_value(&plan::plan_within_budget(&input))
    }

    /// Zero-subprocess git diff. Returns null when the diff cannot be computed
    /// (fail open: the caller runs the full suite).
    #[napi]
    pub fn get_changed_files(env: Env, input: JsUnknown) -> napi::Result<JsUnknown> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args {
            repo_root: String,
            #[serde(default)]
            options: types::DiffOptionsInput,
        }
        let args: Args = env.from_js_value(input)?;
        let options = args.options;
        let result = diff::get_changed_files(
            &args.repo_root,
            options.staged.unwrap_or(false),
            options.base.as_deref(),
            options.head.as_deref(),
        );
        env.to_js_value(&result)
    }

    /// Capped, time-decayed git co-change edges keyed by HEAD sha.
    /// Returns null when git history is unavailable.
    #[napi]
    pub fn compute_co_change(env: Env, input: JsUnknown) -> napi::Result<JsUnknown> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args {
            repo_root: String,
            #[serde(default)]
            options: diff::CoChangeOptions,
        }
        let args: Args = env.from_js_value(input)?;
        env.to_js_value(&diff::compute_co_change(&args.repo_root, &args.options))
    }

    /// Parse one module with oxc (used by the JS parity tests).
    #[napi]
    pub fn parse_module(env: Env, input: JsUnknown) -> napi::Result<JsUnknown> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args {
            content: String,
            filename: Option<String>,
        }
        let args: Args = env.from_js_value(input)?;
        let parsed = parser::parse_module(
            &args.content,
            args.filename.as_deref().unwrap_or("module.ts"),
        );
        env.to_js_value(&parsed)
    }

    /// Incrementally update the bincode parse cache and return specifier-level
    /// edges + exports for all parseable files (rayon-parallel stat + parse).
    #[napi]
    pub fn update_graph_cache(env: Env, input: JsUnknown) -> napi::Result<JsUnknown> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args {
            repo_root: String,
            parseable_files: Vec<String>,
            cache_path: String,
        }
        let args: Args = env.from_js_value(input)?;
        let output =
            cache::update_graph_cache(&args.repo_root, &args.parseable_files, &args.cache_path);
        env.to_js_value(&output)
    }
}

#[cfg(feature = "napi")]
pub use napi_exports::*;
