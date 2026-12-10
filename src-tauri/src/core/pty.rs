//! Pseudo-terminal abstraction.
//!
//! The real implementation wraps `portable-pty` (ConPTY on Windows, openpty on
//! Unix). It is used in two places:
//! - the native host daemon, to own each session's process;
//! - the GUI with the tmux backend, to run a `tmux attach-session` client.
//!
//! I/O is blocking (`std::io::Read` / `Write`), matching portable-pty.
//! Callers move the reader and the waiter onto dedicated threads.
//!
//! # Process lifetime
//!
//! - [`PtyHandle::kill`] kills the whole process tree. On Windows every
//!   child is put in its own Job object right after spawn and the job is
//!   terminated (ConPTY children such as `claude` start node and git
//!   subprocesses). On Unix the child is a session leader (portable-pty calls
//!   `setsid`), so the whole process group gets SIGHUP, then SIGKILL.
//! - On Windows the output pipe only reaches EOF once the pseudo console is
//!   closed, so after the child exits the owner must call
//!   [`PtyHandle::close`]; the native host does this from its waiter thread.

use std::io::{Read, Write};
use std::path::PathBuf;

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

impl PtySize {
    /// Clamp to a sane range (a zero-sized ConPTY fails to create).
    pub fn sanitized(self) -> Self {
        Self {
            cols: self.cols.clamp(2, 1000),
            rows: self.rows.clamp(2, 500),
        }
    }
}

impl From<PtySize> for portable_pty::PtySize {
    fn from(size: PtySize) -> Self {
        let size = size.sanitized();
        Self {
            rows: size.rows,
            cols: size.cols,
            pixel_width: 0,
            pixel_height: 0,
        }
    }
}

/// What to spawn in a new PTY.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PtySpawn {
    /// Program path or name. Should be absolute (resolved by the caller).
    pub program: String,
    pub args: Vec<String>,
    /// Added on top of the inherited environment.
    pub env: Vec<(String, String)>,
    /// Removed from the inherited environment (e.g. `TMUX`).
    pub env_remove: Vec<String>,
    pub cwd: PathBuf,
    pub size: PtySize,
}

/// Blocks until the child exits; returns its exit code (`None` if unknown).
pub trait PtyWaiter: Send {
    fn wait(self: Box<Self>) -> Option<i32>;
}

/// A running process attached to a PTY.
pub trait PtyHandle: Send {
    /// OS process id of the direct child.
    fn pid(&self) -> Option<u32>;

    /// Take the output reader. `Some` exactly once; yields raw bytes until
    /// EOF (see the module docs about Windows).
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>>;

    /// Take the input writer. `Some` exactly once.
    fn take_writer(&mut self) -> Option<Box<dyn Write + Send>>;

    /// Take the exit waiter. `Some` exactly once.
    fn take_waiter(&mut self) -> Option<Box<dyn PtyWaiter>>;

    /// Resize the PTY; the child receives SIGWINCH / a ConPTY resize.
    fn resize(&mut self, size: PtySize) -> AppResult<()>;

    /// Kill the child and its descendants. Idempotent.
    fn kill(&mut self) -> AppResult<()>;

    /// Release the master side (closes the pseudo console on Windows, which
    /// unblocks the reader). Idempotent; resize fails afterwards.
    fn close(&mut self);
}

/// Spawns processes in new PTYs.
pub trait PtyBackend: Send + Sync {
    fn spawn(&self, spec: &PtySpawn) -> AppResult<Box<dyn PtyHandle>>;
}

/// On Windows, write a path-like program with backslashes. The program is
/// the first word of the command line and cmd.exe scans its whole command
/// line for `/x` switches, so `C:/Windows/System32/cmd.exe /c ...` fails
/// with "The syntax of the command is incorrect".
fn native_program(program: &str) -> String {
    if cfg!(windows) && (program.contains('\\') || program.contains(':')) {
        program.replace('/', "\\")
    } else {
        program.to_string()
    }
}

/// `portable-pty` backed implementation.
#[derive(Debug, Default, Clone, Copy)]
pub struct PortablePtyBackend;

impl PtyBackend for PortablePtyBackend {
    fn spawn(&self, spec: &PtySpawn) -> AppResult<Box<dyn PtyHandle>> {
        use portable_pty::{CommandBuilder, native_pty_system};

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(spec.size.into())
            .map_err(|e| AppError::io(format!("Could not open a terminal: {e:#}.")))?;
        let mut cmd = CommandBuilder::new(native_program(&spec.program));
        cmd.args(&spec.args);
        for key in &spec.env_remove {
            cmd.env_remove(key);
        }
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        cmd.cwd(&spec.cwd);
        let child = pair.slave.spawn_command(cmd).map_err(|e| {
            AppError::io(format!(
                "Could not start \"{}\" in {}: {e:#}.",
                spec.program,
                spec.cwd.display()
            ))
        })?;
        // The slave must be dropped so the pty closes once the child exits.
        drop(pair.slave);
        let pid = child.process_id();
        #[cfg(windows)]
        let job = win_job::Job::for_child(child.as_ref());
        let killer = child.clone_killer();
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::io(format!("Could not read from the terminal: {e:#}.")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| AppError::io(format!("Could not write to the terminal: {e:#}.")))?;
        Ok(Box::new(PortablePtyHandle {
            master: Some(pair.master),
            child: Some(child),
            killer,
            reader: Some(reader),
            writer: Some(writer),
            pid,
            #[cfg(windows)]
            job,
        }))
    }
}

struct PortablePtyHandle {
    master: Option<Box<dyn portable_pty::MasterPty + Send>>,
    child: Option<Box<dyn portable_pty::Child + Send + Sync>>,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    reader: Option<Box<dyn Read + Send>>,
    writer: Option<Box<dyn Write + Send>>,
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<win_job::Job>,
}

struct PortableWaiter(Box<dyn portable_pty::Child + Send + Sync>);

impl PtyWaiter for PortableWaiter {
    fn wait(mut self: Box<Self>) -> Option<i32> {
        self.0.wait().ok().map(|s| s.exit_code() as i32)
    }
}

impl PtyHandle for PortablePtyHandle {
    fn pid(&self) -> Option<u32> {
        self.pid
    }

    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>> {
        self.reader.take()
    }

    fn take_writer(&mut self) -> Option<Box<dyn Write + Send>> {
        self.writer.take()
    }

    fn take_waiter(&mut self) -> Option<Box<dyn PtyWaiter>> {
        self.child
            .take()
            .map(|c| Box::new(PortableWaiter(c)) as Box<dyn PtyWaiter>)
    }

    fn resize(&mut self, size: PtySize) -> AppResult<()> {
        let master = self
            .master
            .as_ref()
            .ok_or_else(|| AppError::io("The terminal is already closed."))?;
        master
            .resize(size.into())
            .map_err(|e| AppError::io(format!("Could not resize the terminal: {e:#}.")))
    }

    fn kill(&mut self) -> AppResult<()> {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            unix_kill::kill_group(pid);
        }
        // Direct child too, in case the job could not be created.
        let _ = self.killer.kill();
        Ok(())
    }

    fn close(&mut self) {
        // Dropping the master closes the ConPTY (the slave is already gone).
        self.master = None;
        self.writer = None;
    }
}

#[cfg(unix)]
mod unix_kill {
    /// SIGHUP the child's process group, then SIGKILL it after a grace
    /// period. portable-pty makes the child a session (and group) leader.
    pub fn kill_group(pid: u32) {
        let pgid = pid as libc::pid_t;
        // SAFETY: plain syscalls on a pid we spawned.
        unsafe {
            libc::killpg(pgid, libc::SIGHUP);
            libc::killpg(pgid, libc::SIGCONT);
        }
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            // SAFETY: as above; ESRCH (already gone) is ignored.
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        });
    }
}

#[cfg(windows)]
mod win_job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject,
    };

    /// A Job object containing one session's process tree. Processes the
    /// child starts later join the job automatically.
    pub struct Job(HANDLE);

    // SAFETY: a job handle is a kernel handle usable from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub fn for_child(child: &(dyn portable_pty::Child + Send + Sync)) -> Option<Self> {
            let process = child.as_raw_handle()?;
            // SAFETY: FFI with valid arguments; the handle is checked below.
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                tracing::warn!(
                    "CreateJobObjectW failed: {}",
                    std::io::Error::last_os_error()
                );
                return None;
            }
            // SAFETY: `process` is the live child's process handle.
            let ok = unsafe { AssignProcessToJobObject(job, process as HANDLE) };
            if ok == 0 {
                tracing::warn!(
                    "AssignProcessToJobObject failed: {}",
                    std::io::Error::last_os_error()
                );
                // SAFETY: we own `job`.
                unsafe { CloseHandle(job) };
                return None;
            }
            Some(Self(job))
        }

        pub fn terminate(&self) {
            // SAFETY: we own the handle.
            unsafe { TerminateJobObject(self.0, 1) };
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: we own the handle. No KILL_ON_JOB_CLOSE limit is set,
            // so closing it does not affect the processes.
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// Test double: every spawn is recorded; the handle replays `output` and
/// then reports EOF and `exit_code`.
#[derive(Debug, Default)]
pub struct MockPtyBackend {
    pub output: Vec<u8>,
    pub exit_code: i32,
    spawns: std::sync::Mutex<Vec<PtySpawn>>,
    input: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
}

impl MockPtyBackend {
    pub fn new(output: &[u8]) -> Self {
        Self {
            output: output.to_vec(),
            ..Self::default()
        }
    }

    pub fn spawns(&self) -> Vec<PtySpawn> {
        self.spawns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Everything written to any spawned handle.
    pub fn input(&self) -> Vec<u8> {
        self.input.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl PtyBackend for MockPtyBackend {
    fn spawn(&self, spec: &PtySpawn) -> AppResult<Box<dyn PtyHandle>> {
        self.spawns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(spec.clone());
        Ok(Box::new(MockPtyHandle {
            reader: Some(Box::new(std::io::Cursor::new(self.output.clone()))),
            input: std::sync::Arc::clone(&self.input),
            exit_code: self.exit_code,
            waiter_taken: false,
            killed: false,
        }))
    }
}

struct MockPtyHandle {
    reader: Option<Box<dyn Read + Send>>,
    input: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    exit_code: i32,
    waiter_taken: bool,
    killed: bool,
}

struct MockWriter(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

impl Write for MockWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct MockWaiter(i32);

impl PtyWaiter for MockWaiter {
    fn wait(self: Box<Self>) -> Option<i32> {
        Some(self.0)
    }
}

impl PtyHandle for MockPtyHandle {
    fn pid(&self) -> Option<u32> {
        Some(4242)
    }
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>> {
        self.reader.take()
    }
    fn take_writer(&mut self) -> Option<Box<dyn Write + Send>> {
        Some(Box::new(MockWriter(std::sync::Arc::clone(&self.input))))
    }
    fn take_waiter(&mut self) -> Option<Box<dyn PtyWaiter>> {
        if self.waiter_taken {
            return None;
        }
        self.waiter_taken = true;
        Some(Box::new(MockWaiter(if self.killed {
            1
        } else {
            self.exit_code
        })))
    }
    fn resize(&mut self, _size: PtySize) -> AppResult<()> {
        Ok(())
    }
    fn kill(&mut self) -> AppResult<()> {
        self.killed = true;
        Ok(())
    }
    fn close(&mut self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_sanitized() {
        assert_eq!(
            PtySize { cols: 0, rows: 0 }.sanitized(),
            PtySize { cols: 2, rows: 2 }
        );
        assert_eq!(
            PtySize {
                cols: 120,
                rows: 40
            }
            .sanitized(),
            PtySize {
                cols: 120,
                rows: 40
            }
        );
    }

    #[test]
    fn program_paths_are_native() {
        if cfg!(windows) {
            assert_eq!(native_program("C:/Windows/cmd.exe"), "C:\\Windows\\cmd.exe");
            assert_eq!(native_program("a\\b/c.exe"), "a\\b\\c.exe");
        } else {
            assert_eq!(native_program("C:/x"), "C:/x");
        }
        assert_eq!(native_program("claude"), "claude");
    }

    #[test]
    fn mock_records_spawn_and_input() {
        let mock = MockPtyBackend::new(b"hi");
        let mut h = mock
            .spawn(&PtySpawn {
                program: "x".into(),
                ..PtySpawn::default()
            })
            .unwrap();
        let mut out = String::new();
        h.take_reader().unwrap().read_to_string(&mut out).unwrap();
        assert_eq!(out, "hi");
        h.take_writer().unwrap().write_all(b"in").unwrap();
        assert_eq!(mock.input(), b"in");
        assert_eq!(mock.spawns()[0].program, "x");
        assert_eq!(h.take_waiter().unwrap().wait(), Some(0));
    }

    /// Real ConPTY / openpty round trip.
    #[test]
    fn real_pty_runs_a_command() {
        let (program, args): (&str, Vec<String>) = if cfg!(windows) {
            (
                "C:\\Windows\\System32\\cmd.exe",
                vec!["/d".into(), "/c".into(), "echo pty-ok".into()],
            )
        } else {
            ("/bin/sh", vec!["-c".into(), "echo pty-ok".into()])
        };
        let mut h = PortablePtyBackend
            .spawn(&PtySpawn {
                program: program.into(),
                args,
                cwd: std::env::temp_dir(),
                ..PtySpawn::default()
            })
            .unwrap();
        let mut reader = h.take_reader().unwrap();
        let mut writer = h.take_writer().unwrap();
        let waiter = h.take_waiter().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut all = Vec::new();
            let mut buf = [0u8; 4096];
            let mut answered = false;
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                all.extend_from_slice(&buf[..n]);
                // ConPTY asks for the cursor position at startup and blocks
                // the child until a terminal answers (as xterm.js would).
                if !answered && all.windows(4).any(|w| w == b"\x1b[6n") {
                    let _ = writer.write_all(b"\x1b[1;1R");
                    answered = true;
                }
                if String::from_utf8_lossy(&all).contains("pty-ok") {
                    let _ = tx.send(());
                }
            }
        });
        assert_eq!(waiter.wait(), Some(0));
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .expect("output seen");
        h.close();
    }
}
