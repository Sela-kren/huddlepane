//! Session persistence backends.
//!
//! Sessions must outlive the GUI window. Two implementations sit behind
//! [`SessionBackend`]:
//!
//! - [`TmuxBackend`]: macOS/Linux when tmux is on PATH. tmux owns the
//!   process; attaching spawns a tmux client in a local PTY.
//! - [`NativeHostBackend`]: Windows always, Unix fallback. The app's own
//!   executable runs detached as `agentdeck --host` and owns the PTYs; the
//!   GUI talks to it over loopback TCP (see `core::host`).
//!
//! Selection: [`select_backend`].

use std::io::Read;
use std::path::PathBuf;

use super::config::BackendPreference;
use super::error::{AppError, AppResult, ErrorCode};
use super::pty::PtySize;
use super::session::BackendKind;

/// What to run for a new session.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BackendSpawn {
    /// Backend-side name (`agentdeck-<...>`), must be unique.
    pub backend_name: String,
    /// Program to run. Empty = the platform default shell.
    pub program: String,
    pub args: Vec<String>,
    /// Added on top of the inherited environment. Always includes
    /// `AGENTDECK_SESSION=<session id>`; for Claude also `CLAUDE_CONFIG_DIR`.
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
    pub size: PtySize,
}

/// A session as seen by the backend (used for discovery / re-adoption).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendSession {
    pub backend_name: String,
    /// Whether the session's process is still running.
    pub alive: bool,
    /// Unix time the backend created it, if known.
    pub created: Option<i64>,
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

    /// Start a new detached session. Fails with `session_name_clash` if
    /// `spec.backend_name` exists.
    fn create(&self, spec: &BackendSpawn) -> AppResult<()>;

    /// All AgentDeck sessions the backend currently knows about.
    fn list(&self) -> AppResult<Vec<BackendSession>>;

    fn exists(&self, backend_name: &str) -> AppResult<bool>;

    /// Stop the session's process and forget it.
    fn kill(&self, backend_name: &str) -> AppResult<()>;

    /// Rename the backend-side session.
    fn rename(&self, backend_name: &str, new_backend_name: &str) -> AppResult<()>;

    /// Open an attachment at `size`.
    fn attach(&self, backend_name: &str, size: PtySize) -> AppResult<Box<dyn SessionStream>>;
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

/// tmux implementation. Scaffold: every operation is not implemented.
#[derive(Debug, Default)]
pub struct TmuxBackend;

/// Native host implementation. Scaffold: every operation is not implemented.
#[derive(Debug, Default)]
pub struct NativeHostBackend;

macro_rules! stub_backend {
    ($ty:ty, $kind:expr, $label:literal) => {
        impl SessionBackend for $ty {
            fn kind(&self) -> BackendKind {
                $kind
            }
            fn create(&self, _spec: &BackendSpawn) -> AppResult<()> {
                Err(AppError::not_implemented(concat!(
                    "Creating a ",
                    $label,
                    " session"
                )))
            }
            fn list(&self) -> AppResult<Vec<BackendSession>> {
                Ok(Vec::new())
            }
            fn exists(&self, _backend_name: &str) -> AppResult<bool> {
                Ok(false)
            }
            fn kill(&self, _backend_name: &str) -> AppResult<()> {
                Err(AppError::not_implemented(concat!(
                    "Stopping a ",
                    $label,
                    " session"
                )))
            }
            fn rename(&self, _backend_name: &str, _new_backend_name: &str) -> AppResult<()> {
                Err(AppError::not_implemented(concat!(
                    "Renaming a ",
                    $label,
                    " session"
                )))
            }
            fn attach(
                &self,
                _backend_name: &str,
                _size: PtySize,
            ) -> AppResult<Box<dyn SessionStream>> {
                Err(AppError::not_implemented(concat!(
                    "Attaching to a ",
                    $label,
                    " session"
                )))
            }
        }
    };
}

stub_backend!(TmuxBackend, BackendKind::Tmux, "tmux");
stub_backend!(NativeHostBackend, BackendKind::Native, "native host");

#[cfg(test)]
mod tests {
    use super::*;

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
}
