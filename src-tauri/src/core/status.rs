//! Status files written by `agentdeck hook` and watched by the GUI.
//!
//! One file per session: `~/.agentdeck/status/<session id>.json`, written
//! atomically (temp file + rename). The GUI watches the directory with
//! `notify`, parses changed files, updates the in-memory session status and
//! emits the `session-status` event.
//!
//! # Effective status
//!
//! [`effective_status`] combines three sources, in order:
//! 1. process gone = `stopped`;
//! 2. a hook status file written during the current run of the process
//!    ("fresh") wins: Claude sessions report exact states. A `working`
//!    status with no output for [`HOOK_WORKING_STALE_MS`] decays to `idle`
//!    (Claude sends no Stop hook when the user interrupts a turn);
//! 3. otherwise heuristics on the PTY output: a known approval prompt at the
//!    end of the output and quiet = `waiting`, output in the last
//!    [`ACTIVE_WINDOW_MS`] = `working`, else `idle`.

use std::path::Path;

use serde::{Deserialize, Serialize};

use super::config::AppPaths;
use super::error::{AppError, AppResult};
use super::session::{SessionStatus, SessionStatusEvent, is_valid_session_id};

/// Contents of a status file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusFile {
    pub session_id: String,
    pub status: SessionStatus,
    /// CLI name of the hook event that produced it, e.g. `stop`.
    pub event: String,
    /// RFC 3339 timestamp.
    pub updated_at: String,
    /// Optional short human text (e.g. Claude's notification message).
    /// Never contains prompt or transcript content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl StatusFile {
    pub fn to_event(&self) -> SessionStatusEvent {
        SessionStatusEvent {
            id: self.session_id.clone(),
            status: self.status,
        }
    }
}

/// Read one session's status file, if any.
pub fn read_status(paths: &AppPaths, session_id: &str) -> AppResult<Option<StatusFile>> {
    match std::fs::read_to_string(paths.status_file(session_id)) {
        Ok(text) => Ok(Some(serde_json::from_str(&text)?)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// Output within this window counts as "working".
pub const ACTIVE_WINDOW_MS: i64 = 2000;

/// A hook `working` status with no output for this long decays to `idle`.
pub const HOOK_WORKING_STALE_MS: i64 = 20_000;

/// Quiet time required before an approval prompt counts as `waiting`.
const PROMPT_QUIET_MS: i64 = 700;

impl StatusFile {
    /// `updated_at` in ms since the epoch.
    pub fn updated_ms(&self) -> Option<i64> {
        chrono::DateTime::parse_from_rfc3339(&self.updated_at)
            .ok()
            .map(|t| t.timestamp_millis())
    }
}

/// Inputs of [`effective_status`] for one session.
#[derive(Debug, Clone, Default)]
pub struct StatusInputs<'a> {
    pub alive: bool,
    /// When the current process started (ms), if known.
    pub started_ms: Option<i64>,
    pub hook: Option<&'a StatusFile>,
    pub last_output_ms: Option<i64>,
    /// Recent output as text (ANSI allowed; stripped here).
    pub tail: Option<&'a str>,
}

/// Compute a session's status. See the module docs.
pub fn effective_status(input: &StatusInputs<'_>, now_ms: i64) -> SessionStatus {
    if !input.alive {
        return SessionStatus::Stopped;
    }
    let quiet_ms = input.last_output_ms.map(|t| now_ms - t);
    if let Some(hook) = input.hook {
        let fresh = match (hook.updated_ms(), input.started_ms) {
            (Some(updated), Some(started)) => updated + 2000 >= started,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if fresh {
            return match hook.status {
                SessionStatus::Working if quiet_ms.is_some_and(|q| q > HOOK_WORKING_STALE_MS) => {
                    SessionStatus::Idle
                }
                // SessionEnd while the process lives (e.g. /clear): idle.
                SessionStatus::Stopped => SessionStatus::Idle,
                s => s,
            };
        }
    }
    let waiting = input.tail.is_some_and(|t| detect_waiting(&strip_ansi(t)))
        && quiet_ms.is_none_or(|q| q >= PROMPT_QUIET_MS);
    if waiting {
        return SessionStatus::Waiting;
    }
    match quiet_ms {
        Some(q) if q < ACTIVE_WINDOW_MS => SessionStatus::Working,
        _ => SessionStatus::Idle,
    }
}

/// Remove ANSI escape sequences (CSI, OSC, two-byte escapes) and carriage
/// returns.
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some('(' | ')' | '#' | '%') => {
                    chars.next();
                }
                _ => {}
            },
            '\r' => {}
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

/// Phrases of approval prompts of common agents and tools, lowercase.
const WAITING_PATTERNS: &[&str] = &[
    "(y/n)",
    "[y/n]",
    "(yes/no)",
    "[yes/no]",
    "(y)es/(n)o",
    "do you want to proceed",
    "do you want to make this edit",
    "do you want to run",
    "do you want to allow",
    "do you want to create",
    "allow command?",
    "allow execution",
    "apply this change?",
    "approve this",
    "waiting for approval",
    "requires approval",
    "press enter to continue",
    "would you like to run the following command",
    "allow once",
];

/// Whether the end of the (ANSI-stripped) output looks like an approval
/// prompt. Only the last few non-empty lines are checked, so a prompt that
/// scrolled away does not count.
pub fn detect_waiting(text: &str) -> bool {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let start = lines.len().saturating_sub(8);
    lines[start..].iter().any(|line| {
        let l = line.to_lowercase();
        WAITING_PATTERNS.iter().any(|p| l.contains(p))
    })
}

/// Parse the session id from a status file path (`<id>.json`).
fn id_from_path(path: &Path) -> Option<String> {
    if path.extension()?.to_str()? != "json" {
        return None;
    }
    let stem = path.file_stem()?.to_str()?;
    (!stem.starts_with('.') && is_valid_session_id(stem)).then(|| stem.to_string())
}

/// Watches the status dir and reports changes.
pub struct StatusWatcher {
    /// Kept alive for as long as the watcher should run.
    _watcher: notify::RecommendedWatcher,
}

impl StatusWatcher {
    /// Start watching `status/`. `on_change` gets each parsed file after a
    /// create/modify/rename. Unreadable or half-written files are skipped
    /// (writes are atomic renames, so this is rare).
    pub fn start(
        paths: &AppPaths,
        on_change: Box<dyn Fn(StatusFile) + Send + Sync + 'static>,
    ) -> AppResult<Self> {
        use notify::{EventKind, RecursiveMode, Watcher};
        let dir = paths.status_dir();
        std::fs::create_dir_all(&dir)?;
        let paths_c = paths.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(event) = res else { return };
            if matches!(event.kind, EventKind::Remove(_) | EventKind::Access(_)) {
                return;
            }
            for path in &event.paths {
                let Some(id) = id_from_path(path) else {
                    continue;
                };
                if let Ok(Some(file)) = read_status(&paths_c, &id)
                    && file.session_id == id
                {
                    on_change(file);
                }
            }
        })
        .map_err(|e| AppError::internal(format!("Could not watch session status files: {e}.")))?;
        watcher
            .watch(&dir, RecursiveMode::NonRecursive)
            .map_err(|e| {
                AppError::internal(format!("Could not watch session status files: {e}."))
            })?;
        Ok(Self { _watcher: watcher })
    }
}

/// Delete a session's status file (on remove / restart).
pub fn clear_status(paths: &AppPaths, session_id: &str) {
    if is_valid_session_id(session_id) {
        let _ = std::fs::remove_file(paths.status_file(session_id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_file_shape() {
        let f = StatusFile {
            session_id: "s".into(),
            status: SessionStatus::Waiting,
            event: "notification".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            message: None,
        };
        let v = serde_json::to_value(&f).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "sessionId": "s",
                "status": "waiting",
                "event": "notification",
                "updatedAt": "2026-01-01T00:00:00Z"
            })
        );
    }

    fn hook(status: SessionStatus, updated_ms: i64) -> StatusFile {
        StatusFile {
            session_id: "s".into(),
            status,
            event: "x".into(),
            updated_at: chrono::DateTime::from_timestamp_millis(updated_ms)
                .unwrap()
                .to_rfc3339(),
            message: None,
        }
    }

    #[test]
    fn status_rules() {
        let now = 1_000_000_000;
        let base = StatusInputs {
            alive: true,
            started_ms: Some(now - 60_000),
            ..StatusInputs::default()
        };
        let st = |i: &StatusInputs<'_>| effective_status(i, now);
        assert_eq!(
            st(&StatusInputs {
                alive: false,
                ..base.clone()
            }),
            SessionStatus::Stopped
        );
        assert_eq!(st(&base), SessionStatus::Idle);
        assert_eq!(
            st(&StatusInputs {
                last_output_ms: Some(now - 500),
                ..base.clone()
            }),
            SessionStatus::Working
        );
        assert_eq!(
            st(&StatusInputs {
                last_output_ms: Some(now - 5000),
                ..base.clone()
            }),
            SessionStatus::Idle
        );
        let tail = "Run this command?\n\x1b[1mAllow command? (y/n)\x1b[0m ";
        assert_eq!(
            st(&StatusInputs {
                last_output_ms: Some(now - 1500),
                tail: Some(tail),
                ..base.clone()
            }),
            SessionStatus::Waiting
        );
        // Fresh hook data wins over output heuristics.
        let h = hook(SessionStatus::Waiting, now - 30_000);
        assert_eq!(
            st(&StatusInputs {
                hook: Some(&h),
                last_output_ms: Some(now - 100),
                ..base.clone()
            }),
            SessionStatus::Waiting
        );
        // A hook from a previous run is ignored.
        let old = hook(SessionStatus::Waiting, now - 120_000);
        assert_eq!(
            st(&StatusInputs {
                hook: Some(&old),
                last_output_ms: Some(now - 100),
                ..base.clone()
            }),
            SessionStatus::Working
        );
        // Stale "working" (interrupted turn) decays to idle.
        let w = hook(SessionStatus::Working, now - 50_000);
        assert_eq!(
            st(&StatusInputs {
                hook: Some(&w),
                last_output_ms: Some(now - 30_000),
                ..base.clone()
            }),
            SessionStatus::Idle
        );
        assert_eq!(
            st(&StatusInputs {
                hook: Some(&w),
                last_output_ms: Some(now - 1_000),
                ..base.clone()
            }),
            SessionStatus::Working
        );
        let end = hook(SessionStatus::Stopped, now - 1000);
        assert_eq!(
            st(&StatusInputs {
                hook: Some(&end),
                ..base.clone()
            }),
            SessionStatus::Idle
        );
    }

    #[test]
    fn ansi_and_prompts() {
        assert_eq!(
            strip_ansi("\x1b[31mred\x1b[0m\r\n\x1b]0;t\x07ok"),
            "red\nok"
        );
        assert!(detect_waiting(
            "Edit file?\n Do you want to make this edit to main.rs?\n 1. Yes\n 2. No"
        ));
        assert!(detect_waiting("Overwrite? [y/N]"));
        assert!(!detect_waiting("PS C:\\> "));
        let scrolled = format!("Proceed? (y/n)\n{}", "line\n".repeat(20));
        assert!(!detect_waiting(&scrolled));
        assert_eq!(
            id_from_path(Path::new("/x/abc-1.json")).as_deref(),
            Some("abc-1")
        );
        assert!(id_from_path(Path::new("/x/.abc.json.1234.tmp")).is_none());
        assert!(id_from_path(Path::new("/x/abc.txt")).is_none());
    }

    #[test]
    fn watcher_reports_changes() {
        let tmp = crate::core::testutil::TempDir::new();
        let paths = AppPaths::at(tmp.path());
        let (tx, rx) = std::sync::mpsc::channel();
        let tx = std::sync::Mutex::new(tx);
        let _w = StatusWatcher::start(
            &paths,
            Box::new(move |f| {
                let _ = tx.lock().unwrap().send(f);
            }),
        )
        .unwrap();
        let id = "0b7c5f0e-1111-4222-8333-944455556666";
        crate::core::hook::run_hook(&paths, "stop", &mut &b"{}"[..], Some(id.into())).unwrap();
        let f = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("event");
        assert_eq!(f.session_id, id);
        assert_eq!(f.status, SessionStatus::Idle);
    }
}
