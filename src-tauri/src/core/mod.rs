//! Platform logic, free of any Tauri dependency.
//!
//! Rule: nothing under `core/` may import `tauri`. The Tauri layer
//! (`commands/`, `lib.rs`) adapts [`Core`] to IPC and implements
//! [`EventSink`] with `AppHandle::emit`. This keeps the core unit-testable
//! and reusable by the `--host` and `hook` entry points, which run without
//! Tauri.

pub mod backend;
pub mod config;
pub mod error;
pub mod hook;
pub mod host;
pub mod profile;
pub mod pty;
pub mod runner;
pub mod session;
pub mod status;
pub mod tmux;
pub mod worktree;

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use backend::{NativeHostBackend, SessionBackend, TmuxBackend, select_backend};
use config::{AppPaths, Settings};
use error::{AppError, AppResult};
use profile::{AgentKind, Profile, ProfileStore};
use pty::PtySize;
use runner::CommandRunner;
use session::{
    BackendKind, CreateSessionRequest, PtyExitEvent, Session, SessionRegistry, SessionStatusEvent,
};
use worktree::GitInfo;

/// Result of `env_check`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvInfo {
    /// Backend in effect for new sessions.
    pub backend: BackendKind,
    /// `tmux -V` version string, `None` when tmux is missing.
    pub tmux_version: Option<String>,
    /// Agent binary name -> found on PATH. Keys: claude, codex, gemini, aider.
    pub agents: BTreeMap<String, bool>,
    /// `std::env::consts::OS`: "windows" | "macos" | "linux" | ...
    pub platform: String,
    /// Shell used for plain-shell sessions.
    pub default_shell: String,
}

/// Outbound events. Implemented by the Tauri layer with `AppHandle::emit`.
pub trait EventSink: Send + Sync {
    /// Emit `session-status`.
    fn session_status(&self, event: &SessionStatusEvent);
    /// Emit `sessions-changed`.
    fn sessions_changed(&self);
    /// Emit `pty-exit`.
    fn pty_exit(&self, event: &PtyExitEvent);
}

/// Event sink that drops everything (tests, headless use).
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopEvents;

impl EventSink for NoopEvents {
    fn session_status(&self, _event: &SessionStatusEvent) {}
    fn sessions_changed(&self) {}
    fn pty_exit(&self, _event: &PtyExitEvent) {}
}

/// Receives PTY output chunks for one attachment. Returns `false` when the
/// receiver is gone (the reader thread then detaches).
pub type DataSink = Box<dyn Fn(Vec<u8>) -> bool + Send + 'static>;

/// The application service. One instance, shared by all commands.
pub struct Core {
    paths: AppPaths,
    runner: Arc<dyn CommandRunner>,
    events: Arc<dyn EventSink>,
    settings: Mutex<Settings>,
    layout: Mutex<Option<serde_json::Value>>,
    profiles: ProfileStore,
    sessions: SessionRegistry,
    backend: Box<dyn SessionBackend>,
    attachments: Mutex<HashMap<String, Box<dyn backend::SessionStream>>>,
}

impl Core {
    /// Build the service. Does not touch the disk (scaffold keeps state in
    /// memory); the real implementation loads settings, profiles and
    /// sessions here.
    pub fn new(
        paths: AppPaths,
        runner: Arc<dyn CommandRunner>,
        events: Arc<dyn EventSink>,
    ) -> Self {
        let settings = Settings::default();
        let tmux_available = runner.which("tmux").is_some();
        let kind = select_backend(settings.backend, tmux_available).unwrap_or(BackendKind::Native);
        let backend: Box<dyn SessionBackend> = match kind {
            BackendKind::Tmux => Box::new(TmuxBackend),
            BackendKind::Native => Box::new(NativeHostBackend),
        };
        Self {
            profiles: ProfileStore::new(paths.clone()),
            sessions: SessionRegistry::new(paths.sessions_file()),
            paths,
            runner,
            events,
            settings: Mutex::new(settings),
            layout: Mutex::new(None),
            backend,
            attachments: Mutex::new(HashMap::new()),
        }
    }

    pub fn paths(&self) -> &AppPaths {
        &self.paths
    }

    // ---- profiles -------------------------------------------------------

    pub fn profiles_list(&self) -> AppResult<Vec<Profile>> {
        self.profiles.list()
    }

    pub fn profile_add(&self, name: &str, agent: AgentKind, color: &str) -> AppResult<Profile> {
        self.profiles.add(name, agent, color)
    }

    pub fn profile_rename(&self, name: &str, new_name: &str) -> AppResult<Profile> {
        self.profiles.rename(name, new_name)
    }

    pub fn profile_delete(&self, name: &str) -> AppResult<()> {
        self.profiles.delete(name)
    }

    // ---- sessions -------------------------------------------------------

    /// List sessions. The real implementation also asks the backend for
    /// running `agentdeck-*` sessions and re-adopts unknown ones.
    pub fn sessions_list(&self) -> AppResult<Vec<Session>> {
        Ok(self.sessions.list())
    }

    pub fn session_create(&self, req: CreateSessionRequest) -> AppResult<Session> {
        if let Some(profile) = &req.profile {
            self.profiles.get(profile)?;
        }
        Err(AppError::not_implemented("Creating a session"))
    }

    pub fn session_stop(&self, id: &str) -> AppResult<()> {
        let session = self.sessions.get(id)?;
        self.backend.kill(&session.backend_name)
    }

    pub fn session_restart(&self, id: &str) -> AppResult<Session> {
        self.sessions.get(id)?;
        Err(AppError::not_implemented("Restarting a session"))
    }

    pub fn session_rename(&self, id: &str, name: &str) -> AppResult<Session> {
        let mut session = self.sessions.get(id)?;
        if name.trim().is_empty() {
            return Err(AppError::invalid_name(name));
        }
        session.name = name.to_string();
        self.sessions.upsert(session.clone());
        self.events.sessions_changed();
        Ok(session)
    }

    pub fn session_remove(&self, id: &str) -> AppResult<()> {
        self.sessions.remove(id)?;
        self.events.sessions_changed();
        Ok(())
    }

    // ---- pty ------------------------------------------------------------

    /// Attach to a session. Output chunks go to `on_data` from a dedicated
    /// reader thread; when the stream ends `pty-exit` is emitted.
    pub fn pty_attach(
        &self,
        session_id: &str,
        size: PtySize,
        on_data: DataSink,
    ) -> AppResult<String> {
        let session = self.sessions.get(session_id)?;
        let mut stream = self.backend.attach(&session.backend_name, size)?;
        let attach_id = uuid::Uuid::new_v4().to_string();
        if let Some(mut reader) = stream.take_reader() {
            let events = Arc::clone(&self.events);
            let id = attach_id.clone();
            std::thread::Builder::new()
                .name(format!("pty-reader-{id}"))
                .spawn(move || {
                    let mut buf = vec![0u8; 64 * 1024];
                    loop {
                        match reader.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if !on_data(buf[..n].to_vec()) {
                                    break;
                                }
                            }
                        }
                    }
                    events.pty_exit(&PtyExitEvent { attach_id: id });
                })?;
        }
        self.lock_attachments().insert(attach_id.clone(), stream);
        Ok(attach_id)
    }

    pub fn pty_write(&self, attach_id: &str, data: &[u8]) -> AppResult<()> {
        self.with_attachment(attach_id, |s| s.write(data))
    }

    pub fn pty_resize(&self, attach_id: &str, size: PtySize) -> AppResult<()> {
        self.with_attachment(attach_id, |s| s.resize(size))
    }

    pub fn pty_detach(&self, attach_id: &str) -> AppResult<()> {
        match self.lock_attachments().remove(attach_id) {
            Some(mut stream) => stream.detach(),
            None => Ok(()),
        }
    }

    fn with_attachment<T>(
        &self,
        attach_id: &str,
        f: impl FnOnce(&mut Box<dyn backend::SessionStream>) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut map = self.lock_attachments();
        let stream = map.get_mut(attach_id).ok_or_else(|| {
            AppError::new(
                error::ErrorCode::SessionNotFound,
                "This terminal is no longer attached. Reopen the session.",
            )
        })?;
        f(stream)
    }

    fn lock_attachments(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, Box<dyn backend::SessionStream>>> {
        self.attachments.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---- layout & settings ---------------------------------------------

    /// Scaffold: in memory. Real: read `layout.json`, `None` when missing.
    pub fn layout_load(&self) -> AppResult<Option<serde_json::Value>> {
        Ok(self
            .layout
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone())
    }

    /// Scaffold: in memory. Real: write `layout.json` atomically.
    pub fn layout_save(&self, layout: serde_json::Value) -> AppResult<()> {
        *self.layout.lock().unwrap_or_else(|e| e.into_inner()) = Some(layout);
        Ok(())
    }

    /// Scaffold: in memory. Real: `Settings::load(paths.config_file())`.
    pub fn settings_get(&self) -> AppResult<Settings> {
        Ok(self
            .settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone())
    }

    /// Scaffold: in memory. Real: `settings.save(paths.config_file())` and
    /// re-select the backend for new sessions.
    pub fn settings_set(&self, settings: Settings) -> AppResult<()> {
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = settings;
        Ok(())
    }

    // ---- environment ----------------------------------------------------

    pub fn env_check(&self) -> AppResult<EnvInfo> {
        let agents = ["claude", "codex", "gemini", "aider"]
            .into_iter()
            .map(|a| (a.to_string(), self.runner.which(a).is_some()))
            .collect();
        Ok(EnvInfo {
            backend: self.backend.kind(),
            tmux_version: None,
            agents,
            platform: std::env::consts::OS.to_string(),
            default_shell: default_shell(self.runner.as_ref()),
        })
    }

    pub fn git_info(&self, path: &Path) -> AppResult<GitInfo> {
        worktree::git_info(self.runner.as_ref(), path)
    }
}

/// Shell for plain-shell sessions: `pwsh`/`powershell.exe` on Windows,
/// `$SHELL` (or `/bin/sh`) elsewhere.
pub fn default_shell(runner: &dyn CommandRunner) -> String {
    if cfg!(windows) {
        if runner.which("pwsh").is_some() {
            "pwsh.exe".to_string()
        } else {
            "powershell.exe".to_string()
        }
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use runner::MockRunner;

    fn core() -> Core {
        Core::new(
            AppPaths::at("/tmp/agentdeck-test"),
            Arc::new(MockRunner::new()),
            Arc::new(NoopEvents),
        )
    }

    #[test]
    fn env_check_shape() {
        let info = core().env_check().unwrap();
        let v = serde_json::to_value(&info).unwrap();
        for key in [
            "backend",
            "tmuxVersion",
            "agents",
            "platform",
            "defaultShell",
        ] {
            assert!(v.get(key).is_some(), "missing {key}");
        }
        assert_eq!(v["agents"]["claude"], false);
    }

    #[test]
    fn unknown_session_errors() {
        let c = core();
        assert_eq!(
            c.session_stop("nope").unwrap_err().code,
            error::ErrorCode::SessionNotFound
        );
        assert!(c.pty_detach("nope").is_ok());
    }

    #[test]
    fn layout_roundtrip() {
        let c = core();
        assert!(c.layout_load().unwrap().is_none());
        c.layout_save(serde_json::json!({ "v": 1 })).unwrap();
        assert_eq!(c.layout_load().unwrap().unwrap()["v"], 1);
    }
}
