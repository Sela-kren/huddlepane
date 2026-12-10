//! Profiles: one per agent account.
//!
//! A profile is a name, an agent kind, a UI color and a config dir at
//! `~/.agentdeck/profiles/<name>/`. Launching a Claude session for a profile
//! sets `CLAUDE_CONFIG_DIR=<config dir>`; the user runs `/login` once per
//! profile. AgentDeck never reads, copies or logs anything inside the config
//! dir. AgentDeck's own metadata is stored next to it in
//! `agentdeck-profile.toml` (name, agent, color only).

use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::config::AppPaths;
use super::error::{AppError, AppResult, ErrorCode};

/// File holding AgentDeck's own metadata inside a profile dir.
pub const PROFILE_META_FILE: &str = "agentdeck-profile.toml";

/// Which coding agent a profile launches.
///
/// JSON: `{"type":"claude"} | {"type":"codex"} | {"type":"gemini"} |
/// {"type":"aider"} | {"type":"custom","command":"..."}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AgentKind {
    Claude,
    Codex,
    Gemini,
    Aider,
    Custom { command: String },
}

impl AgentKind {
    /// Executable name looked up on PATH. `None` for custom commands.
    pub fn binary(&self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("claude"),
            Self::Codex => Some("codex"),
            Self::Gemini => Some("gemini"),
            Self::Aider => Some("aider"),
            Self::Custom { .. } => None,
        }
    }

    /// Env vars that point the agent at the profile's config dir.
    ///
    /// Only Claude has a well-defined variable today (`CLAUDE_CONFIG_DIR`);
    /// `CODEX_HOME` is used for Codex. Others get nothing and share the
    /// user's default config.
    pub fn config_env(&self, config_dir: &Path) -> Vec<(String, String)> {
        let dir = config_dir.to_string_lossy().into_owned();
        match self {
            Self::Claude => vec![("CLAUDE_CONFIG_DIR".into(), dir)],
            Self::Codex => vec![("CODEX_HOME".into(), dir)],
            Self::Gemini | Self::Aider | Self::Custom { .. } => Vec::new(),
        }
    }
}

/// A profile as exchanged with the frontend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// `[a-zA-Z0-9_-]{1,32}`, unique, also the dir name.
    pub name: String,
    pub agent: AgentKind,
    /// CSS color string, e.g. `#d97757`.
    pub color: String,
    /// Absolute path of `~/.agentdeck/profiles/<name>/`.
    pub config_dir: String,
}

/// Validate a profile name: `[a-zA-Z0-9_-]{1,32}`.
pub fn validate_name(name: &str) -> AppResult<()> {
    let ok = (1..=32).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok {
        Ok(())
    } else {
        Err(AppError::invalid_name(name))
    }
}

/// Profile persistence. The scaffold keeps profiles in memory; the backend
/// implementation should read/write `profiles/<name>/agentdeck-profile.toml`.
#[derive(Debug)]
pub struct ProfileStore {
    paths: AppPaths,
    profiles: Mutex<Vec<Profile>>,
}

impl ProfileStore {
    pub fn new(paths: AppPaths) -> Self {
        Self {
            paths,
            profiles: Mutex::new(Vec::new()),
        }
    }

    pub fn list(&self) -> AppResult<Vec<Profile>> {
        Ok(self.lock().clone())
    }

    pub fn get(&self, name: &str) -> AppResult<Profile> {
        self.lock()
            .iter()
            .find(|p| p.name == name)
            .cloned()
            .ok_or_else(|| AppError::profile_not_found(name))
    }

    /// Add a profile. Scaffold: in memory only, does not create the dir.
    pub fn add(&self, name: &str, agent: AgentKind, color: &str) -> AppResult<Profile> {
        validate_name(name)?;
        let mut profiles = self.lock();
        if profiles.iter().any(|p| p.name == name) {
            return Err(AppError::new(
                ErrorCode::ProfileExists,
                format!("A profile named \"{name}\" already exists. Pick another name."),
            ));
        }
        let profile = Profile {
            name: name.to_string(),
            agent,
            color: color.to_string(),
            config_dir: self.paths.profile_dir(name).to_string_lossy().into_owned(),
        };
        profiles.push(profile.clone());
        Ok(profile)
    }

    /// Rename a profile. Scaffold: in memory only, does not move the dir.
    pub fn rename(&self, name: &str, new_name: &str) -> AppResult<Profile> {
        validate_name(new_name)?;
        let mut profiles = self.lock();
        if profiles.iter().any(|p| p.name == new_name) {
            return Err(AppError::new(
                ErrorCode::ProfileExists,
                format!("A profile named \"{new_name}\" already exists. Pick another name."),
            ));
        }
        let profile = profiles
            .iter_mut()
            .find(|p| p.name == name)
            .ok_or_else(|| AppError::profile_not_found(name))?;
        profile.name = new_name.to_string();
        profile.config_dir = self
            .paths
            .profile_dir(new_name)
            .to_string_lossy()
            .into_owned();
        Ok(profile.clone())
    }

    /// Delete a profile. Scaffold: in memory only, does not touch the dir.
    pub fn delete(&self, name: &str) -> AppResult<()> {
        let mut profiles = self.lock();
        let before = profiles.len();
        profiles.retain(|p| p.name != name);
        if profiles.len() == before {
            return Err(AppError::profile_not_found(name));
        }
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Profile>> {
        self.profiles.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_validation() {
        for good in ["a", "work", "my-acct_2", &"x".repeat(32)] {
            assert!(validate_name(good).is_ok(), "{good}");
        }
        for bad in [
            "",
            "has space",
            "dot.name",
            "slash/x",
            &"x".repeat(33),
            "ünï",
        ] {
            assert_eq!(
                validate_name(bad).unwrap_err().code,
                ErrorCode::InvalidName,
                "{bad}"
            );
        }
    }

    #[test]
    fn agent_kind_json_shape() {
        let v = serde_json::to_value(AgentKind::Claude).unwrap();
        assert_eq!(v, serde_json::json!({ "type": "claude" }));
        let v = serde_json::to_value(AgentKind::Custom {
            command: "x --y".into(),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "type": "custom", "command": "x --y" })
        );
    }

    #[test]
    fn profile_json_shape() {
        let p = Profile {
            name: "work".into(),
            agent: AgentKind::Claude,
            color: "#fff".into(),
            config_dir: "/d".into(),
        };
        let v = serde_json::to_value(&p).unwrap();
        assert!(v.get("configDir").is_some());
    }

    #[test]
    fn store_add_rename_delete() {
        let store = ProfileStore::new(AppPaths::at("/tmp/agentdeck-test"));
        store.add("a", AgentKind::Claude, "#000").unwrap();
        assert_eq!(
            store.add("a", AgentKind::Codex, "#000").unwrap_err().code,
            ErrorCode::ProfileExists
        );
        let p = store.rename("a", "b").unwrap();
        assert_eq!(p.name, "b");
        store.delete("b").unwrap();
        assert!(store.list().unwrap().is_empty());
    }
}
