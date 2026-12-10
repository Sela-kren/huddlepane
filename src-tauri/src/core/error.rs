//! The single error type that crosses the IPC boundary.
//!
//! Every Tauri command returns `Result<T, AppError>`. On the wire an error is
//! `{ "code": "<snake_case code>", "message": "<friendly sentence>" }`.
//! Messages must be actionable sentences a user can act on, never raw debug
//! output, and must never contain credential material.

use serde::{Deserialize, Serialize};

/// Machine-readable error codes. The frontend switches on these, so treat
/// them as part of the public contract (add new ones, never rename).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// tmux backend requested but tmux is not on PATH.
    TmuxNotInstalled,
    /// The agent binary for a profile (claude, codex, ...) is not on PATH.
    AgentNotOnPath,
    /// A session with that name already exists.
    SessionNameClash,
    /// The given path is not inside a git repository.
    #[serde(rename = "not_a_git_repo")]
    NotAGitRepo,
    /// A profile with that name already exists.
    ProfileExists,
    /// No profile with that name.
    ProfileNotFound,
    /// The profile cannot be renamed or deleted while sessions use it.
    ProfileInUse,
    /// No session with that id.
    SessionNotFound,
    /// A profile or session name failed validation.
    InvalidName,
    /// The native host daemon could not be started or reached.
    HostUnavailable,
    /// Filesystem or process I/O failure.
    Io,
    /// Anything else. Should be rare.
    Internal,
    /// Scaffold placeholder: the operation exists in the contract but has no
    /// implementation yet.
    NotImplemented,
}

impl ErrorCode {
    /// The wire string for this code (same as its serde form).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TmuxNotInstalled => "tmux_not_installed",
            Self::AgentNotOnPath => "agent_not_on_path",
            Self::SessionNameClash => "session_name_clash",
            Self::NotAGitRepo => "not_a_git_repo",
            Self::ProfileExists => "profile_exists",
            Self::ProfileNotFound => "profile_not_found",
            Self::ProfileInUse => "profile_in_use",
            Self::SessionNotFound => "session_not_found",
            Self::InvalidName => "invalid_name",
            Self::HostUnavailable => "host_unavailable",
            Self::Io => "io",
            Self::Internal => "internal",
            Self::NotImplemented => "not_implemented",
        }
    }
}

/// Error returned by every core operation and every Tauri command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{message}")]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
}

/// Convenience alias used throughout `core`.
pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// Placeholder error for contract operations that are not built yet.
    pub fn not_implemented(what: &str) -> Self {
        Self::new(
            ErrorCode::NotImplemented,
            format!("{what} is not implemented yet in this build of AgentDeck."),
        )
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    pub fn invalid_name(name: &str) -> Self {
        Self::new(
            ErrorCode::InvalidName,
            format!("\"{name}\" is not a valid name. Use 1 to 32 letters, digits, '-' or '_'."),
        )
    }

    pub fn profile_not_found(name: &str) -> Self {
        Self::new(
            ErrorCode::ProfileNotFound,
            format!("There is no profile named \"{name}\". Create it first from the sidebar."),
        )
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Io, message)
    }

    pub fn host_unavailable(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::HostUnavailable, message)
    }

    pub fn session_not_found(id: &str) -> Self {
        Self::new(
            ErrorCode::SessionNotFound,
            format!("Session {id} no longer exists. It may have been stopped or removed."),
        )
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        Self::new(
            ErrorCode::Io,
            format!("A file or process operation failed: {err}."),
        )
    }
}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        Self::internal(format!("Could not read or write JSON data: {err}."))
    }
}

impl From<toml::de::Error> for AppError {
    fn from(err: toml::de::Error) -> Self {
        Self::internal(format!(
            "The AgentDeck config file is not valid TOML: {err}."
        ))
    }
}

impl From<toml::ser::Error> for AppError {
    fn from(err: toml::ser::Error) -> Self {
        Self::internal(format!("Could not save the AgentDeck config file: {err}."))
    }
}

impl From<anyhow::Error> for AppError {
    fn from(err: anyhow::Error) -> Self {
        Self::internal(format!("{err:#}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_as_code_and_message() {
        let err = AppError::new(ErrorCode::NotAGitRepo, "nope");
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "code": "not_a_git_repo", "message": "nope" })
        );
    }

    #[test]
    fn as_str_matches_serde() {
        for code in [
            ErrorCode::TmuxNotInstalled,
            ErrorCode::AgentNotOnPath,
            ErrorCode::SessionNameClash,
            ErrorCode::NotAGitRepo,
            ErrorCode::ProfileExists,
            ErrorCode::ProfileNotFound,
            ErrorCode::ProfileInUse,
            ErrorCode::SessionNotFound,
            ErrorCode::InvalidName,
            ErrorCode::HostUnavailable,
            ErrorCode::Io,
            ErrorCode::Internal,
            ErrorCode::NotImplemented,
        ] {
            let json = serde_json::to_value(code).unwrap();
            assert_eq!(json, serde_json::Value::String(code.as_str().to_string()));
        }
    }
}
