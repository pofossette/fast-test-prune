//! Integration tests for the gix-based diff against real repositories.
//! Fixtures are built with the `git` CLI (available wherever these tests
//! run); the code under test itself spawns no subprocesses.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use fast_test_prune_core::diff::get_changed_files;

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(repo)
        .output()
        .expect("git must be available for the diff fixture");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn git_available() -> bool {
    Command::new("git")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

struct Fixture {
    repo: PathBuf,
    base_sha: String,
}

fn fixture() -> Fixture {
    let repo = std::env::temp_dir().join(format!(
        "fast-test-prune-core-diff-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["config", "user.name", "test"]);
    git(&repo, &["config", "commit.gpgsign", "false"]);
    fs::write(repo.join("a.ts"), "export const a = 1;\n").unwrap();
    fs::write(repo.join("b.ts"), "export const b = 2;\n").unwrap();
    fs::write(repo.join("c.ts"), "export const c = 3;\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "initial"]);
    let base_sha = git(&repo, &["rev-parse", "HEAD"]);
    Fixture { repo, base_sha }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.repo).ok();
    }
}

#[test]
fn worktree_diff_covers_staged_unstaged_and_untracked() {
    if !git_available() {
        return;
    }
    let f = fixture();
    // Staged + unstaged modification of the same file → reported once.
    fs::write(f.repo.join("a.ts"), "export const a = 10;\n").unwrap();
    git(&f.repo, &["add", "a.ts"]);
    fs::write(f.repo.join("a.ts"), "export const a = 11;\n").unwrap();
    // Staged-only modification.
    fs::write(f.repo.join("c.ts"), "export const c = 30;\n").unwrap();
    git(&f.repo, &["add", "c.ts"]);
    // Unstaged deletion.
    fs::remove_file(f.repo.join("b.ts")).unwrap();
    // Untracked new file.
    fs::write(f.repo.join("new.ts"), "export const n = 1;\n").unwrap();

    let diff = get_changed_files(f.repo.to_str().unwrap(), false, None, None)
        .expect("worktree diff must succeed");
    assert_eq!(diff.changed, vec!["a.ts", "c.ts", "new.ts"]);
    assert_eq!(diff.deleted, vec!["b.ts"]);
}

#[test]
fn staged_diff_excludes_untracked_and_unstaged() {
    if !git_available() {
        return;
    }
    let f = fixture();
    fs::write(f.repo.join("a.ts"), "export const a = 10;\n").unwrap();
    git(&f.repo, &["add", "a.ts"]);
    fs::write(f.repo.join("new.ts"), "export const n = 1;\n").unwrap();
    fs::remove_file(f.repo.join("b.ts")).unwrap();

    let diff = get_changed_files(f.repo.to_str().unwrap(), true, None, None)
        .expect("staged diff must succeed");
    assert_eq!(diff.changed, vec!["a.ts"]);
    assert!(diff.deleted.is_empty());
}

#[test]
fn range_diff_uses_merge_base_and_tracks_renames() {
    if !git_available() {
        return;
    }
    let f = fixture();
    fs::write(f.repo.join("a.ts"), "export const a = 10;\n").unwrap();
    git(&f.repo, &["mv", "c.ts", "c2.ts"]);
    fs::remove_file(f.repo.join("b.ts")).unwrap();
    git(&f.repo, &["add", "-A"]);
    git(&f.repo, &["commit", "-q", "-m", "second"]);

    let diff = get_changed_files(
        f.repo.to_str().unwrap(),
        false,
        Some(&f.base_sha),
        Some("HEAD"),
    )
    .expect("range diff must succeed");
    assert_eq!(diff.changed, vec!["a.ts", "c2.ts"]);
    assert_eq!(diff.deleted, vec!["b.ts", "c.ts"]);

    // An unresolvable base fails open (None), never panics.
    assert!(get_changed_files(f.repo.to_str().unwrap(), false, Some("deadbeef"), None).is_none());
}

#[test]
fn range_diff_skips_tree_entries_in_subdirectories() {
    if !git_available() {
        return;
    }
    let repo = std::env::temp_dir().join(format!(
        "fast-test-prune-core-diff-subdir-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::create_dir_all(repo.join("src")).unwrap();
    let g = |args: &[&str]| git(&repo, args);
    g(&["init", "-q"]);
    g(&["config", "user.email", "test@example.com"]);
    g(&["config", "user.name", "test"]);
    g(&["config", "commit.gpgsign", "false"]);
    fs::write(repo.join("src/a.ts"), "export const a = 1;\n").unwrap();
    fs::write(repo.join("src/b.ts"), "export const b = 2;\n").unwrap();
    fs::write(repo.join("src/c.ts"), "export const c = 3;\n").unwrap();
    g(&["add", "."]);
    g(&["commit", "-q", "-m", "initial"]);
    let base_sha = g(&["rev-parse", "HEAD"]);
    fs::write(repo.join("src/a.ts"), "export const a = 10;\n").unwrap();
    g(&["mv", "src/c.ts", "src/c2.ts"]);
    fs::remove_file(repo.join("src/b.ts")).unwrap();
    fs::write(repo.join("src/new.ts"), "export const n = 1;\n").unwrap();
    g(&["add", "-A"]);
    g(&["commit", "-q", "-m", "second"]);

    let diff = get_changed_files(repo.to_str().unwrap(), false, Some(&base_sha), Some("HEAD"))
        .expect("range diff must succeed");
    // gix's tree diff reports the changed `src` directory itself; only files
    // must surface, matching `git diff --name-only`.
    assert_eq!(diff.changed, vec!["src/a.ts", "src/c2.ts", "src/new.ts"]);
    assert_eq!(diff.deleted, vec!["src/b.ts", "src/c.ts"]);

    // Co-change edges must equally ignore tree entries.
    let co_change =
        fast_test_prune_core::diff::compute_co_change(repo.to_str().unwrap(), &Default::default())
            .expect("co-change must succeed");
    assert!(
        co_change.edges.keys().all(|source| source.contains('.')),
        "directory sources leaked into co-change edges: {:?}",
        co_change.edges.keys().collect::<Vec<_>>()
    );
    assert!(
        co_change
            .edges
            .values()
            .flatten()
            .all(|target| target.target.contains('.')),
        "directory targets leaked into co-change edges"
    );
    fs::remove_dir_all(&repo).ok();
}

#[test]
fn missing_repo_fails_open() {
    let dir = std::env::temp_dir().join(format!(
        "fast-test-prune-core-norepo-{}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    assert!(get_changed_files(dir.to_str().unwrap(), false, None, None).is_none());
    fs::remove_dir_all(&dir).ok();
}
