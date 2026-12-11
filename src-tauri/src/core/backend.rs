//! Session persistence backends.
//!
//! Sessions must outlive the GUI window. Two implementations sit behind
//! [`SessionBackend`]:
//!
//! - [`TmuxBackend`]: macOS/Linux when tmux is on PATH. tmux owns the
//!   process; attaching spawns a tmux client in a local PTY.
//! - [`NativeHostBackend`]: Windows always, Unix fallback. The app's own
//!   executable runs detached as `agentdeck --host` and owns the PTYs; the
//!   GUI talks to it over loopback TCP (see `core::host`, `core::host_client`).
//!
//! Selection: [`select_backend`].

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Arc;

use super::config::BackendPreference;
use super::error::{AppError, AppResult, ErrorCode};
use super::pty::{PtyBackend, PtyHandle, PtySize, PtySpawn};
use super::session::{BACKEND_NAME_PREFIX, BackendKind};
use super::tmux::{NewSessionSpec, TMUX, Tmux, attach_args};

pub use super::host_client::{HostLauncher, NativeHostBackend};

/// What to run for a new session.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BackendSpawn {
    /// Backend-side name (`agentdeck-<slug>`), must be unique.
    pub backend_name: String,
    /// Program to run (absolute path). Empty = the backend's default shell.
    pub program: String,
    pub args: Vec<String>,
    /// Added on top of the inherited environment. Always includes
    /// `AGENTDECK_SESSION=<session id>`; for Claude also `CLAUDE_CONFIG_DIR`.
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
    pub size: PtySize,
}

/// A session as seen by the backend (liveness, activity, discovery).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BackendSession {
    pub backend_name: String,
    /// Whether the session's process is still running.
    pub alive: bool,
    /// Unix time (seconds) the backend created it, if known.
    pub created: Option<i64>,
    /// Exit code once the process is gone (native host only).
    pub exit_code: Option<i32>,
    /// Unix time in ms of the last output, if known.
    pub last_output_ms: Option<i64>,
    /// Recent output as plain text, when cheap to get.
    pub tail: Option<String>,
    /// Start directory, if known.
    pub cwd: Option<String>,
    /// The env HuddlePane passed at creation, when cheap to get.
    pub env: Vec<(String, String)>,
}

/// A live attachment to a session's terminal.
///
/// Dropping or detaching an attachment never stops the session.
pub trait SessionStream: Send {
    /// Take the output reader. `Some` exactly once. For the native host the
    /// first bytes are the scrollback replay, then live output. EOF means the
    /// session exited or the attachment was detached.
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>>;

    /// Send input bytes to the session.
    fn write(&mut self, data: &[u8]) -> AppResult<()>;

    /// Resize the session's terminal.
    fn resize(&mut self, size: PtySize) -> AppResult<()>;

    /// Detach without stopping the session. Unblocks the reader.
    fn detach(&mut self) -> AppResult<()>;
}

/// A persistence backend.
pub trait SessionBackend: Send + Sync {
    fn kind(&self) -> BackendKind;

    /// Start a new detached session. Fails with `session_name_clash` if a
    /// live session named `spec.backend_name` exists.
    fn create(&self, spec: &BackendSpawn) -> AppResult<()>;

    /// All sessions the backend currently knows about. Must not start
    /// anything (no host running = empty list).
    fn list(&self) -> AppResult<Vec<BackendSession>>;

    fn exists(&self, backend_name: &str) -> AppResult<bool>;

    /// Stop the session's process tree and forget it. Missing = Ok.
    fn kill(&self, backend_name: &str) -> AppResult<()>;

    /// Rename the backend-side session.
    fn rename(&self, backend_name: &str, new_backend_name: &str) -> AppResult<()>;

    /// Open an attachment at `size`.
    fn attach(&self, backend_name: &str, size: PtySize) -> AppResult<Box<dyn SessionStream>>;

    /// The HuddlePane env of a listed session (for re-adoption).
    fn session_env(&self, session: &BackendSession) -> Vec<(String, String)> {
        session.env.clone()
    }

    /// Recent visible output as plain text, if the list did not include it.
    fn tail(&self, _backend_name: &str) -> Option<String> {
        None
    }
}

/// Pick the backend kind for a preference and the detected environment.
///
/// - `Native` always works.
/// - `Tmux` requires tmux; on Windows or without tmux it is an error.
/// - `Auto` = tmux when available on a non-Windows OS, else native.
pub fn select_backend(pref: BackendPreference, tmux_available: bool) -> AppResult<BackendKind> {
    let tmux_ok = tmux_available && !cfg!(windows);
    match pref {
        BackendPreference::Native => Ok(BackendKind::Native),
        BackendPreference::Auto if tmux_ok => Ok(BackendKind::Tmux),
        BackendPreference::Auto => Ok(BackendKind::Native),
        BackendPreference::Tmux if tmux_ok => Ok(BackendKind::Tmux),
        BackendPreference::Tmux => Err(AppError::new(
            ErrorCode::TmuxNotInstalled,
            "The tmux backend is selected but tmux was not found on PATH. Install tmux or \
             switch the backend to \"auto\" or \"native\" in Settings.",
        )),
    }
}

/// tmux implementation: management through [`Tmux`], attachments through a
/// `tmux attach-session` client in a local PTY.
pub struct TmuxBackend {
    tmux: Arc<dyn Tmux>,
    pty: Arc<dyn PtyBackend>,
}

impl TmuxBackend {
    pub fn new(tmux: Arc<dyn Tmux>, pty: Arc<dyn PtyBackend>) -> Self {
        Self { tmux, pty }
    }

    pub fn tmux(&self) -> &Arc<dyn Tmux> {
        &self.tmux
    }
}

impl SessionBackend for TmuxBackend {
    fn kind(&self) -> BackendKind {
        BackendKind::Tmux
    }

    fn create(&self, spec: &BackendSpawn) -> AppResult<()> {
        if self.tmux.has_session(&spec.backend_name)? {
            return Err(AppError::new(
                ErrorCode::SessionNameClash,
                format!("A tmux session named {} already exists.", spec.backend_name),
            ));
        }
        let size = spec.size.sanitized();
        let mut command = Vec::new();
        if !spec.program.is_empty() {
            command.push(spec.program.clone());
            command.extend(spec.args.iter().cloned());
        }
        self.tmux.new_session(&NewSessionSpec {
            name: spec.backend_name.clone(),
            cwd: spec.cwd.clone(),
            cols: size.cols,
            rows: size.rows,
            env: spec.env.clone(),
            command,
        })
    }

    fn list(&self) -> AppResult<Vec<BackendSession>> {
        Ok(self
            .tmux
            .list_sessions()?
            .into_iter()
            .filter(|s| s.name.starts_with(BACKEND_NAME_PREFIX))
            .map(|s| BackendSession {
                backend_name: s.name,
                // tmux sessions end with their process, so listed = alive.
                alive: true,
                created: s.created,
                exit_code: None,
                last_output_ms: s.activity.map(|a| a * 1000),
                tail: None,
                cwd: s.path,
                env: Vec::new(),
            })
            .collect())
    }

    fn exists(&self, backend_name: &str) -> AppResult<bool> {
        self.tmux.has_session(backend_name)
    }

    fn kill(&self, backend_name: &str) -> AppResult<()> {
        self.tmux.kill_session(backend_name)
    }

    fn rename(&self, backend_name: &str, new_backend_name: &str) -> AppResult<()> {
        self.tmux.rename_session(backend_name, new_backend_name)
    }

    fn attach(&self, backend_name: &str, size: PtySize) -> AppResult<Box<dyn SessionStream>> {
        if !self.tmux.has_session(backend_name)? {
            return Err(AppError::new(
                ErrorCode::SessionNotFound,
                "This session is not running. Restart it to run it again.",
            ));
        }
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/"));
        let mut handle = self.pty.spawn(&PtySpawn {
            program: TMUX.to_string(),
            args: attach_args(backend_name),
            env: vec![("TERM".into(), "xterm-256color".into())],
            // A GUI started from inside tmux must not look nested.
            env_remove: vec!["TMUX".into(), "TMUX_PANE".into()],
            cwd: home,
            size: size.sanitized(),
        })?;
        let reader = handle.take_reader();
        let writer = handle.take_writer();
        if let Some(waiter) = handle.take_waiter() {
            // Reap the client when it exits.
            std::thread::spawn(move || {
                let _ = waiter.wait();
            });
        }
        Ok(Box::new(PtyStream {
            handle,
            reader,
            writer,
        }))
    }

    fn session_env(&self, session: &BackendSession) -> Vec<(String, String)> {
        self.tmux
            .show_environment(&session.backend_name)
            .unwrap_or_default()
    }

    fn tail(&self, backend_name: &str) -> Option<String> {
        self.tmux.capture_tail(backend_name).ok()
    }
}

/// A [`SessionStream`] over a local PTY process (the tmux client).
/// Detaching kills the client only; the tmux server keeps the session.
struct PtyStream {
    handle: Box<dyn PtyHandle>,
    reader: Option<Box<dyn Read + Send>>,
    writer: Option<Box<dyn Write + Send>>,
}

impl SessionStream for PtyStream {
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>> {
        self.reader.take()
    }

    fn write(&mut self, data: &[u8]) -> AppResult<()> {
        let w = self.writer.as_mut().ok_or_else(|| {
            AppError::new(ErrorCode::SessionNotFound, "This terminal is detached.")
        })?;
        w.write_all(data)?;
        w.flush()?;
        Ok(())
    }

    fn resize(&mut self, size: PtySize) -> AppResult<()> {
        self.handle.resize(size)
    }

    fn detach(&mut self) -> AppResult<()> {
        self.writer = None;
        self.handle.kill()?;
        self.handle.close();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::pty::MockPtyBackend;
    use crate::core::runner::MockRunner;
    use crate::core::tmux::CliTmux;

    #[test]
    fn selection() {
        assert_eq!(
            select_backend(BackendPreference::Native, true).unwrap(),
            BackendKind::Native
        );
        assert_eq!(
            select_backend(BackendPreference::Auto, false).unwrap(),
            BackendKind::Native
        );
        assert_eq!(
            select_backend(BackendPreference::Tmux, false)
                .unwrap_err()
                .code,
            ErrorCode::TmuxNotInstalled
        );
        let auto_with_tmux = select_backend(BackendPreference::Auto, true).unwrap();
        if cfg!(windows) {
            assert_eq!(auto_with_tmux, BackendKind::Native);
        } else {
            assert_eq!(auto_with_tmux, BackendKind::Tmux);
        }
    }

    fn tmux_backend() -> (Arc<MockRunner>, Arc<MockPtyBackend>, TmuxBackend) {
        let runner = Arc::new(MockRunner::new());
        let pty = Arc::new(MockPtyBackend::new(b"tmux client output"));
        let backend = TmuxBackend::new(
            Arc::new(CliTmux::new(Arc::clone(&runner))),
            Arc::clone(&pty) as Arc<dyn PtyBackend>,
        );
        (runner, pty, backend)
    }

    #[test]
    fn tmux_create_list_attach() {
        let (runner, pty, backend) = tmux_backend();
        runner.push_output(1, "", "can't find session: agentdeck-a\n"); // has-session
        runner.push_output(0, "", ""); // new-session
        backend
            .create(&BackendSpawn {
                backend_name: "agentdeck-a".into(),
                program: "/usr/bin/claude".into(),
                args: vec![],
                env: vec![("AGENTDECK_SESSION".into(), "1".into())],
                cwd: PathBuf::from("/w"),
                size: PtySize { cols: 90, rows: 20 },
            })
            .unwrap();
        let calls = runner.calls();
        assert_eq!(calls[0].args, vec!["has-session", "-t", "=agentdeck-a"]);
        assert_eq!(calls[1].args[0..2], ["new-session", "-d"]);
        assert_eq!(calls[1].args.last().unwrap(), "exec /usr/bin/claude");
        assert!(calls[1].args.contains(&"AGENTDECK_SESSION=1".to_string()));

        runner.push_output(0, "agentdeck-a\t100\t0\t105\t/w\nother\t1\t0\t1\t/\n", "");
        let list = backend.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].last_output_ms, Some(105_000));
        assert_eq!(list[0].cwd.as_deref(), Some("/w"));

        runner.push_output(0, "", ""); // has-session for attach
        let mut stream = backend
            .attach(
                "agentdeck-a",
                PtySize {
                    cols: 100,
                    rows: 30,
                },
            )
            .unwrap();
        let spawn = &pty.spawns()[0];
        assert_eq!(spawn.program, "tmux");
        assert_eq!(spawn.args, vec!["attach-session", "-t", "=agentdeck-a"]);
        assert!(spawn.env_remove.contains(&"TMUX".to_string()));
        assert_eq!(
            spawn.size,
            PtySize {
                cols: 100,
                rows: 30
            }
        );
        let mut out = String::new();
        stream
            .take_reader()
            .unwrap()
            .read_to_string(&mut out)
            .unwrap();
        assert_eq!(out, "tmux client output");
        stream.write(b"ls\r").unwrap();
        assert_eq!(pty.input(), b"ls\r");
        stream.detach().unwrap();
    }

    #[test]
    fn tmux_create_clash_and_attach_missing() {
        let (runner, _pty, backend) = tmux_backend();
        runner.push_output(0, "", ""); // has-session: exists
        let err = backend
            .create(&BackendSpawn {
                backend_name: "agentdeck-a".into(),
                ..BackendSpawn::default()
            })
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::SessionNameClash);
        runner.push_output(1, "", "can't find session\n");
        let err = backend
            .attach("agentdeck-a", PtySize::default())
            .err()
            .unwrap();
        assert_eq!(err.code, ErrorCode::SessionNotFound);
    }
}
