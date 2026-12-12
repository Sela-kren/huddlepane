//! Shelling out to external tools (git, tmux, agent `--version`).
//!
//! Everything that runs a short-lived external command goes through
//! [`CommandRunner`], so unit tests can substitute [`MockRunner`].
//! Long-lived interactive processes go through `PtyBackend` instead.

use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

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

    /// Like `run` with a time limit and without the variables in
    /// `env_remove`, for commands that may hang. `None` = it took too long
    /// and was stopped.
    fn run_limited(
        &self,
        program: &str,
        args: &[&str],
        env_remove: &[&str],
        limit: Duration,
    ) -> AppResult<Option<CommandOutput>> {
        let _ = (env_remove, limit);
        self.run(program, args, None).map(Some)
    }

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

    fn run_limited(
        &self,
        program: &str,
        args: &[&str],
        env_remove: &[&str],
        limit: Duration,
    ) -> AppResult<Option<CommandOutput>> {
        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for name in env_remove {
            cmd.env_remove(name);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let deadline = Instant::now() + limit;
        let mut child = cmd.spawn()?;
        // Read from threads, and never wait for them past the limit:
        // something the command started may keep the pipes open.
        let stdout = read_in_background(child.stdout.take());
        let stderr = read_in_background(child.stderr.take());
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let wait = || {
            deadline
                .saturating_duration_since(Instant::now())
                .max(Duration::from_millis(500))
        };
        Ok(Some(CommandOutput {
            status: status.code().unwrap_or(-1),
            stdout: stdout.recv_timeout(wait()).unwrap_or_default(),
            stderr: stderr.recv_timeout(wait()).unwrap_or_default(),
        }))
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
            // On Windows a file without extension cannot be started: npm puts
            // a Unix script there, next to the `.cmd` that can.
            if candidate.is_file() && (exts.is_empty() || candidate.extension().is_some()) {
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

/// Most output kept from a [`CommandRunner::run_limited`] command.
const MAX_OUTPUT: u64 = 1024 * 1024;

fn read_in_background(
    pipe: Option<impl Read + Send + 'static>,
) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let Some(mut pipe) = pipe else { return };
        let mut buf = Vec::new();
        let _ = pipe.by_ref().take(MAX_OUTPUT).read_to_end(&mut buf);
        let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
        // Keep the pipe moving, so the command does not block on it.
        let _ = std::io::copy(&mut pipe, &mut std::io::sink());
    });
    rx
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

    #[test]
    fn limited_run_captures_and_gives_up() {
        let (prog, flag, quick, slow) = if cfg!(windows) {
            ("cmd", "/c", "echo hi", "ping -n 30 127.0.0.1")
        } else {
            ("sh", "-c", "echo hi", "sleep 30")
        };
        let out = SystemRunner
            .run_limited(prog, &[flag, quick], &["NOPE"], Duration::from_secs(20))
            .unwrap()
            .unwrap();
        assert!(out.success());
        assert_eq!(out.stdout.trim(), "hi");
        let start = Instant::now();
        let out = SystemRunner
            .run_limited(prog, &[flag, slow], &[], Duration::from_millis(300))
            .unwrap();
        assert_eq!(out, None);
        assert!(start.elapsed() < Duration::from_secs(10));
    }
}
