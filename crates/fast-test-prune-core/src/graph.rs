//! Reverse dependency traversal with barrel symbol propagation and fan-out
//! denoise. Port of `src/core/graph.ts` (`collectDependents`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;

use indexmap::IndexMap;

use crate::types::{EdgeKind, GraphInput, Names, ReverseEdge};

/// '*' = the module's whole export surface is (possibly) affected.
#[derive(Clone, Debug)]
pub enum ActiveSymbols {
    Star,
    Set(Rc<HashSet<String>>),
}

#[derive(Clone, Debug)]
pub struct DependentHit {
    pub file: String,
    /// Shortest number of import edges from a changed file.
    pub hops: u32,
    /// True when a symbol filter or cap decided at least one edge on the path.
    pub symbol_filtered: bool,
    /// The changed file this dependent was reached from.
    pub origin: String,
    /// True when the path traversed a `path-literal` weak edge (terminal).
    pub via_literal: bool,
}

#[derive(Clone, Debug)]
pub struct CollectOptions {
    /// Maximum import edges traversed from a changed file.
    pub max_hops: u32,
    /// Neighbor count above which the per-node cap kicks in.
    pub fan_out_threshold: usize,
    /// Cap on non-test neighbors expanded from one node (tests never capped).
    pub fan_out_neighbor_cap: usize,
    /// changed file → its touched exported symbols (None = unknown).
    pub touched_symbols: HashMap<String, Option<HashSet<String>>>,
    /// Exclude type-only edges (`import type` / `export type … from`) from
    /// the traversal. Default false.
    pub ignore_type_imports: bool,
}

pub const DEFAULT_MAX_HOPS: u32 = 3;
pub const DEFAULT_FAN_OUT_THRESHOLD: usize = 25;
pub const DEFAULT_FAN_OUT_NEIGHBOR_CAP: usize = 50;

pub fn is_test_file(path: &str) -> bool {
    const EXTS: [&str; 8] = ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let Some((stem_with_flavors, ext)) = file_name.rsplit_once('.') else {
        return false;
    };
    if !EXTS.contains(&ext) {
        return false;
    }
    const MARKERS: [&str; 6] = [".test", "-test", ".spec", "-spec", ".e2e", "-e2e"];
    // Match `foo.test.ts`, `foo-test.js`, or `foo-test.internal.js`.
    let base = stem_with_flavors
        .split('.')
        .next()
        .unwrap_or(stem_with_flavors);
    if MARKERS.iter().any(|m| base.ends_with(m)) {
        return true;
    }
    stem_with_flavors
        .split('.')
        .skip(1)
        .any(|seg| matches!(seg, "test" | "spec" | "e2e"))
}

/// Default project bucket: the first two *directory* segments (e.g. `packages/foo`).
pub fn default_bucket_of(path: &str) -> String {
    let parts: Vec<&str> = path.split('/').collect();
    let dirs = &parts[..parts.len().saturating_sub(1)];
    if dirs.len() >= 2 {
        format!("{}/{}", dirs[0], dirs[1])
    } else {
        dirs.first().copied().unwrap_or(path).to_string()
    }
}

/**
 * Cap high-fan-out expansion without starving whole areas: direct test-file
 * importers always survive (they are terminal nodes and the actual recall
 * targets); non-test neighbors are sampled round-robin across project
 * buckets so an alphabetically early area cannot eat the whole quota.
 */
fn cap_neighbors(
    neighbors: &[&ReverseEdge],
    cap: usize,
    is_test: &dyn Fn(&str) -> bool,
    bucket_of: &dyn Fn(&str) -> String,
) -> Vec<ReverseEdge> {
    let tests: Vec<&ReverseEdge> = neighbors
        .iter()
        .filter(|n| is_test(&n.importer))
        .copied()
        .collect();
    let rest: Vec<&ReverseEdge> = neighbors
        .iter()
        .filter(|n| !is_test(&n.importer))
        .copied()
        .collect();
    if rest.len() <= cap {
        return neighbors.iter().copied().cloned().collect();
    }

    let mut sorted_rest = rest;
    sorted_rest.sort_by(|a, b| a.importer.cmp(&b.importer));
    let mut buckets: HashMap<String, VecDeque<ReverseEdge>> = HashMap::new();
    for edge in sorted_rest {
        buckets
            .entry(bucket_of(&edge.importer))
            .or_default()
            .push_back(edge.clone());
    }
    let mut keys: Vec<String> = buckets.keys().cloned().collect();
    keys.sort();
    let mut sampled: Vec<ReverseEdge> = Vec::new();
    while sampled.len() < cap {
        let mut progressed = false;
        for key in &keys {
            if let Some(next) = buckets.get_mut(key).and_then(VecDeque::pop_front) {
                sampled.push(next);
                progressed = true;
                if sampled.len() >= cap {
                    break;
                }
            }
        }
        if !progressed {
            break;
        }
    }
    let mut out: Vec<ReverseEdge> = tests.into_iter().cloned().collect();
    out.extend(sampled);
    out
}

/// Which of the node's affected exports survive into this edge's importer,
/// expressed in the importer's own export space.
fn propagate_symbols(symbols: &ActiveSymbols, edge: &ReverseEdge) -> ActiveSymbols {
    let set = match symbols {
        ActiveSymbols::Star => return ActiveSymbols::Star,
        ActiveSymbols::Set(set) => set,
    };
    match edge.kind {
        EdgeKind::ReexportAll => ActiveSymbols::Set(Rc::clone(set)),
        EdgeKind::Reexport if !matches!(edge.names, Names::Star) => {
            let mut mapped = HashSet::new();
            if let Names::List(names) = &edge.names {
                for name in names {
                    if set.contains(name) {
                        let renamed = edge
                            .reexports
                            .as_ref()
                            .and_then(|r| r.get(name))
                            .cloned()
                            .unwrap_or_else(|| name.clone());
                        mapped.insert(renamed);
                    }
                }
            }
            ActiveSymbols::Set(Rc::new(mapped))
        }
        // import/dynamic/mock/path-literal: the module is consumed internally,
        // so any of the consumer's exports may change behavior — cannot stay
        // symbol-precise. (runtime edges are never traversed; see below.)
        _ => ActiveSymbols::Star,
    }
}

fn edge_hit(symbols: &ActiveSymbols, edge: &ReverseEdge) -> bool {
    match symbols {
        ActiveSymbols::Star => true,
        ActiveSymbols::Set(set) => match &edge.names {
            Names::Star => true,
            Names::List(names) => names.iter().any(|name| set.contains(name)),
        },
    }
}

/// Per-node lattice state: the shortest hop count and the union of symbols
/// already expanded from this node.
#[derive(Clone, Debug)]
struct VisitState {
    min_hops: u32,
    symbols: ExpandedSymbols,
}

#[derive(Clone, Debug)]
enum ExpandedSymbols {
    Star,
    Set(HashSet<String>),
}

/**
 * Would an arrival carrying `symbols` at `hops` add anything to the visited
 * state? Returns (shorter, delta): `shorter` when hops improve the recorded
 * minimum, `delta` = the symbols not yet expanded (None when fully covered).
 * An arrival is redundant iff !shorter && delta is None.
 */
fn arrival_delta(
    visited: &HashMap<String, VisitState>,
    file: &str,
    hops: u32,
    symbols: &ActiveSymbols,
) -> (bool, Option<ActiveSymbols>) {
    let Some(state) = visited.get(file) else {
        return (true, Some(symbols.clone()));
    };
    let shorter = hops < state.min_hops;
    let delta = match symbols {
        ActiveSymbols::Star => match state.symbols {
            ExpandedSymbols::Star => None,
            ExpandedSymbols::Set(_) => Some(ActiveSymbols::Star),
        },
        ActiveSymbols::Set(set) => match &state.symbols {
            ExpandedSymbols::Star => None,
            ExpandedSymbols::Set(expanded) => {
                let diff: HashSet<String> = set
                    .iter()
                    .filter(|name| !expanded.contains(*name))
                    .cloned()
                    .collect();
                if diff.is_empty() {
                    None
                } else {
                    Some(ActiveSymbols::Set(Rc::new(diff)))
                }
            }
        },
    };
    (shorter, delta)
}

/// Merge an arrival into the visited lattice state.
fn record_visit(
    visited: &mut HashMap<String, VisitState>,
    file: &str,
    hops: u32,
    symbols: &ActiveSymbols,
) {
    match visited.get_mut(file) {
        Some(state) => {
            state.min_hops = state.min_hops.min(hops);
            match (&mut state.symbols, symbols) {
                (ExpandedSymbols::Star, _) => {}
                (state @ ExpandedSymbols::Set(_), ActiveSymbols::Star) => {
                    *state = ExpandedSymbols::Star;
                }
                (ExpandedSymbols::Set(expanded), ActiveSymbols::Set(set)) => {
                    expanded.extend(set.iter().cloned());
                }
            }
        }
        None => {
            visited.insert(
                file.to_string(),
                VisitState {
                    min_hops: hops,
                    symbols: match symbols {
                        ActiveSymbols::Star => ExpandedSymbols::Star,
                        ActiveSymbols::Set(set) => ExpandedSymbols::Set(set.as_ref().clone()),
                    },
                },
            );
        }
    }
}

/**
 * BFS over reverse import edges from the changed files, carrying the
 * affected export-symbol set along the path: a touched `{Foo}` in a leaf
 * module stays `{Foo}` through `export * from` barrels, so high-fan-out
 * barrels filter their hundreds of importers by who actually imports `Foo`
 * instead of truncating alphabetically.
 *
 * The visited state is a per-node lattice `(minHops, expandedSymbols)`:
 * arrivals are expanded only when they carry strictly shorter hops or unseen
 * symbols (e.g. `{Foo}` then `{Bar}` from two changed leaves hitting the same
 * barrel), and only the delta symbols propagate downstream. `runtime` edges
 * are never traversed (they live in the isolated runtime-only recall
 * channel); `path-literal` edges are traversable once (at most one literal
 * hop per path) and mark their arrival terminal.
 */
pub fn collect_dependents(
    graph: &GraphInput,
    changed_files: &[String],
    options: &CollectOptions,
    is_test: &dyn Fn(&str) -> bool,
    bucket_of: &dyn Fn(&str) -> String,
) -> IndexMap<String, DependentHit> {
    struct QueueEntry {
        file: String,
        hops: u32,
        symbols: ActiveSymbols,
        filtered: bool,
        origin: String,
        via_literal: bool,
    }

    let mut hits: IndexMap<String, DependentHit> = IndexMap::new();
    let mut queue: VecDeque<QueueEntry> = VecDeque::new();
    let mut unique_changed: Vec<&String> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for file in changed_files {
        if seen.insert(file.as_str()) {
            unique_changed.push(file);
        }
    }
    for file in &unique_changed {
        let touched = options.touched_symbols.get(file.as_str());
        let symbols = match touched {
            Some(Some(set)) if !set.is_empty() => ActiveSymbols::Set(Rc::new(set.clone())),
            _ => ActiveSymbols::Star,
        };
        queue.push_back(QueueEntry {
            file: (*file).clone(),
            hops: 0,
            symbols,
            filtered: false,
            origin: (*file).clone(),
            via_literal: false,
        });
    }
    let changed_set: HashSet<&str> = unique_changed.iter().map(|f| f.as_str()).collect();
    let mut visited: HashMap<String, VisitState> = HashMap::new();

    while let Some(QueueEntry {
        file,
        hops,
        symbols,
        filtered,
        origin,
        via_literal,
    }) = queue.pop_front()
    {
        let (shorter, delta) = arrival_delta(&visited, &file, hops, &symbols);
        if !shorter && delta.is_none() {
            continue;
        }
        record_visit(&mut visited, &file, hops, &symbols);
        if hops >= options.max_hops {
            continue;
        }
        // A shorter arrival re-expands its full symbol set (children may need
        // the hop improvement); otherwise only the unseen delta propagates.
        let propagate = if shorter {
            symbols.clone()
        } else {
            delta.unwrap_or_else(|| symbols.clone())
        };

        let empty: Vec<ReverseEdge> = Vec::new();
        let raw_neighbors: &[ReverseEdge] = graph.reverse.get(&file).unwrap_or(&empty);
        // `runtime` edges belong to the isolated runtime-only channel; they
        // must never participate in dependency traversal (their '*' names
        // would destroy barrel denoising). `path-literal` edges may only be
        // traversed once per path (no literal→literal chaining). Type-only
        // edges are excluded when `ignoreTypeImports` is enabled.
        let candidates: Vec<&ReverseEdge> = raw_neighbors
            .iter()
            .filter(|edge| edge.kind != EdgeKind::Runtime)
            .filter(|edge| !options.ignore_type_imports || !edge.type_only)
            .filter(|edge| !via_literal || edge.kind != EdgeKind::PathLiteral)
            .collect();
        let mut filtered_here = false;
        let hit_neighbors: Vec<&ReverseEdge> = match &propagate {
            ActiveSymbols::Star => candidates,
            ActiveSymbols::Set(_) => {
                filtered_here = true;
                candidates
                    .into_iter()
                    .filter(|edge| edge_hit(&propagate, edge))
                    .collect()
            }
        };
        let neighbors: Vec<ReverseEdge> = if hit_neighbors.len() > options.fan_out_threshold {
            let before = hit_neighbors.len();
            let capped = cap_neighbors(
                &hit_neighbors,
                options.fan_out_neighbor_cap,
                is_test,
                bucket_of,
            );
            filtered_here = filtered_here || capped.len() < before;
            capped
        } else {
            hit_neighbors.into_iter().cloned().collect()
        };

        for edge in &neighbors {
            let next_hops = hops + 1;
            let next_symbols = propagate_symbols(&propagate, edge);
            let next_via_literal = via_literal || edge.kind == EdgeKind::PathLiteral;
            let (child_shorter, child_delta) =
                arrival_delta(&visited, &edge.importer, next_hops, &next_symbols);
            if !child_shorter && child_delta.is_none() {
                continue;
            }
            let child_filtered = filtered || filtered_here;
            let keep_hit = match hits.get(&edge.importer) {
                Some(existing) => next_hops < existing.hops,
                None => true,
            };
            // Changed files are traversal roots, not dependents.
            if keep_hit && !changed_set.contains(edge.importer.as_str()) {
                hits.insert(
                    edge.importer.clone(),
                    DependentHit {
                        file: edge.importer.clone(),
                        hops: next_hops,
                        symbol_filtered: child_filtered,
                        origin: origin.clone(),
                        via_literal: next_via_literal,
                    },
                );
            }
            queue.push_back(QueueEntry {
                file: edge.importer.clone(),
                hops: next_hops,
                symbols: next_symbols,
                filtered: child_filtered,
                origin: origin.clone(),
                via_literal: next_via_literal,
            });
        }
    }
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edge(importer: &str, names: Names, kind: EdgeKind) -> ReverseEdge {
        ReverseEdge {
            importer: importer.to_string(),
            names,
            kind,
            reexports: None,
            type_only: false,
        }
    }

    fn options(touched: &[(&str, Option<&[&str]>)]) -> CollectOptions {
        CollectOptions {
            max_hops: 3,
            fan_out_threshold: 25,
            fan_out_neighbor_cap: 50,
            touched_symbols: touched
                .iter()
                .map(|(file, symbols)| {
                    (
                        (*file).to_string(),
                        symbols.map(|s| s.iter().map(|x| x.to_string()).collect()),
                    )
                })
                .collect(),
            ignore_type_imports: false,
        }
    }

    fn graph(edges: Vec<(&str, Vec<ReverseEdge>)>) -> GraphInput {
        GraphInput {
            reverse: edges.into_iter().map(|(k, v)| (k.to_string(), v)).collect(),
            files: Vec::new(),
        }
    }

    #[test]
    fn ignore_type_imports_excludes_type_only_edges() {
        let graph = graph(vec![(
            "src/leaf.ts",
            vec![
                ReverseEdge {
                    importer: "test/types.test.ts".to_string(),
                    names: Names::Star,
                    kind: EdgeKind::Import,
                    reexports: None,
                    type_only: true,
                },
                edge(
                    "test/value.test.ts",
                    Names::List(vec!["leaf".into()]),
                    EdgeKind::Import,
                ),
            ],
        )]);
        let hits = collect_dependents(
            &graph,
            &["src/leaf.ts".to_string()],
            &CollectOptions {
                ignore_type_imports: true,
                ..options(&[])
            },
            &is_test_file,
            &default_bucket_of,
        );
        assert!(!hits.contains_key("test/types.test.ts"));
        assert!(hits.contains_key("test/value.test.ts"));

        // Default (false): the type-only edge is traversed as usual.
        let hits = collect_dependents(
            &graph,
            &["src/leaf.ts".to_string()],
            &options(&[]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("test/types.test.ts"));
    }

    #[test]
    fn propagates_touched_symbols_through_export_all_barrels() {
        let graph = graph(vec![(
            "src/leaf.ts",
            vec![edge("src/barrel.ts", Names::Star, EdgeKind::ReexportAll)],
        )]);
        let mut graph = graph;
        graph.reverse.insert(
            "src/barrel.ts".to_string(),
            vec![
                edge(
                    "test/foo.test.ts",
                    Names::List(vec!["Foo".into()]),
                    EdgeKind::Import,
                ),
                edge(
                    "test/bar.test.ts",
                    Names::List(vec!["Bar".into()]),
                    EdgeKind::Import,
                ),
            ],
        );
        let hits = collect_dependents(
            &graph,
            &["src/leaf.ts".to_string()],
            &options(&[("src/leaf.ts", Some(&["Foo"]))]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("test/foo.test.ts"));
        assert!(!hits.contains_key("test/bar.test.ts"));
        assert_eq!(hits.get("src/barrel.ts").map(|h| h.hops), Some(1));
    }

    #[test]
    fn narrow_then_star_arrivals_both_expand_the_same_barrel() {
        // Two changed leaves re-exported through the same barrel: the narrow
        // `{Foo}` arrival must not keep the later `*` arrival from expanding.
        let graph = graph(vec![
            (
                "src/leaf-a.ts",
                vec![edge("src/barrel.ts", Names::Star, EdgeKind::ReexportAll)],
            ),
            (
                "src/leaf-b.ts",
                vec![edge("src/barrel.ts", Names::Star, EdgeKind::ReexportAll)],
            ),
            (
                "src/barrel.ts",
                vec![
                    edge(
                        "test/foo.test.ts",
                        Names::List(vec!["Foo".into()]),
                        EdgeKind::Import,
                    ),
                    edge(
                        "test/bar.test.ts",
                        Names::List(vec!["Bar".into()]),
                        EdgeKind::Import,
                    ),
                ],
            ),
        ]);
        let hits = collect_dependents(
            &graph,
            &["src/leaf-a.ts".to_string(), "src/leaf-b.ts".to_string()],
            &options(&[
                ("src/leaf-a.ts", Some(&["Foo"])),
                // leaf-b has no attribution → '*' symbols.
                ("src/leaf-b.ts", None),
            ]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("test/foo.test.ts"));
        assert!(hits.contains_key("test/bar.test.ts"));
    }

    #[test]
    fn narrow_pairs_from_two_leaves_both_expand_the_same_barrel() {
        // `{Foo}` and `{Bar}` arrivals merge in the lattice: each unseen
        // symbol set expands, so both symbol-filtered tests are recalled.
        let graph = graph(vec![
            (
                "src/leaf-a.ts",
                vec![edge("src/barrel.ts", Names::Star, EdgeKind::ReexportAll)],
            ),
            (
                "src/leaf-b.ts",
                vec![edge("src/barrel.ts", Names::Star, EdgeKind::ReexportAll)],
            ),
            (
                "src/barrel.ts",
                vec![
                    edge(
                        "test/foo.test.ts",
                        Names::List(vec!["Foo".into()]),
                        EdgeKind::Import,
                    ),
                    edge(
                        "test/bar.test.ts",
                        Names::List(vec!["Bar".into()]),
                        EdgeKind::Import,
                    ),
                ],
            ),
        ]);
        let hits = collect_dependents(
            &graph,
            &["src/leaf-a.ts".to_string(), "src/leaf-b.ts".to_string()],
            &options(&[
                ("src/leaf-a.ts", Some(&["Foo"])),
                ("src/leaf-b.ts", Some(&["Bar"])),
            ]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("test/foo.test.ts"));
        assert!(hits.contains_key("test/bar.test.ts"));
    }

    #[test]
    fn runtime_edges_are_never_traversed() {
        let graph = graph(vec![
            (
                "src/leaf.ts",
                vec![
                    edge("src/barrel.ts", Names::Star, EdgeKind::ReexportAll),
                    // A runtime-observed edge written back by the reporter:
                    // it must not make unrelated tests dependents.
                    edge("test/unrelated.test.ts", Names::Star, EdgeKind::Runtime),
                ],
            ),
            (
                "src/barrel.ts",
                vec![
                    edge(
                        "test/foo.test.ts",
                        Names::List(vec!["Foo".into()]),
                        EdgeKind::Import,
                    ),
                    edge(
                        "test/bar.test.ts",
                        Names::List(vec!["Bar".into()]),
                        EdgeKind::Import,
                    ),
                ],
            ),
        ]);
        let hits = collect_dependents(
            &graph,
            &["src/leaf.ts".to_string()],
            &options(&[("src/leaf.ts", Some(&["Foo"]))]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("test/foo.test.ts"));
        assert!(!hits.contains_key("test/bar.test.ts"));
        assert!(!hits.contains_key("test/unrelated.test.ts"));
    }

    #[test]
    fn path_literal_edges_are_single_hop_and_terminal() {
        // Changed util → (literal edge) test directly: 1 hop, terminal.
        // Also changed leaf → (static) util → (literal edge) test: 1 literal
        // hop plus at most 1 static import hop, never literal→literal.
        let graph = graph(vec![
            (
                "src/leaf.ts",
                vec![edge(
                    "src/util.ts",
                    Names::List(vec!["leaf".into()]),
                    EdgeKind::Import,
                )],
            ),
            (
                "src/util.ts",
                vec![edge(
                    "test/fixture.test.ts",
                    Names::Star,
                    EdgeKind::PathLiteral,
                )],
            ),
            (
                "test/fixture.test.ts",
                vec![edge(
                    "test/chained.test.ts",
                    Names::Star,
                    EdgeKind::PathLiteral,
                )],
            ),
        ]);
        let hits = collect_dependents(
            &graph,
            &["src/leaf.ts".to_string()],
            &options(&[("src/leaf.ts", Some(&["leaf"]))]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("test/fixture.test.ts"));
        assert!(hits.get("test/fixture.test.ts").map(|h| h.via_literal) == Some(true));
        // No literal→literal chaining past the terminal literal arrival.
        assert!(!hits.contains_key("test/chained.test.ts"));
    }

    #[test]
    fn maps_reexport_renames() {
        let mut reexports = HashMap::new();
        reexports.insert("a".to_string(), "renamed".to_string());
        let graph = graph(vec![
            (
                "src/leaf.ts",
                vec![ReverseEdge {
                    importer: "src/named.ts".to_string(),
                    names: Names::List(vec!["a".into()]),
                    kind: EdgeKind::Reexport,
                    reexports: Some(reexports),
                    type_only: false,
                }],
            ),
            (
                "src/named.ts",
                vec![edge(
                    "test/user.test.ts",
                    Names::List(vec!["renamed".into()]),
                    EdgeKind::Import,
                )],
            ),
        ]);
        let hits = collect_dependents(
            &graph,
            &["src/leaf.ts".to_string()],
            &options(&[("src/leaf.ts", Some(&["a"]))]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("test/user.test.ts"));
    }

    #[test]
    fn drops_symbol_filter_at_plain_import_consumers() {
        let graph = graph(vec![
            (
                "src/leaf.ts",
                vec![edge(
                    "src/consumer.ts",
                    Names::List(vec!["Foo".into()]),
                    EdgeKind::Import,
                )],
            ),
            (
                "src/consumer.ts",
                vec![edge(
                    "test/consumer.test.ts",
                    Names::List(vec!["c".into()]),
                    EdgeKind::Import,
                )],
            ),
        ]);
        let hits = collect_dependents(
            &graph,
            &["src/leaf.ts".to_string()],
            &options(&[("src/leaf.ts", Some(&["Foo"]))]),
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("src/consumer.ts"));
        assert!(hits.contains_key("test/consumer.test.ts"));
        assert_eq!(
            hits.get("test/consumer.test.ts").map(|h| h.symbol_filtered),
            Some(true)
        );
    }

    #[test]
    fn honours_the_hop_limit() {
        let graph = graph(vec![
            (
                "src/a.ts",
                vec![edge(
                    "src/b.ts",
                    Names::List(vec!["a".into()]),
                    EdgeKind::Import,
                )],
            ),
            (
                "src/b.ts",
                vec![edge(
                    "src/c.ts",
                    Names::List(vec!["b".into()]),
                    EdgeKind::Import,
                )],
            ),
            (
                "src/c.ts",
                vec![edge(
                    "test/c.test.ts",
                    Names::List(vec!["c".into()]),
                    EdgeKind::Import,
                )],
            ),
        ]);
        let mut opts = options(&[]);
        opts.max_hops = 2;
        let hits = collect_dependents(
            &graph,
            &["src/a.ts".to_string()],
            &opts,
            &is_test_file,
            &default_bucket_of,
        );
        assert!(hits.contains_key("src/b.ts"));
        assert!(hits.contains_key("src/c.ts"));
        assert!(!hits.contains_key("test/c.test.ts"));
    }

    #[test]
    fn caps_high_fan_out_round_robin_across_buckets_tests_exempt() {
        let mut neighbors = vec![edge(
            "pkg-z/hot.test.ts",
            Names::List(vec!["hot".into()]),
            EdgeKind::Import,
        )];
        for i in 0..8 {
            neighbors.push(edge(
                &format!("pkg-a/file-{i}.ts"),
                Names::List(vec!["hot".into()]),
                EdgeKind::Import,
            ));
            neighbors.push(edge(
                &format!("pkg-b/file-{i}.ts"),
                Names::List(vec!["hot".into()]),
                EdgeKind::Import,
            ));
        }
        let graph = graph(vec![("src/hot.ts", neighbors)]);
        let mut opts = options(&[]);
        opts.max_hops = 1;
        opts.fan_out_threshold = 3;
        opts.fan_out_neighbor_cap = 4;
        let hits = collect_dependents(
            &graph,
            &["src/hot.ts".to_string()],
            &opts,
            &is_test_file,
            &default_bucket_of,
        );
        let pkg_a = hits.keys().filter(|f| f.starts_with("pkg-a/")).count();
        let pkg_b = hits.keys().filter(|f| f.starts_with("pkg-b/")).count();
        assert_eq!(pkg_a, 2);
        assert_eq!(pkg_b, 2);
        assert!(hits.contains_key("pkg-z/hot.test.ts"));
    }
}
