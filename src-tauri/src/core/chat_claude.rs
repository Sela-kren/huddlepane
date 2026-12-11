//! [`BotRunner`] for Claude Code: one `claude -p` process per turn.
//!
//! The prompt goes in on stdin and the reply comes back as JSON lines while it
//! is written ([`Stream`]), so the chat never depends on terminal output. `--restricted` removes the tools that
//! run commands, ignores the project's own settings and hooks, and confines
//! the file tools to the chat's folder; `--tools` leaves only reading and
//! searching; `--permission-prompts none` denies anything that would ask.
//!
//! A bot that may change files also gets Edit and Write. `--permission-mode
//! acceptEdits` approves them, except on the paths Claude Code protects, where
//! it asks, which here means no. A settings file ([`edit_rules`]) denies more.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::chat::{BotRunner, BotStep, BotTurn, LiveTurn, TurnError};
use super::fsutil;
use super::launch;
use super::profile::{AgentKind, CONFIG_ENV};
use super::runner::CommandRunner;

/// Longest a single reply may take.
const TURN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// How often the growing reply is reported.
const POLL: Duration = Duration::from_millis(60);
/// Most steps kept of one turn.
const MAX_STEPS: usize = 60;
const MAX_TARGET_CHARS: usize = 160;

/// Inherited variables that would tie the bot to another Claude or HuddlePane
/// session (HuddlePane itself may have been started from one).
const UNSET: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "AGENTDECK_SESSION",
    "AGENTDECK_NAME",
    "AGENTDECK_PROFILE",
];

/// What a bot may never change, at any depth of the chat's folder: files that
/// run code by themselves, or that steer or unlock an agent later. Claude Code
/// protects some of these itself; a deny rule also holds where it does not.
const LOCKED: &[&str] = &[
    ".git",
    ".githooks",
    ".husky",
    ".github",
    ".claude",
    ".mcp.json",
    ".codex",
    ".gemini",
    ".cursor",
    ".vscode",
    ".idea",
    ".devcontainer",
    "CLAUDE.md",
    "CLAUDE.local.md",
    "AGENTS.md",
    "GEMINI.md",
];

/// Claude Code settings for a bot that may change files. An `Edit` rule covers
/// every tool that writes.
fn edit_rules() -> Value {
    let deny: Vec<String> = LOCKED.iter().map(|p| format!("Edit({p})")).collect();
    json!({
        "permissions": {
            "deny": deny,
            "blockWritesOutsideWorkingDirectories": true,
        }
    })
}

/// Where a turn's [`edit_rules`] are written: next to the bot's instructions.
fn rules_file(turn: &BotTurn) -> PathBuf {
    turn.system_file.with_extension("rules.json")
}

pub struct ClaudeBotRunner {
    runner: Arc<dyn CommandRunner>,
}

impl ClaudeBotRunner {
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }
}

/// Arguments of a turn. None of them carries chat text.
fn claude_args(turn: &BotTurn) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--restricted",
        "--tools",
        if turn.edit {
            "Read,Glob,Grep,Edit,Write"
        } else {
            "Read,Glob,Grep"
        },
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--permission-prompts",
        "none",
    ]
    .map(str::to_string)
    .to_vec();
    if turn.edit {
        args.extend(["--permission-mode", "acceptEdits", "--settings"].map(str::to_string));
        args.push(rules_file(turn).to_string_lossy().into_owned());
    }
    args.push("--append-system-prompt-file".into());
    args.push(turn.system_file.to_string_lossy().into_owned());
    args.push(
        if turn.resume {
            "--resume"
        } else {
            "--session-id"
        }
        .into(),
    );
    args.push(turn.session_id.clone());
    args
}

/// Turn what Claude printed into the reply, or a sentence the user can act on.
fn parse_reply(stdout: &str, stderr: &str, account: &str) -> Result<String, TurnError> {
    let out = stdout.trim();
    // Anything printed before the result (a warning) is on its own line.
    let json: Option<Value> = serde_json::from_str(out)
        .ok()
        .or_else(|| serde_json::from_str(out.lines().last()?).ok());
    let field = |name: &str| json.as_ref().and_then(|j| j.get(name));
    let is_error = json.is_none()
        || field("is_error")
            .and_then(Value::as_bool)
            .unwrap_or_default();
    let result = field("result").and_then(Value::as_str).unwrap_or("").trim();
    if !is_error && !result.is_empty() {
        return Ok(result.to_string());
    }
    let missing = "No conversation found";
    if stderr.contains(missing) || (is_error && out.contains(missing)) {
        return Err(TurnError::SessionMissing);
    }
    let raw = if json.is_none() { out } else { "" };
    let detail = [result, stderr.trim(), raw]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("Claude sent an empty reply. Press Continue to try again.");
    let lower = detail.to_lowercase();
    Err(TurnError::Failed(
        if lower.contains("/login") || lower.contains("not logged in") {
            format!(
                "The account \"{account}\" is not logged in. Open a session with it, run /login, \
                 then press Continue."
            )
        } else if lower.contains("unknown option") {
            "Your Claude Code is too old for chats. Run \"claude update\", then press Continue."
                .to_string()
        } else {
            let short: String = detail.chars().take(400).collect();
            format!("Account \"{account}\": {short}")
        },
    ))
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

/// Follows the JSON lines Claude prints during a turn.
#[derive(Default)]
struct Stream {
    live: LiveTurn,
    /// `live` changed since it was last reported.
    changed: bool,
    /// Tool call ids, one per step.
    ids: Vec<String>,
    /// The next text starts a new message: it replaces the text so far.
    fresh: bool,
    /// The line with the outcome.
    result: String,
    /// Lines that are not JSON, such as warnings.
    other: String,
}

impl Stream {
    fn line(&mut self, line: &str, cwd: &Path) {
        let line = line.trim();
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            if !line.is_empty() && self.other.len() < 4000 {
                self.other.push_str(line);
                self.other.push('\n');
            }
            return;
        };
        match v["type"].as_str().unwrap_or_default() {
            "result" => self.result = line.to_string(),
            "stream_event" => self.event(&v["event"]),
            "assistant" => {
                for c in blocks(&v) {
                    if c["type"] == "tool_use" {
                        self.step(c, cwd);
                    }
                }
            }
            "user" => {
                for c in blocks(&v) {
                    if c["type"] == "tool_result" && c["is_error"] == true {
                        self.failed(c["tool_use_id"].as_str().unwrap_or_default());
                    }
                }
            }
            _ => {}
        }
    }

    fn event(&mut self, e: &Value) {
        match e["type"].as_str().unwrap_or_default() {
            "message_start" => self.fresh = true,
            "content_block_delta" => {
                let Some(text) = e["delta"]["text"].as_str() else {
                    return;
                };
                if std::mem::take(&mut self.fresh) {
                    self.live.text.clear();
                }
                self.live.text.push_str(text);
                self.changed = true;
            }
            _ => {}
        }
    }

    fn step(&mut self, call: &Value, cwd: &Path) {
        let id = call["id"].as_str().unwrap_or_default();
        if self.ids.len() >= MAX_STEPS || self.ids.iter().any(|x| x == id) {
            return;
        }
        let input = &call["input"];
        let target = ["file_path", "pattern", "path"]
            .iter()
            .find_map(|k| input[*k].as_str())
            .unwrap_or_default();
        let inside = Path::new(target)
            .strip_prefix(cwd)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| target.to_string());
        self.ids.push(id.to_string());
        self.live.steps.push(BotStep {
            tool: call["name"].as_str().unwrap_or("Tool").to_string(),
            target: inside.chars().take(MAX_TARGET_CHARS).collect(),
            failed: false,
        });
        self.changed = true;
    }

    fn failed(&mut self, id: &str) {
        if let Some(i) = self.ids.iter().position(|x| x == id) {
            self.live.steps[i].failed = true;
            self.changed = true;
        }
    }

    /// What [`parse_reply`] reads: the outcome last.
    fn output(&self) -> String {
        format!("{}{}", self.other, self.result)
    }
}

/// The content blocks of a message line.
fn blocks(line: &Value) -> &[Value] {
    line["message"]["content"]
        .as_array()
        .map_or(&[], Vec::as_slice)
}

fn read_all(mut from: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = from.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    })
}

impl BotRunner for ClaudeBotRunner {
    fn reply(
        &self,
        turn: &BotTurn,
        cancel: &AtomicBool,
        live: &dyn Fn(&LiveTurn),
    ) -> Result<String, TurnError> {
        let claude = self.runner.which("claude").ok_or_else(|| {
            TurnError::Failed(format!(
                "\"claude\" was not found on PATH. {}",
                launch::install_hint(&AgentKind::Claude)
            ))
        })?;
        if turn.edit {
            fsutil::write_json(&rules_file(turn), &edit_rules())
                .map_err(|e| TurnError::Failed(e.message))?;
        }
        let start = launch::wrap_for_platform(&claude, claude_args(turn));
        let mut cmd = Command::new(&start.program);
        cmd.args(&start.args)
            .current_dir(&turn.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for name in UNSET {
            cmd.env_remove(name);
        }
        if std::env::var_os("AGENTDECK_SESSION").is_some() {
            for name in CONFIG_ENV {
                cmd.env_remove(name);
            }
        }
        cmd.envs(turn.profile.env());
        no_window(&mut cmd);
        let mut child = cmd
            .spawn()
            .map_err(|e| TurnError::Failed(format!("Claude could not be started: {e}.")))?;

        if let Some(mut stdin) = child.stdin.take() {
            let prompt = turn.prompt.clone();
            // Written from a thread: a full pipe must not block cancelling.
            std::thread::spawn(move || {
                let _ = stdin.write_all(prompt.as_bytes());
            });
        }
        let stream = Arc::new(Mutex::new(Stream::default()));
        let locked = || stream.lock().unwrap_or_else(PoisonError::into_inner);
        let stdout = child.stdout.take().map(|out| {
            let stream = Arc::clone(&stream);
            let cwd = turn.cwd.clone();
            std::thread::spawn(move || {
                let mut out = BufReader::new(out);
                let mut buf = Vec::new();
                while matches!(out.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
                    let line = String::from_utf8_lossy(&buf);
                    stream
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .line(&line, &cwd);
                    buf.clear();
                }
            })
        });
        let report = || {
            let mut s = locked();
            if std::mem::take(&mut s.changed) {
                let now = s.live.clone();
                drop(s);
                live(&now);
            }
        };
        let stderr = child.stderr.take().map(read_all);

        let deadline = Instant::now() + TURN_TIMEOUT;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {}
                Err(e) => {
                    kill(&mut child);
                    return Err(TurnError::Failed(format!("Claude failed: {e}.")));
                }
            }
            if cancel.load(Ordering::SeqCst) {
                kill(&mut child);
                return Err(TurnError::Cancelled);
            }
            if Instant::now() >= deadline {
                kill(&mut child);
                return Err(TurnError::Failed(
                    "No reply after 10 minutes. Press Continue to try again.".into(),
                ));
            }
            report();
            std::thread::sleep(POLL);
        }
        if let Some(h) = stdout {
            let _ = h.join();
        }
        report();
        let stderr = stderr.and_then(|h| h.join().ok()).unwrap_or_default();
        let stdout = locked().output();
        parse_reply(&stdout, &stderr, &turn.profile.name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::profile::Profile;

    fn turn(resume: bool) -> BotTurn {
        BotTurn {
            profile: Profile {
                name: "work".into(),
                agent: AgentKind::Claude,
                color: "#fff".into(),
                config_dir: "/x".into(),
                linked: false,
            },
            cwd: "/tmp".into(),
            system_file: "/tmp/s.txt".into(),
            prompt: "secret prompt".into(),
            session_id: "sid".into(),
            resume,
            edit: false,
        }
    }

    #[test]
    fn bots_are_read_only_by_default() {
        let read_only = |session: &str| {
            format!(
                "-p --output-format stream-json --verbose --include-partial-messages --restricted --tools Read,Glob,Grep --strict-mcp-config \
                 --disable-slash-commands --permission-prompts none \
                 --append-system-prompt-file /tmp/s.txt {session} sid"
            )
        };
        assert_eq!(
            claude_args(&turn(false)).join(" "),
            read_only("--session-id")
        );
        assert_eq!(claude_args(&turn(true)).join(" "), read_only("--resume"));
    }

    #[test]
    fn editing_bots_get_file_tools_only() {
        let edit = BotTurn {
            edit: true,
            ..turn(false)
        };
        let args = claude_args(&edit);
        let rules = rules_file(&edit).to_string_lossy().into_owned();
        assert!(rules.ends_with("s.rules.json"));
        assert_eq!(
            args.join(" "),
            format!(
                "-p --output-format stream-json --verbose --include-partial-messages --restricted --tools Read,Glob,Grep,Edit,Write \
                 --strict-mcp-config --disable-slash-commands --permission-prompts none \
                 --permission-mode acceptEdits --settings {rules} \
                 --append-system-prompt-file /tmp/s.txt --session-id sid"
            )
        );
    }

    #[test]
    fn edit_rules_lock_git_and_agent_files() {
        let rules = edit_rules();
        let permissions = &rules["permissions"];
        assert_eq!(permissions["blockWritesOutsideWorkingDirectories"], true);
        let deny = permissions["deny"].as_array().unwrap();
        for path in [".git", ".claude", ".mcp.json", "CLAUDE.md"] {
            assert!(deny.contains(&json!(format!("Edit({path})"))), "{path}");
        }
        // Nothing is allowed here; only `--permission-mode` grants edits.
        assert!(permissions.get("allow").is_none());
    }

    #[test]
    fn follows_a_reply() {
        let cwd = std::env::temp_dir().join("proj");
        let mut s = Stream::default();
        let mut feed = |v: Value| {
            s.line(&v.to_string(), &cwd);
            std::mem::take(&mut s.changed).then(|| s.live.clone())
        };
        let event = |e: Value| json!({"type": "stream_event", "event": e});
        let say = |t: &str| {
            event(json!({"type": "content_block_delta",
                "delta": {"type": "text_delta", "text": t}}))
        };
        let start = || event(json!({"type": "message_start"}));

        assert!(feed(json!({"type": "system", "subtype": "init"})).is_none());
        assert!(feed(start()).is_none());
        assert_eq!(feed(say("Let me ")).unwrap().text, "Let me ");
        assert_eq!(feed(say("look.")).unwrap().text, "Let me look.");
        let file = cwd.join("src").join("a.ts");
        let call = json!({"type": "assistant", "message": {"content": [
            {"type": "text", "text": "Let me look."},
            {"type": "tool_use", "id": "t1", "name": "Edit", "input": {"file_path": file}},
        ]}});
        let step = |failed| BotStep {
            tool: "Edit".into(),
            target: Path::new("src").join("a.ts").to_string_lossy().into_owned(),
            failed,
        };
        assert_eq!(feed(call.clone()).unwrap().steps, [step(false)]);
        assert!(feed(call).is_none(), "a step counts once");
        let refused = json!({"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "t1", "is_error": true},
        ]}});
        assert_eq!(feed(refused).unwrap().steps, [step(true)]);

        // The text so far stays until the next message has some.
        assert!(feed(start()).is_none());
        assert_eq!(feed(say("Done")).unwrap().text, "Done");

        // The outcome comes last, whatever else was printed.
        s.line(
            r#"{"type":"result","is_error":false,"result":"Done."}"#,
            &cwd,
        );
        s.line("a warning", &cwd);
        assert_eq!(parse_reply(&s.output(), "", "work"), Ok("Done.".into()));
    }

    #[test]
    fn parses_replies_and_errors() {
        let failed = |out: &str, err: &str| match parse_reply(out, err, "work") {
            Err(TurnError::Failed(m)) => m,
            other => panic!("{other:?}"),
        };
        let ok = r#"{"is_error":false,"result":" hi "}"#;
        assert_eq!(parse_reply(ok, "", "work"), Ok("hi".into()));
        assert_eq!(
            parse_reply(&format!("a warning\n{ok}\n"), "", "work"),
            Ok("hi".into())
        );
        // A reply may talk about the error text without being one.
        assert_eq!(
            parse_reply(
                r#"{"is_error":false,"result":"No conversation found is an error"}"#,
                "",
                "work"
            ),
            Ok("No conversation found is an error".into())
        );
        assert_eq!(
            parse_reply("", "No conversation found with session ID: x", "work"),
            Err(TurnError::SessionMissing)
        );
        let login = r#"{"is_error":true,"result":"Not logged in · Please run /login"}"#;
        assert!(failed(login, "").contains("account \"work\" is not logged in"));
        assert!(failed("", "error: unknown option '--restricted'").contains("claude update"));
        let limit = r#"{"is_error":true,"result":"You've hit your limit"}"#;
        assert!(failed(limit, "").contains("hit your limit"));
        assert!(failed(r#"{"is_error":false,"result":""}"#, "").contains("empty reply"));
        assert!(failed("", "").contains("empty reply"));
    }
}
