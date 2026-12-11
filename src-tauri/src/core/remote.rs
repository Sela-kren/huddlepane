//! Sessions on other machines: the list of machines, and tmux sessions on
//! them reached over SSH.
//!
//! A remote session is a tmux session on the machine. A tab shows it by
//! running `ssh -tt <machine> tmux attach` in a local PTY, so losing the
//! connection (sleep, Wi-Fi change) ends only that ssh process. Starting,
//! listing and stopping sessions are short background `ssh` commands. The
//! command lines are in `core::ssh`.
//!
//! # What we know, and when
//!
//! An ended ssh process says nothing about the session. Only a listing that
//! the machine answered makes a session `stopped`; until then it is
//! `disconnected`. After a connection drops, the machine is listed again
//! with growing pauses ([`DELAYS_SECS`], at most [`MAX_TRIES`] times). When
//! one works the session becomes `idle`, and the frontend attaches again.
//!
//! # Locks
//!
//! Never run ssh while holding `Core`'s `ops` lock or this module's `state`
//! lock: an unreachable machine would hang the app. Commands that change a
//! machine's sessions take that machine's own lock ([`Remote::machine_lock`])
//! first, then `ops` for a moment.

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::backend::SessionStream;
use super::config::AppPaths;
use super::error::{AppError, AppResult, ErrorCode};
use super::pty::{PtyBackend, PtyHandle, PtySize, PtySpawn};
use super::runner::{CommandOutput, CommandRunner};
use super::session::{
    self, BackendKind, MAX_NAME_CHARS, Session, SessionStatus, SessionStatusEvent,
};
use super::ssh::{self, Failure, FailureKind};
use super::status::{self, StatusInputs, effective_status, strip_ansi};
use super::{Core, INITIAL_SIZE, fsutil, home_dir, host, lock, move_aside};

/// Pause before each automatic try to reach a machine again.
const DELAYS_SECS: [i64; 7] = [0, 2, 4, 8, 15, 30, 60];

/// Automatic tries before waiting for the user (about 15 minutes).
const MAX_TRIES: u32 = 20;

/// A terminal that stayed connected this long was a good connection.
const STABLE_MS: i64 = 30_000;

/// How often machines with sessions that have no open terminal are checked.
const CHECK_EVERY_MS: i64 = 120_000;

/// The ticker runs every second; a gap this long means the computer slept.
const SLEEP_GAP_MS: i64 = 30_000;

/// Longest a background command may take, connecting included.
const LIST_LIMIT: Duration = Duration::from_secs(25);
const RUN_LIMIT: Duration = Duration::from_secs(45);

/// Recent terminal output kept per session, for the status heuristics.
const TAIL_BYTES: usize = 1500;

/// Input chunks waiting for a stuck connection before typing is dropped.
const INPUT_QUEUE: usize = 1024;

/// A machine the user added.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    /// Display name, unique.
    pub name: String,
    /// `[user@]host` or an alias from the user's ssh config.
    pub destination: String,
    /// `None` = whatever ssh uses.
    #[serde(default)]
    pub port: Option<u16>,
}

/// How the connection to a machine is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkState {
    /// Not tried yet.
    Unknown,
    /// Being tried right now.
    Checking,
    Connected,
    /// Not reachable; will be tried again by itself.
    Retrying,
    /// Not reachable; waits for the user.
    Offline,
}

/// One entry of `machines_list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineInfo {
    #[serde(flatten)]
    pub machine: Machine,
    pub link: LinkState,
    /// Why it cannot be reached.
    pub message: Option<String>,
}

/// Result of `machine_test`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineCheck {
    pub reachable: bool,
    /// Why it is not reachable.
    pub message: Option<String>,
    /// ssh wants to ask something first (a password, a new host key).
    pub sign_in: bool,
    /// tmux version, `None` = not found.
    pub tmux: Option<String>,
    /// Agent -> found. Keys: claude, codex, gemini, aider.
    pub agents: BTreeMap<String, bool>,
}

/// Arguments of `remote_session_create`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteSessionRequest {
    pub machine: String,
    pub name: Option<String>,
    /// Folder on the machine. Empty = home.
    pub cwd: String,
    /// What to run there, in the user's own shell. `None` = a plain shell.
    pub command: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct MachinesFile {
    version: u32,
    machines: Vec<Machine>,
}

#[derive(Debug, Default)]
struct Link {
    up: Option<bool>,
    message: Option<String>,
    /// Automatic tries since the last good connection.
    tries: u32,
    /// When to try next (ms).
    next_try: Option<i64>,
    checking: bool,
    /// Last time it answered (ms).
    last_ok: i64,
}

impl Link {
    fn state(&self) -> LinkState {
        match self.up {
            _ if self.checking => LinkState::Checking,
            None => LinkState::Unknown,
            Some(true) => LinkState::Connected,
            Some(false) if self.next_try.is_some() => LinkState::Retrying,
            Some(false) => LinkState::Offline,
        }
    }

    fn set_up(&mut self, now: i64) {
        self.up = Some(true);
        self.message = None;
        self.next_try = None;
        self.last_ok = now;
    }

    fn set_down(&mut self, failure: &Failure, now: i64) {
        self.up = Some(false);
        self.message = Some(failure.message.clone());
        self.tries += 1;
        // A password or a changed key needs the user.
        let again = failure.kind == FailureKind::Unreachable && self.tries < MAX_TRIES;
        self.next_try = again.then(|| now + delay_ms(self.tries));
    }
}

fn delay_ms(tries: u32) -> i64 {
    DELAYS_SECS[(tries as usize).min(DELAYS_SECS.len() - 1)] * 1000
}

/// One terminal showing a remote session.
#[derive(Debug)]
struct Stream {
    started_ms: i64,
    /// Something readable came back.
    connected: bool,
    /// ssh's exit code, once it exited.
    exit: Option<i32>,
}

/// What is known about a remote session while the app runs.
#[derive(Debug, Default)]
struct Live {
    /// The machine said it is gone, or the user stopped it.
    ended: bool,
    streams: HashMap<u64, Stream>,
    /// The terminal that closed last.
    last_stream: Option<Stream>,
    last_output_ms: Option<i64>,
    last_input_ms: i64,
    /// Output before this is a repaint, not activity.
    quiet_until_ms: i64,
    tail: Vec<u8>,
}

#[derive(Debug, Default)]
struct State {
    links: HashMap<String, Link>,
    live: HashMap<String, Live>,
    last_tick_ms: Option<i64>,
}

/// Remote machines and their sessions.
pub(super) struct Remote {
    file: PathBuf,
    runner: Arc<dyn CommandRunner>,
    pty: Arc<dyn PtyBackend>,
    machines: Mutex<Vec<Machine>>,
    state: Mutex<State>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    stream_ids: AtomicU64,
}

impl Remote {
    /// Load `machines.json`. A corrupt file is moved aside.
    pub fn load(
        paths: &AppPaths,
        runner: Arc<dyn CommandRunner>,
        pty: Arc<dyn PtyBackend>,
    ) -> Self {
        let file = paths.machines_file();
        let mut machines = match fsutil::read_json::<MachinesFile>(&file) {
            Ok(f) => f.map(|f| f.machines).unwrap_or_default(),
            Err(err) => {
                tracing::warn!("machines.json unreadable ({err}); moved aside");
                move_aside(&file);
                Vec::new()
            }
        };
        // The file may have been edited by hand.
        machines.retain(|m| {
            let ok = ssh::parse_destination(&m.destination).is_ok();
            if !ok {
                tracing::warn!("ignoring a machine with an unusable address");
            }
            ok
        });
        Self {
            file,
            runner,
            pty,
            machines: Mutex::new(machines),
            state: Mutex::default(),
            locks: Mutex::default(),
            stream_ids: AtomicU64::new(0),
        }
    }

    fn machine(&self, id: &str) -> AppResult<Machine> {
        lock(&self.machines)
            .iter()
            .find(|m| m.id == id)
            .cloned()
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::MachineNotFound,
                    "That machine is no longer in the list.",
                )
            })
    }

    fn machine_of(&self, s: &Session) -> AppResult<Machine> {
        self.machine(s.machine.as_deref().unwrap_or_default())
    }

    fn save(&self, machines: &[Machine]) -> AppResult<()> {
        fsutil::write_json(
            &self.file,
            &MachinesFile {
                version: 1,
                machines: machines.to_vec(),
            },
        )
    }

    /// Held while a command changes or lists the machine's sessions, so a
    /// listing is never older than the sessions it is compared with.
    fn machine_lock(&self, id: &str) -> Arc<Mutex<()>> {
        Arc::clone(lock(&self.locks).entry(id.to_string()).or_default())
    }

    /// The system's ssh.
    fn ssh(&self) -> Result<String, Failure> {
        let found = self.runner.which("ssh").or_else(|| {
            // The OpenSSH that comes with Windows.
            let root = std::env::var_os("SystemRoot").filter(|_| cfg!(windows))?;
            let exe = PathBuf::from(root).join(r"System32\OpenSSH\ssh.exe");
            exe.is_file().then_some(exe)
        });
        found
            .map(|p| p.to_string_lossy().into_owned())
            .ok_or_else(|| {
                Failure::new(
                    FailureKind::Broken,
                    if cfg!(windows) {
                        "ssh was not found on this computer. Add \"OpenSSH Client\" in Windows Settings, under Optional features."
                    } else {
                        "ssh was not found on this computer. Install OpenSSH."
                    },
                )
            })
    }

    /// Run a script on a machine in the background.
    fn run(&self, m: &Machine, script: String, limit: Duration) -> Result<CommandOutput, Failure> {
        let broken = |e: AppError| Failure::new(FailureKind::Broken, e.message);
        // machines.json may have been edited by hand.
        let dest = ssh::parse_destination(&m.destination).map_err(broken)?;
        let ssh = self.ssh()?;
        let args = ssh::background_args(&dest, m.port, script);
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.runner
            .run_limited(&ssh, &refs, ssh::LOCAL_ENV, limit)
            .map_err(broken)?
            .ok_or_else(|| Failure::timed_out(&m.name))
    }

    /// Why a script that ran gave no usable answer.
    fn failure(m: &Machine, out: &CommandOutput) -> Failure {
        if out.stdout.contains("agentdeck:list:127") {
            Failure::new(FailureKind::Broken, no_tmux(m))
        } else if out.stdout.contains("agentdeck:list:") {
            Failure::new(
                FailureKind::Unreachable,
                format!("tmux on {} did not answer as expected.", m.name),
            )
        } else {
            Failure::from_output(&m.name, out.status, &out.stderr)
        }
    }

    /// The tmux sessions on a machine.
    fn list(&self, m: &Machine) -> Result<Vec<String>, Failure> {
        let out = self.run(m, ssh::list_script(), LIST_LIMIT)?;
        ssh::parse_list(&out.stdout).ok_or_else(|| Self::failure(m, &out))
    }

    /// Start `s` on its machine.
    fn start(&self, m: &Machine, s: &Session) -> AppResult<()> {
        let command = s.command.as_deref();
        let script = ssh::create_script(
            &s.backend_name,
            &s.id,
            &s.cwd,
            command,
            INITIAL_SIZE.cols,
            INITIAL_SIZE.rows,
        )?;
        let out = self.run(m, script, RUN_LIMIT)?;
        if ssh::has_mark(&out.stdout, "created") {
            return Ok(());
        }
        if ssh::has_mark(&out.stdout, "no-tmux") {
            return Err(AppError::new(ErrorCode::TmuxNotInstalled, no_tmux(m)));
        }
        if ssh::has_mark(&out.stdout, "no-folder") {
            return Err(AppError::io(format!(
                "The folder {} does not exist on {}.",
                s.cwd, m.name
            )));
        }
        if ssh::has_mark(&out.stdout, "no-command") {
            let program = command.and_then(ssh::program_of).unwrap_or_default();
            return Err(AppError::new(
                ErrorCode::AgentNotOnPath,
                format!(
                    "\"{program}\" was not found on {}. Install it there first.",
                    m.name
                ),
            ));
        }
        if out.status != 255
            && let Some(line) = out.stderr.lines().rev().find(|l| !l.trim().is_empty())
        {
            let line: String = line.trim().chars().take(200).collect();
            return Err(AppError::io(format!(
                "{} could not start the session: {line}",
                m.name
            )));
        }
        Err(Self::failure(m, &out).into())
    }

    /// Stop `s` on its machine. Already gone = Ok.
    fn kill(&self, m: &Machine, s: &Session) -> AppResult<()> {
        let script = ssh::kill_script(&s.backend_name, &s.id)?;
        let out = self.run(m, script, RUN_LIMIT)?;
        if ssh::has_mark(&out.stdout, "killed") {
            return Ok(());
        }
        match ssh::parse_list(&out.stdout) {
            None => Err(Self::failure(m, &out).into()),
            Some(names) if !names.contains(&s.backend_name) => Ok(()),
            Some(_) => Err(AppError::internal(format!(
                "HuddlePane did not start the tmux session \"{}\" on {}, so it left it alone.",
                s.backend_name, m.name
            ))),
        }
    }

    /// Status of a remote session, from memory only.
    pub fn status(&self, s: &Session, now: i64) -> SessionStatus {
        let st = lock(&self.state);
        let Some(live) = st.live.get(&s.id) else {
            // Nothing heard yet (the app just started).
            return if s.status == SessionStatus::Stopped {
                SessionStatus::Stopped
            } else {
                SessionStatus::Disconnected
            };
        };
        if live.ended {
            return SessionStatus::Stopped;
        }
        if live.streams.values().any(|t| t.connected) {
            let tail = String::from_utf8_lossy(&live.tail);
            return effective_status(
                &StatusInputs {
                    alive: true,
                    last_output_ms: live.last_output_ms,
                    tail: Some(&tail),
                    ..StatusInputs::default()
                },
                now,
            );
        }
        let up = s
            .machine
            .as_ref()
            .and_then(|m| st.links.get(m))
            .is_some_and(|l| l.up == Some(true));
        if up {
            SessionStatus::Idle
        } else {
            SessionStatus::Disconnected
        }
    }

    // ---- terminals -----------------------------------------------------------

    /// Show `s` in a local terminal.
    fn attach(self: &Arc<Self>, s: &Session, size: PtySize) -> AppResult<RemoteStream> {
        let m = self.machine_of(s)?;
        let dest = ssh::parse_destination(&m.destination)?;
        let args = ssh::terminal_args(&dest, m.port, ssh::attach_script(&s.backend_name)?);
        let mut handle = self.pty.spawn(&PtySpawn {
            program: self.ssh()?,
            args,
            env: vec![("TERM".into(), "xterm-256color".into())],
            env_remove: ssh::LOCAL_ENV.iter().map(|v| v.to_string()).collect(),
            cwd: home_dir(),
            size: size.sanitized(),
        })?;
        let reader = handle.take_reader();
        let writer = handle.take_writer();
        let waiter = handle.take_waiter();
        let handle = Arc::new(Mutex::new(handle));
        let id = self.stream_ids.fetch_add(1, Ordering::SeqCst);
        let now = host::now_ms();
        {
            let mut st = lock(&self.state);
            let live = st.live.entry(s.id.clone()).or_default();
            live.quiet_until_ms = now + host::REPAINT_WINDOW_MS;
            live.tail.clear();
            live.streams.insert(
                id,
                Stream {
                    started_ms: now,
                    connected: false,
                    exit: None,
                },
            );
        }
        // Write from a thread: a stuck connection must not block the caller.
        let (input, queue) = sync_channel::<Vec<u8>>(INPUT_QUEUE);
        if let Some(mut writer) = writer {
            std::thread::spawn(move || {
                for chunk in queue {
                    if writer
                        .write_all(&chunk)
                        .and_then(|()| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
            });
        }
        let exited = Arc::new(AtomicBool::new(false));
        if let Some(waiter) = waiter {
            let (remote, session) = (Arc::clone(self), s.id.clone());
            let (handle, exited) = (Arc::clone(&handle), Arc::clone(&exited));
            std::thread::spawn(move || {
                let code = waiter.wait();
                if let Some(t) = lock(&remote.state)
                    .live
                    .get_mut(&session)
                    .and_then(|l| l.streams.get_mut(&id))
                {
                    t.exit = code;
                }
                exited.store(true, Ordering::SeqCst);
                // The reader only sees the end after this (ConPTY).
                lock(&handle).close();
            });
        }
        let eof = Arc::new(AtomicBool::new(false));
        let reader = reader.map(|inner| RemoteReader {
            inner,
            remote: Arc::clone(self),
            session: s.id.clone(),
            stream: id,
            input: input.clone(),
            eof: Arc::clone(&eof),
            // ConPTY asks for the cursor position once and waits.
            answer_cursor: cfg!(windows),
        });
        Ok(RemoteStream {
            remote: Arc::clone(self),
            session: s.id.clone(),
            stream: id,
            handle,
            reader,
            input: Some(input),
            exited,
            eof,
        })
    }

    fn on_output(&self, session: &str, stream: u64, chunk: &[u8]) {
        let now = host::now_ms();
        let mut st = lock(&self.state);
        let Some(live) = st.live.get_mut(session) else {
            return;
        };
        if host::counts_as_activity(now, live.last_input_ms, live.quiet_until_ms) {
            live.last_output_ms = Some(now);
        }
        live.tail.extend_from_slice(chunk);
        let extra = live.tail.len().saturating_sub(TAIL_BYTES);
        live.tail.drain(..extra);
        if let Some(t) = live.streams.get_mut(&stream)
            && !t.connected
        {
            // A new ConPTY sends escape codes before ssh says anything.
            t.connected = !strip_ansi(&String::from_utf8_lossy(chunk))
                .trim()
                .is_empty();
        }
    }
}

fn no_tmux(m: &Machine) -> String {
    format!(
        "tmux was not found on {}. Install tmux there, then try again.",
        m.name
    )
}

/// Output of a remote terminal, watched for the status.
struct RemoteReader {
    inner: Box<dyn Read + Send>,
    remote: Arc<Remote>,
    session: String,
    stream: u64,
    input: SyncSender<Vec<u8>>,
    eof: Arc<AtomicBool>,
    answer_cursor: bool,
}

const CURSOR_QUERY: &[u8] = b"\x1b[6n";

impl Read for RemoteReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let mut n = match self.inner.read(buf) {
            Ok(n) if n > 0 => n,
            end => {
                self.eof.store(true, Ordering::SeqCst);
                return end;
            }
        };
        self.remote.on_output(&self.session, self.stream, &buf[..n]);
        if self.answer_cursor
            && let Some(at) = buf[..n]
                .windows(CURSOR_QUERY.len())
                .position(|w| w == CURSOR_QUERY)
            && n > CURSOR_QUERY.len()
        {
            // Answer right away: the frontend may not be ready to. And take
            // it out, so it is not answered again as typed input.
            self.answer_cursor = false;
            let _ = self.input.try_send(b"\x1b[1;1R".to_vec());
            buf.copy_within(at + CURSOR_QUERY.len()..n, at);
            n -= CURSOR_QUERY.len();
        } else if self.answer_cursor && &buf[..n] == CURSOR_QUERY {
            // Nothing else in it, and 0 would mean the end.
            self.answer_cursor = false;
            let _ = self.input.try_send(b"\x1b[1;1R".to_vec());
            return self.read(buf);
        }
        Ok(n)
    }
}

/// A terminal on a remote session: the local ssh process. Detaching stops
/// ssh; tmux keeps the session.
pub(super) struct RemoteStream {
    remote: Arc<Remote>,
    session: String,
    stream: u64,
    handle: Arc<Mutex<Box<dyn PtyHandle>>>,
    reader: Option<RemoteReader>,
    input: Option<SyncSender<Vec<u8>>>,
    exited: Arc<AtomicBool>,
    eof: Arc<AtomicBool>,
}

impl SessionStream for RemoteStream {
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>> {
        Some(Box::new(self.reader.take()?))
    }

    fn write(&mut self, data: &[u8]) -> AppResult<()> {
        if let Some(l) = lock(&self.remote.state).live.get_mut(&self.session) {
            l.last_input_ms = host::now_ms();
        }
        let Some(input) = &self.input else {
            return Err(AppError::new(
                ErrorCode::SessionNotFound,
                "This terminal is detached.",
            ));
        };
        match input.try_send(data.to_vec()) {
            // Not connected any more; the terminal is about to say so.
            Ok(()) | Err(TrySendError::Disconnected(_)) => Ok(()),
            Err(TrySendError::Full(_)) => Err(AppError::new(
                ErrorCode::MachineUnreachable,
                "The machine is not responding, so this was not sent.",
            )),
        }
    }

    fn resize(&mut self, size: PtySize) -> AppResult<()> {
        if let Some(l) = lock(&self.remote.state).live.get_mut(&self.session) {
            l.quiet_until_ms = host::now_ms() + host::REPAINT_WINDOW_MS;
        }
        lock(&self.handle).resize(size)
    }

    fn detach(&mut self) -> AppResult<()> {
        self.input = None;
        if self.eof.load(Ordering::SeqCst) {
            // It ended by itself: wait a moment for the exit code.
            let deadline = Instant::now() + Duration::from_millis(500);
            while !self.exited.load(Ordering::SeqCst) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        let mut handle = lock(&self.handle);
        if !self.exited.load(Ordering::SeqCst) {
            handle.kill()?;
        }
        handle.close();
        Ok(())
    }
}

impl Drop for RemoteStream {
    fn drop(&mut self) {
        let _ = self.detach();
        if let Some(live) = lock(&self.remote.state).live.get_mut(&self.session) {
            live.last_stream = live.streams.remove(&self.stream);
        }
    }
}

impl Core {
    // ---- machines ------------------------------------------------------------

    pub fn machines_list(&self) -> Vec<MachineInfo> {
        let machines = lock(&self.inner.remote.machines).clone();
        let st = lock(&self.inner.remote.state);
        machines
            .into_iter()
            .map(|machine| {
                let link = st.links.get(&machine.id);
                MachineInfo {
                    link: link.map_or(LinkState::Unknown, Link::state),
                    message: link.and_then(|l| l.message.clone()),
                    machine,
                }
            })
            .collect()
    }

    /// Add a machine, or change the one with `id`.
    pub fn machine_save(
        &self,
        id: Option<&str>,
        name: &str,
        destination: &str,
        port: Option<u16>,
    ) -> AppResult<Machine> {
        let name = name.trim();
        let chars = name.chars().count();
        if chars == 0 || chars > MAX_NAME_CHARS || name.chars().any(char::is_control) {
            return Err(AppError::new(
                ErrorCode::InvalidName,
                format!("Give the machine a name of 1 to {MAX_NAME_CHARS} characters."),
            ));
        }
        if port == Some(0) {
            return Err(AppError::new(
                ErrorCode::InvalidName,
                "The port must be between 1 and 65535.",
            ));
        }
        let destination = ssh::parse_destination(destination)?;
        let remote = &self.inner.remote;
        let saved = {
            let mut machines = lock(&remote.machines);
            if machines
                .iter()
                .any(|m| Some(m.id.as_str()) != id && m.name.eq_ignore_ascii_case(name))
            {
                return Err(AppError::new(
                    ErrorCode::InvalidName,
                    format!("A machine named \"{name}\" already exists. Pick another name."),
                ));
            }
            let machine = Machine {
                id: id.map_or_else(session::new_session_id, str::to_string),
                name: name.to_string(),
                destination,
                port,
            };
            let mut next = machines.clone();
            match id {
                None => next.push(machine.clone()),
                Some(id) => {
                    let old = next.iter_mut().find(|m| m.id == id).ok_or_else(|| {
                        AppError::new(
                            ErrorCode::MachineNotFound,
                            "That machine is no longer in the list.",
                        )
                    })?;
                    *old = machine.clone();
                }
            }
            remote.save(&next)?;
            *machines = next;
            machine
        };
        // The address may be a new one: check again, which also finds
        // sessions back that an old, wrong address made look ended.
        lock(&remote.state).links.insert(
            saved.id.clone(),
            Link {
                next_try: Some(0),
                ..Link::default()
            },
        );
        self.inner.events.machines_changed();
        Ok(saved)
    }

    /// Forget a machine. Refused while it has sessions in the list.
    pub fn machine_delete(&self, id: &str) -> AppResult<()> {
        let _g = lock(&self.inner.ops);
        let remote = &self.inner.remote;
        let machine = remote.machine(id)?;
        let count = self
            .inner
            .sessions
            .list()
            .iter()
            .filter(|s| s.machine.as_deref() == Some(id))
            .count();
        if count > 0 {
            return Err(AppError::new(
                ErrorCode::MachineInUse,
                format!(
                    "{} still has {count} session{} in the list. Remove {} first.",
                    machine.name,
                    if count == 1 { "" } else { "s" },
                    if count == 1 { "it" } else { "them" },
                ),
            ));
        }
        {
            let mut machines = lock(&remote.machines);
            let next: Vec<Machine> = machines.iter().filter(|m| m.id != id).cloned().collect();
            remote.save(&next)?;
            *machines = next;
        }
        lock(&remote.state).links.remove(id);
        self.inner.events.machines_changed();
        Ok(())
    }

    /// Try to connect and look for tmux and agents. A machine that cannot be
    /// reached is a result, not an error.
    pub fn machine_test(&self, destination: &str, port: Option<u16>) -> AppResult<MachineCheck> {
        let destination = ssh::parse_destination(destination)?;
        let remote = &self.inner.remote;
        let machine = Machine {
            id: String::new(),
            name: destination.clone(),
            destination,
            port,
        };
        let checked = remote
            .run(&machine, ssh::check_script(), RUN_LIMIT)
            .and_then(|out| {
                ssh::parse_check(&out.stdout)
                    .ok_or_else(|| Failure::from_output(&machine.name, out.status, &out.stderr))
            });
        Ok(match checked {
            Ok((tmux, agents)) => MachineCheck {
                reachable: true,
                message: None,
                sign_in: false,
                tmux,
                agents,
            },
            Err(f) => MachineCheck {
                reachable: false,
                message: Some(f.message),
                sign_in: f.kind == FailureKind::SignIn,
                tmux: None,
                agents: BTreeMap::new(),
            },
        })
    }

    /// Try to reach a machine again now.
    pub fn machine_reconnect(&self, id: &str) -> AppResult<()> {
        self.inner.remote.machine(id)?;
        let now = host::now_ms();
        {
            let mut st = lock(&self.inner.remote.state);
            let link = st.links.entry(id.to_string()).or_default();
            link.tries = 0;
            link.next_try = Some(now);
        }
        self.remote_tick(now);
        Ok(())
    }

    // ---- connection ----------------------------------------------------------

    /// Check the machines that are due, each on its own thread. Called every
    /// second.
    pub(super) fn remote_tick(&self, now: i64) {
        let sessions: Vec<Session> = self
            .inner
            .sessions
            .list()
            .into_iter()
            .filter(|s| s.backend == BackendKind::Remote)
            .collect();
        let mut due: Vec<String> = Vec::new();
        {
            let mut st = lock(&self.inner.remote.state);
            let woke = st
                .last_tick_ms
                .replace(now)
                .is_some_and(|last| now - last > SLEEP_GAP_MS);
            // Machine -> (has running sessions, has some without a terminal).
            let mut needs: BTreeMap<&str, (bool, bool)> = BTreeMap::new();
            for s in &sessions {
                let running = s.status != SessionStatus::Stopped;
                let attached = st
                    .live
                    .get(&s.id)
                    .is_some_and(|l| l.streams.values().any(|t| t.connected));
                if let Some(m) = s.machine.as_deref() {
                    let need = needs.entry(m).or_default();
                    need.0 |= running;
                    need.1 |= running && !attached;
                }
            }
            for (id, (running, unattached)) in needs {
                let link = st.links.entry(id.to_string()).or_insert_with(|| Link {
                    next_try: running.then_some(now),
                    ..Link::default()
                });
                if woke && running {
                    // Give the network a moment to come back.
                    link.tries = 0;
                    link.next_try = Some(now + 2000);
                }
                let tick = link.next_try.is_some_and(|t| t <= now)
                    || (unattached && link.up == Some(true) && now - link.last_ok > CHECK_EVERY_MS);
                if tick && !link.checking {
                    link.checking = true;
                    due.push(id.to_string());
                }
            }
        }
        for id in due {
            let core = self.clone();
            let machine = id.clone();
            let spawned = std::thread::Builder::new()
                .name("machine-check".into())
                .spawn(move || core.remote_check(&machine));
            if spawned.is_err()
                && let Some(link) = lock(&self.inner.remote.state).links.get_mut(&id)
            {
                link.checking = false;
            }
        }
    }

    /// Ask a machine which sessions it has, and apply the answer. Blocks
    /// for as long as ssh takes.
    pub(super) fn remote_check(&self, machine_id: &str) {
        let remote = &self.inner.remote;
        self.inner.events.machines_changed();
        let op = remote.machine_lock(machine_id);
        let _g = lock(&op);
        let sessions: Vec<Session> = self
            .inner
            .sessions
            .list()
            .into_iter()
            .filter(|s| s.machine.as_deref() == Some(machine_id))
            .collect();
        let result = match remote.machine(machine_id) {
            Ok(m) => remote.list(&m),
            Err(e) => Err(Failure::new(FailureKind::Broken, e.message)),
        };
        let now = host::now_ms();
        {
            let mut st = lock(&remote.state);
            let link = st.links.entry(machine_id.to_string()).or_default();
            link.checking = false;
            match &result {
                Ok(names) => {
                    if link.up == Some(true) {
                        link.tries = 0;
                    }
                    link.set_up(now);
                    for s in &sessions {
                        let live = st.live.entry(s.id.clone()).or_default();
                        let there = names.contains(&s.backend_name);
                        live.ended = !there && !live.streams.values().any(|t| t.connected);
                    }
                }
                Err(failure) => {
                    tracing::info!("machine check failed: {}", failure.message);
                    link.set_down(failure, now);
                    if sessions.iter().all(|s| s.status == SessionStatus::Stopped) {
                        link.next_try = None;
                    }
                }
            }
        }
        for s in &sessions {
            self.remote_push_status(&s.id);
        }
        self.inner.events.machines_changed();
    }

    /// A terminal on a remote session ended by itself. Not a word yet about
    /// whether the session did: that takes a check, which this schedules.
    pub(super) fn remote_dropped(&self, session_id: &str) {
        let Ok(s) = self.inner.sessions.get(session_id) else {
            return;
        };
        let Some(machine) = s.machine.clone() else {
            return;
        };
        let name = self
            .inner
            .remote
            .machine(&machine)
            .map_or_else(|_| "the machine".into(), |m| m.name);
        let now = host::now_ms();
        {
            let mut st = lock(&self.inner.remote.state);
            let Some(live) = st.live.get_mut(session_id) else {
                return;
            };
            if live.ended {
                return;
            }
            let last = live.last_stream.take();
            let link = st.links.entry(machine).or_default();
            if last
                .as_ref()
                .is_some_and(|t| now - t.started_ms > STABLE_MS)
            {
                link.tries = 0;
            }
            // 255 = ssh lost the connection. Anything else is tmux's own
            // exit code, so the machine can be reached.
            let lost = last.is_none_or(|t| !t.connected || matches!(t.exit, None | Some(255)));
            if lost {
                link.up = Some(false);
                link.message = Some(format!("The connection to {name} was lost."));
            }
            link.next_try = (link.tries < MAX_TRIES).then(|| now + delay_ms(link.tries));
            if lost {
                // So that connections that keep dropping get longer pauses.
                link.tries += 1;
            }
        }
        self.remote_push_status(session_id);
        self.inner.events.machines_changed();
    }

    fn remote_push_status(&self, id: &str) {
        let Ok(s) = self.inner.sessions.get(id) else {
            return;
        };
        let next = self.compute_status(&s, host::now_ms());
        if next == s.status || !self.inner.sessions.set_status(id, next) {
            return;
        }
        if next == SessionStatus::Stopped || s.status == SessionStatus::Stopped {
            let _ = self.inner.sessions.persist();
        }
        self.inner.events.session_status(&SessionStatusEvent {
            id: id.to_string(),
            status: next,
        });
    }

    /// Note that a session runs (`true`) or was stopped (`false`) on a
    /// machine that answered just now.
    fn remote_set_running(&self, s: &Session, running: bool) {
        let mut st = lock(&self.inner.remote.state);
        st.live.entry(s.id.clone()).or_default().ended = !running;
        if let Some(m) = &s.machine {
            let link = st.links.entry(m.clone()).or_default();
            link.tries = 0;
            link.set_up(host::now_ms());
        }
    }

    // ---- sessions ------------------------------------------------------------

    /// The session with `id` if it is a remote one.
    pub(super) fn remote_session(&self, id: &str) -> Option<Session> {
        self.inner
            .sessions
            .get(id)
            .ok()
            .filter(|s| s.backend == BackendKind::Remote)
    }

    pub(super) fn remote_attach(
        &self,
        s: &Session,
        size: PtySize,
    ) -> AppResult<Box<dyn SessionStream>> {
        if s.status == SessionStatus::Stopped {
            return Err(AppError::new(
                ErrorCode::SessionNotFound,
                "This session is not running. Restart it to run it again.",
            ));
        }
        Ok(Box::new(self.inner.remote.attach(s, size)?))
    }

    /// Start a session on a machine.
    pub fn remote_session_create(&self, req: RemoteSessionRequest) -> AppResult<Session> {
        let remote = &self.inner.remote;
        let machine = remote.machine(&req.machine)?;
        let cwd = ssh::parse_folder(&req.cwd)?;
        let command = ssh::parse_command(req.command.as_deref())?;
        let wanted = match req.name.as_deref().filter(|n| !n.trim().is_empty()) {
            Some(n) => Some(session::validate_session_name(n)?),
            None => None,
        };
        let pick_name = || -> AppResult<String> {
            let existing = self.inner.sessions.list();
            let taken = |n: &str| existing.iter().any(|s| s.name.eq_ignore_ascii_case(n));
            match &wanted {
                Some(n) if taken(n) => Err(AppError::new(
                    ErrorCode::SessionNameClash,
                    format!("A session named \"{n}\" already exists. Pick another name."),
                )),
                Some(n) => Ok(n.clone()),
                None => Ok(session::generate_name(&machine.name, taken)),
            }
        };
        let name = pick_name()?;
        let id = session::new_session_id();
        // Part of the id makes the name ours alone: another HuddlePane may
        // use the same machine.
        let backend_name = format!(
            "{}-{}",
            session::backend_name_for(&session::slugify(&name)),
            &id[..8]
        );
        let mut s = Session {
            id,
            name,
            profile: None,
            cwd,
            worktree: None,
            command,
            backend: BackendKind::Remote,
            machine: Some(machine.id.clone()),
            backend_name,
            status: SessionStatus::Idle,
            git_branch: None,
            created_at: session::now_rfc3339(),
        };
        let op = remote.machine_lock(&machine.id);
        let _m = lock(&op);
        remote.start(&machine, &s)?;
        self.remote_set_running(&s, true);
        {
            let _g = lock(&self.inner.ops);
            // The name may have been taken while ssh ran.
            s.name = pick_name().unwrap_or_else(|_| format!("{} {}", s.name, &s.id[..4]));
            self.inner.sessions.upsert(s.clone())?;
        }
        tracing::info!("created remote session {} ({})", s.name, s.backend_name);
        self.inner.events.sessions_changed();
        self.inner.events.machines_changed();
        Ok(s)
    }

    pub(super) fn remote_stop(&self, s: &Session) -> AppResult<()> {
        let machine = self.inner.remote.machine_of(s)?;
        let op = self.inner.remote.machine_lock(&machine.id);
        let _m = lock(&op);
        self.inner.remote.kill(&machine, s)?;
        self.remote_set_running(s, false);
        self.remote_push_status(&s.id);
        Ok(())
    }

    pub(super) fn remote_restart(&self, s: Session) -> AppResult<Session> {
        let remote = &self.inner.remote;
        let machine = remote.machine_of(&s)?;
        let op = remote.machine_lock(&machine.id);
        let _m = lock(&op);
        remote.kill(&machine, &s)?;
        self.remote_set_running(&s, false);
        if let Err(err) = remote.start(&machine, &s) {
            self.remote_push_status(&s.id);
            return Err(err);
        }
        self.remote_set_running(&s, true);
        let s = {
            let _g = lock(&self.inner.ops);
            let mut s = self.inner.sessions.get(&s.id)?;
            s.status = SessionStatus::Idle;
            self.inner.sessions.upsert(s.clone())?;
            s
        };
        self.inner.events.session_status(&SessionStatusEvent {
            id: s.id.clone(),
            status: s.status,
        });
        self.inner.events.sessions_changed();
        Ok(s)
    }

    /// Forget a remote session, stopping it first if its machine can be
    /// reached. While disconnected it is only forgotten: whatever runs
    /// there keeps running, and the confirm dialog says so.
    pub(super) fn remote_remove(&self, s: &Session) -> AppResult<()> {
        let status = self.compute_status(s, host::now_ms());
        if !matches!(status, SessionStatus::Stopped | SessionStatus::Disconnected) {
            self.remote_stop(s)?;
        }
        {
            let _g = lock(&self.inner.ops);
            self.inner.sessions.remove(&s.id)?;
        }
        status::clear_status(&self.inner.paths, &s.id);
        lock(&self.inner.remote.state).live.remove(&s.id);
        self.inner.events.sessions_changed();
        Ok(())
    }
}
