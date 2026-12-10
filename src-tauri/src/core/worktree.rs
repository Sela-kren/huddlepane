//! Git helpers: repo detection and per-session worktrees.
//!
//! All git access goes through [`CommandRunner`] so tests can mock it.

use std::path::Path;

use serde::{Deserialize, Serialize};

use super::error::{AppError, AppResult};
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

/// Inspect `path`: is it inside a git repo, which branch, which root.
///
/// Implementation hint: `git -C <path> rev-parse --show-toplevel` and
/// `git -C <path> rev-parse --abbrev-ref HEAD`. A non-repo is not an error:
/// return `GitInfo { is_repo: false, .. }`.
pub fn git_info(_runner: &dyn CommandRunner, _path: &Path) -> AppResult<GitInfo> {
    Err(AppError::not_implemented("Reading git info"))
}

/// Create a new worktree for a session under
/// `<repo_root>/../<repo-name>.worktrees/<session-name>` on a new branch
/// `agentdeck/<session-name>`. Fails with `not_a_git_repo` when `cwd` is not
/// in a repo.
pub fn create_worktree(
    _runner: &dyn CommandRunner,
    _cwd: &Path,
    _session_name: &str,
) -> AppResult<WorktreeInfo> {
    Err(AppError::not_implemented("Creating a git worktree"))
}

/// Remove a worktree created by [`create_worktree`] (`git worktree remove`).
pub fn remove_worktree(_runner: &dyn CommandRunner, _info: &WorktreeInfo) -> AppResult<()> {
    Err(AppError::not_implemented("Removing a git worktree"))
}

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
}
