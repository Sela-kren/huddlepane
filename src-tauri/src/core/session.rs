//! Sessions: one long-lived terminal process (agent or plain shell) owned by
//! a persistence backend (tmux or the native host).
//!
//! The GUI never owns the process. It owns *attachments*: a PTY stream to the
//! backend's session, identified by an `attachId`. Closing the window drops
//! attachments, never sessions.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::error::{AppError, AppResult};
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
}

/// Which persistence backend owns a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackendKind {
    Tmux,
    Native,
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

/// Prefix of every tmux session AgentDeck creates. Discovery in
/// `sessions_list` only adopts tmux sessions with this prefix.
pub const BACKEND_NAME_PREFIX: &str = "agentdeck-";

/// Derive the backend name for a session id.
pub fn backend_name_for(id: &str) -> String {
    format!("{BACKEND_NAME_PREFIX}{id}")
}

/// Create a fresh session id.
pub fn new_session_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Current time as RFC 3339, for `created_at`.
pub fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// Session metadata registry, persisted to `sessions.json` by the real
/// implementation. The scaffold keeps it in memory.
#[derive(Debug)]
pub struct SessionRegistry {
    file: PathBuf,
    sessions: Mutex<Vec<Session>>,
}

impl SessionRegistry {
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            sessions: Mutex::new(Vec::new()),
        }
    }

    /// Path of the backing `sessions.json`.
    pub fn file(&self) -> &std::path::Path {
        &self.file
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

    pub fn upsert(&self, session: Session) {
        let mut sessions = self.lock();
        match sessions.iter_mut().find(|s| s.id == session.id) {
            Some(existing) => *existing = session,
            None => sessions.push(session),
        }
    }

    pub fn remove(&self, id: &str) -> AppResult<Session> {
        let mut sessions = self.lock();
        let idx = sessions
            .iter()
            .position(|s| s.id == id)
            .ok_or_else(|| AppError::session_not_found(id))?;
        Ok(sessions.remove(idx))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Session>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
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
            backend_name: backend_name_for("1"),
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
}
