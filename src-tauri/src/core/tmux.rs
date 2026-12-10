//! tmux control (macOS/Linux persistence backend).
//!
//! Each AgentDeck session is one tmux session named `agentdeck-<...>`.
//! The GUI attaches by spawning `tmux new-session -A -s <name> ...` inside a
//! PTY (see [`Tmux::new_session_args`]); `-A` makes the same command create
//! the session the first time and attach to it afterwards. Management
//! commands (list, kill, rename) run through [`CommandRunner`].

use std::path::PathBuf;

use super::error::{AppError, AppResult};
use super::runner::CommandRunner;

/// One row of `tmux list-sessions`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TmuxSession {
    pub name: String,
    /// Unix time the session was created.
    pub created: Option<i64>,
    /// Whether any client is attached.
    pub attached: bool,
}

/// Everything needed to start (or attach to) a tmux-hosted session.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NewSessionSpec {
    /// tmux session name, `agentdeck-<...>`.
    pub name: String,
    pub cwd: PathBuf,
    /// Extra env vars, passed with `-e KEY=VALUE` (tmux >= 3.0).
    pub env: Vec<(String, String)>,
    /// Program + args to run. Empty = tmux's default shell.
    pub command: Vec<String>,
}

/// tmux operations needed by `TmuxBackend`.
pub trait Tmux: Send + Sync {
    /// `tmux -V`, e.g. `Some("3.4")`. `Ok(None)` when tmux is not installed.
    fn version(&self) -> AppResult<Option<String>>;

    /// All tmux sessions (caller filters on the `agentdeck-` prefix).
    /// An absent tmux server is an empty list, not an error.
    fn list_sessions(&self) -> AppResult<Vec<TmuxSession>>;

    /// `tmux has-session -t =<name>`.
    fn has_session(&self, name: &str) -> AppResult<bool>;

    /// Argument vector (without the leading `tmux`) that creates the session
    /// if missing and attaches to it. Pure: does not run anything.
    fn new_session_args(&self, spec: &NewSessionSpec) -> Vec<String>;

    /// `tmux kill-session -t =<name>`.
    fn kill_session(&self, name: &str) -> AppResult<()>;

    /// `tmux rename-session -t =<old> <new>`.
    fn rename_session(&self, old: &str, new: &str) -> AppResult<()>;
}

/// tmux driven through its CLI.
pub struct CliTmux<R: CommandRunner> {
    runner: R,
}

impl<R: CommandRunner> CliTmux<R> {
    pub fn new(runner: R) -> Self {
        Self { runner }
    }

    pub fn runner(&self) -> &R {
        &self.runner
    }
}

impl<R: CommandRunner> Tmux for CliTmux<R> {
    fn version(&self) -> AppResult<Option<String>> {
        Err(AppError::not_implemented("Detecting the tmux version"))
    }

    fn list_sessions(&self) -> AppResult<Vec<TmuxSession>> {
        Err(AppError::not_implemented("Listing tmux sessions"))
    }

    fn has_session(&self, _name: &str) -> AppResult<bool> {
        Err(AppError::not_implemented("Checking a tmux session"))
    }

    fn new_session_args(&self, spec: &NewSessionSpec) -> Vec<String> {
        let mut args: Vec<String> = vec![
            "new-session".into(),
            "-A".into(),
            "-s".into(),
            spec.name.clone(),
            "-c".into(),
            spec.cwd.to_string_lossy().into_owned(),
        ];
        for (k, v) in &spec.env {
            args.push("-e".into());
            args.push(format!("{k}={v}"));
        }
        if !spec.command.is_empty() {
            args.push("--".into());
            args.extend(spec.command.iter().cloned());
        }
        args
    }

    fn kill_session(&self, _name: &str) -> AppResult<()> {
        Err(AppError::not_implemented("Stopping a tmux session"))
    }

    fn rename_session(&self, _old: &str, _new: &str) -> AppResult<()> {
        Err(AppError::not_implemented("Renaming a tmux session"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::runner::MockRunner;

    #[test]
    fn new_session_args_shape() {
        let tmux = CliTmux::new(MockRunner::new());
        let spec = NewSessionSpec {
            name: "agentdeck-x".into(),
            cwd: PathBuf::from("/repo"),
            env: vec![("CLAUDE_CONFIG_DIR".into(), "/p".into())],
            command: vec!["claude".into()],
        };
        let args = tmux.new_session_args(&spec);
        let cwd = PathBuf::from("/repo").to_string_lossy().into_owned();
        assert_eq!(
            args,
            vec![
                "new-session",
                "-A",
                "-s",
                "agentdeck-x",
                "-c",
                cwd.as_str(),
                "-e",
                "CLAUDE_CONFIG_DIR=/p",
                "--",
                "claude"
            ]
        );
    }
}
