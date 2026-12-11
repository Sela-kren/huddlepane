//! [`BotRunner`] for Claude Code: one `claude -p` process per turn.
//!
//! The prompt goes in on stdin and the reply comes back as JSON, so the chat
//! never depends on terminal output. `--restricted` removes the tools that
//! run commands, ignores the project's own settings and hooks, and confines
//! the file tools to the chat's folder; `--tools` leaves only reading and
//! searching; `--permission-prompts none` denies anything that would ask.
//!
//! A bot that may change files also gets Edit and Write. `--permission-mode
//! acceptEdits` approves them, except on the paths Claude Code protects, where
//! it asks, which here means no. A settings file ([`edit_rules`]) denies more.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::chat::{BotRunner, BotTurn, TurnError};
use super::fsutil;
use super::launch;
use super::profile::{AgentKind, CONFIG_ENV};
use super::runner::CommandRunner;

/// Longest a single reply may take.
const TURN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const POLL: Duration = Duration::from_millis(100);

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
        "json",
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

fn read_all(mut from: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = from.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    })
}

impl BotRunner for ClaudeBotRunner {
    fn reply(&self, turn: &BotTurn, cancel: &AtomicBool) -> Result<String, TurnError> {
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
        let stdout = child.stdout.take().map(read_all);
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
            std::thread::sleep(POLL);
        }
        let text = |h: Option<std::thread::JoinHandle<String>>| {
            h.and_then(|h| h.join().ok()).unwrap_or_default()
        };
        parse_reply(&text(stdout), &text(stderr), &turn.profile.name)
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
                "-p --output-format json --restricted --tools Read,Glob,Grep --strict-mcp-config \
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
                "-p --output-format json --restricted --tools Read,Glob,Grep,Edit,Write \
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
