//! Zero-subprocess git diffs via `gix` (gitoxide).
//!
//! Supports the modes the TS core drives through `git` CLI spawns
//! (`src/core/diff.ts`):
//!   - worktree diff (HEAD tree vs index + worktree + untracked files)
//!   - `--staged` index diff (HEAD tree vs index)
//!   - `<base>...<head>` range diffs (merge-base semantics)
//!
//! Returns None when the diff cannot be computed — the caller must run the
//! full suite (fail open, never silently narrow).

use std::collections::BTreeSet;

use gix::bstr::BStr;

use crate::types::DiffFilesOutput;

#[derive(Default)]
struct DiffSets {
    changed: BTreeSet<String>,
    deleted: BTreeSet<String>,
}

impl DiffSets {
    fn add_changed(&mut self, location: &BStr) {
        self.changed.insert(location.to_string());
    }

    fn add_deleted(&mut self, location: &BStr) {
        self.deleted.insert(location.to_string());
    }

    /// Tree-to-tree change (range diffs): renames arrive as Rewrite.
    fn record_tree_change(&mut self, change: &gix::object::tree::diff::Change<'_, '_, '_>) {
        use gix::object::tree::diff::Change;
        // gix's tree diff also reports the changed *directories* (tree-mode
        // entries) alongside the blobs inside them; `git diff --name-only`
        // only lists files, so skip tree entries for CLI parity.
        let entry_mode = match change {
            Change::Addition { entry_mode, .. }
            | Change::Deletion { entry_mode, .. }
            | Change::Modification { entry_mode, .. }
            | Change::Rewrite { entry_mode, .. } => entry_mode,
        };
        if entry_mode.is_tree() {
            return;
        }
        match change {
            Change::Addition { location, .. } | Change::Modification { location, .. } => {
                self.add_changed(location);
            }
            Change::Deletion { location, .. } => {
                self.add_deleted(location);
            }
            // Rename: importers of the old path are equally suspect.
            Change::Rewrite {
                location,
                source_location,
                ..
            } => {
                self.add_changed(location);
                if source_location != location {
                    self.add_deleted(source_location);
                }
            }
        }
    }

    /// HEAD-tree-to-index change (staged view inside a status run).
    fn record_index_change(&mut self, change: &gix::diff::index::ChangeRef<'_, '_>) {
        use gix::diff::index::ChangeRef;
        match change {
            ChangeRef::Addition { location, .. } | ChangeRef::Modification { location, .. } => {
                self.add_changed(location);
            }
            ChangeRef::Deletion { location, .. } => {
                self.add_deleted(location);
            }
            ChangeRef::Rewrite {
                location,
                source_location,
                ..
            } => {
                self.add_changed(location);
                if source_location != location {
                    self.add_deleted(source_location);
                }
            }
        }
    }

    fn finish(self) -> DiffFilesOutput {
        DiffFilesOutput {
            changed: self.changed.into_iter().collect(),
            deleted: self.deleted.into_iter().collect(),
        }
    }
}

/// `<base>...<head>` diff with git's merge-base semantics.
fn range_diff(repo: &gix::Repository, base: &str, head: &str) -> Option<DiffFilesOutput> {
    let base_id = repo.rev_parse_single(base).ok()?;
    let head_id = repo.rev_parse_single(head).ok()?;
    let merge_base = repo.merge_base(base_id, head_id).ok()??;
    let old_tree = repo.find_commit(merge_base).ok()?.tree().ok()?;
    let new_tree = repo.find_commit(head_id).ok()?.tree().ok()?;

    let mut sets = DiffSets::default();
    old_tree
        .changes()
        .ok()?
        .for_each_to_obtain_tree(&new_tree, |change| {
            sets.record_tree_change(&change);
            Ok(std::ops::ControlFlow::Continue(()))
        })
        .ok()?;
    Some(sets.finish())
}

/// Worktree diff (staged + unstaged + untracked) or staged-only diff,
/// equivalent to `git diff HEAD` / `git diff --cached` + untracked files.
fn status_diff(repo: &gix::Repository, staged_only: bool) -> Option<DiffFilesOutput> {
    use gix::status::index_worktree::Item as WorktreeItem;
    use gix::status::plumbing::index_as_worktree::{Change as WorktreeChange, EntryStatus};

    let mut platform = repo.status(gix::progress::Discard).ok()?;
    if !staged_only {
        // List every untracked file (like `git ls-files --others
        // --exclude-standard`), not collapsed directories.
        platform = platform.untracked_files(gix::status::UntrackedFiles::Files);
    }
    let mut sets = DiffSets::default();
    let items = platform.into_iter(None).ok()?;
    for item in items {
        let Ok(item) = item else {
            continue;
        };
        match item {
            // HEAD tree vs index — always relevant (staged changes).
            gix::status::Item::TreeIndex(change) => sets.record_index_change(&change),
            gix::status::Item::IndexWorktree(inner) => {
                if staged_only {
                    continue;
                }
                match inner {
                    WorktreeItem::Modification {
                        rela_path, status, ..
                    } => match &status {
                        EntryStatus::Change(WorktreeChange::Removed) => {
                            sets.deleted.insert(rela_path.to_string());
                        }
                        EntryStatus::Change(_) | EntryStatus::IntentToAdd => {
                            sets.changed.insert(rela_path.to_string());
                        }
                        // NeedsUpdate / Conflict carry no path-level change.
                        _ => {}
                    },
                    WorktreeItem::DirectoryContents { entry, .. } => {
                        // `git diff HEAD` misses untracked files; add them
                        // (brand-new changes the selector must see).
                        if matches!(entry.status, gix::dir::entry::Status::Untracked) {
                            sets.changed.insert(entry.rela_path.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    Some(sets.finish())
}

/**
 * Compute the changed/deleted file lists for the requested diff mode.
 * Returns None when the diff cannot be computed (fail open).
 */
pub fn get_changed_files(
    repo_root: &str,
    staged: bool,
    base: Option<&str>,
    head: Option<&str>,
) -> Option<DiffFilesOutput> {
    let repo = gix::open(repo_root).ok()?;
    match base {
        Some(base) => range_diff(&repo, base, head.unwrap_or("HEAD")),
        None => status_diff(&repo, staged),
    }
}

// ── Capped git co-change ──────────────────────────────────────────────

use crate::types::CoChangeTarget;
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CoChangeOptions {
    /// Only commits newer than this many days are considered. Default 180.
    pub window_days: Option<f64>,
    /// Maximum number of commits walked. Default 2000.
    pub max_commits: Option<usize>,
    /// Commits touching more files than this are skipped (mega-commits).
    /// Default 25.
    pub mega_commit_limit: Option<usize>,
    /// Time-decay factor per day. Default 0.05.
    pub lambda: Option<f64>,
    /// Max targets kept per source file. Default 4.
    pub top_k: Option<usize>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChangeOutput {
    pub head_sha: String,
    pub edges: HashMap<String, Vec<CoChangeTarget>>,
}

/**
 * Capped git co-change edges: skip mega-commits (> limit changed files),
 * compute the asymmetric smoothed time-decayed confidence
 * `Σ exp(-λ·Δd)/|commit_files| ÷ (Σ_s exp(-λ·Δd) + 1.5)`, and keep at most
 * `top_k` targets per source file. Merge commits are skipped (like
 * `git log --no-merges --name-only`). Returns None when git is unavailable.
 */
pub fn compute_co_change(repo_root: &str, options: &CoChangeOptions) -> Option<CoChangeOutput> {
    let repo = gix::open(repo_root).ok()?;
    let head = repo.head_id().ok()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs() as i64;
    let window_days = options.window_days.unwrap_or(180.0);
    let cutoff = now - (window_days * 86_400.0) as i64;
    let max_commits = options.max_commits.unwrap_or(2_000);
    let mega_commit_limit = options.mega_commit_limit.unwrap_or(25);
    let lambda = options.lambda.unwrap_or(0.05);
    let top_k = options.top_k.unwrap_or(4);

    let mut numerator: HashMap<String, HashMap<String, f64>> = HashMap::new();
    let mut denominator: HashMap<String, f64> = HashMap::new();

    for info in repo.rev_walk([head]).all().ok()?.take(max_commits) {
        let Ok(info) = info else { continue };
        let Ok(commit) = repo.find_commit(info.id) else {
            continue;
        };
        // Skip merge commits (parity with `git log --no-merges`).
        let mut parents = commit.parent_ids();
        let first_parent = parents.next();
        if parents.next().is_some() {
            continue;
        }
        let Ok(time) = commit.time() else { continue };
        if time.seconds < cutoff {
            continue;
        }
        let delta_days = (now - time.seconds) as f64 / 86_400.0;
        let weight = (-lambda * delta_days).exp();

        let Ok(tree) = commit.tree() else { continue };
        let mut touched: BTreeSet<String> = BTreeSet::new();
        let parent_tree = match first_parent {
            Some(parent) => repo.find_commit(parent).and_then(|c| c.tree()).ok(),
            None => Some(repo.empty_tree()),
        };
        let Some(parent_tree) = parent_tree else {
            continue;
        };
        let recorded = parent_tree.changes().and_then(|mut changes| {
            changes.for_each_to_obtain_tree(&tree, |change| {
                let mut sets = DiffSets::default();
                sets.record_tree_change(&change);
                touched.extend(sets.changed);
                touched.extend(sets.deleted);
                Ok(std::ops::ControlFlow::Continue(()))
            })
        });
        if recorded.is_err() {
            continue;
        }
        if touched.is_empty() || touched.len() > mega_commit_limit {
            continue;
        }
        let per_file = weight / touched.len() as f64;
        let files: Vec<String> = touched.into_iter().collect();
        for source in &files {
            *denominator.entry(source.clone()).or_insert(0.0) += weight;
            for target in &files {
                if target == source {
                    continue;
                }
                *numerator
                    .entry(source.clone())
                    .or_default()
                    .entry(target.clone())
                    .or_insert(0.0) += per_file;
            }
        }
    }

    let mut edges: HashMap<String, Vec<CoChangeTarget>> = HashMap::new();
    for (source, targets) in numerator {
        let denominator = denominator.get(&source).copied().unwrap_or(0.0);
        let mut ranked: Vec<CoChangeTarget> = targets
            .into_iter()
            .map(|(target, sum)| CoChangeTarget {
                target,
                confidence: sum / (denominator + 1.5),
            })
            .collect();
        ranked.sort_by(|a, b| {
            b.confidence
                .partial_cmp(&a.confidence)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.target.cmp(&b.target))
        });
        ranked.truncate(top_k);
        if !ranked.is_empty() {
            edges.insert(source, ranked);
        }
    }

    Some(CoChangeOutput {
        head_sha: head.to_string(),
        edges,
    })
}
