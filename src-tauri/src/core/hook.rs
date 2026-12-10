//! `agentdeck hook <event>`: the Claude Code hook handler.
//!
//! AgentDeck registers itself as a Claude Code hook command (in the
//! profile's `settings.json`, written by the backend, never by reading
//! credentials) like:
//!
//! ```text
//! "<path to agentdeck executable>" hook stop
//! ```
//!
//! Claude Code runs it with the hook JSON on stdin. The handler reads the
//! session id from the `AGENTDECK_SESSION` env var (set by AgentDeck when it
//! launched the session), maps the event to a [`SessionStatus`] and writes
//! `~/.agentdeck/status/<session>.json` atomically (write temp + rename).
//! No shell scripts, so it works the same on Windows.
//!
//! The handler must be fast, must never block Claude, and must exit 0 even
//! when `AGENTDECK_SESSION` is missing (a session not started by AgentDeck).

use std::io::Read;

use super::config::AppPaths;
use super::error::{AppError, AppResult};
use super::session::SessionStatus;

/// Env var carrying the AgentDeck session id into the agent process.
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

/// Run the hook handler.
///
/// `event` is the CLI argument, `stdin` the hook JSON, `session_id` the value
/// of `AGENTDECK_SESSION`. Scaffold: not implemented.
pub fn run_hook(
    _paths: &AppPaths,
    _event: &str,
    _stdin: &mut dyn Read,
    _session_id: Option<String>,
) -> AppResult<()> {
    Err(AppError::not_implemented("The Claude Code hook handler"))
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
}
