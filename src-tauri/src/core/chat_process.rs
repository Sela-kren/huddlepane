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

/// Longest a bot may go without any sign of work (output, a step, a tool
/// result) before it counts as stuck. A reply that keeps working can take
/// longer, up to [`TURN_LIMIT`].
#[derive(Clone, Copy)]
pub struct QuietLimits {
    /// While no step is known to run.
    pub idle: Duration,
    /// While a step runs: a build or a render prints nothing for a long time.
    pub step: Duration,
}

impl QuietLimits {
    pub fn of(turn: &BotTurn) -> Self {
        let minutes = |m: u64| Duration::from_secs(m * 60);
        // Not every agent tells which step runs, so with other programs at
        // hand any silence may be one.
        let idle = if turn.tools.servers.is_empty() {
            10
        } else {
            30
        };
        Self {
            idle: minutes(idle),
            step: minutes(30),
        }
    }
}
/// Longest a single reply may take, however busy the bot is.
const TURN_LIMIT: Duration = Duration::from_secs(4 * 60 * 60);
/// How often the growing reply is reported.
const POLL: Duration = Duration::from_millis(60);
/// How often to look for new pictures.
const SCAN: Duration = Duration::from_secs(1);
/// How long an agent may take to end after its answer.
const LINGER: Duration = Duration::from_secs(10);
/// Most steps kept of one turn.
pub const MAX_STEPS: usize = 60;
/// Commands often start with a `cd` to a long folder; what they do comes after that.
pub const MAX_TARGET_CHARS: usize = 400;

/// Inherited variables that would tie the bot to another agent or HuddlePane
/// session (HuddlePane itself may have been started from one).
const UNSET: &[&str] = &["AGENTDECK_SESSION", "AGENTDECK_NAME", "AGENTDECK_PROFILE"];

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
    for name in UNSET.iter().chain(launch::PARENT_AGENT_ENV) {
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
    limits: QuietLimits,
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
    // Returns whether the bot showed any sign of work, and whether a step runs.
    let mut report = |done: bool| -> (bool, bool) {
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
        (changed, !now.running.is_empty())
    };
    let stderr = child.stderr.take().map(read_all);

    let started = Instant::now();
    let mut quiet_since = started;
    let mut limit = limits.idle;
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
        if started.elapsed() >= TURN_LIMIT {
            kill(&mut child);
            return Err(TurnError::Failed(format!(
                "Still not finished after {} hours, so it was stopped. Press Try Again to go on.",
                TURN_LIMIT.as_secs() / 3600
            )));
        }
        if quiet_since.elapsed() >= limit {
            kill(&mut child);
            return Err(TurnError::Failed(format!(
                "Nothing happened for {} minutes, so it was stopped. Press Try Again.",
                limit.as_secs() / 60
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
                quiet_since += POLL;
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
        let (news, stepping) = report(false);
        if news {
            quiet_since = Instant::now();
        }
        limit = if stepping { limits.step } else { limits.idle };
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::chat::Verdict;
    use crate::core::profile::Profile;
    use crate::core::testutil::TempDir;

    /// Counts every line as a sign of work. `step` starts a step that does not
    /// end.
    #[derive(Debug, Default)]
    struct Lines {
        news: bool,
        live: LiveTurn,
    }

    impl Follow for Lines {
        fn line(&mut self, line: &str, _cwd: &Path) {
            self.news = true;
            if line.trim() == "step" {
                self.live.running.push(("1".into(), "Bash".into()));
            }
        }
        fn news(&mut self) -> Option<LiveTurn> {
            std::mem::take(&mut self.news).then(|| self.live.clone())
        }
        fn pictures(&mut self) -> Vec<Vec<u8>> {
            Vec::new()
        }
    }

    struct Quiet;

    impl TurnHost for Quiet {
        fn live(&self, _now: &LiveTurn) {}
        fn decide(&self, _turn: &BotTurn, _ask: &ToolAsk) -> Option<Verdict> {
            None
        }
        fn withdraw(&self, _ask_id: &str) {}
    }

    /// Prints `word` so many times, with a pause after each.
    fn script(word: &str, lines: u32, pause_ms: u32) -> Command {
        if cfg!(windows) {
            let mut cmd = Command::new("powershell");
            cmd.args([
                "-NoProfile",
                "-Command",
                &format!(
                    "1..{lines} | % {{ Write-Output {word}; Start-Sleep -Milliseconds {pause_ms} }}"
                ),
            ]);
            cmd
        } else {
            let mut cmd = Command::new("sh");
            let pause = f64::from(pause_ms) / 1000.0;
            cmd.args([
                "-c",
                &format!("for i in $(seq {lines}); do echo {word}; sleep {pause}; done"),
            ]);
            cmd
        }
    }

    fn run(
        cmd: Command,
        tmp: &TempDir,
        idle: u64,
        step: u64,
    ) -> Result<(Lines, String), TurnError> {
        let turn = BotTurn {
            profile: Profile {
                name: "work".into(),
                agent: AgentKind::Claude,
                color: "#fff".into(),
                config_dir: "/x".into(),
                linked: false,
            },
            cwd: tmp.path().into(),
            system_file: tmp.path().join("s.txt"),
            prompt: String::new(),
            session_id: "sid".into(),
            resume: false,
            files: true,
            edit: false,
            run: false,
            search: false,
            auto_run: false,
            pictures: Vec::new(),
            model: None,
            effort: None,
            tools: Default::default(),
            room: None,
            images: tmp.path().join("images"),
        };
        let cancel = AtomicBool::new(false);
        talk::<Lines>(
            cmd,
            &turn,
            "",
            false,
            QuietLimits {
                idle: Duration::from_secs(idle),
                step: Duration::from_secs(step),
            },
            &cancel,
            &Quiet,
        )
    }

    #[test]
    fn a_busy_bot_may_take_longer_than_the_quiet_limit() {
        let tmp = TempDir::new();
        // About 7 s in all, but never 5 s without a line. A shell can take
        // seconds to start on a busy computer.
        assert!(run(script("x", 14, 500), &tmp, 5, 5).is_ok());
    }

    #[test]
    fn a_long_quiet_step_is_not_stuck() {
        let tmp = TempDir::new();
        assert!(run(script("step", 1, 8000), &tmp, 5, 60).is_ok());
        // But it does not go on for ever.
        assert!(run(script("step", 1, 30_000), &tmp, 60, 2).is_err());
    }

    #[test]
    fn a_quiet_bot_is_stopped() {
        let tmp = TempDir::new();
        let err = run(script("x", 1, 30_000), &tmp, 2, 60).unwrap_err();
        let TurnError::Failed(text) = err else {
            panic!("not stopped");
        };
        assert!(text.starts_with("Nothing happened for"), "{text}");
    }
}
