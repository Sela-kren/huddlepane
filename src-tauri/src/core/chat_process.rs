//! What the bot runners share: one agent process per turn, followed line by
//! line while it runs.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::chat::{BotTurn, LiveTurn, ToolAsk, TurnError, TurnHost, Verdict};
use super::chat_pictures::Pictures;
use super::launch;
use super::profile::{AgentKind, CONFIG_ENV};
use super::runner::CommandRunner;

/// Longest a single reply may take.
pub fn turn_timeout(turn: &BotTurn) -> Duration {
    // Building something in another program takes longer than talking.
    let minutes = if turn.tools.servers.is_empty() {
        10
    } else {
        30
    };
    Duration::from_secs(minutes * 60)
}
/// How often the growing reply is reported.
const POLL: Duration = Duration::from_millis(60);
/// How often to look for new pictures.
const SCAN: Duration = Duration::from_secs(1);
/// How long an agent may take to end after its answer.
const LINGER: Duration = Duration::from_secs(10);
/// Most steps kept of one turn.
pub const MAX_STEPS: usize = 60;
pub const MAX_TARGET_CHARS: usize = 160;

/// Inherited variables that would tie the bot to another agent or HuddlePane
/// session (HuddlePane itself may have been started from one).
const UNSET: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "AGENTDECK_SESSION",
    "AGENTDECK_NAME",
    "AGENTDECK_PROFILE",
];

/// Reads what the agent prints during a turn.
pub trait Follow: Default + Send + 'static {
    fn line(&mut self, line: &str, cwd: &Path);
    /// The turn so far, if it changed since the last call.
    fn news(&mut self) -> Option<LiveTurn>;
    /// Pictures its tools returned since the last call.
    fn pictures(&mut self) -> Vec<Vec<u8>>;
    /// Tools it wants to use, and those it does not want any more, since the
    /// last call.
    fn asks(&mut self) -> Vec<Want> {
        Vec::new()
    }
    /// The line that answers a question, for an agent that asks.
    fn answer(_ask: &ToolAsk, _verdict: &Verdict) -> String {
        String::new()
    }
    /// The answer is complete.
    fn finished(&self) -> bool {
        false
    }
}

pub enum Want {
    Use(ToolAsk),
    /// The id of one it wanted.
    Drop(String),
}

/// Kill the process and, on Windows, what it started (`claude` may be a
/// `.cmd` shim running under cmd.exe).
fn kill(child: &mut Child) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        no_window(&mut cmd);
        let _ = cmd.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Do not flash a console window (the GUI has none).
fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

fn read_all(mut from: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = from.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    })
}

/// The agent of `turn`, ready to start in the chat's folder with its account.
pub fn command(
    runner: &dyn CommandRunner,
    agent: &AgentKind,
    args: Vec<String>,
    turn: &BotTurn,
) -> Result<Command, TurnError> {
    let program = agent.binary().unwrap_or_default();
    let path = runner.which(program).ok_or_else(|| {
        TurnError::Failed(format!(
            "\"{program}\" was not found on PATH. {}",
            launch::install_hint(agent)
        ))
    })?;
    let start = launch::wrap_for_platform(&path, args);
    let mut cmd = Command::new(&start.program);
    cmd.args(&start.args).current_dir(&turn.cwd);
    for name in UNSET {
        cmd.env_remove(name);
    }
    if std::env::var_os("AGENTDECK_SESSION").is_some() {
        for name in CONFIG_ENV {
            cmd.env_remove(name);
        }
    }
    cmd.envs(turn.profile.env());
    Ok(cmd)
}

/// Run `cmd` with `prompt` on stdin until it ends or `cancel` is set. Returns
/// what it printed, and its error output. With `asks`, stdin stays open until
/// the answer is complete, for what the agent asks on the way.
pub fn talk<F: Follow>(
    mut cmd: Command,
    turn: &BotTurn,
    prompt: &str,
    asks: bool,
    timeout: Duration,
    cancel: &AtomicBool,
    host: &dyn TurnHost,
) -> Result<(F, String), TurnError> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    no_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| TurnError::Failed(format!("The agent could not be started: {e}.")))?;

    let (send, lines) = std::sync::mpsc::channel::<String>();
    if let Some(mut stdin) = child.stdin.take() {
        // Written from a thread: a full pipe must not block cancelling. It is
        // closed when `send` is dropped.
        std::thread::spawn(move || {
            for text in lines {
                if stdin.write_all(text.as_bytes()).is_err() || stdin.flush().is_err() {
                    return;
                }
            }
        });
    }
    let _ = send.send(prompt.to_string());
    let mut send = asks.then_some(send);
    let follow = Arc::new(Mutex::new(F::default()));
    let locked = || follow.lock().unwrap_or_else(PoisonError::into_inner);
    let stdout = child.stdout.take().map(|out| {
        let follow = Arc::clone(&follow);
        let cwd = turn.cwd.clone();
        std::thread::spawn(move || {
            let mut out = BufReader::new(out);
            let mut buf = Vec::new();
            while matches!(out.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
                let line = String::from_utf8_lossy(&buf);
                follow
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .line(&line, &cwd);
                buf.clear();
            }
        })
    });
    let mut pictures = Pictures::new(&turn.images, turn.room.as_deref());
    let mut now = LiveTurn::default();
    let mut scanned = Instant::now();
    let mut report = |done: bool| {
        let (news, bytes) = {
            let mut f = locked();
            (f.news(), f.pictures())
        };
        let mut changed = news.is_some();
        if let Some(news) = news {
            now = news;
        }
        for picture in bytes {
            changed |= pictures.add(&picture);
        }
        if done || scanned.elapsed() >= SCAN {
            scanned = Instant::now();
            changed |= pictures.scan(done);
        }
        if changed {
            now.images.clone_from(&pictures.names);
            host.live(&now);
        }
    };
    let stderr = child.stderr.take().map(read_all);

    let mut deadline = Instant::now() + timeout;
    let mut wanted: Vec<ToolAsk> = Vec::new();
    let mut ended: Option<Instant> = None;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(e) => {
                kill(&mut child);
                return Err(TurnError::Failed(format!("The agent failed: {e}.")));
            }
        }
        if cancel.load(Ordering::SeqCst) {
            kill(&mut child);
            return Err(TurnError::Cancelled);
        }
        if Instant::now() >= deadline {
            kill(&mut child);
            return Err(TurnError::Failed(format!(
                "No reply after {} minutes. Press Continue to try again.",
                timeout.as_secs() / 60
            )));
        }
        if asks && ended.is_none() {
            let (news, finished) = {
                let mut f = locked();
                (f.asks(), f.finished())
            };
            for want in news {
                match want {
                    Want::Use(ask) => wanted.push(ask),
                    Want::Drop(id) => {
                        wanted.retain(|a| a.id != id);
                        host.withdraw(&id);
                    }
                }
            }
            wanted.retain(|ask| match (host.decide(turn, ask), &send) {
                (Some(verdict), Some(send)) => {
                    let _ = send.send(F::answer(ask, &verdict));
                    false
                }
                _ => true,
            });
            if !wanted.is_empty() {
                // The time the user takes is not the bot's.
                deadline += POLL;
            }
            if finished {
                send = None;
                ended = Some(Instant::now());
            }
        }
        if ended.is_some_and(|at| at.elapsed() >= LINGER) {
            kill(&mut child);
            break;
        }
        report(false);
        std::thread::sleep(POLL);
    }
    if let Some(h) = stdout {
        let _ = h.join();
    }
    report(true);
    let stderr = stderr.and_then(|h| h.join().ok()).unwrap_or_default();
    let printed = std::mem::take(&mut *locked());
    Ok((printed, stderr))
}
