//! Status files written by `agentdeck hook` and watched by the GUI.
//!
//! One file per session: `~/.agentdeck/status/<session id>.json`, written
//! atomically (temp file + rename). The GUI watches the directory with
//! `notify`, parses changed files, updates the in-memory session status and
//! emits the `session-status` event.

use serde::{Deserialize, Serialize};

use super::config::AppPaths;
use super::error::{AppError, AppResult};
use super::session::{SessionStatus, SessionStatusEvent};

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

/// Watches the status dir and reports changes. The real implementation uses
/// `notify::recommended_watcher` and calls `on_change` per parsed file.
pub struct StatusWatcher {
    /// Kept alive for as long as the watcher should run.
    _watcher: Option<notify::RecommendedWatcher>,
}

impl StatusWatcher {
    /// Start watching. Scaffold: not implemented.
    pub fn start(
        _paths: &AppPaths,
        _on_change: Box<dyn Fn(StatusFile) + Send + Sync + 'static>,
    ) -> AppResult<Self> {
        Err(AppError::not_implemented("Watching session status"))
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
}
