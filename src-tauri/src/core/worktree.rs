//! Git helpers: repo detection and per-session worktrees.
//!
//! All git access goes through [`CommandRunner`] so tests can mock it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::error::{AppError, AppResult, ErrorCode};
use super::runner::CommandRunner;

/// A git worktree created for a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    /// Absolute path of the worktree checkout.
    pub path: String,
    /// Branch checked out in the worktree.
    pub branch: String,
    /// Root of the main repository the worktree belongs to.
    pub repo_root: String,
}

/// Result of `git_info`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub root: Option<String>,
}

/// Normalize a path printed by git (`C:/x/y` on Windows) for display.
fn native_path(p: &str) -> String {
    let p = p.trim();
    if cfg!(windows) {
        p.replace('/', "\\")
    } else {
        p.to_string()
    }
}

fn git(runner: &dyn CommandRunner, dir: &Path, args: &[&str]) -> AppResult<Option<String>> {
    let dir_s = dir.to_string_lossy();
    let mut all = vec!["-C", dir_s.as_ref()];
    all.extend_from_slice(args);
    match runner.run("git", &all, None) {
        Ok(out) if out.success() => Ok(Some(out.stdout.trim().to_string())),
        Ok(_) => Ok(None),
        Err(err) if err.code == ErrorCode::Io => Ok(None), // git not installed
        Err(err) => Err(err),
    }
}

/// Inspect `path`: is it inside a git repo, which branch, which root.
/// A non-repo (or a missing git) is not an error.
pub fn git_info(runner: &dyn CommandRunner, path: &Path) -> AppResult<GitInfo> {
    if !path.is_dir() {
        return Ok(GitInfo::default());
    }
    let Some(root) = git(runner, path, &["rev-parse", "--show-toplevel"])? else {
        return Ok(GitInfo::default());
    };
    let branch =
        git(runner, path, &["rev-parse", "--abbrev-ref", "HEAD"])?.filter(|b| !b.is_empty());
    Ok(GitInfo {
        is_repo: true,
        branch,
        root: Some(native_path(&root)),
    })
}

/// Current branch of `path`, `None` outside a repo (cheap: one git call).
pub fn current_branch(runner: &dyn CommandRunner, path: &Path) -> Option<String> {
    if !path.is_dir() {
        return None;
    }
    git(runner, path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .flatten()
        .filter(|b| !b.is_empty())
}

/// Create a worktree for a session at `<repo parent>/<repo>-<slug>` on a new
/// branch `agentdeck/<slug>`, starting from the current HEAD of `cwd`.
///
/// If the folder or the branch already exists, `-2`, `-3`, ... is appended
/// to both (existing work is never reused or overwritten). Fails with
/// `not_a_git_repo` when `cwd` is not in a repo.
pub fn create_worktree(
    runner: &dyn CommandRunner,
    cwd: &Path,
    slug: &str,
) -> AppResult<WorktreeInfo> {
    let info = git_info(runner, cwd)?;
    let Some(root) = info.root.filter(|_| info.is_repo) else {
        return Err(AppError::new(
            ErrorCode::NotAGitRepo,
            format!(
                "{} is not inside a git repository, so a worktree cannot be created. Turn off \"worktree\" or pick a folder in a repository.",
                cwd.display()
            ),
        ));
    };
    let root_path = PathBuf::from(&root);
    let repo_name = root_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "repo".into());
    let parent = root_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| root_path.clone());
    let branch_exists = |branch: &str| -> AppResult<bool> {
        let r = format!("refs/heads/{branch}");
        Ok(git(
            runner,
            &root_path,
            &["rev-parse", "--verify", "--quiet", &r],
        )?
        .is_some())
    };
    let mut suffix = String::new();
    for n in 1..100 {
        if n > 1 {
            suffix = format!("-{n}");
        }
        let path = parent.join(format!("{repo_name}-{slug}{suffix}"));
        let branch = format!("agentdeck/{slug}{suffix}");
        if path.exists() || branch_exists(&branch)? {
            continue;
        }
        let path_s = path.to_string_lossy().into_owned();
        let root_s = root_path.to_string_lossy();
        let out = runner.run(
            "git",
            &[
                "-C",
                root_s.as_ref(),
                "worktree",
                "add",
                "-b",
                &branch,
                &path_s,
            ],
            None,
        )?;
        if !out.success() {
            return Err(AppError::io(format!(
                "git could not create the worktree: {}",
                out.stderr.trim()
            )));
        }
        return Ok(WorktreeInfo {
            path: path_s,
            branch,
            repo_root: root,
        });
    }
    Err(AppError::io(
        "Could not find a free folder name for the worktree. Remove old worktrees and try again.",
    ))
}

// Worktrees are never removed by HuddlePane: `session_remove` keeps the
// checkout (it may contain uncommitted work) and logs its path.

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_info_json_shape() {
        let v = serde_json::to_value(GitInfo::default()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "isRepo": false, "branch": null, "root": null })
        );
    }

    #[test]
    fn worktree_json_shape() {
        let w = WorktreeInfo {
            path: "p".into(),
            branch: "b".into(),
            repo_root: "r".into(),
        };
        let v = serde_json::to_value(&w).unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "path": "p", "branch": "b", "repoRoot": "r" })
        );
    }

    use crate::core::runner::MockRunner;

    #[test]
    fn git_info_outside_repo_and_missing_dir() {
        let tmp = crate::core::testutil::TempDir::new();
        let m = MockRunner::new();
        m.push_output(128, "", "fatal: not a git repository");
        assert_eq!(git_info(&m, tmp.path()).unwrap(), GitInfo::default());
        assert_eq!(
            git_info(&m, &tmp.path().join("nope")).unwrap(),
            GitInfo::default()
        );
        assert_eq!(m.calls().len(), 1, "no git call for a missing dir");
    }

    #[test]
    fn git_info_in_repo() {
        let tmp = crate::core::testutil::TempDir::new();
        let m = MockRunner::new();
        m.push_output(0, "/home/u/repo\n", "");
        m.push_output(0, "main\n", "");
        let info = git_info(&m, tmp.path()).unwrap();
        assert!(info.is_repo);
        assert_eq!(info.branch.as_deref(), Some("main"));
        assert_eq!(info.root.unwrap(), native_path("/home/u/repo"));
        let calls = m.calls();
        assert_eq!(calls[0].args[2..], ["rev-parse", "--show-toplevel"]);
        assert_eq!(calls[1].args[2..], ["rev-parse", "--abbrev-ref", "HEAD"]);
    }

    #[test]
    fn worktree_not_a_repo() {
        let tmp = crate::core::testutil::TempDir::new();
        let m = MockRunner::new();
        m.push_output(128, "", "fatal: not a git repository");
        let err = create_worktree(&m, tmp.path(), "x").unwrap_err();
        assert_eq!(err.code, ErrorCode::NotAGitRepo);
    }

    #[test]
    fn worktree_add_with_clash() {
        let tmp = crate::core::testutil::TempDir::new();
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        // The first candidate folder exists already.
        std::fs::create_dir_all(tmp.path().join("repo-fix")).unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let m = MockRunner::new();
        m.push_output(0, &root_s, ""); // show-toplevel
        m.push_output(0, "main", ""); // abbrev-ref
        m.push_output(0, "abc123", ""); // branch agentdeck/fix-2 exists
        m.push_output(1, "", ""); // agentdeck/fix-3 does not
        m.push_output(0, "", ""); // worktree add
        let wt = create_worktree(&m, &root, "fix").unwrap();
        assert_eq!(wt.branch, "agentdeck/fix-3");
        let expected = tmp.path().join("repo-fix-3");
        assert_eq!(
            PathBuf::from(&wt.path),
            PathBuf::from(native_path(&expected.to_string_lossy()))
        );
        let calls = m.calls();
        let add = calls.last().unwrap();
        assert_eq!(add.args[2..6], ["worktree", "add", "-b", "agentdeck/fix-3"]);
    }
}
