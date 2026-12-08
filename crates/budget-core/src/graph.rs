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
}

pub const DEFAULT_MAX_HOPS: u32 = 3;
pub const DEFAULT_FAN_OUT_THRESHOLD: usize = 25;
pub const DEFAULT_FAN_OUT_NEIGHBOR_CAP: usize = 50;

pub fn is_test_file(path: &str) -> bool {
    const TEST_SUFFIXES: [&str; 10] = [
        ".test.ts", ".test.tsx", ".test.js", ".test.jsx", ".test.mjs", ".spec.ts", ".spec.tsx",
        ".spec.js", ".spec.jsx", ".spec.mjs",
    ];
    TEST_SUFFIXES.iter().any(|suffix| path.ends_with(suffix))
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
        // import/dynamic/mock/runtime: the module is consumed internally, so any
        // of the consumer's exports may change behavior — cannot stay symbol-precise.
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

/**
 * BFS over reverse import edges from the changed files, carrying the
 * affected export-symbol set along the path: a touched `{Foo}` in a leaf
 * module stays `{Foo}` through `export * from` barrels, so high-fan-out
 * barrels filter their hundreds of importers by who actually imports `Foo`
 * instead of truncating alphabetically. When symbols are unknown ('*'),
 * fan-out is bounded by cap_neighbors; hop count bounds the total depth.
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
        });
    }
    let mut min_hops: HashMap<String, u32> = changed_files
        .iter()
        .map(|f| (f.clone(), 0u32))
        .collect();
    // File → hops at which it was expanded with '*' symbols. A later narrow-set
    // visit adds nothing once the unfiltered one ran at no-more hops, and an
    // unfiltered visit must still run even if a narrow one happened first.
    let mut expanded_star_at: HashMap<String, u32> = HashMap::new();

    while let Some(QueueEntry {
        file,
        hops,
        symbols,
        filtered,
        origin,
    }) = queue.pop_front()
    {
        match &symbols {
            ActiveSymbols::Star => {
                if let Some(star_at) = expanded_star_at.get(&file) {
                    if *star_at <= hops {
                        continue;
                    }
                }
            }
            ActiveSymbols::Set(_) => {
                // Stale narrow entry: a shorter path, or an unfiltered expansion, won.
                if min_hops.get(&file).copied().unwrap_or(0) < hops {
                    continue;
                }
                if let Some(star_at) = expanded_star_at.get(&file) {
                    if *star_at <= hops {
                        continue;
                    }
                }
            }
        }
        if hops >= options.max_hops {
            continue;
        }
        if matches!(symbols, ActiveSymbols::Star) {
            expanded_star_at.insert(file.clone(), hops);
        }

        let empty: Vec<ReverseEdge> = Vec::new();
        let raw_neighbors: &[ReverseEdge] = graph.reverse.get(&file).unwrap_or(&empty);
        let mut filtered_here = false;
        let hit_neighbors: Vec<&ReverseEdge> = match &symbols {
            ActiveSymbols::Star => raw_neighbors.iter().collect(),
            ActiveSymbols::Set(_) => {
                filtered_here = true;
                raw_neighbors
                    .iter()
                    .filter(|edge| edge_hit(&symbols, edge))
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
            if let Some(known) = min_hops.get(&edge.importer) {
                if *known <= next_hops {
                    continue;
                }
            }
            min_hops.insert(edge.importer.clone(), next_hops);
            let child_filtered = filtered || filtered_here;
            hits.insert(
                edge.importer.clone(),
                DependentHit {
                    file: edge.importer.clone(),
                    hops: next_hops,
                    symbol_filtered: child_filtered,
                    origin: origin.clone(),
                },
            );
            queue.push_back(QueueEntry {
                file: edge.importer.clone(),
                hops: next_hops,
                symbols: propagate_symbols(&symbols, edge),
                filtered: child_filtered,
                origin: origin.clone(),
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
        }
    }

    fn graph(edges: Vec<(&str, Vec<ReverseEdge>)>) -> GraphInput {
        GraphInput {
            reverse: edges
                .into_iter()
                .map(|(k, v)| (k.to_string(), v))
                .collect(),
            files: Vec::new(),
        }
    }

    #[test]
    fn propagates_touched_symbols_through_export_all_barrels() {
        let graph = graph(vec![(
            "src/leaf.ts",
            vec![edge(
                "src/barrel.ts",
                Names::Star,
                EdgeKind::ReexportAll,
            )],
        )]);
        let mut graph = graph;
        graph.reverse.insert(
            "src/barrel.ts".to_string(),
            vec![
                edge("test/foo.test.ts", Names::List(vec!["Foo".into()]), EdgeKind::Import),
                edge("test/bar.test.ts", Names::List(vec!["Bar".into()]), EdgeKind::Import),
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
                vec![edge("src/b.ts", Names::List(vec!["a".into()]), EdgeKind::Import)],
            ),
            (
                "src/b.ts",
                vec![edge("src/c.ts", Names::List(vec!["b".into()]), EdgeKind::Import)],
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
