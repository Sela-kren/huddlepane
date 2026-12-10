//! Pseudo-terminal abstraction.
//!
//! The real implementation wraps `portable-pty` (ConPTY on Windows, openpty on
//! Unix). It is used in two places:
//! - the native host daemon, to own each session's process;
//! - the GUI with the tmux backend, to run a `tmux new -A -s ...` client.
//!
//! I/O is blocking (`std::io::Read`), matching portable-pty. Callers move
//! readers onto a dedicated thread.

use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::error::{AppError, AppResult};

/// Terminal size in character cells.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySize {
    pub cols: u16,
    pub rows: u16,
}

impl Default for PtySize {
    fn default() -> Self {
        Self { cols: 80, rows: 24 }
    }
}

impl From<PtySize> for portable_pty::PtySize {
    fn from(size: PtySize) -> Self {
        Self {
            rows: size.rows,
            cols: size.cols,
            pixel_width: 0,
            pixel_height: 0,
        }
    }
}

/// A running process attached to a PTY.
pub trait PtyHandle: Send {
    /// Write input bytes (keystrokes, paste) to the PTY.
    fn write(&mut self, data: &[u8]) -> AppResult<()>;

    /// Resize the PTY; the child receives SIGWINCH / a ConPTY resize.
    fn resize(&mut self, size: PtySize) -> AppResult<()>;

    /// Kill the child process. Idempotent.
    fn kill(&mut self) -> AppResult<()>;

    /// Take the output reader. Returns `Some` exactly once; the reader yields
    /// raw bytes until EOF (child exited).
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>>;

    /// Non-blocking exit check: `Some(code)` once the child has exited.
    fn try_wait(&mut self) -> AppResult<Option<i32>>;
}

/// Spawns processes in new PTYs.
pub trait PtyBackend: Send + Sync {
    /// Spawn `cmd args...` in a new PTY of `size`, in `cwd`, with `env`
    /// added on top of the inherited environment.
    fn spawn(
        &self,
        cmd: &str,
        args: &[String],
        env: &[(String, String)],
        cwd: &Path,
        size: PtySize,
    ) -> AppResult<Box<dyn PtyHandle>>;
}

/// `portable-pty` backed implementation. Scaffold: not implemented yet.
#[derive(Debug, Default, Clone, Copy)]
pub struct PortablePtyBackend;

impl PtyBackend for PortablePtyBackend {
    fn spawn(
        &self,
        _cmd: &str,
        _args: &[String],
        _env: &[(String, String)],
        _cwd: &Path,
        _size: PtySize,
    ) -> AppResult<Box<dyn PtyHandle>> {
        Err(AppError::not_implemented("Spawning a terminal"))
    }
}
