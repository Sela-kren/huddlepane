//! Sessions: one long-lived terminal process (agent or plain shell) owned by
//! a persistence backend (tmux or the native host).
//!
//! The GUI never owns the process. It owns *attachments*: a PTY stream to the
//! backend's session, identified by an `attachId`. Closing the window drops
//! attachments, never sessions.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::backend::BackendSession;
use super::error::{AppError, AppResult, ErrorCode};
use super::fsutil;
use super::worktree::WorktreeInfo;

/// Event names emitted by the backend to the frontend. The payload types are
/// declared next to them.
pub mod events {
    /// Payload: [`super::SessionStatusEvent`].
    pub const SESSION_STATUS: &str = "session-status";
    /// No payload. The frontend should call `sessions_list` again.
    pub const SESSIONS_CHANGED: &str = "sessions-changed";
    /// Payload: [`super::PtyExitEvent`].
    pub const PTY_EXIT: &str = "pty-exit";
    /// Payload: `{ "id": string | null }`: the chat that changed, or `null` when
    /// the list of bots did.
    pub const CHAT_CHANGED: &str = "chat-changed";
    /// Payload: [`crate::core::chat::ChatLiveEvent`].
    pub const CHAT_LIVE: &str = "chat-live";
    /// No payload. The list of remote machines, or whether one can be
    /// reached, changed.
    pub const MACHINES_CHANGED: &str = "machines-changed";
}

/// Coarse agent state, driven by `agentdeck hook` status files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    /// The agent is generating or running tools.
    Working,
    /// The agent finished its turn and waits for the next prompt.
    #[default]
    Idle,
    /// The agent is blocked on the user (permission prompt, question).
    Waiting,
    /// The process has exited.
    Stopped,
    /// Remote sessions only: the machine cannot be reached right now. The
    /// process is probably still running there.
    Disconnected,
}

/// Which persistence backend owns a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackendKind {
    Tmux,
    Native,
    /// tmux on another machine, over SSH (see `core::remote`).
    Remote,
}

/// A session as exchanged with the frontend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// Stable id (UUID v4 string). Also the `AGENTDECK_SESSION` env value.
    pub id: String,
    /// Display name, unique among sessions.
    pub name: String,
    /// Profile name, or `None` for a plain shell.
    pub profile: Option<String>,
    /// Working directory (the worktree path when `worktree` is set).
    pub cwd: String,
    pub worktree: Option<WorktreeInfo>,
    /// Command override. `None` = the profile's agent, or the default shell.
    pub command: Option<String>,
    pub backend: BackendKind,
    /// Id of the machine a remote session runs on, `None` = this computer.
    #[serde(default)]
    pub machine: Option<String>,
    /// Name inside the backend: `agentdeck-<...>` for tmux, host session id
    /// for native.
    pub backend_name: String,
    pub status: SessionStatus,
    pub git_branch: Option<String>,
    /// RFC 3339 timestamp.
    pub created_at: String,
}

/// Arguments of `session_create` (all top-level command args).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    pub name: Option<String>,
    pub profile: Option<String>,
    pub cwd: String,
    pub command: Option<String>,
    /// Create a fresh git worktree under the repo for this session.
    pub worktree: bool,
}

/// Payload of the `session-status` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatusEvent {
    pub id: String,
    pub status: SessionStatus,
}

/// Payload of the `pty-exit` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitEvent {
    pub attach_id: String,
}

/// Prefix of every backend session HuddlePane creates (tmux and native).
/// Discovery in `sessions_list` only adopts sessions with this prefix.
pub const BACKEND_NAME_PREFIX: &str = "agentdeck-";

/// Env vars HuddlePane sets in every session, used to re-adopt sessions that
/// are missing from `sessions.json`.
pub const ENV_SESSION_ID: &str = "AGENTDECK_SESSION";
pub const ENV_PROFILE: &str = "AGENTDECK_PROFILE";
pub const ENV_NAME: &str = "AGENTDECK_NAME";

/// Maximum display name length, in characters.
pub const MAX_NAME_CHARS: usize = 64;

/// Derive the backend name for a slug.
pub fn backend_name_for(slug: &str) -> String {
    format!("{BACKEND_NAME_PREFIX}{slug}")
}

/// Create a fresh session id.
pub fn new_session_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// True for strings that are safe to use as a session id in a file name.
pub fn is_valid_session_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Current time as RFC 3339, for `created_at`.
pub fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// Validate and normalize a display name: trimmed, 1 to 64 characters, no
/// control characters. Any other Unicode is fine (names are labels only).
pub fn validate_session_name(name: &str) -> AppResult<String> {
    let trimmed = name.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > MAX_NAME_CHARS || trimmed.chars().any(char::is_control) {
        return Err(AppError::new(
            ErrorCode::InvalidName,
            format!(
                "\"{}\" is not a valid session name. Use 1 to {MAX_NAME_CHARS} characters without line breaks.",
                name.trim()
            ),
        ));
    }
    Ok(trimmed.to_string())
}

/// Turn a display name into a slug: lowercase ASCII letters, digits and
/// single dashes, at most 40 characters. Used for backend names, worktree
/// folders and branch names. Never empty.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            dash = false;
        } else if !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "session".to_string()
    } else {
        out
    }
}

/// `base`, or `base-2`, `base-3`, ... whichever is not `taken`.
pub fn unique_slug(base: &str, taken: impl Fn(&str) -> bool) -> String {
    if !taken(base) {
        return base.to_string();
    }
    (2..)
        .map(|n| format!("{base}-{n}"))
        .find(|s| !taken(s))
        .expect("infinite iterator")
}

/// Generated display name: `<base> 1`, `<base> 2`, ... (first free).
pub fn generate_name(base: &str, taken: impl Fn(&str) -> bool) -> String {
    (1..)
        .map(|n| format!("{base} {n}"))
        .find(|s| !taken(s))
        .expect("infinite iterator")
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SessionsFile {
    version: u32,
    sessions: Vec<Session>,
}

/// Session metadata registry, persisted to `sessions.json` (atomic writes).
#[derive(Debug)]
pub struct SessionRegistry {
    file: PathBuf,
    sessions: Mutex<Vec<Session>>,
}

impl SessionRegistry {
    /// Load `sessions.json`. A missing file is empty. A corrupt file is
    /// moved aside (`sessions.json.corrupt-<ts>`) and treated as empty, so
    /// discovery can re-adopt running sessions instead of failing startup.
    pub fn load(file: PathBuf) -> Self {
        let sessions = match fsutil::read_json::<SessionsFile>(&file) {
            Ok(Some(f)) => f.sessions,
            Ok(None) => Vec::new(),
            Err(err) => {
                let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
                let aside = file.with_extension(format!("json.corrupt-{stamp}"));
                tracing::warn!(
                    "sessions.json is unreadable ({err}); moved to {}",
                    aside.display()
                );
                let _ = std::fs::rename(&file, &aside);
                Vec::new()
            }
        };
        Self {
            file,
            sessions: Mutex::new(sessions),
        }
    }

    /// In-memory registry (tests).
    pub fn in_memory(file: PathBuf) -> Self {
        Self {
            file,
            sessions: Mutex::new(Vec::new()),
        }
    }

    /// Path of the backing `sessions.json`.
    pub fn file(&self) -> &std::path::Path {
        &self.file
    }

    fn save(&self, sessions: &[Session]) -> AppResult<()> {
        fsutil::write_json(
            &self.file,
            &SessionsFile {
                version: 1,
                sessions: sessions.to_vec(),
            },
        )
    }

    pub fn list(&self) -> Vec<Session> {
        self.lock().clone()
    }

    pub fn get(&self, id: &str) -> AppResult<Session> {
        self.lock()
            .iter()
            .find(|s| s.id == id)
            .cloned()
            .ok_or_else(|| AppError::session_not_found(id))
    }

    /// Insert or replace (by id) and persist.
    pub fn upsert(&self, session: Session) -> AppResult<()> {
        let mut sessions = self.lock();
        match sessions.iter_mut().find(|s| s.id == session.id) {
            Some(existing) => *existing = session,
            None => sessions.push(session),
        }
        self.save(&sessions)
    }

    /// Replace the whole list and persist.
    pub fn replace_all(&self, next: Vec<Session>) -> AppResult<()> {
        let mut sessions = self.lock();
        *sessions = next;
        self.save(&sessions)
    }

    /// Save the current in-memory list.
    pub fn persist(&self) -> AppResult<()> {
        let sessions = self.lock();
        self.save(&sessions)
    }

    /// Update one session's status in memory. Returns true if it changed.
    /// Not persisted (status is recomputed on every start).
    pub fn set_status(&self, id: &str, status: SessionStatus) -> bool {
        let mut sessions = self.lock();
        match sessions.iter_mut().find(|s| s.id == id) {
            Some(s) if s.status != status => {
                s.status = status;
                true
            }
            _ => false,
        }
    }

    pub fn remove(&self, id: &str) -> AppResult<Session> {
        let mut sessions = self.lock();
        let idx = sessions
            .iter()
            .position(|s| s.id == id)
            .ok_or_else(|| AppError::session_not_found(id))?;
        let removed = sessions.remove(idx);
        self.save(&sessions)?;
        Ok(removed)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Session>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Outcome of [`reconcile`].
#[derive(Debug, Default)]
pub struct Reconciled {
    /// Stored sessions with their liveness applied.
    pub sessions: Vec<Session>,
    /// Backend sessions (with the HuddlePane prefix) that no stored session
    /// knows about: candidates for re-adoption.
    pub unknown: Vec<BackendSession>,
    /// Whether any stored session changed (status moved to/from stopped).
    pub changed: bool,
}

/// Apply what a backend reports to the stored sessions of that backend.
///
/// - A stored session missing from `live`, or reported dead, becomes
///   `stopped`.
/// - A stored `stopped` session reported alive becomes `idle` (it was
///   started elsewhere, or the backend came back).
/// - Live sessions with the HuddlePane prefix that no stored session maps to
///   are returned in `unknown`.
///
/// Sessions of other backends are passed through untouched.
pub fn reconcile(stored: Vec<Session>, kind: BackendKind, live: &[BackendSession]) -> Reconciled {
    let by_name: HashMap<&str, &BackendSession> =
        live.iter().map(|b| (b.backend_name.as_str(), b)).collect();
    let mut changed = false;
    let sessions: Vec<Session> = stored
        .into_iter()
        .map(|mut s| {
            if s.backend != kind {
                return s;
            }
            let alive = by_name
                .get(s.backend_name.as_str())
                .is_some_and(|b| b.alive);
            if !alive && s.status != SessionStatus::Stopped {
                s.status = SessionStatus::Stopped;
                changed = true;
            } else if alive && s.status == SessionStatus::Stopped {
                s.status = SessionStatus::Idle;
                changed = true;
            }
            s
        })
        .collect();
    let known: std::collections::HashSet<&str> = sessions
        .iter()
        .filter(|s| s.backend == kind)
        .map(|s| s.backend_name.as_str())
        .collect();
    let unknown = live
        .iter()
        .filter(|b| {
            b.alive
                && b.backend_name.starts_with(BACKEND_NAME_PREFIX)
                && !known.contains(b.backend_name.as_str())
        })
        .cloned()
        .collect();
    Reconciled {
        sessions,
        unknown,
        changed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_json_shape() {
        let s = Session {
            id: "1".into(),
            name: "n".into(),
            profile: None,
            cwd: "/".into(),
            worktree: None,
            command: None,
            backend: BackendKind::Native,
            machine: None,
            backend_name: backend_name_for("n"),
            status: SessionStatus::Idle,
            git_branch: None,
            created_at: now_rfc3339(),
        };
        let v = serde_json::to_value(&s).unwrap();
        for key in [
            "id",
            "name",
            "profile",
            "cwd",
            "worktree",
            "command",
            "backend",
            "machine",
            "backendName",
            "status",
            "gitBranch",
            "createdAt",
        ] {
            assert!(v.get(key).is_some(), "missing {key}");
        }
        assert_eq!(v["backend"], "native");
        assert_eq!(v["status"], "idle");
        assert!(v["profile"].is_null());
    }

    #[test]
    fn event_payload_shapes() {
        let v = serde_json::to_value(PtyExitEvent {
            attach_id: "a".into(),
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "attachId": "a" }));
        let v = serde_json::to_value(SessionStatusEvent {
            id: "s".into(),
            status: SessionStatus::Waiting,
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "id": "s", "status": "waiting" }));
    }

    fn sess(id: &str, backend_name: &str, status: SessionStatus) -> Session {
        Session {
            id: id.into(),
            name: id.into(),
            profile: None,
            cwd: "/".into(),
            worktree: None,
            command: None,
            backend: BackendKind::Native,
            machine: None,
            backend_name: backend_name.into(),
            status,
            git_branch: None,
            created_at: now_rfc3339(),
        }
    }

    fn live(name: &str, alive: bool) -> BackendSession {
        BackendSession {
            backend_name: name.into(),
            alive,
            ..BackendSession::default()
        }
    }

    #[test]
    fn names_and_slugs() {
        assert_eq!(validate_session_name("  My Agent  ").unwrap(), "My Agent");
        assert_eq!(validate_session_name("日本語 ok").unwrap(), "日本語 ok");
        for bad in ["", "   ", "a\nb", &"x".repeat(65)] {
            assert_eq!(
                validate_session_name(bad).unwrap_err().code,
                ErrorCode::InvalidName
            );
        }
        assert_eq!(slugify("My Agent #2!"), "my-agent-2");
        assert_eq!(slugify("--Fix: the BUG--"), "fix-the-bug");
        assert_eq!(slugify("日本語"), "session");
        assert!(slugify(&"ab ".repeat(40)).len() <= 40);
        let taken = ["a", "a-2"];
        assert_eq!(unique_slug("a", |s| taken.contains(&s)), "a-3");
        assert_eq!(unique_slug("b", |s| taken.contains(&s)), "b");
        assert_eq!(generate_name("shell", |s| s == "shell 1"), "shell 2");
        assert!(is_valid_session_id(&new_session_id()));
        assert!(!is_valid_session_id("../etc"));
    }

    #[test]
    fn registry_persists() {
        let tmp = crate::core::testutil::TempDir::new();
        let file = tmp.path().join("sessions.json");
        let reg = SessionRegistry::load(file.clone());
        reg.upsert(sess("1", "agentdeck-a", SessionStatus::Idle))
            .unwrap();
        reg.upsert(sess("2", "agentdeck-b", SessionStatus::Idle))
            .unwrap();
        reg.remove("1").unwrap();
        let reg = SessionRegistry::load(file.clone());
        assert_eq!(reg.list().len(), 1);
        assert_eq!(reg.get("2").unwrap().backend_name, "agentdeck-b");
        std::fs::write(&file, b"garbage").unwrap();
        assert!(SessionRegistry::load(file).list().is_empty());
    }

    /// A `sessions.json` written before remote sessions existed.
    #[test]
    fn old_sessions_still_load() {
        let tmp = crate::core::testutil::TempDir::new();
        let file = tmp.path().join("sessions.json");
        std::fs::write(
            &file,
            br#"{"version":1,"sessions":[{"id":"1","name":"a","profile":"work","cwd":"/w",
                "worktree":null,"command":null,"backend":"tmux","backendName":"agentdeck-a",
                "status":"idle","gitBranch":null,"createdAt":"2026-01-01T00:00:00Z"}]}"#,
        )
        .unwrap();
        let s = SessionRegistry::load(file).get("1").unwrap();
        assert_eq!(s.machine, None);
        assert_eq!(s.backend, BackendKind::Tmux);
    }

    #[test]
    fn reconcile_marks_and_discovers() {
        let stored = vec![
            sess("1", "agentdeck-a", SessionStatus::Working),
            sess("2", "agentdeck-b", SessionStatus::Stopped),
            sess("3", "agentdeck-c", SessionStatus::Idle),
            Session {
                backend: BackendKind::Tmux,
                ..sess("4", "agentdeck-a", SessionStatus::Idle)
            },
        ];
        let backend = vec![
            live("agentdeck-a", true),
            live("agentdeck-b", true),
            live("agentdeck-c", false),
            live("agentdeck-new", true),
            live("agentdeck-dead", false),
            live("someone-else", true),
        ];
        let r = reconcile(stored, BackendKind::Native, &backend);
        assert!(r.changed);
        let status = |id: &str| r.sessions.iter().find(|s| s.id == id).unwrap().status;
        assert_eq!(status("1"), SessionStatus::Working);
        assert_eq!(status("2"), SessionStatus::Idle);
        assert_eq!(status("3"), SessionStatus::Stopped);
        assert_eq!(status("4"), SessionStatus::Idle, "other backend untouched");
        let unknown: Vec<_> = r.unknown.iter().map(|b| b.backend_name.as_str()).collect();
        assert_eq!(unknown, vec!["agentdeck-new"]);

        let r = reconcile(r.sessions, BackendKind::Native, &backend);
        assert!(!r.changed, "idempotent");
        let r = reconcile(r.sessions, BackendKind::Native, &[]);
        assert!(
            r.sessions
                .iter()
                .filter(|s| s.backend == BackendKind::Native)
                .all(|s| s.status == SessionStatus::Stopped)
        );
    }
}
