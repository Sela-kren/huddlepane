//! GUI side of the native host: [`NativeHostBackend`] talks to
//! `agentdeck --host` over loopback TCP (protocol in `core::host`) and
//! starts the host detached when it is not running.

use std::io::{self, BufReader, Read};
use std::net::{Shutdown, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::backend::{BackendSession, BackendSpawn, SessionBackend, SessionStream};
use super::config::{AppPaths, HOME_ENV};
use super::error::{AppError, AppResult, ErrorCode};
use super::host::{
    ClientMsg, FrameKind, HostInfo, HostMsg, HostSpawn, PROTOCOL_VERSION, read_frame,
    read_host_info, write_control, write_frame,
};
use super::pty::PtySize;
use super::session::BackendKind;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(1500);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const START_TIMEOUT: Duration = Duration::from_secs(10);

/// How to start the host when it is not running.
#[derive(Debug, Clone)]
pub enum HostLauncher {
    /// Never start one (tests, or a host started by other means).
    Never,
    /// Start `<exe> --host` detached.
    Exe(PathBuf),
}

struct ControlConn {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
}

/// Native host implementation of [`SessionBackend`].
pub struct NativeHostBackend {
    paths: AppPaths,
    launcher: HostLauncher,
    conn: Mutex<Option<ControlConn>>,
    req_ids: AtomicU64,
    host_version: Mutex<Option<String>>,
}

fn unavailable(detail: impl std::fmt::Display) -> AppError {
    AppError::host_unavailable(format!(
        "Could not reach the HuddlePane session host ({detail}). Try again; if it keeps failing, restart HuddlePane."
    ))
}

/// Open a connection and authenticate. Returns the reader half, the writer
/// half and the host's `HelloOk` version.
fn open(info: &HostInfo) -> AppResult<(BufReader<TcpStream>, TcpStream, String)> {
    let addr = ([127, 0, 0, 1], info.port).into();
    let stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT).map_err(unavailable)?;
    stream.set_nodelay(true).ok();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(unavailable)?;
    stream
        .set_write_timeout(Some(Duration::from_secs(10)))
        .map_err(unavailable)?;
    let mut writer = stream.try_clone().map_err(unavailable)?;
    let mut reader = BufReader::new(stream);
    write_control(
        &mut writer,
        &ClientMsg::Hello {
            token: info.token.clone(),
            protocol: PROTOCOL_VERSION,
        },
    )
    .map_err(unavailable)?;
    let (kind, payload) = read_frame(&mut reader).map_err(unavailable)?;
    if kind != FrameKind::Control {
        return Err(unavailable("unexpected reply"));
    }
    match serde_json::from_slice::<HostMsg>(&payload) {
        Ok(HostMsg::HelloOk { version, .. }) => Ok((reader, writer, version)),
        Ok(HostMsg::Error { error, .. }) => Err(error),
        _ => Err(unavailable("unexpected reply")),
    }
}

impl NativeHostBackend {
    pub fn new(paths: AppPaths, launcher: HostLauncher) -> Self {
        Self {
            paths,
            launcher,
            conn: Mutex::new(None),
            req_ids: AtomicU64::new(1),
            host_version: Mutex::new(None),
        }
    }

    /// Version string reported by the connected host, if any.
    pub fn host_version(&self) -> Option<String> {
        self.host_version
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Find a running host: `host.json` exists and the host answers the
    /// handshake.
    fn find_running(&self) -> Option<HostInfo> {
        let info = read_host_info(&self.paths).ok().flatten()?;
        match open(&info) {
            Ok((_, w, version)) => {
                let _ = w.shutdown(Shutdown::Both);
                *self.host_version.lock().unwrap_or_else(|e| e.into_inner()) = Some(version);
                Some(info)
            }
            Err(_) => None,
        }
    }

    /// Return a reachable host, starting one if allowed and needed.
    fn ensure_host(&self, start: bool) -> AppResult<Option<HostInfo>> {
        if let Some(info) = self.find_running() {
            return Ok(Some(info));
        }
        if !start {
            return Ok(None);
        }
        let HostLauncher::Exe(exe) = &self.launcher else {
            return Err(AppError::host_unavailable(
                "The HuddlePane session host is not running.",
            ));
        };
        tracing::info!("starting session host: {} --host", exe.display());
        spawn_detached_host(exe, &self.paths).map_err(|e| {
            AppError::host_unavailable(format!("Could not start the HuddlePane session host: {e}."))
        })?;
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            if let Some(info) = self.find_running() {
                return Ok(Some(info));
            }
        }
        Err(AppError::host_unavailable(format!(
            "The HuddlePane session host did not start within {} seconds. See {} for details.",
            START_TIMEOUT.as_secs(),
            self.paths.logs_dir().join("host.log").display()
        )))
    }

    /// Send one control request and wait for its reply. Reuses a cached
    /// control connection; on an I/O error reconnects once.
    fn request(&self, start: bool, build: impl Fn(u64) -> ClientMsg) -> AppResult<Option<HostMsg>> {
        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        for attempt in 0..2 {
            if guard.is_none() {
                let Some(info) = self.ensure_host(start)? else {
                    return Ok(None);
                };
                let (reader, writer, _) = open(&info)?;
                reader
                    .get_ref()
                    .set_read_timeout(Some(REQUEST_TIMEOUT))
                    .map_err(unavailable)?;
                *guard = Some(ControlConn { reader, writer });
            }
            let req_id = self.req_ids.fetch_add(1, Ordering::Relaxed);
            let conn = guard.as_mut().expect("connected above");
            match exchange(conn, &build(req_id), req_id) {
                Ok(msg) => return Ok(Some(msg)),
                Err(err) => {
                    *guard = None;
                    if attempt == 1 {
                        return Err(unavailable(err));
                    }
                }
            }
        }
        unreachable!("loop returns")
    }

    fn expect_ok(&self, start: bool, build: impl Fn(u64) -> ClientMsg) -> AppResult<()> {
        match self.request(start, build)? {
            None | Some(HostMsg::Ok { .. }) => Ok(()),
            Some(HostMsg::Error { error, .. }) => Err(error),
            Some(other) => Err(AppError::internal(format!(
                "Unexpected reply from the session host: {other:?}."
            ))),
        }
    }

    /// Make sure a host is running (starting one if allowed) and return its
    /// discovery info.
    pub fn ensure_running(&self) -> AppResult<HostInfo> {
        self.ensure_host(true)?.ok_or_else(|| {
            AppError::host_unavailable("The HuddlePane session host is not running.")
        })
    }

    /// The running host's discovery info, without starting one.
    pub fn running_host(&self) -> Option<HostInfo> {
        self.find_running()
    }

    /// Ask the host to exit (`force` kills running sessions first).
    pub fn shutdown_host(&self, force: bool) -> AppResult<()> {
        self.expect_ok(false, |req_id| ClientMsg::Shutdown { req_id, force })
    }
}

fn exchange(conn: &mut ControlConn, msg: &ClientMsg, req_id: u64) -> io::Result<HostMsg> {
    write_control(&mut conn.writer, msg)?;
    loop {
        let (kind, payload) = read_frame(&mut conn.reader)?;
        if kind != FrameKind::Control {
            continue;
        }
        let reply: HostMsg = serde_json::from_slice(&payload).map_err(io::Error::other)?;
        let id = match &reply {
            HostMsg::Ok { req_id }
            | HostMsg::Sessions { req_id, .. }
            | HostMsg::Exists { req_id, .. } => Some(*req_id),
            HostMsg::Error { req_id, .. } => *req_id,
            _ => None,
        };
        if id.is_none() || id == Some(req_id) {
            return Ok(reply);
        }
    }
}

impl SessionBackend for NativeHostBackend {
    fn kind(&self) -> BackendKind {
        BackendKind::Native
    }

    fn create(&self, spec: &BackendSpawn) -> AppResult<()> {
        let host_spec = HostSpawn {
            name: spec.backend_name.clone(),
            program: spec.program.clone(),
            args: spec.args.clone(),
            env: spec.env.clone(),
            cwd: spec.cwd.to_string_lossy().into_owned(),
            cols: spec.size.sanitized().cols,
            rows: spec.size.sanitized().rows,
        };
        self.expect_ok(true, |req_id| ClientMsg::Create {
            req_id,
            spec: host_spec.clone(),
        })
    }

    /// Lists sessions of a running host. Never starts a host: no host means
    /// no live sessions.
    fn list(&self) -> AppResult<Vec<BackendSession>> {
        match self.request(false, |req_id| ClientMsg::List { req_id })? {
            None => Ok(Vec::new()),
            Some(HostMsg::Sessions { sessions, .. }) => Ok(sessions
                .into_iter()
                .map(|s| BackendSession {
                    backend_name: s.name,
                    alive: s.alive,
                    created: Some(s.created),
                    exit_code: s.exit_code,
                    last_output_ms: s.last_output_ms,
                    tail: s.tail,
                    cwd: s.spec.as_ref().map(|sp| sp.cwd.clone()),
                    env: s.spec.map(|sp| sp.env).unwrap_or_default(),
                })
                .collect()),
            Some(HostMsg::Error { error, .. }) => Err(error),
            Some(other) => Err(AppError::internal(format!(
                "Unexpected reply from the session host: {other:?}."
            ))),
        }
    }

    fn exists(&self, backend_name: &str) -> AppResult<bool> {
        match self.request(false, |req_id| ClientMsg::Exists {
            req_id,
            name: backend_name.to_string(),
        })? {
            Some(HostMsg::Exists { exists, .. }) => Ok(exists),
            Some(HostMsg::Error { error, .. }) => Err(error),
            _ => Ok(false),
        }
    }

    fn kill(&self, backend_name: &str) -> AppResult<()> {
        self.expect_ok(false, |req_id| ClientMsg::Kill {
            req_id,
            name: backend_name.to_string(),
        })
    }

    fn rename(&self, backend_name: &str, new_backend_name: &str) -> AppResult<()> {
        self.expect_ok(false, |req_id| ClientMsg::Rename {
            req_id,
            name: backend_name.to_string(),
            new_name: new_backend_name.to_string(),
        })
    }

    fn attach(&self, backend_name: &str, size: PtySize) -> AppResult<Box<dyn SessionStream>> {
        let info = self.ensure_host(false)?.ok_or_else(|| {
            AppError::new(
                ErrorCode::SessionNotFound,
                "This session is not running. Restart it to run it again.",
            )
        })?;
        let (mut reader, mut writer, _) = open(&info)?;
        let size = size.sanitized();
        write_control(
            &mut writer,
            &ClientMsg::Attach {
                name: backend_name.to_string(),
                cols: size.cols,
                rows: size.rows,
            },
        )
        .map_err(unavailable)?;
        let (kind, payload) = read_frame(&mut reader).map_err(unavailable)?;
        if kind != FrameKind::Control {
            return Err(unavailable("unexpected reply"));
        }
        match serde_json::from_slice::<HostMsg>(&payload) {
            Ok(HostMsg::Attached { .. }) => {}
            Ok(HostMsg::Error { error, .. }) => return Err(error),
            _ => return Err(unavailable("unexpected reply")),
        }
        // Live stream: no read timeout from here on.
        reader
            .get_ref()
            .set_read_timeout(None)
            .map_err(unavailable)?;
        Ok(Box::new(NativeStream {
            reader: Some(Box::new(FrameReader {
                inner: reader,
                buf: Vec::new(),
                pos: 0,
                done: false,
            })),
            writer: Arc::new(Mutex::new(writer)),
        }))
    }
}

/// Turns an attach connection into a byte stream of terminal output.
struct FrameReader {
    inner: BufReader<TcpStream>,
    buf: Vec<u8>,
    pos: usize,
    done: bool,
}

impl Read for FrameReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.pos >= self.buf.len() {
            if self.done {
                return Ok(0);
            }
            match read_frame(&mut self.inner) {
                Ok((FrameKind::Data, payload)) => {
                    self.buf = payload;
                    self.pos = 0;
                }
                Ok((FrameKind::Control, payload)) => {
                    if let Ok(HostMsg::Exited { .. } | HostMsg::Error { .. }) =
                        serde_json::from_slice::<HostMsg>(&payload)
                    {
                        self.done = true;
                    }
                }
                Err(_) => self.done = true,
            }
        }
        let n = out.len().min(self.buf.len() - self.pos);
        out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

struct NativeStream {
    reader: Option<Box<dyn Read + Send>>,
    writer: Arc<Mutex<TcpStream>>,
}

impl NativeStream {
    fn send(&self, kind: FrameKind, payload: &[u8]) -> AppResult<()> {
        let mut w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        write_frame(&mut *w, kind, payload).map_err(|_| {
            AppError::new(
                ErrorCode::SessionNotFound,
                "This terminal is no longer connected to its session.",
            )
        })
    }
}

impl SessionStream for NativeStream {
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>> {
        self.reader.take()
    }

    fn write(&mut self, data: &[u8]) -> AppResult<()> {
        for chunk in data.chunks(64 * 1024) {
            self.send(FrameKind::Data, chunk)?;
        }
        Ok(())
    }

    fn resize(&mut self, size: PtySize) -> AppResult<()> {
        let size = size.sanitized();
        let json = serde_json::to_vec(&ClientMsg::Resize {
            cols: size.cols,
            rows: size.rows,
        })?;
        self.send(FrameKind::Control, &json)
    }

    fn detach(&mut self) -> AppResult<()> {
        if let Ok(json) = serde_json::to_vec(&ClientMsg::Detach) {
            let _ = self.send(FrameKind::Control, &json);
        }
        let w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let _ = w.shutdown(Shutdown::Both);
        Ok(())
    }
}

/// Make this process's own stdin/stdout/stderr non-inheritable.
///
/// `Command::spawn` inherits every inheritable handle, even with null
/// stdio. When the GUI was started with redirected output (a script, a
/// pipe), the long-lived host kept that pipe open, so whoever waited for
/// the pipe to close (the script) never finished. Children that ask for
/// `Stdio::inherit` still work: std duplicates the handle for them.
#[cfg(windows)]
fn keep_std_handles_from_host() {
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: plain FFI; invalid or null handles make the call fail,
        // which is harmless.
        unsafe {
            let h = GetStdHandle(which);
            if !h.is_null() {
                SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

/// Start `<exe> --host` fully detached from the caller:
///
/// - Windows: `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW`
///   (no console window, not in the caller's console or Ctrl+C group), plus
///   `CREATE_BREAKAWAY_FROM_JOB` so the host leaves the caller's Job object
///   (e.g. `cargo run` puts the GUI in a kill-on-close job). If the job does
///   not allow breakaway the spawn is retried without it; the host then
///   lives only as long as that job.
/// - Unix: a new session (`setsid`), so it survives the terminal and the
///   GUI's process group.
///
/// stdio is null, the working dir is the data root (so the GUI's cwd is not
/// kept busy), and `AGENTDECK_HOME` is passed so the host uses the same data
/// root as the GUI.
pub fn spawn_detached_host(exe: &std::path::Path, paths: &AppPaths) -> io::Result<u32> {
    use std::process::{Command, Stdio};
    paths.ensure().map_err(io::Error::other)?;
    let build = || {
        let mut cmd = Command::new(exe);
        cmd.arg("--host")
            .env(HOME_ENV, &paths.root)
            .current_dir(&paths.root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if std::env::var_os(super::session::ENV_SESSION_ID).is_some() {
            // Started from a terminal of ours: do not hand that terminal's
            // account to every session.
            for name in super::profile::CONFIG_ENV {
                cmd.env_remove(name);
            }
        }
        cmd
    };
    #[cfg(windows)]
    keep_std_handles_from_host();
    #[cfg(windows)]
    let child = {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        let base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
        match build()
            .creation_flags(base | CREATE_BREAKAWAY_FROM_JOB)
            .spawn()
        {
            Ok(child) => child,
            Err(err) => {
                tracing::warn!("host spawn with job breakaway failed ({err}); retrying without");
                build().creation_flags(base).spawn()?
            }
        }
    };
    #[cfg(unix)]
    let child = {
        use std::os::unix::process::CommandExt;
        let mut cmd = build();
        // SAFETY: setsid is async-signal-safe and the closure touches nothing
        // else.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        cmd.spawn()?
    };
    #[cfg(not(any(windows, unix)))]
    let child = build().spawn()?;
    let pid = child.id();
    // Reap it when it exits so no zombie is left behind on Unix.
    std::thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
    });
    Ok(pid)
}
