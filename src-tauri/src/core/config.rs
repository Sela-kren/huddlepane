//! On-disk locations and user settings.
//!
//! Everything HuddlePane owns lives under one data root, `~/.agentdeck/`
//! (overridable with the `AGENTDECK_HOME` env var, used by tests):
//!
//! ```text
//! ~/.agentdeck/
//!   config.toml            Settings (this module)
//!   layout.json            Opaque layout blob saved by the frontend
//!   sessions.json          Session metadata (id, name, profile, cwd, ...)
//!   machines.json          Remote machines (name, SSH address, port)
//!   profiles.json          Profile metadata (name, agent, color)
//!   host.json              Native host discovery: { port, token, pid }
//!   host.lock              Held by the running native host (single instance)
//!   profiles/<name>/       Per-profile agent config dir (CLAUDE_CONFIG_DIR)
//!   status/<session>.json  Written by `agentdeck hook`, watched by the GUI
//!   trash/                 Config dirs of deleted profiles (never destroyed)
//!   logs/                  tracing output (host.log)
//! ```
//!
//! The app never reads, copies or logs the agent's own files inside a
//! profile dir (credentials live there). It only creates the dir, points
//! the agent at it through an env var and, for Claude profiles, merges its
//! status hooks into `settings.json` (the only file it ever opens there).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::error::{AppError, AppResult};

/// Env var that overrides the data root (tests, portable installs).
pub const HOME_ENV: &str = "AGENTDECK_HOME";

/// Resolved filesystem layout. Construct once at startup and share.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppPaths {
    pub root: PathBuf,
}

impl AppPaths {
    /// Resolve the data root: `$AGENTDECK_HOME` or `~/.agentdeck`.
    pub fn resolve() -> AppResult<Self> {
        if let Some(custom) = std::env::var_os(HOME_ENV) {
            // Windows accepts `C:/x`, but paths shown to the user and passed
            // on to agents (CLAUDE_CONFIG_DIR) read better with one separator.
            let custom = if cfg!(windows) {
                PathBuf::from(custom.to_string_lossy().replace('/', "\\"))
            } else {
                PathBuf::from(custom)
            };
            return Ok(Self::at(custom));
        }
        let base = directories::BaseDirs::new().ok_or_else(|| {
            AppError::internal("Could not determine your home directory. Set AGENTDECK_HOME.")
        })?;
        Ok(Self::at(base.home_dir().join(".agentdeck")))
    }

    pub fn at(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn config_file(&self) -> PathBuf {
        self.root.join("config.toml")
    }
    pub fn layout_file(&self) -> PathBuf {
        self.root.join("layout.json")
    }
    pub fn sessions_file(&self) -> PathBuf {
        self.root.join("sessions.json")
    }
    pub fn machines_file(&self) -> PathBuf {
        self.root.join("machines.json")
    }
    pub fn host_file(&self) -> PathBuf {
        self.root.join("host.json")
    }
    pub fn host_lock_file(&self) -> PathBuf {
        self.root.join("host.lock")
    }
    pub fn profiles_file(&self) -> PathBuf {
        self.root.join("profiles.json")
    }
    pub fn trash_dir(&self) -> PathBuf {
        self.root.join("trash")
    }
    pub fn profiles_dir(&self) -> PathBuf {
        self.root.join("profiles")
    }
    pub fn profile_dir(&self, name: &str) -> PathBuf {
        self.profiles_dir().join(name)
    }
    /// Claude settings with only the status hooks, for linked profiles.
    pub fn claude_hooks_file(&self) -> PathBuf {
        self.root.join("claude-hooks.json")
    }
    /// MCP server lists handed to sessions. They can hold keys.
    pub fn tools_dir(&self) -> PathBuf {
        self.root.join("tools")
    }
    pub fn status_dir(&self) -> PathBuf {
        self.root.join("status")
    }
    pub fn status_file(&self, session_id: &str) -> PathBuf {
        self.status_dir().join(format!("{session_id}.json"))
    }
    pub fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }
    pub fn chats_dir(&self) -> PathBuf {
        self.root.join("chats")
    }
    pub fn bots_file(&self) -> PathBuf {
        self.chats_dir().join("bots.json")
    }
    pub fn chat_file(&self, chat_id: &str) -> PathBuf {
        self.chats_dir().join(format!("{chat_id}.json"))
    }
    /// Where the bots of a chat without a project folder run.
    pub fn chat_room_dir(&self, chat_id: &str) -> PathBuf {
        self.chats_dir().join("rooms").join(chat_id)
    }
    /// The pictures shown in a chat.
    pub fn chat_images_dir(&self, chat_id: &str) -> PathBuf {
        self.chats_dir().join("images").join(chat_id)
    }
    /// The instructions of one bot in one chat.
    pub fn chat_prompt_file(&self, chat_id: &str, bot_id: &str) -> PathBuf {
        self.chats_dir()
            .join("prompts")
            .join(format!("{chat_id}-{bot_id}.txt"))
    }

    /// Create the root and the standard subdirectories if missing.
    pub fn ensure(&self) -> AppResult<()> {
        for dir in [
            self.root.clone(),
            self.profiles_dir(),
            self.status_dir(),
            self.logs_dir(),
            self.chats_dir(),
        ] {
            std::fs::create_dir_all(&dir)?;
        }
        Ok(())
    }
}

/// UI theme. The ids must match `THEMES` in `src/themes/themes.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Theme {
    #[default]
    Dark,
    Light,
    Midnight,
    Ember,
    Paper,
    HighContrast,
}

/// Which persistence backend the user wants. `Auto` picks tmux when it is on
/// PATH (macOS/Linux) and the native host otherwise (always on Windows).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackendPreference {
    #[default]
    Auto,
    Tmux,
    Native,
}

/// Default terminal font stack. Must match `DEFAULT_FONT_FAMILY` in
/// `src/stores/settings.ts`.
pub const DEFAULT_FONT_FAMILY: &str = "\"Cascadia Mono\", \"Cascadia Code\", Consolas, \"SF Mono\", Menlo, \"DejaVu Sans Mono\", monospace";

/// User settings, persisted as TOML in `config.toml`, exchanged with the
/// frontend as camelCase JSON.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: Theme,
    pub backend: BackendPreference,
    pub font_size: u16,
    pub font_family: String,
    /// Terminal scrollback lines kept by xterm.js in the frontend.
    pub scrollback: u32,
    /// Desktop notification when a session starts waiting for the user.
    pub notify_input: bool,
    /// Desktop notification when a session finishes work.
    pub notify_finished: bool,
    /// Give the sessions of every account the MCP servers and skills of the
    /// user's own Claude login.
    pub share_tools: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: Theme::Dark,
            backend: BackendPreference::Auto,
            font_size: 14,
            font_family: DEFAULT_FONT_FAMILY.to_string(),
            scrollback: 10_000,
            notify_input: true,
            notify_finished: false,
            share_tools: true,
        }
    }
}

impl Settings {
    /// Load settings from `path`, falling back to defaults when the file is
    /// missing. Unknown keys are ignored, missing keys take defaults.
    pub fn load(path: &Path) -> AppResult<Self> {
        match std::fs::read_to_string(path) {
            Ok(text) => Ok(toml::from_str(&text)?),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(err) => Err(err.into()),
        }
    }

    /// Write settings to `path` as TOML, atomically.
    pub fn save(&self, path: &Path) -> AppResult<()> {
        super::fsutil::write_atomic(path, toml::to_string_pretty(self)?.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_json_shape() {
        let json = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(json["theme"], "dark");
        assert_eq!(json["backend"], "auto");
        assert!(json["fontSize"].is_number());
        assert!(
            json["fontFamily"]
                .as_str()
                .unwrap()
                .starts_with("\"Cascadia Mono\"")
        );
        assert!(json["scrollback"].is_number());
        assert_eq!(json["notifyInput"], true);
        assert_eq!(json["notifyFinished"], false);
    }

    #[test]
    fn settings_toml_roundtrip() {
        let s = Settings {
            backend: BackendPreference::Native,
            ..Settings::default()
        };
        let text = toml::to_string_pretty(&s).unwrap();
        let back: Settings = toml::from_str(&text).unwrap();
        assert_eq!(s, back);
    }

    #[test]
    fn settings_file_roundtrip_and_partial() {
        let dir = crate::core::testutil::TempDir::new();
        let file = dir.path().join("config.toml");
        assert_eq!(Settings::load(&file).unwrap(), Settings::default());
        let s = Settings {
            font_size: 17,
            theme: Theme::Light,
            ..Settings::default()
        };
        s.save(&file).unwrap();
        assert_eq!(Settings::load(&file).unwrap(), s);
        std::fs::write(&file, "fontSize = 20\nunknownKey = 1\n").unwrap();
        let partial = Settings::load(&file).unwrap();
        assert_eq!(partial.font_size, 20);
        assert_eq!(partial.scrollback, Settings::default().scrollback);
        assert!(partial.notify_input);
        assert!(!partial.notify_finished);
    }

    #[test]
    fn theme_ids() {
        for (theme, id) in [
            (Theme::Dark, "dark"),
            (Theme::Light, "light"),
            (Theme::Midnight, "midnight"),
            (Theme::Ember, "ember"),
            (Theme::Paper, "paper"),
            (Theme::HighContrast, "high-contrast"),
        ] {
            assert_eq!(serde_json::to_value(theme).unwrap(), id);
            let s: Settings = toml::from_str(&format!("theme = \"{id}\"\n")).unwrap();
            assert_eq!(s.theme, theme);
        }
    }

    #[test]
    fn paths_layout() {
        let p = AppPaths::at("/x");
        assert_eq!(
            p.status_file("abc"),
            PathBuf::from("/x").join("status").join("abc.json")
        );
        assert_eq!(
            p.profile_dir("work"),
            PathBuf::from("/x").join("profiles").join("work")
        );
    }
}
