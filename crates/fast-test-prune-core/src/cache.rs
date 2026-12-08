//! Incremental parse cache backed by a compact bincode file
//! (`.fast-test-prune/graph.bin`).
//!
//! Unlike the TS `graph.json` cache, edges are stored at *specifier* level
//! (unresolved): module resolution (aliases, tsconfig paths) stays in the TS
//! adapter, so the native cache never has to duplicate resolver semantics.
//! Files whose mtime+size are unchanged reuse their cached parse; dirty files
//! are re-read and re-parsed in parallel (rayon + oxc).
//!
//! Note on serde: the persisted edge names are stored as a plain
//! `{ star, names }` pair instead of the `types::Names` enum — `Names`'s
//! custom `Deserialize` uses `deserialize_any`, which bincode 2 cannot decode
//! (not self-describing). Persisting the plain pair keeps the bincode cache
//! round-trippable; the JS-facing output converts back to `Names`
//! (`"*"` / list) for parity with the TS shapes.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::parser::parse_module;
use crate::selection::is_parseable;
use crate::types::{is_false, EdgeKind, Names};

const CACHE_VERSION: u32 = 3;

/// Bincode-safe edge name representation (see the module doc comment).
fn names_to_parts(names: &Names) -> (bool, Vec<String>) {
    match names {
        Names::Star => (true, Vec::new()),
        Names::List(list) => (false, list.clone()),
    }
}

fn parts_to_names(star: bool, names: Vec<String>) -> Names {
    if star {
        Names::Star
    } else {
        Names::List(names)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CachedEdge {
    pub specifier: String,
    /// True when the edge spans the whole module surface (`Names::Star`).
    pub star: bool,
    /// Concrete imported names (empty when `star`).
    pub names: Vec<String>,
    pub kind: EdgeKind,
    /// Imported name → re-exported name mapping. Never skipped during
    /// serialization: bincode is a sequential (non-self-describing) format,
    /// so a skipped field would decode as garbage (`UnexpectedEnd`).
    #[serde(default)]
    pub reexports: Option<BTreeMap<String, String>>,
    /// Type-only edge (`import type` / `export type … from`). Never skipped
    /// during serialization (bincode, see above).
    #[serde(default)]
    pub type_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CachedFile {
    /// Modification time in nanoseconds since the Unix epoch (0 = unknown).
    /// Nanosecond precision keeps rapid write→re-stat sequences (tests,
    /// editors) deterministic on every filesystem.
    pub mtime_ns: u64,
    pub size: u64,
    pub edges: Vec<CachedEdge>,
    pub exports: Vec<String>,
    /// Path-like string literals (weak `path-literal` edge candidates).
    #[serde(default)]
    pub path_literals: Vec<String>,
    /// Self-declared `// @prune-watch` globs extracted from the file header.
    #[serde(default)]
    pub watch_globs: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct GraphCacheFile {
    pub version: u32,
    pub files: BTreeMap<String, CachedFile>,
}

fn load_cache(path: &Path) -> GraphCacheFile {
    let Ok(bytes) = fs::read(path) else {
        return GraphCacheFile::default();
    };
    let decoded: Result<(GraphCacheFile, usize), _> =
        bincode::serde::decode_from_slice(&bytes, bincode::config::standard());
    match decoded {
        Ok((cache, _)) if cache.version == CACHE_VERSION => cache,
        // A corrupt or version-mismatched cache degrades to a full rebuild.
        _ => GraphCacheFile::default(),
    }
}

fn save_cache(path: &Path, cache: &GraphCacheFile) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = bincode::serde::encode_to_vec(cache, bincode::config::standard())
        .map_err(std::io::Error::other)?;
    fs::write(path, bytes)
}

fn mtime_ns(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| u64::try_from(duration.as_nanos()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// JS-facing edge output (`names` mirrors the TS `'*' | string[]` shape).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedEdgeOutput {
    pub specifier: String,
    pub names: Names,
    pub kind: EdgeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reexports: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "is_false")]
    pub type_only: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedFileOutput {
    pub path: String,
    pub edges: Vec<ParsedEdgeOutput>,
    pub exports: Vec<String>,
    pub path_literals: Vec<String>,
    /// Self-declared `// @prune-watch` globs extracted from the file header.
    pub watch_globs: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphParseOutput {
    /// Parse results for every parseable file (warm cache hits included).
    pub files: Vec<ParsedFileOutput>,
    pub total_files: usize,
    pub reparsed_files: usize,
    pub cache_hits: usize,
    /// False when the cache could not be persisted (still usable in-memory).
    pub cache_saved: bool,
}

/**
 * Update the bincode parse cache incrementally and return specifier-level
 * edges + exports for all parseable files. Deleted/unreadable files keep
 * their cached entry (virtual-node semantics: surviving importers of a
 * deleted module must still light up, and resolution happens on the JS side).
 */
pub fn update_graph_cache(
    repo_root: &str,
    parseable_files: &[String],
    cache_path: &str,
) -> GraphParseOutput {
    let root = Path::new(repo_root);
    let cache_file = Path::new(cache_path);
    let mut cache = load_cache(cache_file);
    // A fresh default cache carries version 0; stamp it with the current
    // version so the warm run's version check accepts it (otherwise every
    // run degrades to a full rebuild).
    cache.version = CACHE_VERSION;

    let files: Vec<&String> = parseable_files
        .iter()
        .filter(|file| is_parseable(file))
        .collect();
    let parse_set: std::collections::HashSet<&str> = files.iter().map(|f| f.as_str()).collect();
    // Entries for files that left the parse set are dropped — this cache is
    // parse-only, so nothing else (e.g. runtime edges) can be lost.
    cache
        .files
        .retain(|file, _| parse_set.contains(file.as_str()));

    // Parallel stat: reading every source file on a warm cache dominates
    // selection time on large repos.
    let stats: Vec<Option<(u64, u64)>> = files
        .par_iter()
        .map(|file| {
            fs::metadata(root.join(file))
                .ok()
                .map(|m| (mtime_ns(&m), m.len()))
        })
        .collect();

    let mut dirty: Vec<&String> = Vec::new();
    for (file, stat) in files.iter().zip(&stats) {
        match (stat, cache.files.get(file.as_str())) {
            (Some((mtime, size)), Some(entry))
                if entry.mtime_ns == *mtime && entry.size == *size => {}
            // Deleted/unreadable files keep their cached entry (virtual node).
            (None, Some(_)) => {}
            (Some(_), _) => dirty.push(file),
            (None, None) => {}
        }
    }

    // Parallel read + parse of the dirty files.
    let parsed: Vec<(
        &String,
        Option<(u64, u64, Vec<CachedEdge>, Vec<String>, Vec<String>, Vec<String>)>,
    )> = dirty
        .par_iter()
        .map(|file| {
            let result = (|| {
                let stat = fs::metadata(root.join(file)).ok()?;
                let content = fs::read_to_string(root.join(file)).ok()?;
                let module = parse_module(&content, file);
                let edges = module
                    .imports
                    .into_iter()
                    .map(|import| {
                        let (star, names) = names_to_parts(&import.names);
                        CachedEdge {
                            specifier: import.specifier,
                            star,
                            names,
                            kind: import.kind,
                            reexports: import
                                .reexports
                                .map(|r| r.into_iter().collect::<BTreeMap<_, _>>()),
                            type_only: import.type_only,
                        }
                    })
                    .collect();
                Some((
                    mtime_ns(&stat),
                    stat.len(),
                    edges,
                    module.exports,
                    module.path_literals,
                    module.watch_globs,
                ))
            })();
            (*file, result)
        })
        .collect();

    let mut reparsed_files = 0usize;
    for (file, result) in parsed {
        if let Some((mtime_ns, size, edges, exports, path_literals, watch_globs)) = result {
            cache.files.insert(
                file.clone(),
                CachedFile {
                    mtime_ns,
                    size,
                    edges,
                    exports,
                    path_literals,
                    watch_globs,
                },
            );
            reparsed_files += 1;
        }
    }

    let cache_saved = save_cache(cache_file, &cache).is_ok();
    let outputs: Vec<ParsedFileOutput> = files
        .iter()
        .filter_map(|file| {
            cache
                .files
                .get(file.as_str())
                .map(|entry| ParsedFileOutput {
                    path: (*file).clone(),
                    edges: entry
                        .edges
                        .iter()
                        .map(|edge| ParsedEdgeOutput {
                            specifier: edge.specifier.clone(),
                            names: parts_to_names(edge.star, edge.names.clone()),
                            kind: edge.kind,
                            reexports: edge.reexports.clone(),
                            type_only: edge.type_only,
                        })
                        .collect(),
                    exports: entry.exports.clone(),
                    path_literals: entry.path_literals.clone(),
                    watch_globs: entry.watch_globs.clone(),
                })
        })
        .collect();
    GraphParseOutput {
        cache_hits: outputs.len().saturating_sub(reparsed_files),
        total_files: outputs.len(),
        reparsed_files,
        files: outputs,
        cache_saved,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_repo() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "fast-test-prune-cache-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(repo: &Path, file: &str, content: &str) {
        let path = repo.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut handle = fs::File::create(path).unwrap();
        handle.write_all(content.as_bytes()).unwrap();
    }

    #[test]
    fn caches_parse_results_and_reparses_on_change() {
        let repo = temp_repo();
        write(
            &repo,
            "src/a.ts",
            "import { x } from './leaf';\nexport const a = x;",
        );
        write(&repo, "src/leaf.ts", "export const x = 1;");
        let cache_path = repo.join(".fast-test-prune/graph.bin");
        let files = vec!["src/a.ts".to_string(), "src/leaf.ts".to_string()];

        let first =
            update_graph_cache(repo.to_str().unwrap(), &files, cache_path.to_str().unwrap());
        assert_eq!(first.total_files, 2);
        assert_eq!(first.reparsed_files, 2);
        assert!(first.cache_saved);
        let a = first.files.iter().find(|f| f.path == "src/a.ts").unwrap();
        assert_eq!(a.edges.len(), 1);
        assert_eq!(a.edges[0].specifier, "./leaf");
        assert_eq!(a.exports, vec!["a".to_string()]);

        // Warm run: no re-parses (the bincode cache round-trips).
        let warm = update_graph_cache(repo.to_str().unwrap(), &files, cache_path.to_str().unwrap());
        assert_eq!(warm.reparsed_files, 0);
        assert_eq!(warm.cache_hits, 2);

        // Content change re-parses exactly that file.
        write(
            &repo,
            "src/a.ts",
            "import { x } from './leaf';\nimport { y } from './leaf2';\nexport const a = x;",
        );
        let changed =
            update_graph_cache(repo.to_str().unwrap(), &files, cache_path.to_str().unwrap());
        assert_eq!(changed.reparsed_files, 1);
        let a = changed.files.iter().find(|f| f.path == "src/a.ts").unwrap();
        assert_eq!(a.edges.len(), 2);

        fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn corrupt_cache_degrades_to_full_rebuild() {
        let repo = temp_repo();
        write(&repo, "a.ts", "export const a = 1;");
        let cache_path = repo.join("graph.bin");
        fs::write(&cache_path, b"\x00\x01not bincode").unwrap();
        let out = update_graph_cache(
            repo.to_str().unwrap(),
            &["a.ts".to_string()],
            cache_path.to_str().unwrap(),
        );
        assert_eq!(out.total_files, 1);
        assert_eq!(out.reparsed_files, 1);
        fs::remove_dir_all(&repo).ok();
    }
}
