//! Native host daemon (`agentdeck --host`) and its wire protocol.
//!
//! The host is the same executable started detached. It owns session PTYs,
//! keeps a scrollback ring buffer per session ([`SCROLLBACK_BYTES`]) that is
//! replayed on attach, and serves the GUI over loopback TCP. The GUI-side
//! client is `core::host_client`.
//!
//! Discovery: on startup the host takes an exclusive lock on
//! `~/.agentdeck/host.lock` (single instance), binds `127.0.0.1:0`,
//! generates a random token (UUID v4, 122 bits of randomness) and writes
//! [`HostInfo`] to `~/.agentdeck/host.json` (mode 0600 on Unix). The GUI
//! reads that file, connects and authenticates; if anything fails it starts
//! a new host and retries.
//!
//! # Framing
//!
//! Every message in both directions is one frame:
//!
//! ```text
//! u32 big-endian LEN | u8 KIND | LEN-1 bytes PAYLOAD
//! ```
//!
//! `KIND` is [`FrameKind::Control`] (payload = UTF-8 JSON of [`ClientMsg`]
//! or [`HostMsg`]) or [`FrameKind::Data`] (payload = raw terminal bytes).
//! `LEN` includes the kind byte and is at most [`MAX_FRAME_LEN`].
//!
//! # Connections
//!
//! Every connection starts with `Hello { token, protocol }`; the host answers
//! `HelloOk`, or `Error` and closes. After that a connection is either:
//!
//! - a **control** connection: request/response pairs correlated by `reqId`
//!   (`create`, `list`, `exists`, `kill`, `rename`, `shutdown`), or
//! - an **attach** connection: the first request is `attach`. The host replies
//!   `attached`, sends the scrollback replay as Data frames, then live output
//!   as Data frames. The client sends input as Data frames and `resize` /
//!   `detach` as Control frames. When the process exits the host sends a
//!   short "process exited" line, then `exited`, and closes. Closing the
//!   socket equals `detach`. Any number of attach connections may share a
//!   session.
//!
//! # Session lifetime
//!
//! A session whose process exits stays listed (`alive: false`, with its exit
//! code and replay) until `kill` or a `create` with the same name replaces
//! it. `kill` stops the process tree and forgets the session. The host exits
//! by itself after [`DEFAULT_IDLE_SECS`] with no live session and no client,
//! and never otherwise (except `shutdown`).

use std::collections::{HashMap, VecDeque};
use std::io::{self, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::config::AppPaths;
use super::error::{AppError, AppResult, ErrorCode};
use super::pty::{PtyBackend, PtyHandle, PtySize, PtySpawn};

/// Protocol version spoken by this build. Bump on breaking changes; the GUI
/// restarts a host that speaks a different version once no sessions run.
pub const PROTOCOL_VERSION: u32 = 1;

/// Maximum frame length (kind byte + payload).
pub const MAX_FRAME_LEN: usize = 1024 * 1024;

/// Per-session scrollback ring buffer size kept by the host.
pub const SCROLLBACK_BYTES: usize = 256 * 1024;

/// Contents of `~/.agentdeck/host.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    /// Loopback TCP port (the host always binds 127.0.0.1).
    pub port: u16,
    /// Shared secret the client must present in `Hello`.
    pub token: String,
    /// Host process id, used to detect a stale file.
    pub pid: u32,
}

/// Frame kind byte.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    Control = 1,
    Data = 2,
}

impl FrameKind {
    pub fn from_byte(b: u8) -> Option<Self> {
        match b {
            1 => Some(Self::Control),
            2 => Some(Self::Data),
            _ => None,
        }
    }
}

/// Spawn request sent to the host (serializable form of `BackendSpawn`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSpawn {
    pub name: String,
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

/// One session as reported by the host.
///
/// `spec`, `lastOutputMs` and `tail` are additive protocol v1 fields
/// (absent from older hosts, hence `serde(default)`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSessionInfo {
    pub name: String,
    pub alive: bool,
    pub pid: Option<u32>,
    /// Unix time the host spawned it.
    pub created: i64,
    pub exit_code: Option<i32>,
    /// The spawn request (cwd and HuddlePane env vars), used to re-adopt a
    /// session that is missing from `sessions.json`.
    #[serde(default)]
    pub spec: Option<HostSpawn>,
    /// Unix time in ms of the last output that was not input echo.
    #[serde(default)]
    pub last_output_ms: Option<i64>,
    /// Last ~1.5 KB of output as plain text (ANSI stripped), for the
    /// "waiting for approval" heuristic.
    #[serde(default)]
    pub tail: Option<String>,
}

/// Client -> host control messages. JSON: `{"op":"create","reqId":1,...}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ClientMsg {
    Hello {
        token: String,
        protocol: u32,
    },
    Create {
        req_id: u64,
        spec: HostSpawn,
    },
    List {
        req_id: u64,
    },
    Exists {
        req_id: u64,
        name: String,
    },
    Kill {
        req_id: u64,
        name: String,
    },
    Rename {
        req_id: u64,
        name: String,
        new_name: String,
    },
    /// Ask the host to exit once it has no live sessions (or now if `force`).
    Shutdown {
        req_id: u64,
        force: bool,
    },
    /// Turns this connection into an attach connection.
    Attach {
        name: String,
        cols: u16,
        rows: u16,
    },
    Resize {
        cols: u16,
        rows: u16,
    },
    Detach,
}

/// Host -> client control messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HostMsg {
    HelloOk {
        pid: u32,
        protocol: u32,
        version: String,
    },
    Ok {
        req_id: u64,
    },
    Sessions {
        req_id: u64,
        sessions: Vec<HostSessionInfo>,
    },
    Exists {
        req_id: u64,
        exists: bool,
    },
    Error {
        req_id: Option<u64>,
        error: AppError,
    },
    Attached {
        name: String,
    },
    Exited {
        name: String,
        code: Option<i32>,
    },
}

/// Encode one frame.
pub fn encode_frame(kind: FrameKind, payload: &[u8]) -> io::Result<Vec<u8>> {
    let len = payload.len() + 1;
    if len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "frame too large",
        ));
    }
    let mut out = Vec::with_capacity(4 + len);
    out.extend_from_slice(&(len as u32).to_be_bytes());
    out.push(kind as u8);
    out.extend_from_slice(payload);
    Ok(out)
}

/// Write one frame to a blocking writer.
pub fn write_frame<W: Write>(w: &mut W, kind: FrameKind, payload: &[u8]) -> io::Result<()> {
    w.write_all(&encode_frame(kind, payload)?)
}

/// Read one frame from a blocking reader.
pub fn read_frame<R: Read>(r: &mut R) -> io::Result<(FrameKind, Vec<u8>)> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf)?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "bad frame length",
        ));
    }
    let mut kind = [0u8; 1];
    r.read_exact(&mut kind)?;
    let kind = FrameKind::from_byte(kind[0])
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "bad frame kind"))?;
    let mut payload = vec![0u8; len - 1];
    r.read_exact(&mut payload)?;
    Ok((kind, payload))
}

/// Read `host.json` if present.
pub fn read_host_info(paths: &AppPaths) -> AppResult<Option<HostInfo>> {
    match std::fs::read_to_string(paths.host_file()) {
        Ok(text) => Ok(Some(serde_json::from_str(&text)?)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// Default idle timeout of the host, overridable with
/// `AGENTDECK_HOST_IDLE_SECS`.
pub const DEFAULT_IDLE_SECS: u64 = 600;

/// Output within this window after input is treated as echo, not activity.
const ECHO_WINDOW_MS: i64 = 250;

/// Output within this window after the session starts, after a client
/// attaches and after a resize is treated as a repaint, not activity: the
/// shell banner, ConPTY redrawing the screen and the like.
pub(super) const REPAINT_WINDOW_MS: i64 = 1000;

/// Whether output at `now` counts as activity for the status heuristic.
pub(super) fn counts_as_activity(now: i64, last_input_ms: i64, quiet_until_ms: i64) -> bool {
    now - last_input_ms > ECHO_WINDOW_MS && now >= quiet_until_ms
}

/// A client must complete the `hello` handshake within this time. After
/// that, connections may stay idle forever (an attached terminal where
/// nobody types for an hour is normal).
#[cfg(not(test))]
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
const HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(300);

/// Queue depth (chunks) per attachment. A client that falls this far behind
/// is disconnected; it can re-attach and gets the replay.
const SUB_QUEUE: usize = 4096;

/// Current time in ms since the Unix epoch.
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Constant-time byte comparison (for the token).
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Fixed-capacity byte ring keeping the most recent output of a session.
#[derive(Debug)]
pub struct RingBuffer {
    buf: VecDeque<u8>,
    cap: usize,
    truncated: bool,
}

impl RingBuffer {
    pub fn new(cap: usize) -> Self {
        Self {
            buf: VecDeque::with_capacity(cap.min(64 * 1024)),
            cap,
            truncated: false,
        }
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn push(&mut self, data: &[u8]) {
        if data.len() >= self.cap {
            self.buf.clear();
            self.buf.extend(&data[data.len() - self.cap..]);
            self.truncated = true;
            return;
        }
        let overflow = (self.buf.len() + data.len()).saturating_sub(self.cap);
        if overflow > 0 {
            self.buf.drain(..overflow);
            self.truncated = true;
        }
        self.buf.extend(data);
    }

    /// Contents for replay. Once old data has been dropped, the replay
    /// starts after the first newline so it does not begin in the middle of
    /// an escape sequence or a UTF-8 character.
    pub fn snapshot(&self) -> Vec<u8> {
        let v: Vec<u8> = self.buf.iter().copied().collect();
        if !self.truncated {
            return v;
        }
        let window = v.len().min(4096);
        match v[..window].iter().position(|&b| b == b'\n') {
            Some(i) => v[i + 1..].to_vec(),
            None => v,
        }
    }

    /// Last `n` bytes as lossy UTF-8.
    pub fn tail(&self, n: usize) -> String {
        let start = self.buf.len().saturating_sub(n);
        let bytes: Vec<u8> = self.buf.range(start..).copied().collect();
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

/// Remove terminal *queries* (cursor position and device attribute requests,
/// mode and color queries, window reports) from output. Used for the replay
/// buffer and for every attachment but the first, so a query is answered
/// exactly once and never again when old output is replayed. Incomplete
/// sequences at the end of a chunk are kept as they are.
pub fn strip_queries(data: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    if !data.contains(&0x1b) {
        return std::borrow::Cow::Borrowed(data);
    }
    let mut out = Vec::with_capacity(data.len());
    let mut i = 0;
    while i < data.len() {
        if data[i] == 0x1b && i + 1 < data.len() {
            match data[i + 1] {
                b'[' => {
                    // CSI: params 0x30-0x3f, intermediates 0x20-0x2f, final 0x40-0x7e.
                    let mut j = i + 2;
                    while j < data.len() && (0x30..=0x3f).contains(&data[j]) {
                        j += 1;
                    }
                    let params = &data[i + 2..j];
                    let inter_start = j;
                    while j < data.len() && (0x20..=0x2f).contains(&data[j]) {
                        j += 1;
                    }
                    let inter = &data[inter_start..j];
                    if j < data.len() && (0x40..=0x7e).contains(&data[j]) {
                        if is_query_csi(params, inter, data[j]) {
                            i = j + 1;
                            continue;
                        }
                        out.extend_from_slice(&data[i..=j]);
                        i = j + 1;
                        continue;
                    }
                }
                b']' => {
                    // OSC, terminated by BEL or ESC \
                    let mut j = i + 2;
                    let mut end = None;
                    while j < data.len() {
                        if data[j] == 0x07 {
                            end = Some(j + 1);
                            break;
                        }
                        if data[j] == 0x1b && j + 1 < data.len() && data[j + 1] == b'\\' {
                            end = Some(j + 2);
                            break;
                        }
                        j += 1;
                    }
                    if let Some(end) = end {
                        let body = &data[i + 2..end];
                        if body.windows(2).any(|w| w == b";?") {
                            i = end;
                            continue;
                        }
                        out.extend_from_slice(&data[i..end]);
                        i = end;
                        continue;
                    }
                }
                _ => {}
            }
        }
        out.push(data[i]);
        i += 1;
    }
    std::borrow::Cow::Owned(out)
}

fn is_query_csi(params: &[u8], inter: &[u8], fin: u8) -> bool {
    match fin {
        b'n' | b'c' => true,
        b'p' => inter.contains(&b'$'),
        b'q' => params.first() == Some(&b'>'),
        b'u' => params == b"?",
        b't' => {
            let first: String = params
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .map(|&b| b as char)
                .collect();
            matches!(
                first.as_str(),
                "11" | "13" | "14" | "15" | "16" | "18" | "19" | "20" | "21"
            )
        }
        _ => false,
    }
}

/// Encode and write a control message.
pub fn write_control<W: Write, T: Serialize>(w: &mut W, msg: &T) -> io::Result<()> {
    let json = serde_json::to_vec(msg).map_err(io::Error::other)?;
    write_frame(w, FrameKind::Control, &json)
}

enum SubMsg {
    Data(Vec<u8>),
    Exited(Option<i32>),
}

/// A live subscription: its id and the receiving end of its queue.
type Subscription = (u64, Receiver<SubMsg>);

struct Sub {
    id: u64,
    tx: SyncSender<SubMsg>,
}

struct SessState {
    ring: RingBuffer,
    subs: Vec<Sub>,
    next_sub: u64,
    alive: bool,
    exit_code: Option<i32>,
    last_output_ms: Option<i64>,
    last_input_ms: i64,
    /// Output before this time is a repaint, see [`REPAINT_WINDOW_MS`].
    quiet_until_ms: i64,
    killed: bool,
}

struct HostSession {
    name: Mutex<String>,
    spec: HostSpawn,
    created: i64,
    pid: Option<u32>,
    handle: Mutex<Box<dyn PtyHandle>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    state: Mutex<SessState>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl HostSession {
    fn is_alive(&self) -> bool {
        lock(&self.state).alive
    }

    fn info(&self) -> HostSessionInfo {
        let st = lock(&self.state);
        HostSessionInfo {
            name: lock(&self.name).clone(),
            alive: st.alive,
            pid: self.pid,
            created: self.created,
            exit_code: st.exit_code,
            spec: Some(self.spec.clone()),
            last_output_ms: st.last_output_ms,
            tail: Some(st.ring.tail(1500)),
        }
    }

    fn on_output(&self, chunk: &[u8]) {
        let now = now_ms();
        let mut answer_dsr = false;
        {
            let mut st = lock(&self.state);
            if counts_as_activity(now, st.last_input_ms, st.quiet_until_ms) {
                st.last_output_ms = Some(now);
            }
            let filtered = strip_queries(chunk);
            st.ring.push(&filtered);
            if st.subs.is_empty() {
                // Nobody can answer a cursor position request (ConPTY sends
                // one at startup and waits for it): answer it ourselves.
                answer_dsr = chunk.windows(4).any(|w| w == b"\x1b[6n");
            } else {
                let mut first = true;
                st.subs.retain(|s| {
                    let data = if first {
                        chunk.to_vec()
                    } else {
                        filtered.to_vec()
                    };
                    first = false;
                    match s.tx.try_send(SubMsg::Data(data)) {
                        Ok(()) => true,
                        Err(TrySendError::Full(_)) => {
                            tracing::warn!("attachment {} fell behind; disconnecting it", s.id);
                            false
                        }
                        Err(TrySendError::Disconnected(_)) => false,
                    }
                });
            }
        }
        if answer_dsr {
            self.write_raw(b"\x1b[1;1R");
        }
    }

    fn write_raw(&self, data: &[u8]) {
        if let Some(w) = lock(&self.writer).as_mut() {
            let _ = w.write_all(data);
            let _ = w.flush();
        }
    }

    fn write_input(&self, data: &[u8]) {
        lock(&self.state).last_input_ms = now_ms();
        self.write_raw(data);
    }

    fn resize(&self, cols: u16, rows: u16) {
        if cols == 0 || rows == 0 || !self.is_alive() {
            return;
        }
        self.quiet_for_repaint();
        if let Err(err) = lock(&self.handle).resize(PtySize { cols, rows }) {
            tracing::debug!("resize failed: {err}");
        }
    }

    /// Ignore output for the status heuristic for a moment, see
    /// [`REPAINT_WINDOW_MS`].
    fn quiet_for_repaint(&self) {
        lock(&self.state).quiet_until_ms = now_ms() + REPAINT_WINDOW_MS;
    }

    fn kill(&self) {
        lock(&self.state).killed = true;
        let _ = lock(&self.handle).kill();
    }

    fn finish(&self, code: Option<i32>) {
        let mut st = lock(&self.state);
        if !st.alive {
            return;
        }
        st.alive = false;
        st.exit_code = code;
        let msg = if st.killed {
            "\r\n\x1b[90m[agentdeck] Session stopped.\x1b[0m\r\n".to_string()
        } else {
            let code = code.map_or_else(|| "unknown".to_string(), |c| c.to_string());
            format!(
                "\r\n\x1b[90m[agentdeck] Process exited with code {code}. Restart the session to run it again.\x1b[0m\r\n"
            )
        };
        st.ring.push(msg.as_bytes());
        for sub in st.subs.drain(..) {
            let _ = sub.tx.try_send(SubMsg::Data(msg.clone().into_bytes()));
            let _ = sub.tx.try_send(SubMsg::Exited(code));
        }
        *lock(&self.writer) = None;
    }

    /// Snapshot the replay and, if alive, register a live subscriber.
    fn subscribe(&self) -> (Vec<u8>, Option<Subscription>, Option<i32>) {
        let mut st = lock(&self.state);
        st.quiet_until_ms = now_ms() + REPAINT_WINDOW_MS;
        let replay = st.ring.snapshot();
        if !st.alive {
            return (replay, None, st.exit_code);
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(SUB_QUEUE);
        st.next_sub += 1;
        let id = st.next_sub;
        st.subs.push(Sub { id, tx });
        (replay, Some((id, rx)), None)
    }

    fn unsubscribe(&self, id: u64) {
        lock(&self.state).subs.retain(|s| s.id != id);
    }
}

/// Tunables of a host instance.
#[derive(Debug, Clone)]
pub struct HostOptions {
    /// Exit after this long with no live session and no client.
    pub idle_timeout: Duration,
    /// How often the idle check runs.
    pub check_interval: Duration,
}

impl Default for HostOptions {
    fn default() -> Self {
        let secs = std::env::var("AGENTDECK_HOST_IDLE_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_IDLE_SECS);
        Self {
            idle_timeout: Duration::from_secs(secs),
            check_interval: Duration::from_secs(5).min(Duration::from_secs(secs.max(1))),
        }
    }
}

struct HostState {
    paths: AppPaths,
    info: HostInfo,
    pty: Arc<dyn PtyBackend>,
    sessions: Mutex<HashMap<String, Arc<HostSession>>>,
    connections: AtomicUsize,
    shutdown: AtomicBool,
    conn_ids: AtomicU64,
}

impl HostState {
    fn get(&self, name: &str) -> Option<Arc<HostSession>> {
        lock(&self.sessions).get(name).cloned()
    }

    fn alive_count(&self) -> usize {
        lock(&self.sessions)
            .values()
            .filter(|s| s.is_alive())
            .count()
    }

    fn request_shutdown(&self) {
        if self.shutdown.swap(true, Ordering::SeqCst) {
            return;
        }
        // Wake the blocking accept().
        let _ = TcpStream::connect_timeout(
            &([127, 0, 0, 1], self.info.port).into(),
            Duration::from_millis(500),
        );
    }

    fn spawn_session(self: &Arc<Self>, spec: HostSpawn) -> AppResult<Arc<HostSession>> {
        let pspec = PtySpawn {
            program: spec.program.clone(),
            args: spec.args.clone(),
            env: spec.env.clone(),
            env_remove: super::launch::PARENT_AGENT_ENV
                .iter()
                .map(|s| s.to_string())
                .collect(),
            cwd: spec.cwd.clone().into(),
            size: PtySize {
                cols: spec.cols,
                rows: spec.rows,
            },
        };
        let mut handle = self.pty.spawn(&pspec)?;
        let reader = handle.take_reader();
        let writer = handle.take_writer();
        let waiter = handle.take_waiter();
        let sess = Arc::new(HostSession {
            name: Mutex::new(spec.name.clone()),
            created: chrono::Utc::now().timestamp(),
            pid: handle.pid(),
            spec,
            handle: Mutex::new(handle),
            writer: Mutex::new(writer),
            state: Mutex::new(SessState {
                ring: RingBuffer::new(SCROLLBACK_BYTES),
                subs: Vec::new(),
                next_sub: 0,
                alive: true,
                exit_code: None,
                last_output_ms: None,
                last_input_ms: 0,
                quiet_until_ms: now_ms() + REPAINT_WINDOW_MS,
                killed: false,
            }),
        });
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        if let Some(mut reader) = reader {
            let s = Arc::clone(&sess);
            std::thread::Builder::new()
                .name("host-pty-reader".into())
                .spawn(move || {
                    let mut buf = vec![0u8; 64 * 1024];
                    loop {
                        match reader.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => s.on_output(&buf[..n]),
                        }
                    }
                    let _ = done_tx.send(());
                })?;
        }
        let s = Arc::clone(&sess);
        std::thread::Builder::new()
            .name("host-pty-waiter".into())
            .spawn(move || {
                let code = waiter.and_then(|w| w.wait());
                // Close the master so the reader drains and sees EOF
                // (required for ConPTY), then wait for it briefly so the
                // final output lands before the exit notice.
                lock(&s.handle).close();
                let _ = done_rx.recv_timeout(Duration::from_secs(3));
                s.finish(code);
            })?;
        Ok(sess)
    }

    fn handle_request(self: &Arc<Self>, msg: ClientMsg) -> (HostMsg, bool) {
        match msg {
            ClientMsg::Create { req_id, spec } => {
                let name = spec.name.clone();
                if let Some(existing) = self.get(&name) {
                    if existing.is_alive() {
                        return (
                            err_msg(
                                Some(req_id),
                                AppError::new(
                                    ErrorCode::SessionNameClash,
                                    format!("A session named {name} is already running."),
                                ),
                            ),
                            false,
                        );
                    }
                    lock(&self.sessions).remove(&name);
                }
                match self.spawn_session(spec) {
                    Ok(sess) => {
                        tracing::info!("created session {name} pid {:?}", sess.pid);
                        lock(&self.sessions).insert(name, sess);
                        (HostMsg::Ok { req_id }, false)
                    }
                    Err(err) => (err_msg(Some(req_id), err), false),
                }
            }
            ClientMsg::List { req_id } => {
                let mut sessions: Vec<HostSessionInfo> =
                    lock(&self.sessions).values().map(|s| s.info()).collect();
                sessions.sort_by(|a, b| a.created.cmp(&b.created).then(a.name.cmp(&b.name)));
                (HostMsg::Sessions { req_id, sessions }, false)
            }
            ClientMsg::Exists { req_id, name } => (
                HostMsg::Exists {
                    req_id,
                    exists: self.get(&name).is_some(),
                },
                false,
            ),
            ClientMsg::Kill { req_id, name } => {
                if let Some(sess) = lock(&self.sessions).remove(&name) {
                    tracing::info!("killing session {name}");
                    sess.kill();
                }
                (HostMsg::Ok { req_id }, false)
            }
            ClientMsg::Rename {
                req_id,
                name,
                new_name,
            } => {
                let mut map = lock(&self.sessions);
                if map.contains_key(&new_name) {
                    return (
                        err_msg(
                            Some(req_id),
                            AppError::new(
                                ErrorCode::SessionNameClash,
                                format!("A session named {new_name} already exists."),
                            ),
                        ),
                        false,
                    );
                }
                match map.remove(&name) {
                    Some(sess) => {
                        *lock(&sess.name) = new_name.clone();
                        map.insert(new_name, sess);
                        (HostMsg::Ok { req_id }, false)
                    }
                    None => (
                        err_msg(Some(req_id), AppError::session_not_found(&name)),
                        false,
                    ),
                }
            }
            ClientMsg::Shutdown { req_id, force } => {
                let alive = self.alive_count();
                if alive > 0 && !force {
                    return (
                        err_msg(
                            Some(req_id),
                            AppError::host_unavailable(format!(
                                "The session host still runs {alive} session(s); stop them first."
                            )),
                        ),
                        false,
                    );
                }
                (HostMsg::Ok { req_id }, true)
            }
            ClientMsg::Hello { .. }
            | ClientMsg::Attach { .. }
            | ClientMsg::Resize { .. }
            | ClientMsg::Detach => (
                err_msg(
                    None,
                    AppError::internal("Unexpected message on a control connection."),
                ),
                false,
            ),
        }
    }

    fn kill_all(&self) {
        let sessions: Vec<Arc<HostSession>> =
            lock(&self.sessions).drain().map(|(_, s)| s).collect();
        for s in sessions {
            s.kill();
        }
    }
}

fn err_msg(req_id: Option<u64>, error: AppError) -> HostMsg {
    HostMsg::Error { req_id, error }
}

fn handle_conn(state: Arc<HostState>, stream: TcpStream) -> io::Result<()> {
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut writer = stream.try_clone()?;

    let (kind, payload) = read_frame(&mut reader)?;
    let hello = (kind == FrameKind::Control)
        .then(|| serde_json::from_slice::<ClientMsg>(&payload).ok())
        .flatten();
    match hello {
        Some(ClientMsg::Hello { token, protocol }) => {
            if !ct_eq(token.as_bytes(), state.info.token.as_bytes()) {
                tracing::warn!("rejected a client with a wrong token");
                write_control(
                    &mut writer,
                    &err_msg(
                        None,
                        AppError::host_unavailable("Authentication with the session host failed."),
                    ),
                )?;
                return Ok(());
            }
            if protocol != PROTOCOL_VERSION {
                write_control(
                    &mut writer,
                    &err_msg(
                        None,
                        AppError::host_unavailable(format!(
                            "The running session host speaks protocol {PROTOCOL_VERSION}, this app speaks {protocol}. Stop all sessions and restart HuddlePane."
                        )),
                    ),
                )?;
                return Ok(());
            }
        }
        _ => {
            write_control(
                &mut writer,
                &err_msg(
                    None,
                    AppError::host_unavailable("Expected a hello message."),
                ),
            )?;
            return Ok(());
        }
    }
    write_control(
        &mut writer,
        &HostMsg::HelloOk {
            pid: std::process::id(),
            protocol: PROTOCOL_VERSION,
            version: env!("CARGO_PKG_VERSION").to_string(),
        },
    )?;
    // Clear the handshake timeout on the handle that reads. On Windows a
    // cloned socket handle keeps its own SO_RCVTIMEO, so clearing it on
    // `stream` alone left a 10 s timeout on `reader`: every attachment
    // whose user did not type for 10 s was disconnected.
    reader.get_ref().set_read_timeout(None)?;
    stream.set_read_timeout(None)?;

    loop {
        let (kind, payload) = match read_frame(&mut reader) {
            Ok(f) => f,
            Err(_) => return Ok(()),
        };
        if kind != FrameKind::Control {
            continue;
        }
        let msg: ClientMsg = match serde_json::from_slice(&payload) {
            Ok(m) => m,
            Err(err) => {
                write_control(
                    &mut writer,
                    &err_msg(None, AppError::internal(format!("Bad request: {err}."))),
                )?;
                continue;
            }
        };
        if let ClientMsg::Attach { name, cols, rows } = msg {
            return handle_attach(&state, reader, writer, &stream, name, cols, rows);
        }
        let (reply, shutdown) = state.handle_request(msg);
        write_control(&mut writer, &reply)?;
        if shutdown {
            tracing::info!("shutdown requested by a client");
            state.request_shutdown();
            return Ok(());
        }
    }
}

fn handle_attach(
    state: &Arc<HostState>,
    mut reader: BufReader<TcpStream>,
    mut writer: TcpStream,
    stream: &TcpStream,
    name: String,
    cols: u16,
    rows: u16,
) -> io::Result<()> {
    let Some(sess) = state.get(&name) else {
        write_control(
            &mut writer,
            &err_msg(
                None,
                AppError::new(
                    ErrorCode::SessionNotFound,
                    "This session is not running. Restart it to run it again.",
                ),
            ),
        )?;
        return Ok(());
    };
    sess.resize(cols, rows);
    let (replay, sub, exit_code) = sess.subscribe();
    let sub_id = sub.as_ref().map(|(id, _)| *id);
    let attach_name = name.clone();
    std::thread::Builder::new()
        .name("host-attach-writer".into())
        .spawn(move || {
            let result = (|| -> io::Result<()> {
                write_control(
                    &mut writer,
                    &HostMsg::Attached {
                        name: attach_name.clone(),
                    },
                )?;
                for chunk in replay.chunks(MAX_FRAME_LEN - 1) {
                    write_frame(&mut writer, FrameKind::Data, chunk)?;
                }
                match sub {
                    None => {
                        write_control(
                            &mut writer,
                            &HostMsg::Exited {
                                name: attach_name.clone(),
                                code: exit_code,
                            },
                        )?;
                    }
                    Some((_, rx)) => {
                        for msg in rx {
                            match msg {
                                SubMsg::Data(d) => {
                                    for chunk in d.chunks(MAX_FRAME_LEN - 1) {
                                        write_frame(&mut writer, FrameKind::Data, chunk)?;
                                    }
                                }
                                SubMsg::Exited(code) => {
                                    write_control(
                                        &mut writer,
                                        &HostMsg::Exited {
                                            name: attach_name.clone(),
                                            code,
                                        },
                                    )?;
                                    break;
                                }
                            }
                        }
                    }
                }
                Ok(())
            })();
            if let Err(err) = result {
                tracing::debug!("attach writer ended: {err}");
            }
            let _ = writer.shutdown(Shutdown::Both);
        })?;

    while let Ok((kind, payload)) = read_frame(&mut reader) {
        match kind {
            FrameKind::Data => sess.write_input(&payload),
            FrameKind::Control => match serde_json::from_slice::<ClientMsg>(&payload) {
                Ok(ClientMsg::Resize { cols, rows }) => sess.resize(cols, rows),
                Ok(ClientMsg::Detach) => break,
                _ => {}
            },
        }
    }
    if let Some(id) = sub_id {
        sess.unsubscribe(id);
    }
    let _ = stream.shutdown(Shutdown::Both);
    Ok(())
}

/// A bound host: the listener and `host.json` exist, nothing is served yet.
pub struct HostServer {
    listener: TcpListener,
    state: Arc<HostState>,
}

impl HostServer {
    /// Bind `127.0.0.1:0`, create the token and write `host.json`.
    pub fn bind(paths: &AppPaths, pty: Arc<dyn PtyBackend>) -> AppResult<Self> {
        paths.ensure()?;
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let info = HostInfo {
            port,
            token: uuid::Uuid::new_v4().simple().to_string(),
            pid: std::process::id(),
        };
        super::fsutil::write_private(&paths.host_file(), &serde_json::to_vec_pretty(&info)?)?;
        Ok(Self {
            listener,
            state: Arc::new(HostState {
                paths: paths.clone(),
                info,
                pty,
                sessions: Mutex::new(HashMap::new()),
                connections: AtomicUsize::new(0),
                shutdown: AtomicBool::new(false),
                conn_ids: AtomicU64::new(0),
            }),
        })
    }

    pub fn info(&self) -> &HostInfo {
        &self.state.info
    }

    /// Serve until shutdown (idle timeout or a `shutdown` request). Kills
    /// any remaining session and removes `host.json` if it is still ours.
    pub fn serve(self, opts: HostOptions) -> AppResult<()> {
        let state = Arc::clone(&self.state);
        tracing::info!(
            "host {} listening on 127.0.0.1:{} (pid {}, idle timeout {:?})",
            env!("CARGO_PKG_VERSION"),
            state.info.port,
            state.info.pid,
            opts.idle_timeout
        );
        {
            let state = Arc::clone(&state);
            std::thread::Builder::new()
                .name("host-idle".into())
                .spawn(move || {
                    let mut last_busy = Instant::now();
                    while !state.shutdown.load(Ordering::SeqCst) {
                        std::thread::sleep(opts.check_interval);
                        let busy =
                            state.connections.load(Ordering::SeqCst) > 0 || state.alive_count() > 0;
                        if busy {
                            last_busy = Instant::now();
                        } else if last_busy.elapsed() >= opts.idle_timeout {
                            tracing::info!("idle for {:?}; exiting", opts.idle_timeout);
                            state.request_shutdown();
                        }
                    }
                })?;
        }
        for conn in self.listener.incoming() {
            if state.shutdown.load(Ordering::SeqCst) {
                break;
            }
            let Ok(stream) = conn else { continue };
            let st = Arc::clone(&state);
            st.connections.fetch_add(1, Ordering::SeqCst);
            let id = st.conn_ids.fetch_add(1, Ordering::SeqCst);
            let spawned = std::thread::Builder::new()
                .name(format!("host-conn-{id}"))
                .spawn(move || {
                    if let Err(err) = handle_conn(Arc::clone(&st), stream) {
                        tracing::debug!("connection {id} ended: {err}");
                    }
                    st.connections.fetch_sub(1, Ordering::SeqCst);
                });
            if spawned.is_err() {
                state.connections.fetch_sub(1, Ordering::SeqCst);
            }
        }
        state.kill_all();
        if let Ok(Some(current)) = read_host_info(&state.paths)
            && current.token == state.info.token
        {
            let _ = std::fs::remove_file(state.paths.host_file());
        }
        tracing::info!("host stopped");
        Ok(())
    }
}

/// A host served on a background thread of this process (tests, tools).
pub struct HostThread {
    pub info: HostInfo,
    state: Arc<HostState>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl HostThread {
    pub fn start(paths: &AppPaths, pty: Arc<dyn PtyBackend>, opts: HostOptions) -> AppResult<Self> {
        let server = HostServer::bind(paths, pty)?;
        let info = server.info().clone();
        let state = Arc::clone(&server.state);
        let thread = std::thread::Builder::new()
            .name("host-accept".into())
            .spawn(move || {
                if let Err(err) = server.serve(opts) {
                    tracing::error!("host: {err}");
                }
            })?;
        Ok(Self {
            info,
            state,
            thread: Some(thread),
        })
    }

    /// Whether the host has shut down (idle timeout or `shutdown`).
    pub fn is_stopped(&self) -> bool {
        self.state.shutdown.load(Ordering::SeqCst)
    }

    pub fn stop(mut self) {
        self.state.request_shutdown();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Make Ctrl+C work in the sessions' programs.
///
/// The host is started with `CREATE_NEW_PROCESS_GROUP`, which marks it as
/// ignoring Ctrl+C, and that mark is inherited by every process it creates:
/// the shells and agents in its ConPTYs then ignored the Ctrl+C that ConPTY
/// raises when the user presses Ctrl+C, so a running command could not be
/// interrupted. Clearing the mark here (it needs no console) gives children
/// normal Ctrl+C handling again.
fn enable_ctrl_c_for_children() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
        // SAFETY: a null handler with FALSE only clears this process's
        // "ignore Ctrl+C" flag; no callback is registered.
        if unsafe { SetConsoleCtrlHandler(None, 0) } == 0 {
            tracing::warn!(
                "could not re-enable Ctrl+C handling: {}",
                std::io::Error::last_os_error()
            );
        }
    }
}

/// Entry point of `agentdeck --host`. Blocks until the host shuts down.
///
/// Single instance: if another host holds `host.lock`, this returns `Ok`
/// immediately and the caller keeps using the running one.
pub fn run_host(paths: &AppPaths) -> AppResult<()> {
    paths.ensure()?;
    enable_ctrl_c_for_children();
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(paths.host_lock_file())?;
    match lock_file.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => {
            tracing::info!("another session host is already running; exiting");
            return Ok(());
        }
        Err(std::fs::TryLockError::Error(err)) => return Err(err.into()),
    }
    let server = HostServer::bind(paths, Arc::new(super::pty::PortablePtyBackend))?;
    let result = server.serve(HostOptions::default());
    drop(lock_file);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repaints_and_echo_are_not_activity() {
        let now = 1_000_000;
        // Plain output long after input and outside a repaint window.
        assert!(counts_as_activity(now, now - 5000, now - 1));
        // Echo right after a keystroke.
        assert!(!counts_as_activity(now, now - 100, 0));
        // Repaint after create, attach or resize.
        assert!(!counts_as_activity(now, 0, now + 400));
        assert!(counts_as_activity(now + 400, 0, now + 400));
    }

    #[test]
    fn frame_roundtrip() {
        let bytes = encode_frame(FrameKind::Data, b"hello").unwrap();
        assert_eq!(&bytes[..5], &[0, 0, 0, 6, 2]);
        let (kind, payload) = read_frame(&mut bytes.as_slice()).unwrap();
        assert_eq!(kind, FrameKind::Data);
        assert_eq!(payload, b"hello");
    }

    #[test]
    fn control_json_shape() {
        let msg = ClientMsg::Rename {
            req_id: 7,
            name: "a".into(),
            new_name: "b".into(),
        };
        let v = serde_json::to_value(&msg).unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "op": "rename", "reqId": 7, "name": "a", "newName": "b" })
        );
        let back: ClientMsg = serde_json::from_value(v).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn host_info_shape() {
        let v = serde_json::to_value(HostInfo {
            port: 1,
            token: "t".into(),
            pid: 2,
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "port": 1, "token": "t", "pid": 2 }));
    }

    #[test]
    fn frame_limits() {
        assert!(encode_frame(FrameKind::Data, &vec![0u8; MAX_FRAME_LEN]).is_err());
        assert!(encode_frame(FrameKind::Data, &vec![0u8; MAX_FRAME_LEN - 1]).is_ok());
        let mut bad: &[u8] = &[0, 0, 0, 0];
        assert!(read_frame(&mut bad).is_err());
        let mut bad_kind: &[u8] = &[0, 0, 0, 1, 9];
        assert!(read_frame(&mut bad_kind).is_err());
        let mut huge: &[u8] = &[0xff, 0xff, 0xff, 0xff, 1];
        assert!(read_frame(&mut huge).is_err());
        // Two frames back to back.
        let mut bytes = encode_frame(FrameKind::Control, b"{}").unwrap();
        bytes.extend(encode_frame(FrameKind::Data, b"").unwrap());
        let mut r = bytes.as_slice();
        assert_eq!(
            read_frame(&mut r).unwrap(),
            (FrameKind::Control, b"{}".to_vec())
        );
        assert_eq!(read_frame(&mut r).unwrap(), (FrameKind::Data, Vec::new()));
    }

    #[test]
    fn host_msg_json_shapes() {
        let v = serde_json::to_value(HostMsg::HelloOk {
            pid: 1,
            protocol: 1,
            version: "0.1.0".into(),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "op": "helloOk", "pid": 1, "protocol": 1, "version": "0.1.0" })
        );
        let v = serde_json::to_value(HostMsg::Error {
            req_id: None,
            error: AppError::session_not_found("x"),
        })
        .unwrap();
        assert_eq!(v["op"], "error");
        assert!(v["reqId"].is_null());
        assert_eq!(v["error"]["code"], "session_not_found");
        // Older hosts omit the additive fields.
        let info: HostSessionInfo = serde_json::from_value(serde_json::json!({
            "name": "a", "alive": true, "pid": null, "created": 1, "exitCode": null
        }))
        .unwrap();
        assert!(info.spec.is_none() && info.tail.is_none());
        let v = serde_json::to_value(ClientMsg::Detach).unwrap();
        assert_eq!(v, serde_json::json!({ "op": "detach" }));
    }

    #[test]
    fn ring_buffer_wraps() {
        let mut r = RingBuffer::new(10);
        r.push(b"abc");
        assert_eq!(r.snapshot(), b"abc");
        r.push(b"defghij");
        assert_eq!(r.len(), 10);
        r.push(b"k\nlm");
        // truncated: replay starts after the first newline
        assert_eq!(r.snapshot(), b"lm");
        r.push(&[b'x'; 25]);
        assert_eq!(r.snapshot(), vec![b'x'; 10]);
        assert_eq!(r.tail(3), "xxx");
        let mut big = RingBuffer::new(SCROLLBACK_BYTES);
        for _ in 0..100 {
            big.push(&[b'y'; 10_000]);
        }
        assert_eq!(big.len(), SCROLLBACK_BYTES);
    }

    #[test]
    fn queries_are_stripped() {
        let input = b"a\x1b[6nb\x1b[c\x1b[>0cc\x1b[?2026$pd\x1b]11;?\x07e\x1b[31mred\x1b[0m\x1b]0;title\x07\x1b[?u\x1b[14t\x1b[2J";
        let out = strip_queries(input);
        assert_eq!(
            &out[..],
            &b"abcde\x1b[31mred\x1b[0m\x1b]0;title\x07\x1b[2J"[..]
        );
        assert!(matches!(
            strip_queries(b"plain"),
            std::borrow::Cow::Borrowed(_)
        ));
        // incomplete sequence at the end is kept
        assert_eq!(&strip_queries(b"x\x1b[6")[..], b"x\x1b[6");
    }

    #[test]
    fn token_compare() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
    }

    fn connect(info: &HostInfo, token: &str) -> (TcpStream, HostMsg) {
        let mut s = TcpStream::connect(("127.0.0.1", info.port)).unwrap();
        write_control(
            &mut s,
            &ClientMsg::Hello {
                token: token.into(),
                protocol: PROTOCOL_VERSION,
            },
        )
        .unwrap();
        let (_, payload) = read_frame(&mut s).unwrap();
        let msg = serde_json::from_slice(&payload).unwrap();
        (s, msg)
    }

    fn request(s: &mut TcpStream, msg: ClientMsg) -> HostMsg {
        write_control(s, &msg).unwrap();
        let (_, payload) = read_frame(s).unwrap();
        serde_json::from_slice(&payload).unwrap()
    }

    /// Protocol over real loopback TCP with a mock PTY.
    #[test]
    fn host_protocol_with_mock_pty() {
        let tmp = crate::core::testutil::TempDir::new();
        let paths = AppPaths::at(tmp.path());
        let pty = Arc::new(super::super::pty::MockPtyBackend::new(
            b"hello from mock\r\n",
        ));
        let host = HostThread::start(&paths, pty.clone(), HostOptions::default()).unwrap();
        assert_eq!(read_host_info(&paths).unwrap().unwrap(), host.info);

        let (_, msg) = connect(&host.info, "wrong");
        assert!(matches!(msg, HostMsg::Error { .. }));

        let (mut c, msg) = connect(&host.info, &host.info.token);
        assert!(matches!(
            msg,
            HostMsg::HelloOk {
                protocol: PROTOCOL_VERSION,
                ..
            }
        ));
        let spec = HostSpawn {
            name: "agentdeck-t".into(),
            program: "prog".into(),
            args: vec!["a".into()],
            env: vec![("AGENTDECK_SESSION".into(), "id".into())],
            cwd: tmp.path().to_string_lossy().into_owned(),
            cols: 100,
            rows: 30,
        };
        assert_eq!(
            request(
                &mut c,
                ClientMsg::Create {
                    req_id: 1,
                    spec: spec.clone()
                }
            ),
            HostMsg::Ok { req_id: 1 }
        );
        assert_eq!(pty.spawns()[0].program, "prog");
        // A Claude Code that started HuddlePane must not leak into sessions.
        assert!(
            pty.spawns()[0]
                .env_remove
                .contains(&"CLAUDECODE".to_string())
        );
        assert_eq!(
            pty.spawns()[0].size,
            PtySize {
                cols: 100,
                rows: 30
            }
        );
        // The mock process exits right away; wait for the host to notice.
        let mut info = None;
        for _ in 0..100 {
            if let HostMsg::Sessions { sessions, .. } =
                request(&mut c, ClientMsg::List { req_id: 2 })
                && sessions.len() == 1
                && !sessions[0].alive
            {
                info = Some(sessions[0].clone());
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let info = info.expect("session exited");
        assert_eq!(info.exit_code, Some(0));
        assert_eq!(info.spec.as_ref().unwrap().env, spec.env);
        assert!(info.tail.unwrap().contains("hello from mock"));

        // Attach to the dead session: replay + exit notice + exited.
        let (mut a, _) = connect(&host.info, &host.info.token);
        write_control(
            &mut a,
            &ClientMsg::Attach {
                name: "agentdeck-t".into(),
                cols: 80,
                rows: 24,
            },
        )
        .unwrap();
        let (_, first) = read_frame(&mut a).unwrap();
        assert!(matches!(
            serde_json::from_slice(&first).unwrap(),
            HostMsg::Attached { .. }
        ));
        let mut data = Vec::new();
        loop {
            let (kind, payload) = read_frame(&mut a).unwrap();
            if kind == FrameKind::Data {
                data.extend(payload);
            } else {
                let msg: HostMsg = serde_json::from_slice(&payload).unwrap();
                assert_eq!(
                    msg,
                    HostMsg::Exited {
                        name: "agentdeck-t".into(),
                        code: Some(0)
                    }
                );
                break;
            }
        }
        let text = String::from_utf8_lossy(&data);
        assert!(text.contains("hello from mock"), "{text}");
        assert!(text.contains("Process exited with code 0"), "{text}");

        // Exists, rename, kill, attach to a missing session.
        assert_eq!(
            request(
                &mut c,
                ClientMsg::Exists {
                    req_id: 3,
                    name: "agentdeck-t".into()
                }
            ),
            HostMsg::Exists {
                req_id: 3,
                exists: true
            }
        );
        assert_eq!(
            request(
                &mut c,
                ClientMsg::Rename {
                    req_id: 4,
                    name: "agentdeck-t".into(),
                    new_name: "agentdeck-u".into()
                }
            ),
            HostMsg::Ok { req_id: 4 }
        );
        assert!(matches!(
            request(
                &mut c,
                ClientMsg::Rename {
                    req_id: 5,
                    name: "nope".into(),
                    new_name: "x".into()
                }
            ),
            HostMsg::Error {
                req_id: Some(5),
                ..
            }
        ));
        // A dead session with the same name is replaced by create.
        assert_eq!(
            request(
                &mut c,
                ClientMsg::Create {
                    req_id: 6,
                    spec: HostSpawn {
                        name: "agentdeck-u".into(),
                        ..spec.clone()
                    }
                }
            ),
            HostMsg::Ok { req_id: 6 }
        );
        assert_eq!(
            request(
                &mut c,
                ClientMsg::Kill {
                    req_id: 7,
                    name: "agentdeck-u".into()
                }
            ),
            HostMsg::Ok { req_id: 7 }
        );
        assert_eq!(
            request(
                &mut c,
                ClientMsg::Exists {
                    req_id: 8,
                    name: "agentdeck-u".into()
                }
            ),
            HostMsg::Exists {
                req_id: 8,
                exists: false
            }
        );
        let (mut a, _) = connect(&host.info, &host.info.token);
        write_control(
            &mut a,
            &ClientMsg::Attach {
                name: "agentdeck-u".into(),
                cols: 80,
                rows: 24,
            },
        )
        .unwrap();
        let (_, payload) = read_frame(&mut a).unwrap();
        assert!(matches!(
            serde_json::from_slice(&payload).unwrap(),
            HostMsg::Error { .. }
        ));

        assert_eq!(
            request(
                &mut c,
                ClientMsg::Shutdown {
                    req_id: 9,
                    force: false
                }
            ),
            HostMsg::Ok { req_id: 9 }
        );
        for _ in 0..100 {
            if host.is_stopped() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(host.is_stopped());
        host.stop();
        assert!(
            read_host_info(&paths).unwrap().is_none(),
            "host.json removed"
        );
    }

    /// Regression: the handshake read timeout must not apply after `hello`.
    /// It used to stay on the reading handle (Windows), so idle control and
    /// attach connections were dropped after 10 s.
    #[test]
    fn idle_connection_survives_handshake_timeout() {
        let tmp = crate::core::testutil::TempDir::new();
        let paths = AppPaths::at(tmp.path());
        let pty = Arc::new(super::super::pty::MockPtyBackend::new(b""));
        let host = HostThread::start(&paths, pty, HostOptions::default()).unwrap();
        let (mut c, msg) = connect(&host.info, &host.info.token);
        assert!(matches!(msg, HostMsg::HelloOk { .. }));
        std::thread::sleep(HANDSHAKE_TIMEOUT * 3);
        assert!(matches!(
            request(&mut c, ClientMsg::List { req_id: 1 }),
            HostMsg::Sessions { req_id: 1, .. }
        ));
        host.stop();
    }

    #[test]
    fn idle_host_exits() {
        let tmp = crate::core::testutil::TempDir::new();
        let paths = AppPaths::at(tmp.path());
        let pty = Arc::new(super::super::pty::MockPtyBackend::new(b""));
        let host = HostThread::start(
            &paths,
            pty,
            HostOptions {
                idle_timeout: Duration::from_millis(100),
                check_interval: Duration::from_millis(20),
            },
        )
        .unwrap();
        for _ in 0..200 {
            if host.is_stopped() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(host.is_stopped());
        host.stop();
    }
}
