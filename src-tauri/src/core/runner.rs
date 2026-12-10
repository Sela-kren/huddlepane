//! Shelling out to external tools (git, tmux, agent `--version`).
//!
//! Everything that runs a short-lived external command goes through
//! [`CommandRunner`], so unit tests can substitute [`MockRunner`].
//! Long-lived interactive processes go through `PtyBackend` instead.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use super::error::AppResult;

/// Captured result of a finished command.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CommandOutput {
    /// Exit code, `-1` when killed by a signal.
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

impl CommandOutput {
    pub fn success(&self) -> bool {
        self.status == 0
    }
}

/// Runs short-lived commands and resolves executables on PATH.
pub trait CommandRunner: Send + Sync {
    /// Run `program args...` in `cwd` (or the current dir), wait, capture output.
    /// A missing program is an `io` error; a non-zero exit is NOT an error.
    fn run(&self, program: &str, args: &[&str], cwd: Option<&Path>) -> AppResult<CommandOutput>;

    /// Resolve `program` on PATH (honouring PATHEXT on Windows).
    fn which(&self, program: &str) -> Option<PathBuf>;
}

/// The real runner, backed by `std::process::Command`.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemRunner;

impl CommandRunner for SystemRunner {
    fn run(&self, program: &str, args: &[&str], cwd: Option<&Path>) -> AppResult<CommandOutput> {
        let mut cmd = Command::new(program);
        cmd.args(args);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd.output()?;
        Ok(CommandOutput {
            status: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    }

    fn which(&self, program: &str) -> Option<PathBuf> {
        let path = std::env::var_os("PATH")?;
        let exts: Vec<String> = if cfg!(windows) {
            std::env::var("PATHEXT")
                .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
                .split(';')
                .filter(|e| !e.is_empty())
                .map(|e| e.to_ascii_lowercase())
                .collect()
        } else {
            Vec::new()
        };
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join(program);
            if candidate.is_file() {
                return Some(candidate);
            }
            for ext in &exts {
                let with_ext = dir.join(format!("{program}{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
        None
    }
}

/// One recorded invocation of [`MockRunner::run`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedCall {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
}

/// Test double: returns queued outputs in order and records every call.
#[derive(Debug, Default)]
pub struct MockRunner {
    outputs: Mutex<VecDeque<CommandOutput>>,
    calls: Mutex<Vec<RecordedCall>>,
    on_path: Mutex<Vec<String>>,
}

impl MockRunner {
    pub fn new() -> Self {
        Self::default()
    }

    /// Queue the output for the next `run` call.
    pub fn push_output(&self, status: i32, stdout: &str, stderr: &str) {
        self.outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_back(CommandOutput {
                status,
                stdout: stdout.into(),
                stderr: stderr.into(),
            });
    }

    /// Pretend `program` is on PATH.
    pub fn add_on_path(&self, program: &str) {
        self.on_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(program.into());
    }

    pub fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl CommandRunner for MockRunner {
    fn run(&self, program: &str, args: &[&str], cwd: Option<&Path>) -> AppResult<CommandOutput> {
        self.calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(RecordedCall {
                program: program.into(),
                args: args.iter().map(|a| a.to_string()).collect(),
                cwd: cwd.map(Path::to_path_buf),
            });
        Ok(self
            .outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
            .unwrap_or_default())
    }

    fn which(&self, program: &str) -> Option<PathBuf> {
        self.on_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|p| p.as_str() == program)
            .map(|p| PathBuf::from("/mock/bin").join(p))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mock_records_and_replays() {
        let m = MockRunner::new();
        m.push_output(0, "tmux 3.4\n", "");
        let out = m.run("tmux", &["-V"], None).unwrap();
        assert!(out.success());
        assert_eq!(out.stdout, "tmux 3.4\n");
        assert_eq!(m.calls()[0].args, vec!["-V".to_string()]);
        assert!(m.which("tmux").is_none());
        m.add_on_path("tmux");
        assert!(m.which("tmux").is_some());
    }
}
