//! Profiles: one per agent account.
//!
//! A profile is a name, an agent kind, a UI color and a config dir at
//! `~/.agentdeck/profiles/<name>/`. Launching a Claude session for a profile
//! sets `CLAUDE_CONFIG_DIR=<config dir>`; the user runs `/login` once per
//! profile. HuddlePane never reads, copies or logs anything inside the config
//! dir except Claude's `settings.json` (to merge its status hooks).
//! HuddlePane's own metadata lives outside the dir, in
//! `~/.agentdeck/profiles.json` (name, agent, color, linked).
//!
//! A *linked* profile is the login the user already had before installing
//! HuddlePane, in the agent's own folder (`~/.claude`, `~/.codex`,
//! `~/.gemini`). HuddlePane starts the agent without pointing it anywhere, so
//! login, history and settings are simply there. The folder belongs to the
//! user: it is never copied, moved, deleted or written to.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::config::AppPaths;
use super::error::{AppError, AppResult, ErrorCode};
use super::fsutil;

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
    /// Absolute path of `~/.agentdeck/profiles/<name>/`, or of the agent's own
    /// folder when `linked`.
    pub config_dir: String,
    /// Uses the login the agent already had on this computer.
    #[serde(default)]
    pub linked: bool,
}

impl Profile {
    /// Env vars an agent of this profile is started with. A linked profile
    /// sets none: without them the agent uses its own folder.
    pub fn env(&self) -> Vec<(String, String)> {
        if self.linked {
            return Vec::new();
        }
        self.agent.config_env(Path::new(&self.config_dir))
    }
}

/// Env vars that point an agent at a config dir. HuddlePane started from one of
/// its own terminals inherits them, and must not pass them on.
pub const CONFIG_ENV: &[&str] = &["CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/// An agent login found on this computer that could be linked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedAgent {
    pub agent: AgentKind,
    /// The agent's own folder.
    pub config_dir: String,
    /// The agent's program is on PATH.
    pub installed: bool,
}

/// Where `agent` keeps its login when nobody tells it otherwise. `None` for
/// agents that have no such folder.
fn own_dir(home: &Path, agent: &AgentKind) -> Option<PathBuf> {
    match agent {
        AgentKind::Claude => Some(home.join(".claude")),
        AgentKind::Codex => Some(home.join(".codex")),
        AgentKind::Gemini => Some(home.join(".gemini")),
        AgentKind::Aider | AgentKind::Custom { .. } => None,
    }
}

/// Whether the user seems to have logged in to `agent`. Only checks which
/// files exist; none is opened.
fn has_login(home: &Path, agent: &AgentKind) -> bool {
    let Some(dir) = own_dir(home, agent) else {
        return false;
    };
    if !dir.is_dir() {
        return false;
    }
    match agent {
        // On macOS the login is in the keychain, so also look for the state
        // file Claude Code writes next to its folder.
        AgentKind::Claude => {
            dir.join(".credentials.json").is_file() || home.join(".claude.json").is_file()
        }
        AgentKind::Codex => dir.join("auth.json").is_file(),
        AgentKind::Gemini => dir.join("oauth_creds.json").is_file(),
        AgentKind::Aider | AgentKind::Custom { .. } => false,
    }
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

/// One entry of `profiles.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileMeta {
    name: String,
    agent: AgentKind,
    color: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    linked: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct ProfilesFile {
    version: u32,
    profiles: Vec<ProfileMeta>,
}

/// Profile persistence: `profiles.json` plus one config dir per profile.
///
/// - `add` creates `profiles/<name>/` (empty) and records the metadata.
/// - `rename` moves the dir. The caller must refuse while live sessions use
///   the profile, because their env still points at the old dir.
/// - `delete` moves the dir to `trash/` instead of deleting it, so the
///   agent's login and history are never destroyed by a misclick.
/// - `link` records a linked profile. Renaming or deleting one only changes
///   `profiles.json`.
#[derive(Debug)]
pub struct ProfileStore {
    paths: AppPaths,
    /// The user's home folder, where agents keep their own folders.
    home: PathBuf,
    profiles: Mutex<Vec<ProfileMeta>>,
}

impl ProfileStore {
    /// Load `profiles.json` (missing file = no profiles). A corrupt file is
    /// an error rather than silently treated as empty, so it is never
    /// overwritten by the next save.
    pub fn load(paths: AppPaths) -> AppResult<Self> {
        Self::load_with_home(paths, super::home_dir())
    }

    pub fn load_with_home(paths: AppPaths, home: PathBuf) -> AppResult<Self> {
        let file: Option<ProfilesFile> = fsutil::read_json(&paths.profiles_file())?;
        Ok(Self {
            home,
            profiles: Mutex::new(file.map(|f| f.profiles).unwrap_or_default()),
            paths,
        })
    }

    fn to_profile(&self, meta: &ProfileMeta) -> Profile {
        Profile {
            name: meta.name.clone(),
            agent: meta.agent.clone(),
            color: meta.color.clone(),
            config_dir: self.config_dir(meta).to_string_lossy().into_owned(),
            linked: meta.linked,
        }
    }

    fn config_dir(&self, meta: &ProfileMeta) -> PathBuf {
        meta.linked
            .then(|| own_dir(&self.home, &meta.agent))
            .flatten()
            .unwrap_or_else(|| self.paths.profile_dir(&meta.name))
    }

    fn save(&self, profiles: &[ProfileMeta]) -> AppResult<()> {
        fsutil::write_json(
            &self.paths.profiles_file(),
            &ProfilesFile {
                version: 1,
                profiles: profiles.to_vec(),
            },
        )
    }

    pub fn list(&self) -> AppResult<Vec<Profile>> {
        Ok(self.lock().iter().map(|m| self.to_profile(m)).collect())
    }

    pub fn get(&self, name: &str) -> AppResult<Profile> {
        self.lock()
            .iter()
            .find(|p| p.name == name)
            .map(|m| self.to_profile(m))
            .ok_or_else(|| AppError::profile_not_found(name))
    }

    fn exists_err(name: &str) -> AppError {
        AppError::new(
            ErrorCode::ProfileExists,
            format!("A profile named \"{name}\" already exists. Pick another name."),
        )
    }

    /// Profile names are compared case-insensitively because they are also
    /// directory names, and Windows and macOS file systems are
    /// case-insensitive.
    fn taken(profiles: &[ProfileMeta], name: &str) -> bool {
        profiles.iter().any(|p| p.name.eq_ignore_ascii_case(name))
    }

    pub fn add(&self, name: &str, agent: AgentKind, color: &str) -> AppResult<Profile> {
        validate_name(name)?;
        if let AgentKind::Custom { command } = &agent
            && command.trim().is_empty()
        {
            return Err(AppError::new(
                ErrorCode::InvalidName,
                "A custom agent needs a command to run.",
            ));
        }
        let mut profiles = self.lock();
        if Self::taken(&profiles, name) {
            return Err(Self::exists_err(name));
        }
        std::fs::create_dir_all(self.paths.profile_dir(name))?;
        let meta = ProfileMeta {
            name: name.to_string(),
            agent,
            color: color.to_string(),
            linked: false,
        };
        let mut next = profiles.clone();
        next.push(meta.clone());
        self.save(&next)?;
        *profiles = next;
        Ok(self.to_profile(&meta))
    }

    /// Logins found on this computer that are not linked yet.
    pub fn detect(&self) -> Vec<DetectedAgent> {
        let profiles = self.lock();
        [AgentKind::Claude, AgentKind::Codex, AgentKind::Gemini]
            .into_iter()
            .filter(|a| !profiles.iter().any(|p| p.linked && p.agent == *a))
            .filter(|a| has_login(&self.home, a))
            .filter_map(|agent| {
                let dir = own_dir(&self.home, &agent)?;
                Some(DetectedAgent {
                    agent,
                    config_dir: dir.to_string_lossy().into_owned(),
                    installed: false,
                })
            })
            .collect()
    }

    /// Add a profile that uses the login `agent` already has.
    pub fn link(&self, name: &str, agent: AgentKind, color: &str) -> AppResult<Profile> {
        validate_name(name)?;
        let mut profiles = self.lock();
        if Self::taken(&profiles, name) {
            return Err(Self::exists_err(name));
        }
        if let Some(p) = profiles.iter().find(|p| p.linked && p.agent == agent) {
            return Err(AppError::new(
                ErrorCode::ProfileExists,
                format!("This login is already in HuddlePane as \"{}\".", p.name),
            ));
        }
        if !has_login(&self.home, &agent) {
            return Err(AppError::new(
                ErrorCode::ProfileNotFound,
                "No login for this agent was found on this computer. Add a new account instead.",
            ));
        }
        let meta = ProfileMeta {
            name: name.to_string(),
            agent,
            color: color.to_string(),
            linked: true,
        };
        let mut next = profiles.clone();
        next.push(meta.clone());
        self.save(&next)?;
        *profiles = next;
        Ok(self.to_profile(&meta))
    }

    /// Rename a profile and move its config dir.
    pub fn rename(&self, name: &str, new_name: &str) -> AppResult<Profile> {
        validate_name(new_name)?;
        let mut profiles = self.lock();
        let idx = profiles
            .iter()
            .position(|p| p.name == name)
            .ok_or_else(|| AppError::profile_not_found(name))?;
        if name == new_name {
            return Ok(self.to_profile(&profiles[idx]));
        }
        let others: Vec<ProfileMeta> = profiles
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != idx)
            .map(|(_, p)| p.clone())
            .collect();
        if Self::taken(&others, new_name) {
            return Err(Self::exists_err(new_name));
        }
        if profiles[idx].linked {
            let mut next = profiles.clone();
            next[idx].name = new_name.to_string();
            self.save(&next)?;
            *profiles = next;
            return Ok(self.to_profile(&profiles[idx]));
        }
        let from = self.paths.profile_dir(name);
        let to = self.paths.profile_dir(new_name);
        let case_only = name.eq_ignore_ascii_case(new_name);
        if to.exists() && !case_only {
            return Err(AppError::new(
                ErrorCode::ProfileExists,
                format!(
                    "The folder {} already exists. Move it away or pick another name.",
                    to.display()
                ),
            ));
        }
        if from.exists() {
            std::fs::rename(&from, &to).map_err(|e| {
                AppError::io(format!(
                    "Could not rename the profile folder: {e}. Close any program using files in {} and try again.",
                    from.display()
                ))
            })?;
        } else {
            std::fs::create_dir_all(&to)?;
        }
        let mut next = profiles.clone();
        next[idx].name = new_name.to_string();
        if let Err(err) = self.save(&next) {
            let _ = std::fs::rename(&to, &from);
            return Err(err);
        }
        *profiles = next;
        Ok(self.to_profile(&profiles[idx]))
    }

    /// Delete a profile. Its config dir is moved to `trash/` (never deleted).
    /// Returns the trash path when a dir was moved.
    pub fn delete(&self, name: &str) -> AppResult<Option<std::path::PathBuf>> {
        let mut profiles = self.lock();
        let idx = profiles
            .iter()
            .position(|p| p.name == name)
            .ok_or_else(|| AppError::profile_not_found(name))?;
        let dir = self.paths.profile_dir(name);
        let mut trashed = None;
        // A linked profile has no folder of ours; the agent's own one stays.
        if !profiles[idx].linked && dir.exists() {
            let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
            let dest = self
                .paths
                .trash_dir()
                .join(format!("profile-{name}-{stamp}"));
            std::fs::create_dir_all(self.paths.trash_dir())?;
            std::fs::rename(&dir, &dest).map_err(|e| {
                AppError::io(format!(
                    "Could not move the profile folder to the trash: {e}. Close any program using files in {} and try again.",
                    dir.display()
                ))
            })?;
            trashed = Some(dest);
        }
        let mut next = profiles.clone();
        next.remove(idx);
        self.save(&next)?;
        *profiles = next;
        Ok(trashed)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<ProfileMeta>> {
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
            linked: false,
        };
        let v = serde_json::to_value(&p).unwrap();
        assert!(v.get("configDir").is_some());
        assert_eq!(v["linked"], false);
    }

    #[test]
    fn old_profiles_file_loads_unlinked() {
        let tmp = crate::core::testutil::TempDir::new();
        let paths = AppPaths::at(tmp.path());
        std::fs::write(
            paths.profiles_file(),
            br##"{"version":1,"profiles":[{"name":"a","agent":{"type":"claude"},"color":"#fff"}]}"##,
        )
        .unwrap();
        let p = ProfileStore::load(paths).unwrap().get("a").unwrap();
        assert!(!p.linked);
        assert_eq!(p.env().len(), 1);
    }

    #[test]
    fn finds_only_real_logins() {
        let tmp = crate::core::testutil::TempDir::new();
        let home = tmp.path().join("user");
        let store =
            ProfileStore::load_with_home(AppPaths::at(tmp.path().join("data")), home.clone())
                .unwrap();
        assert!(store.detect().is_empty());
        // A folder without a login is not an account.
        for dir in [".claude", ".codex", ".gemini"] {
            std::fs::create_dir_all(home.join(dir)).unwrap();
        }
        assert!(store.detect().is_empty());
        assert_eq!(
            store.link("x", AgentKind::Codex, "#fff").unwrap_err().code,
            ErrorCode::ProfileNotFound
        );
        std::fs::write(home.join(".claude").join(".credentials.json"), b"x").unwrap();
        std::fs::write(home.join(".codex").join("auth.json"), b"x").unwrap();
        let found: Vec<AgentKind> = store.detect().into_iter().map(|d| d.agent).collect();
        assert_eq!(found, [AgentKind::Claude, AgentKind::Codex]);
    }

    #[test]
    fn linked_folder_is_never_touched() {
        let tmp = crate::core::testutil::TempDir::new();
        let home = tmp.path().join("user");
        let dir = home.join(".claude");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".credentials.json"), b"login").unwrap();
        let paths = AppPaths::at(tmp.path().join("data"));
        paths.ensure().unwrap();
        let load = || ProfileStore::load_with_home(paths.clone(), home.clone()).unwrap();
        let untouched = || {
            assert_eq!(
                std::fs::read(dir.join(".credentials.json")).unwrap(),
                b"login"
            );
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
            let ours = std::fs::read_dir(paths.profiles_dir()).unwrap().count();
            assert_eq!(ours, 0, "nothing was copied");
        };

        let store = load();
        let p = store.link("mine", AgentKind::Claude, "#fff").unwrap();
        assert!(p.linked);
        assert_eq!(Path::new(&p.config_dir), dir);
        assert!(p.env().is_empty());
        assert!(store.detect().is_empty(), "offered once");
        let again = store.link("other", AgentKind::Claude, "#fff").unwrap_err();
        assert_eq!(again.code, ErrorCode::ProfileExists);
        untouched();

        let store = load();
        let p = store.rename("mine", "main").unwrap();
        assert!(p.linked);
        assert_eq!(Path::new(&p.config_dir), dir);
        untouched();

        assert_eq!(store.delete("main").unwrap(), None);
        assert!(load().list().unwrap().is_empty());
        assert_eq!(store.detect().len(), 1, "can be linked again");
        untouched();
        assert!(!paths.trash_dir().exists());
    }

    #[test]
    fn store_add_rename_delete_persists() {
        let tmp = crate::core::testutil::TempDir::new();
        let paths = AppPaths::at(tmp.path());
        let store = ProfileStore::load(paths.clone()).unwrap();
        let p = store.add("a", AgentKind::Claude, "#000").unwrap();
        assert!(Path::new(&p.config_dir).is_dir());
        assert_eq!(
            store.add("A", AgentKind::Codex, "#000").unwrap_err().code,
            ErrorCode::ProfileExists
        );
        assert_eq!(
            store
                .add("bad name", AgentKind::Codex, "#000")
                .unwrap_err()
                .code,
            ErrorCode::InvalidName
        );
        // A marker file stands in for the agent's own files; it must move.
        std::fs::write(paths.profile_dir("a").join("marker"), b"x").unwrap();
        let p = store.rename("a", "b").unwrap();
        assert_eq!(p.name, "b");
        assert!(paths.profile_dir("b").join("marker").is_file());
        assert!(!paths.profile_dir("a").exists());

        // Reload from disk.
        let store = ProfileStore::load(paths.clone()).unwrap();
        assert_eq!(store.get("b").unwrap().agent, AgentKind::Claude);
        assert_eq!(store.get("a").unwrap_err().code, ErrorCode::ProfileNotFound);

        let trashed = store.delete("b").unwrap().unwrap();
        assert!(trashed.join("marker").is_file(), "dir moved to trash");
        assert!(store.list().unwrap().is_empty());
        assert!(
            ProfileStore::load(paths)
                .unwrap()
                .list()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn corrupt_profiles_file_is_an_error() {
        let tmp = crate::core::testutil::TempDir::new();
        let paths = AppPaths::at(tmp.path());
        std::fs::write(paths.profiles_file(), b"{not json").unwrap();
        assert!(ProfileStore::load(paths).is_err());
    }
}
