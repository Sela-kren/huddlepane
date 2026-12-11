//! `agentdeck hook <event>`: the Claude Code hook handler.
//!
//! HuddlePane registers itself as a Claude Code hook command (in the
//! profile's `settings.json`, written by the backend, never by reading
//! credentials) like:
//!
//! ```text
//! "<path to agentdeck executable>" hook stop
//! ```
//!
//! Claude Code runs it with the hook JSON on stdin. The handler reads the
//! session id from the `AGENTDECK_SESSION` env var (set by HuddlePane when it
//! launched the session), maps the event to a [`SessionStatus`] and writes
//! `~/.agentdeck/status/<session>.json` atomically (write temp + rename).
//! No shell scripts, so it works the same on Windows.
//!
//! The handler must be fast, must never block Claude, must print nothing on
//! stdout (Claude adds the stdout of some hooks to the model context) and
//! must exit 0 even when `AGENTDECK_SESSION` is missing (a session not
//! started by HuddlePane) or anything fails.
//!
//! # Registration
//!
//! [`install_claude_hooks`] merges HuddlePane's entries into
//! `<profile config dir>/settings.json`, preserving every other key and every
//! other hook (format: <https://code.claude.com/docs/en/hooks>):
//!
//! ```json
//! { "hooks": { "Stop": [ { "hooks": [
//!     { "type": "command", "command": "C:\\...\\agentdeck.exe",
//!       "args": ["hook", "stop"], "timeout": 10 } ] } ] } }
//! ```
//!
//! The exec form (`command` + `args`, spawned without a shell, so paths with
//! spaces need no quoting) requires Claude Code 2.1.139 or newer. For older
//! or unknown versions the shell form is written instead:
//! `"command": "<quoted exe> hook stop"`, quoted so it works in bash, sh,
//! cmd and PowerShell where possible (see [`shell_command_for`]).

use std::io::Read;
use std::path::Path;

use serde_json::{Value, json};

use super::config::AppPaths;
use super::error::AppResult;
use super::fsutil;
use super::session::{SessionStatus, is_valid_session_id};
use super::status::StatusFile;

/// Env var carrying the HuddlePane session id into the agent process.
pub const SESSION_ENV: &str = "AGENTDECK_SESSION";

/// Hook events understood by `agentdeck hook <event>`.
///
/// CLI names are kebab-case: `stop`, `notification`, `user-prompt-submit`,
/// `pre-tool-use`, `post-tool-use`, `subagent-stop`, `session-start`,
/// `session-end`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookEvent {
    Stop,
    Notification,
    UserPromptSubmit,
    PreToolUse,
    PostToolUse,
    SubagentStop,
    SessionStart,
    SessionEnd,
}

impl HookEvent {
    /// Parse the CLI argument (kebab-case) or Claude's PascalCase name.
    pub fn parse(s: &str) -> Option<Self> {
        let norm: String = s
            .chars()
            .filter(|c| *c != '-' && *c != '_')
            .collect::<String>()
            .to_ascii_lowercase();
        Some(match norm.as_str() {
            "stop" => Self::Stop,
            "notification" => Self::Notification,
            "userpromptsubmit" => Self::UserPromptSubmit,
            "pretooluse" => Self::PreToolUse,
            "posttooluse" => Self::PostToolUse,
            "subagentstop" => Self::SubagentStop,
            "sessionstart" => Self::SessionStart,
            "sessionend" => Self::SessionEnd,
            _ => return None,
        })
    }

    /// The CLI name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stop => "stop",
            Self::Notification => "notification",
            Self::UserPromptSubmit => "user-prompt-submit",
            Self::PreToolUse => "pre-tool-use",
            Self::PostToolUse => "post-tool-use",
            Self::SubagentStop => "subagent-stop",
            Self::SessionStart => "session-start",
            Self::SessionEnd => "session-end",
        }
    }

    /// Status implied by this event.
    pub fn status(self) -> SessionStatus {
        match self {
            Self::UserPromptSubmit | Self::PreToolUse | Self::PostToolUse | Self::SubagentStop => {
                SessionStatus::Working
            }
            Self::Notification => SessionStatus::Waiting,
            Self::Stop | Self::SessionStart => SessionStatus::Idle,
            Self::SessionEnd => SessionStatus::Stopped,
        }
    }
}

/// Max bytes of hook JSON read from stdin.
const MAX_STDIN: u64 = 256 * 1024;

/// Notification types (from the hook's `notification_type`) that do not
/// mean "blocked on the user".
fn notification_status(input: &Value) -> Option<SessionStatus> {
    match input.get("notification_type").and_then(Value::as_str) {
        Some("idle_prompt") => Some(SessionStatus::Idle),
        Some(t)
            if t.starts_with("auth_") || t.starts_with("quota_") || t.ends_with("_complete") =>
        {
            None
        }
        Some("agent_completed") | Some("elicitation_response") | Some("plugin_notification") => {
            None
        }
        _ => Some(SessionStatus::Waiting),
    }
}

/// Run the hook handler.
///
/// `event` is the CLI argument, `stdin` the hook JSON, `session_id` the value
/// of `AGENTDECK_SESSION`. Unknown events and missing sessions are a no-op.
pub fn run_hook(
    paths: &AppPaths,
    event: &str,
    stdin: &mut dyn Read,
    session_id: Option<String>,
) -> AppResult<()> {
    let Some(event) = HookEvent::parse(event) else {
        return Ok(());
    };
    let Some(session_id) = session_id.filter(|s| is_valid_session_id(s)) else {
        return Ok(());
    };
    let mut raw = Vec::new();
    let _ = stdin.take(MAX_STDIN).read_to_end(&mut raw);
    let input: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    let mut status = event.status();
    let mut message = None;
    if event == HookEvent::Notification {
        match notification_status(&input) {
            Some(s) => status = s,
            None => return Ok(()),
        }
        // Claude's own notification text (e.g. "Claude needs your
        // permission to use Bash"), never prompt content. Truncated.
        message = input
            .get("message")
            .and_then(Value::as_str)
            .map(|m| m.chars().take(200).collect::<String>());
    }
    let file = StatusFile {
        session_id: session_id.clone(),
        status,
        event: event.as_str().to_string(),
        updated_at: now_rfc3339_millis(),
        message,
    };
    fsutil::write_json(&paths.status_file(&session_id), &file)
}

fn now_rfc3339_millis() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Events HuddlePane registers, as (Claude event name, CLI name, matcher).
pub const REGISTERED: &[(&str, HookEvent, Option<&str>)] = &[
    ("SessionStart", HookEvent::SessionStart, None),
    ("UserPromptSubmit", HookEvent::UserPromptSubmit, None),
    ("PreToolUse", HookEvent::PreToolUse, Some("*")),
    ("Notification", HookEvent::Notification, None),
    ("Stop", HookEvent::Stop, None),
    ("SessionEnd", HookEvent::SessionEnd, None),
];

/// Hook timeout in seconds written to settings.
const HOOK_TIMEOUT_SECS: u64 = 10;

/// A `major.minor.patch` version.
pub type Version = (u64, u64, u64);

/// First Claude Code version that supports exec-form hooks (`args`).
pub const EXEC_FORM_MIN_VERSION: Version = (2, 1, 139);

/// Parse `claude --version` output such as `2.1.300 (Claude Code)`.
pub fn parse_claude_version(text: &str) -> Option<Version> {
    let word = text.split_whitespace().find(|w| w.contains('.'))?;
    let mut parts = word.split('.').map(|p| {
        p.chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .parse::<u64>()
    });
    Some((
        parts.next()?.ok()?,
        parts.next()?.ok()?,
        parts.next()?.ok()?,
    ))
}

/// Whether to write exec-form hooks for this Claude version.
pub fn supports_exec_form(version: Option<Version>) -> bool {
    version.is_some_and(|v| v >= EXEC_FORM_MIN_VERSION)
}

/// Shell-form command line for `<exe> hook <event>`.
///
/// Claude runs shell-form hooks with bash (Git Bash on Windows) or, on
/// Windows without Git Bash, PowerShell. A bare path works in all of them,
/// so the path is written unquoted when it has no spaces or shell
/// metacharacters (on Windows with forward slashes, and the 8.3 short name
/// if the long one has spaces). Otherwise it is double-quoted, which works
/// in bash, sh and cmd but not PowerShell; upgrading Claude Code switches
/// to the exec form, which needs no quoting at all.
pub fn shell_command_for(exe: &str, event: HookEvent) -> String {
    let mut path = exe.to_string();
    if cfg!(windows) {
        if path.contains(' ')
            && let Some(short) = short_exe_path(Path::new(exe))
        {
            path = short;
        }
        path = path.replace('\\', "/");
    }
    let plain = path
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "/._-:+~".contains(c));
    let quoted = if plain {
        path
    } else {
        format!("\"{}\"", path.replace('"', "\\\""))
    };
    format!("{quoted} hook {}", event.as_str())
}

#[cfg(windows)]
fn short_exe_path(path: &Path) -> Option<String> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut buf = vec![0u16; 1024];
    // SAFETY: valid NUL-terminated input and a buffer of the stated size.
    let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    if n == 0 || n as usize >= buf.len() {
        return None;
    }
    let s = std::ffi::OsString::from_wide(&buf[..n as usize])
        .to_string_lossy()
        .into_owned();
    (!s.contains(' ')).then_some(s)
}

#[cfg(not(windows))]
fn short_exe_path(_path: &Path) -> Option<String> {
    None
}

/// The hook handler object for one event.
pub fn hook_entry(exe: &str, event: HookEvent, exec_form: bool) -> Value {
    if exec_form {
        json!({
            "type": "command",
            "command": exe,
            "args": ["hook", event.as_str()],
            "timeout": HOOK_TIMEOUT_SECS,
        })
    } else {
        json!({
            "type": "command",
            "command": shell_command_for(exe, event),
            "timeout": HOOK_TIMEOUT_SECS,
        })
    }
}

/// Whether a hook handler object was written by HuddlePane: its program is
/// an `agentdeck` executable invoked with `hook <event>`.
pub fn is_agentdeck_hook(hook: &Value) -> bool {
    let Some(command) = hook.get("command").and_then(Value::as_str) else {
        return false;
    };
    let stem_is_agentdeck = |p: &str| {
        let p = p.trim().trim_matches('"');
        let name = p
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(p)
            .to_ascii_lowercase();
        name == "agentdeck" || name == "agentdeck.exe" || name.starts_with("agentd~")
    };
    if let Some(args) = hook.get("args").and_then(Value::as_array) {
        return stem_is_agentdeck(command) && args.first().and_then(Value::as_str) == Some("hook");
    }
    // Shell form: `<exe> hook <event>`
    let Some(idx) = command.rfind(" hook ") else {
        return false;
    };
    let event = &command[idx + 6..];
    stem_is_agentdeck(&command[..idx]) && HookEvent::parse(event.trim()).is_some()
}

/// Merge HuddlePane's hooks into a parsed settings document. Removes any
/// previous HuddlePane hook (for example from an older exe path) and appends
/// one matcher group per registered event. Everything else is preserved in
/// order. Returns true if the document changed.
pub fn merge_hooks(settings: &mut Value, exe: &str, exec_form: bool) -> bool {
    let before = settings.clone();
    if !settings.is_object() {
        *settings = json!({});
    }
    let root = settings.as_object_mut().expect("object");
    if !root.get("hooks").is_some_and(Value::is_object) {
        root.insert("hooks".into(), json!({}));
    }
    let hooks = root
        .get_mut("hooks")
        .and_then(Value::as_object_mut)
        .expect("hooks object");
    // 1. Strip every HuddlePane handler, dropping groups that become empty.
    for groups in hooks.values_mut() {
        let Some(list) = groups.as_array_mut() else {
            continue;
        };
        list.retain_mut(|group| {
            let Some(handlers) = group.get_mut("hooks").and_then(Value::as_array_mut) else {
                return true;
            };
            let had = handlers.len();
            handlers.retain(|h| !is_agentdeck_hook(h));
            !(had > 0 && handlers.is_empty())
        });
    }
    // 2. Append ours.
    for (name, event, matcher) in REGISTERED {
        let mut group = serde_json::Map::new();
        if let Some(m) = matcher {
            group.insert("matcher".into(), json!(m));
        }
        group.insert("hooks".into(), json!([hook_entry(exe, *event, exec_form)]));
        let entry = hooks.entry(name.to_string()).or_insert_with(|| json!([]));
        if !entry.is_array() {
            *entry = json!([]);
        }
        entry
            .as_array_mut()
            .expect("array")
            .push(Value::Object(group));
    }
    *settings != before
}

/// Outcome of [`install_claude_hooks`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookInstall {
    Written,
    AlreadyCurrent,
    /// settings.json exists but is not valid JSON: left untouched.
    SkippedInvalid,
}

/// Merge HuddlePane's hooks into `<config_dir>/settings.json` (created if
/// missing). An unparsable file is never overwritten.
pub fn install_claude_hooks(
    config_dir: &Path,
    exe: &str,
    exec_form: bool,
) -> AppResult<HookInstall> {
    let file = config_dir.join("settings.json");
    let mut doc = match std::fs::read(&file) {
        Ok(bytes) if bytes.iter().all(u8::is_ascii_whitespace) => json!({}),
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(v) if v.is_object() => v,
            _ => return Ok(HookInstall::SkippedInvalid),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(err) => return Err(err.into()),
    };
    if !merge_hooks(&mut doc, exe, exec_form) && file.exists() {
        return Ok(HookInstall::AlreadyCurrent);
    }
    fsutil::write_json(&file, &doc)?;
    Ok(HookInstall::Written)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_names() {
        assert_eq!(HookEvent::parse("stop"), Some(HookEvent::Stop));
        assert_eq!(
            HookEvent::parse("Notification"),
            Some(HookEvent::Notification)
        );
        assert_eq!(
            HookEvent::parse("user-prompt-submit"),
            Some(HookEvent::UserPromptSubmit)
        );
        assert_eq!(HookEvent::parse("PreToolUse"), Some(HookEvent::PreToolUse));
        assert_eq!(HookEvent::parse("bogus"), None);
        for e in [
            HookEvent::Stop,
            HookEvent::SessionEnd,
            HookEvent::PostToolUse,
        ] {
            assert_eq!(HookEvent::parse(e.as_str()), Some(e));
        }
    }

    #[test]
    fn statuses() {
        assert_eq!(HookEvent::Stop.status(), SessionStatus::Idle);
        assert_eq!(HookEvent::Notification.status(), SessionStatus::Waiting);
        assert_eq!(HookEvent::UserPromptSubmit.status(), SessionStatus::Working);
        assert_eq!(HookEvent::SessionEnd.status(), SessionStatus::Stopped);
    }

    use crate::core::testutil::TempDir;

    const EXE: &str = if cfg!(windows) {
        r"C:\Program Files\HuddlePane\agentdeck.exe"
    } else {
        "/Applications/HuddlePane.app/Contents/MacOS/agentdeck"
    };

    #[test]
    fn merge_preserves_and_is_idempotent() {
        let mut doc = json!({
            "model": "opus",
            "permissions": { "allow": ["Bash(ls)"] },
            "hooks": {
                "Stop": [ { "hooks": [ { "type": "command", "command": "notify-send done" } ] } ],
                "PostToolUse": [ { "matcher": "Edit", "hooks": [ { "type": "command", "command": "fmt" } ] } ]
            },
            "zzz_unknown": { "nested": [1, 2, 3] }
        });
        assert!(merge_hooks(&mut doc, EXE, true));
        let once = doc.clone();
        assert!(!merge_hooks(&mut doc, EXE, true), "second merge is a no-op");
        assert_eq!(doc, once);
        // Unknown and user keys survive, in their original order.
        let keys: Vec<&String> = doc.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["model", "permissions", "hooks", "zzz_unknown"]);
        assert_eq!(doc["zzz_unknown"]["nested"][2], 3);
        assert_eq!(doc["hooks"]["PostToolUse"][0]["hooks"][0]["command"], "fmt");
        // The user's Stop hook is kept, ours is appended.
        let stop = doc["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop.len(), 2);
        assert_eq!(stop[0]["hooks"][0]["command"], "notify-send done");
        assert_eq!(
            stop[1],
            json!({ "hooks": [ { "type": "command", "command": EXE, "args": ["hook", "stop"], "timeout": 10 } ] })
        );
        assert_eq!(doc["hooks"]["PreToolUse"][0]["matcher"], "*");
        for (name, ..) in REGISTERED {
            assert_eq!(
                doc["hooks"][*name]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|g| is_agentdeck_hook(&g["hooks"][0]))
                    .count(),
                1,
                "{name}"
            );
        }
        // Switching form or exe path replaces ours instead of adding more.
        assert!(merge_hooks(&mut doc, EXE, false));
        assert!(merge_hooks(&mut doc, "/new/place/agentdeck", true));
        let stop = doc["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop.len(), 2);
        assert_eq!(stop[1]["hooks"][0]["command"], "/new/place/agentdeck");
    }

    #[test]
    fn merge_into_empty_and_odd_shapes() {
        let mut doc = Value::Null;
        assert!(merge_hooks(&mut doc, EXE, true));
        assert_eq!(
            doc["hooks"]["Notification"][0]["hooks"][0]["args"][1],
            "notification"
        );
        let mut doc = json!({ "hooks": "garbage" });
        merge_hooks(&mut doc, EXE, true);
        assert!(doc["hooks"]["Stop"].is_array());
    }

    #[test]
    fn recognizes_only_our_hooks() {
        assert!(is_agentdeck_hook(&hook_entry(EXE, HookEvent::Stop, true)));
        assert!(is_agentdeck_hook(&hook_entry(EXE, HookEvent::Stop, false)));
        assert!(is_agentdeck_hook(
            &json!({ "type": "command", "command": "\"/x y/agentdeck\" hook pre-tool-use" })
        ));
        assert!(!is_agentdeck_hook(
            &json!({ "type": "command", "command": "agentdeck-notify hook stop" })
        ));
        assert!(!is_agentdeck_hook(
            &json!({ "type": "command", "command": "/x/agentdeck build" })
        ));
        assert!(!is_agentdeck_hook(
            &json!({ "type": "command", "command": "my-tool", "args": ["hook"] })
        ));
        assert!(!is_agentdeck_hook(
            &json!({ "type": "prompt", "prompt": "hi" })
        ));
    }

    #[test]
    fn shell_form_quoting() {
        assert_eq!(
            shell_command_for("/opt/agentdeck/agentdeck", HookEvent::Stop),
            "/opt/agentdeck/agentdeck hook stop"
        );
        let spaced = shell_command_for("/Applications/My Apps/agentdeck", HookEvent::Notification);
        if !cfg!(windows) {
            assert_eq!(
                spaced,
                "\"/Applications/My Apps/agentdeck\" hook notification"
            );
        }
        if cfg!(windows) {
            let c = shell_command_for(r"C:\Users\me\agentdeck.exe", HookEvent::Stop);
            assert_eq!(c, "C:/Users/me/agentdeck.exe hook stop");
        }
    }

    #[test]
    fn versions() {
        assert_eq!(
            parse_claude_version("2.1.300 (Claude Code)\n"),
            Some((2, 1, 300))
        );
        assert_eq!(parse_claude_version("garbage"), None);
        assert!(supports_exec_form(Some((2, 1, 139))));
        assert!(supports_exec_form(Some((3, 0, 0))));
        assert!(!supports_exec_form(Some((2, 1, 138))));
        assert!(!supports_exec_form(None));
    }

    #[test]
    fn install_file_roundtrip() {
        let tmp = TempDir::new();
        assert_eq!(
            install_claude_hooks(tmp.path(), EXE, true).unwrap(),
            HookInstall::Written
        );
        assert_eq!(
            install_claude_hooks(tmp.path(), EXE, true).unwrap(),
            HookInstall::AlreadyCurrent
        );
        let file = tmp.path().join("settings.json");
        std::fs::write(&file, b"{ broken").unwrap();
        assert_eq!(
            install_claude_hooks(tmp.path(), EXE, true).unwrap(),
            HookInstall::SkippedInvalid
        );
        assert_eq!(std::fs::read(&file).unwrap(), b"{ broken");
    }

    #[test]
    fn hook_writes_status_file() {
        let tmp = TempDir::new();
        let paths = AppPaths::at(tmp.path());
        let id = "0b7c5f0e-1111-4222-8333-944455556666";
        run_hook(
            &paths,
            "user-prompt-submit",
            &mut &b"{\"prompt\":\"secret\"}"[..],
            Some(id.into()),
        )
        .unwrap();
        let f = crate::core::status::read_status(&paths, id)
            .unwrap()
            .unwrap();
        assert_eq!(f.status, SessionStatus::Working);
        assert_eq!(f.event, "user-prompt-submit");
        let raw = std::fs::read_to_string(paths.status_file(id)).unwrap();
        assert!(!raw.contains("secret"), "prompt content never stored");

        let note = br#"{"message":"Claude needs your permission to use Bash","notification_type":"permission_prompt"}"#;
        run_hook(&paths, "notification", &mut &note[..], Some(id.into())).unwrap();
        let f = crate::core::status::read_status(&paths, id)
            .unwrap()
            .unwrap();
        assert_eq!(f.status, SessionStatus::Waiting);
        assert_eq!(
            f.message.as_deref(),
            Some("Claude needs your permission to use Bash")
        );

        let idle = br#"{"notification_type":"idle_prompt"}"#;
        run_hook(&paths, "notification", &mut &idle[..], Some(id.into())).unwrap();
        assert_eq!(
            crate::core::status::read_status(&paths, id)
                .unwrap()
                .unwrap()
                .status,
            SessionStatus::Idle
        );
        let auth = br#"{"notification_type":"auth_success"}"#;
        run_hook(&paths, "notification", &mut &auth[..], Some(id.into())).unwrap();
        assert_eq!(
            crate::core::status::read_status(&paths, id)
                .unwrap()
                .unwrap()
                .status,
            SessionStatus::Idle
        );

        // No session, bad id, unknown event: silently nothing.
        run_hook(&paths, "stop", &mut &b""[..], None).unwrap();
        run_hook(&paths, "stop", &mut &b""[..], Some("../../evil".into())).unwrap();
        run_hook(&paths, "bogus", &mut &b""[..], Some(id.into())).unwrap();
        assert_eq!(std::fs::read_dir(paths.status_dir()).unwrap().count(), 1);
    }
}
