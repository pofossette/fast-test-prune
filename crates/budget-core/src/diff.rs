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
