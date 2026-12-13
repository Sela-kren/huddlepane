//! Platform logic, free of any Tauri dependency.
//!
//! Rule: nothing under `core/` may import `tauri`. The Tauri layer
//! (`commands/`, `lib.rs`) adapts [`Core`] to IPC and implements
//! [`EventSink`] with `AppHandle::emit`. This keeps the core unit-testable
//! and reusable by the `--host` and `hook` entry points (and a future web
//! server), which run without Tauri.

pub mod backend;
pub mod chat;
pub mod chat_bots;
pub mod chat_claude;
pub mod chat_codex;
pub mod chat_context;
pub mod chat_models;
mod chat_pictures;
mod chat_process;
pub mod chat_tasks;
pub mod config;
pub mod error;
pub mod fsutil;
pub mod hook;
pub mod host;
pub mod host_client;
pub mod jobs;
pub mod launch;
pub mod profile;
pub mod pty;
pub mod remote;
pub mod runner;
pub mod session;
pub mod ssh;
pub mod status;
#[doc(hidden)]
pub mod testutil;
pub mod tmux;
pub mod tools;
pub mod worktree;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use backend::{
    BackendSession, BackendSpawn, HostLauncher, NativeHostBackend, SessionBackend, SessionStream,
    TmuxBackend, select_backend,
};
use chat::{BotRunner, ChatService};
use chat_bots::AgentBots;
use config::{AppPaths, HOME_ENV, Settings};
use error::{AppError, AppResult, ErrorCode};
use launch::Launch;
use profile::{AgentKind, DetectedAgent, Profile, ProfileStore};
use pty::{PortablePtyBackend, PtyBackend, PtySize};
use remote::Remote;
use runner::{CommandRunner, SystemRunner};
use session::{
    BACKEND_NAME_PREFIX, BackendKind, CreateSessionRequest, ENV_NAME, ENV_PROFILE, ENV_SESSION_ID,
    PtyExitEvent, Session, SessionRegistry, SessionStatus, SessionStatusEvent,
};
use status::{StatusInputs, StatusWatcher, effective_status};
use tmux::{CliTmux, Tmux};
use tools::{ToolInfo, Toolbox};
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
    /// The user's home folder: where a new shell opens when no session is
    /// active.
    pub home_dir: String,
    /// The build of Windows, e.g. 26100: terminals wrap their text again after
    /// a resize only when they know that its console can. `None` elsewhere.
    pub windows_build: Option<u32>,
}

/// Outbound events. Implemented by the Tauri layer with `AppHandle::emit`.
pub trait EventSink: Send + Sync {
    /// Emit `session-status`.
    fn session_status(&self, event: &SessionStatusEvent);
    /// Emit `sessions-changed`.
    fn sessions_changed(&self);
    /// Emit `pty-exit`.
    fn pty_exit(&self, event: &PtyExitEvent);
    /// Emit `chat-changed`: a chat was added, changed or removed (`id`), or
    /// the list of bots changed (`None`).
    fn chat_changed(&self, _id: Option<&str>) {}
    /// Emit `chat-live`: a bot wrote more of the reply it is working on.
    fn chat_live(&self, _event: &chat::ChatLiveEvent) {}
    /// Emit `machines-changed`.
    fn machines_changed(&self) {}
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
/// receiver is gone (the attachment is then detached).
pub type DataSink = Box<dyn Fn(Vec<u8>) -> bool + Send + 'static>;

/// Output batching for attachments: flush after this long or this much.
const BATCH_INTERVAL: Duration = Duration::from_millis(8);
const BATCH_BYTES: usize = 64 * 1024;

/// Initial size of a new session before any pane attaches.
const INITIAL_SIZE: PtySize = PtySize {
    cols: 120,
    rows: 32,
};

/// Everything [`Core`] depends on. [`CoreConfig::production`] wires the real
/// implementations; tests substitute mocks.
pub struct CoreConfig {
    pub paths: AppPaths,
    pub runner: Arc<dyn CommandRunner>,
    pub pty: Arc<dyn PtyBackend>,
    pub native: Arc<dyn SessionBackend>,
    /// `None` when tmux is unavailable (always on Windows).
    pub tmux: Option<Arc<dyn SessionBackend>>,
    pub tmux_ctl: Option<Arc<dyn Tmux>>,
    /// The HuddlePane executable, registered as the Claude hook command.
    pub exe: Option<PathBuf>,
    /// The user's home folder, where agents keep their own logins.
    pub home: PathBuf,
    /// Runs the turns of chat bots.
    pub bots: Arc<dyn BotRunner>,
}

impl CoreConfig {
    pub fn production(paths: AppPaths) -> Self {
        let runner: Arc<dyn CommandRunner> = Arc::new(SystemRunner);
        let pty: Arc<dyn PtyBackend> = Arc::new(PortablePtyBackend);
        let exe = std::env::current_exe().ok();
        let launcher = exe
            .clone()
            .map(HostLauncher::Exe)
            .unwrap_or(HostLauncher::Never);
        let native: Arc<dyn SessionBackend> =
            Arc::new(NativeHostBackend::new(paths.clone(), launcher));
        let (tmux, tmux_ctl) = if !cfg!(windows) && runner.which(tmux::TMUX).is_some() {
            let ctl: Arc<dyn Tmux> = Arc::new(CliTmux::new(Arc::clone(&runner)));
            let backend: Arc<dyn SessionBackend> =
                Arc::new(TmuxBackend::new(Arc::clone(&ctl), Arc::clone(&pty)));
            (Some(backend), Some(ctl))
        } else {
            (None, None)
        };
        let bots: Arc<dyn BotRunner> = Arc::new(AgentBots::new(Arc::clone(&runner)));
        Self {
            paths,
            runner,
            pty,
            native,
            tmux,
            tmux_ctl,
            exe,
            home: home_dir(),
            bots,
        }
    }
}

struct Inner {
    paths: AppPaths,
    home: PathBuf,
    runner: Arc<dyn CommandRunner>,
    events: Arc<dyn EventSink>,
    native: Arc<dyn SessionBackend>,
    tmux: Option<Arc<dyn SessionBackend>>,
    tmux_ctl: Option<Arc<dyn Tmux>>,
    exe: Option<PathBuf>,
    settings: Mutex<Settings>,
    profiles: Arc<ProfileStore>,
    chats: ChatService,
    sessions: SessionRegistry,
    remote: Arc<Remote>,
    attachments: Mutex<HashMap<String, Box<dyn SessionStream>>>,
    /// Serializes session and profile mutations.
    ops: Mutex<()>,
    /// Last backend snapshot, keyed by (kind, backend name).
    live: Mutex<HashMap<(BackendKind, String), BackendSession>>,
    claude_versions: Mutex<HashMap<PathBuf, Option<hook::Version>>>,
    stop: AtomicBool,
    watcher: Mutex<Option<StatusWatcher>>,
}

/// The application service. Cheap to clone (shared state behind an `Arc`).
#[derive(Clone)]
pub struct Core {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn move_aside(path: &Path) {
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
    let mut aside = path.as_os_str().to_owned();
    aside.push(format!(".corrupt-{stamp}"));
    let _ = std::fs::rename(path, PathBuf::from(aside));
}

impl Core {
    /// Build the service: create the data dirs and load settings, profiles
    /// and sessions. Corrupt files are moved aside (`*.corrupt-<time>`) with
    /// a warning instead of blocking startup.
    pub fn new(cfg: CoreConfig, events: Arc<dyn EventSink>) -> AppResult<Self> {
        cfg.paths.ensure()?;
        let settings = Settings::load(&cfg.paths.config_file()).unwrap_or_else(|err| {
            tracing::warn!("config.toml unreadable ({err}); using defaults");
            Settings::default()
        });
        let load = || ProfileStore::load_with_home(cfg.paths.clone(), cfg.home.clone());
        let profiles = match load() {
            Ok(p) => p,
            Err(err) => {
                tracing::warn!("profiles.json unreadable ({err}); moved aside");
                move_aside(&cfg.paths.profiles_file());
                load()?
            }
        };
        let profiles = Arc::new(profiles);
        let sessions = SessionRegistry::load(cfg.paths.sessions_file());
        let chats = ChatService::load(
            cfg.paths.clone(),
            Arc::clone(&profiles),
            Arc::clone(&events),
            cfg.bots,
            cfg.home.clone(),
        );
        let remote = Remote::load(&cfg.paths, Arc::clone(&cfg.runner), Arc::clone(&cfg.pty));
        Ok(Self {
            inner: Arc::new(Inner {
                home: cfg.home,
                remote: Arc::new(remote),
                runner: cfg.runner,
                events,
                native: cfg.native,
                tmux: cfg.tmux,
                tmux_ctl: cfg.tmux_ctl,
                exe: cfg.exe,
                settings: Mutex::new(settings),
                profiles,
                chats,
                sessions,
                attachments: Mutex::new(HashMap::new()),
                ops: Mutex::new(()),
                live: Mutex::new(HashMap::new()),
                claude_versions: Mutex::new(HashMap::new()),
                stop: AtomicBool::new(false),
                watcher: Mutex::new(None),
                paths: cfg.paths,
            }),
        })
    }

    pub fn paths(&self) -> &AppPaths {
        &self.inner.paths
    }

    /// Bots and chats.
    pub fn chats(&self) -> &ChatService {
        &self.inner.chats
    }

    /// The models a bot with `profile` can run on.
    pub fn bot_models(&self, profile: &str) -> AppResult<Vec<chat_models::ModelChoice>> {
        let account = self.inner.profiles.get(profile)?;
        Ok(chat_models::models(
            self.inner.runner.as_ref(),
            &account.agent,
        ))
    }

    /// Start the status file watcher and the 1 s status ticker, and run the
    /// startup reconcile (re-adopting sessions found in the backends).
    pub fn start_background(&self) {
        let weak = Arc::downgrade(&self.inner);
        match StatusWatcher::start(
            &self.inner.paths,
            Box::new(move |file| {
                if let Some(inner) = weak.upgrade() {
                    Core { inner }.on_status_file(&file.session_id);
                }
            }),
        ) {
            Ok(w) => *lock(&self.inner.watcher) = Some(w),
            Err(err) => tracing::warn!("{err}"),
        }
        let weak: Weak<Inner> = Arc::downgrade(&self.inner);
        let _ = std::thread::Builder::new()
            .name("status-ticker".into())
            .spawn(move || {
                if let Some(inner) = weak.upgrade() {
                    let core = Core { inner };
                    if let Err(err) = core.sessions_list() {
                        tracing::warn!("startup reconcile failed: {err}");
                    }
                    core.inner.events.sessions_changed();
                }
                let mut tick: u64 = 0;
                loop {
                    std::thread::sleep(Duration::from_secs(1));
                    let Some(inner) = weak.upgrade() else { return };
                    if inner.stop.load(Ordering::SeqCst) {
                        return;
                    }
                    let core = Core { inner };
                    if tick % 3600 == 20 {
                        // Old pictures and bot files of chats set to clean up.
                        core.chats().sweep();
                    }
                    core.tick(tick);
                    core.remote_tick(host::now_ms());
                    tick += 1;
                }
            });
    }

    /// Stop background work (tests).
    pub fn stop_background(&self) {
        self.inner.stop.store(true, Ordering::SeqCst);
        *lock(&self.inner.watcher) = None;
    }

    // ---- backends -------------------------------------------------------

    fn backend(&self, kind: BackendKind) -> Option<Arc<dyn SessionBackend>> {
        match kind {
            BackendKind::Native => Some(Arc::clone(&self.inner.native)),
            BackendKind::Tmux => self.inner.tmux.clone(),
            // Handled in `remote`.
            BackendKind::Remote => None,
        }
    }

    fn backend_for(&self, kind: BackendKind) -> AppResult<Arc<dyn SessionBackend>> {
        self.backend(kind).ok_or_else(|| {
            AppError::new(
                ErrorCode::TmuxNotInstalled,
                "This session uses tmux, but tmux was not found on PATH. Install tmux and restart HuddlePane.",
            )
        })
    }

    fn new_session_kind(&self) -> AppResult<BackendKind> {
        let pref = lock(&self.inner.settings).backend;
        select_backend(pref, self.inner.tmux.is_some())
    }

    // ---- profiles -------------------------------------------------------

    pub fn profiles_list(&self) -> AppResult<Vec<Profile>> {
        self.inner.profiles.list()
    }

    pub fn profile_add(&self, name: &str, agent: AgentKind, color: &str) -> AppResult<Profile> {
        let _g = lock(&self.inner.ops);
        self.inner.profiles.add(name, agent, color)
    }

    /// Agent logins on this computer that could be linked.
    pub fn agents_detect(&self) -> Vec<DetectedAgent> {
        let mut found = self.inner.profiles.detect();
        for d in &mut found {
            let bin = d.agent.binary();
            d.installed = bin.is_some_and(|b| self.inner.runner.which(b).is_some());
        }
        found
    }

    /// Add a profile that uses a login the user already has.
    pub fn profile_link(&self, name: &str, agent: AgentKind, color: &str) -> AppResult<Profile> {
        let _g = lock(&self.inner.ops);
        self.inner.profiles.link(name, agent, color)
    }

    fn ensure_profile_unused(&self, name: &str, action: &str) -> AppResult<()> {
        let sessions = self.refresh(false);
        let live: Vec<&str> = sessions
            .iter()
            .filter(|s| s.profile.as_deref() == Some(name) && s.status != SessionStatus::Stopped)
            .map(|s| s.name.as_str())
            .collect();
        if live.is_empty() {
            if self.inner.chats.profile_busy(name) {
                return Err(AppError::new(
                    ErrorCode::ProfileInUse,
                    format!(
                        "Cannot {action} profile \"{name}\" while one of its bots is in a running chat. Stop the chat first."
                    ),
                ));
            }
            return Ok(());
        }
        Err(AppError::new(
            ErrorCode::ProfileInUse,
            format!(
                "Cannot {action} profile \"{name}\" while {} running: {}. Stop {} first.",
                if live.len() == 1 {
                    "this session is"
                } else {
                    "these sessions are"
                },
                live.join(", "),
                if live.len() == 1 { "it" } else { "them" },
            ),
        ))
    }

    /// Rename a profile and move its config dir. Refused while a session of
    /// the profile is running (its env points at the old dir). Stopped
    /// sessions follow the rename.
    pub fn profile_rename(&self, name: &str, new_name: &str) -> AppResult<Profile> {
        let _g = lock(&self.inner.ops);
        self.inner.profiles.get(name)?;
        self.ensure_profile_unused(name, "rename")?;
        let profile = self.inner.profiles.rename(name, new_name)?;
        if let Err(err) = self.inner.chats.profile_renamed(name, &profile.name) {
            tracing::warn!("chat bots did not follow the rename of {name}: {err}");
        }
        let mut sessions = self.inner.sessions.list();
        let mut changed = false;
        for s in &mut sessions {
            if s.profile.as_deref() == Some(name) {
                s.profile = Some(profile.name.clone());
                changed = true;
            }
        }
        if changed {
            self.inner.sessions.replace_all(sessions)?;
            self.inner.events.sessions_changed();
        }
        Ok(profile)
    }

    /// Delete a profile. Refused while one of its sessions runs (stopping an
    /// agent mid-task as a side effect would be surprising). The config dir
    /// is moved to `~/.agentdeck/trash/`, never deleted. Stopped sessions of
    /// the profile stay listed; restarting them reports `profile_not_found`.
    pub fn profile_delete(&self, name: &str) -> AppResult<()> {
        let _g = lock(&self.inner.ops);
        self.inner.profiles.get(name)?;
        self.ensure_profile_unused(name, "delete")?;
        if let Some(trash) = self.inner.profiles.delete(name)? {
            tracing::info!(
                "profile {name} deleted; its folder was moved to {}",
                trash.display()
            );
        }
        Ok(())
    }

    // ---- sessions -------------------------------------------------------

    /// List sessions after reconciling with every backend: sessions whose
    /// process is gone become `stopped`, and running `agentdeck-*` sessions
    /// missing from `sessions.json` are re-adopted.
    pub fn sessions_list(&self) -> AppResult<Vec<Session>> {
        let _g = lock(&self.inner.ops);
        Ok(self.refresh(true))
    }

    /// Reconcile stored sessions with the backends and compute statuses.
    /// Persists structural changes. Caller holds `ops`.
    fn refresh(&self, adopt: bool) -> Vec<Session> {
        let mut sessions = self.inner.sessions.list();
        let mut changed = false;
        let kinds = [BackendKind::Native, BackendKind::Tmux];
        for kind in kinds {
            let Some(backend) = self.backend(kind) else {
                let r = session::reconcile(sessions, kind, &[]);
                sessions = r.sessions;
                changed |= r.changed;
                continue;
            };
            let in_use = sessions.iter().any(|s| s.backend == kind);
            if !in_use && !adopt {
                continue;
            }
            let live = match backend.list() {
                Ok(live) => live,
                Err(err) => {
                    tracing::warn!("listing {kind:?} sessions failed: {err}");
                    continue;
                }
            };
            self.store_snapshot(kind, &live);
            let r = session::reconcile(sessions, kind, &live);
            sessions = r.sessions;
            changed |= r.changed;
            if adopt {
                for b in &r.unknown {
                    let adopted = self.adopt(kind, backend.as_ref(), b, &sessions);
                    tracing::info!("re-adopted session {} ({})", adopted.name, b.backend_name);
                    sessions.push(adopted);
                    changed = true;
                }
            }
        }
        let now = host::now_ms();
        for s in &mut sessions {
            if s.status != SessionStatus::Stopped {
                s.status = self.compute_status(s, now);
            }
        }
        if changed {
            if let Err(err) = self.inner.sessions.replace_all(sessions.clone()) {
                tracing::warn!("saving sessions.json failed: {err}");
            }
        } else {
            for s in &sessions {
                self.inner.sessions.set_status(&s.id, s.status);
            }
        }
        sessions
    }

    fn store_snapshot(&self, kind: BackendKind, live: &[BackendSession]) {
        let mut cache = lock(&self.inner.live);
        cache.retain(|(k, _), _| *k != kind);
        for b in live {
            cache.insert((kind, b.backend_name.clone()), b.clone());
        }
    }

    fn adopt(
        &self,
        kind: BackendKind,
        backend: &dyn SessionBackend,
        b: &BackendSession,
        existing: &[Session],
    ) -> Session {
        let env: HashMap<String, String> = backend.session_env(b).into_iter().collect();
        let id = env
            .get(ENV_SESSION_ID)
            .filter(|id| session::is_valid_session_id(id) && !existing.iter().any(|s| &s.id == *id))
            .cloned()
            .unwrap_or_else(session::new_session_id);
        let slug = b
            .backend_name
            .strip_prefix(BACKEND_NAME_PREFIX)
            .unwrap_or(&b.backend_name)
            .to_string();
        let base = env
            .get(ENV_NAME)
            .and_then(|n| session::validate_session_name(n).ok())
            .unwrap_or(slug);
        let taken = |n: &str| existing.iter().any(|s| s.name.eq_ignore_ascii_case(n));
        let name = if taken(&base) {
            session::generate_name(&base, taken)
        } else {
            base
        };
        let profile = env
            .get(ENV_PROFILE)
            .filter(|p| self.inner.profiles.get(p).is_ok())
            .cloned();
        let cwd = b
            .cwd
            .clone()
            .unwrap_or_else(|| home_dir().to_string_lossy().into_owned());
        let created_at = b
            .created
            .and_then(|t| chrono::DateTime::from_timestamp(t, 0))
            .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
            .unwrap_or_else(session::now_rfc3339);
        Session {
            id,
            name,
            profile,
            git_branch: worktree::current_branch(self.inner.runner.as_ref(), Path::new(&cwd)),
            cwd,
            worktree: None,
            command: None,
            backend: kind,
            machine: None,
            backend_name: b.backend_name.clone(),
            status: SessionStatus::Idle,
            created_at,
        }
    }

    /// Status of an alive session from the cached backend snapshot, the hook
    /// status file and output heuristics.
    fn compute_status(&self, s: &Session, now: i64) -> SessionStatus {
        if s.backend == BackendKind::Remote {
            return self.inner.remote.status(s, now);
        }
        let snap = lock(&self.inner.live)
            .get(&(s.backend, s.backend_name.clone()))
            .cloned();
        let Some(snap) = snap else {
            return SessionStatus::Stopped;
        };
        let hook = status::read_status(&self.inner.paths, &s.id).ok().flatten();
        let started_ms = snap.created.map(|c| c * 1000);
        let hook_fresh = hook
            .as_ref()
            .and_then(|h| h.updated_ms())
            .is_some_and(|u| started_ms.is_none_or(|st| u + 2000 >= st));
        let mut tail = snap.tail.clone();
        if tail.is_none()
            && snap.alive
            && !hook_fresh
            && let Some(backend) = self.backend(s.backend)
        {
            tail = backend.tail(&s.backend_name);
        }
        effective_status(
            &StatusInputs {
                alive: snap.alive,
                started_ms,
                hook: hook.as_ref(),
                last_output_ms: snap.last_output_ms,
                tail: tail.as_deref(),
            },
            now,
        )
    }

    /// One status tick: refresh backend snapshots for the kinds in use,
    /// recompute statuses and emit changes. Every 15th tick also refreshes
    /// git branches.
    fn tick(&self, tick: u64) {
        let sessions = self.inner.sessions.list();
        for kind in [BackendKind::Native, BackendKind::Tmux] {
            if !sessions.iter().any(|s| s.backend == kind) {
                continue;
            }
            if let Some(backend) = self.backend(kind)
                && let Ok(live) = backend.list()
            {
                self.store_snapshot(kind, &live);
            }
        }
        let now = host::now_ms();
        let mut structural = false;
        for s in &sessions {
            let next = self.compute_status(s, now);
            if next == s.status {
                continue;
            }
            if self.inner.sessions.set_status(&s.id, next) {
                structural |= next == SessionStatus::Stopped || s.status == SessionStatus::Stopped;
                self.inner.events.session_status(&SessionStatusEvent {
                    id: s.id.clone(),
                    status: next,
                });
            }
        }
        if structural {
            let _ = self.inner.sessions.persist();
        }
        if tick % 15 == 14 {
            self.refresh_branches();
        }
    }

    fn refresh_branches(&self) {
        let mut sessions = self.inner.sessions.list();
        let mut changed = false;
        for s in &mut sessions {
            if s.status == SessionStatus::Stopped || s.backend == BackendKind::Remote {
                continue;
            }
            let branch = worktree::current_branch(self.inner.runner.as_ref(), Path::new(&s.cwd));
            if branch != s.git_branch {
                s.git_branch = branch;
                changed = true;
            }
        }
        if changed {
            let _g = lock(&self.inner.ops);
            // Re-read under the lock and apply only branch changes.
            let mut current = self.inner.sessions.list();
            for c in &mut current {
                if let Some(s) = sessions.iter().find(|s| s.id == c.id) {
                    c.git_branch = s.git_branch.clone();
                }
            }
            if self.inner.sessions.replace_all(current).is_ok() {
                self.inner.events.sessions_changed();
            }
        }
    }

    fn on_status_file(&self, id: &str) {
        let Ok(s) = self.inner.sessions.get(id) else {
            return;
        };
        let next = self.compute_status(&s, host::now_ms());
        if next != s.status && self.inner.sessions.set_status(id, next) {
            self.inner.events.session_status(&SessionStatusEvent {
                id: id.to_string(),
                status: next,
            });
        }
    }

    /// What to run for a session.
    /// `extra`: arguments for the agent of `profile`, after HuddlePane's own.
    fn resolve_launch(
        &self,
        profile: Option<&Profile>,
        command: Option<&str>,
        cwd: &Path,
        extra: Vec<String>,
    ) -> AppResult<Launch> {
        let runner = self.inner.runner.as_ref();
        match (command, profile) {
            (Some(cmd), p) => {
                let hint = p.map_or("Check the command.", |p| launch::install_hint(&p.agent));
                launch::resolve_command_line(runner, cmd, hint)
            }
            (None, Some(p)) => {
                // A subcommand such as `codex fork` comes first.
                let (sub, flags): (Vec<String>, Vec<String>) = match extra.first() {
                    Some(word) if !word.starts_with('-') => (extra, Vec::new()),
                    _ => (Vec::new(), extra),
                };
                let mut args = sub;
                args.extend(self.linked_args(p));
                if lock(&self.inner.settings).share_tools {
                    let dir = self.inner.paths.tools_dir();
                    args.extend(Toolbox::find(&self.inner.home).session_args(p, cwd, &dir));
                }
                args.extend(flags);
                launch::resolve_agent(runner, &p.agent, args)
            }
            (None, None) => Ok(launch::default_shell(runner)),
        }
    }

    /// Extra arguments for the agent of a linked profile. Its settings belong
    /// to the user, so the status hooks come from a file of ours instead.
    fn linked_args(&self, p: &Profile) -> Vec<String> {
        let (true, AgentKind::Claude, Some(exe)) = (p.linked, &p.agent, &self.inner.exe) else {
            return Vec::new();
        };
        let file = self.inner.paths.claude_hooks_file();
        let mut doc = serde_json::json!({});
        hook::merge_hooks(&mut doc, &exe.to_string_lossy(), self.claude_exec_form());
        match fsutil::write_json(&file, &doc) {
            Ok(()) => vec!["--settings".into(), file.to_string_lossy().into_owned()],
            Err(err) => {
                tracing::warn!("writing status hooks failed: {err}");
                Vec::new()
            }
        }
    }

    fn claude_exec_form(&self) -> bool {
        let runner = self.inner.runner.as_ref();
        let Some(bin) = runner.which("claude") else {
            return false;
        };
        if let Some(v) = lock(&self.inner.claude_versions).get(&bin) {
            return hook::supports_exec_form(*v);
        }
        let l = launch::wrap_for_platform(&bin, vec!["--version".into()]);
        let args: Vec<&str> = l.args.iter().map(String::as_str).collect();
        let version = runner
            .run(&l.program, &args, None)
            .ok()
            .filter(|o| o.success())
            .and_then(|o| hook::parse_claude_version(&o.stdout));
        tracing::info!("claude version at {}: {version:?}", bin.display());
        lock(&self.inner.claude_versions).insert(bin, version);
        hook::supports_exec_form(version)
    }

    /// Start (or restart) the backend process of `session`.
    fn spawn_session(
        &self,
        s: &Session,
        profile: Option<&Profile>,
        launch: Launch,
    ) -> AppResult<()> {
        let mut env: Vec<(String, String)> = vec![
            (ENV_SESSION_ID.into(), s.id.clone()),
            (ENV_NAME.into(), s.name.clone()),
            (
                HOME_ENV.into(),
                self.inner.paths.root.to_string_lossy().into_owned(),
            ),
            ("COLORTERM".into(), "truecolor".into()),
        ];
        if !cfg!(windows) {
            env.push(("TERM".into(), "xterm-256color".into()));
        }
        if let Some(p) = profile {
            env.push((ENV_PROFILE.into(), p.name.clone()));
            env.extend(p.env());
            let dir = PathBuf::from(&p.config_dir);
            if !p.linked {
                std::fs::create_dir_all(&dir)?;
            }
            if p.agent == AgentKind::Claude
                && !p.linked
                && let Some(exe) = &self.inner.exe
            {
                let exec_form = self.claude_exec_form();
                match hook::install_claude_hooks(&dir, &exe.to_string_lossy(), exec_form) {
                    Ok(hook::HookInstall::SkippedInvalid) => tracing::warn!(
                        "{} is not valid JSON; status hooks not installed",
                        dir.join("settings.json").display()
                    ),
                    Ok(_) => {}
                    Err(err) => tracing::warn!("installing status hooks failed: {err}"),
                }
            }
        }
        status::clear_status(&self.inner.paths, &s.id);
        let backend = self.backend_for(s.backend)?;
        backend.create(&BackendSpawn {
            backend_name: s.backend_name.clone(),
            program: launch.program,
            args: launch.args,
            env,
            cwd: PathBuf::from(&s.cwd),
            size: INITIAL_SIZE,
        })
    }

    fn check_cwd(cwd: &Path) -> AppResult<()> {
        if cwd.is_dir() {
            Ok(())
        } else {
            Err(AppError::io(format!(
                "The folder {} does not exist. Pick an existing folder.",
                cwd.display()
            )))
        }
    }

    pub fn session_create(&self, req: CreateSessionRequest) -> AppResult<Session> {
        self.session_create_with(req, Vec::new())
    }

    /// Open a terminal where the user talks to a chat bot directly, with its
    /// account, in the folder it works in. It goes on from a copy of the
    /// bot's conversation, so the chat itself is not disturbed.
    pub fn chat_terminal(&self, chat_id: &str, bot_id: &str) -> AppResult<Session> {
        let plan = self.inner.chats.bot_terminal(chat_id, bot_id)?;
        // One terminal per bot and chat: another would be one more agent in
        // memory and one more copy of the conversation on disk.
        let existing = self.sessions_list()?;
        let open = existing.iter().find(|s| {
            s.machine.is_none()
                && s.status != SessionStatus::Stopped
                && s.name.eq_ignore_ascii_case(&plan.name)
        });
        if let Some(s) = open {
            return Ok(s.clone());
        }
        let taken = |n: &str| existing.iter().any(|s| s.name.eq_ignore_ascii_case(n));
        let name = if taken(&plan.name) {
            session::generate_name(&plan.name, taken)
        } else {
            plan.name
        };
        let req = CreateSessionRequest {
            name: Some(name),
            profile: Some(plan.profile),
            cwd: plan.cwd,
            command: None,
            worktree: false,
        };
        self.session_create_with(req, plan.args)
    }

    fn session_create_with(
        &self,
        req: CreateSessionRequest,
        extra: Vec<String>,
    ) -> AppResult<Session> {
        let _g = lock(&self.inner.ops);
        let kind = self.new_session_kind()?;
        let profile = match req
            .profile
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
        {
            Some(p) => Some(self.inner.profiles.get(p)?),
            None => None,
        };
        let cwd_text = req.cwd.trim();
        if cwd_text.is_empty() {
            return Err(AppError::io("Pick a folder for the session."));
        }
        let cwd = expand_home(cwd_text);
        if cwd.is_relative() {
            return Err(AppError::io(format!(
                "\"{cwd_text}\" is not an absolute folder path."
            )));
        }
        Self::check_cwd(&cwd)?;
        let existing = self.inner.sessions.list();
        let taken = |n: &str| existing.iter().any(|s| s.name.eq_ignore_ascii_case(n));
        let command = req
            .command
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .map(str::to_string);
        let name = match req.name.as_deref().filter(|n| !n.trim().is_empty()) {
            Some(n) => {
                let n = session::validate_session_name(n)?;
                if taken(&n) {
                    return Err(AppError::new(
                        ErrorCode::SessionNameClash,
                        format!("A session named \"{n}\" already exists. Pick another name."),
                    ));
                }
                n
            }
            None => {
                let base = match (&profile, &command) {
                    (Some(p), _) => p.name.clone(),
                    (None, Some(c)) => launch::split_command(c)
                        .first()
                        .and_then(|w| {
                            Path::new(w)
                                .file_stem()
                                .map(|s| s.to_string_lossy().into_owned())
                        })
                        .unwrap_or_else(|| "session".into()),
                    (None, None) => "shell".into(),
                };
                session::generate_name(&base, taken)
            }
        };
        let launch = self.resolve_launch(profile.as_ref(), command.as_deref(), &cwd, extra)?;
        let backend = self.backend_for(kind)?;
        let live: HashSet<String> = backend
            .list()
            .unwrap_or_default()
            .into_iter()
            .map(|b| b.backend_name)
            .collect();
        let slug = session::unique_slug(&session::slugify(&name), |slug| {
            let bn = session::backend_name_for(slug);
            existing.iter().any(|s| s.backend_name == bn) || live.contains(&bn)
        });
        let (cwd, worktree) = if req.worktree {
            let wt = worktree::create_worktree(self.inner.runner.as_ref(), &cwd, &slug)?;
            (PathBuf::from(&wt.path), Some(wt))
        } else {
            (cwd, None)
        };
        let s = Session {
            id: session::new_session_id(),
            name,
            profile: profile.as_ref().map(|p| p.name.clone()),
            cwd: cwd.to_string_lossy().into_owned(),
            git_branch: worktree::current_branch(self.inner.runner.as_ref(), &cwd),
            worktree,
            command,
            backend: kind,
            machine: None,
            backend_name: session::backend_name_for(&slug),
            status: SessionStatus::Idle,
            created_at: session::now_rfc3339(),
        };
        if let Err(mut err) = self.spawn_session(&s, profile.as_ref(), launch) {
            if let Some(wt) = &s.worktree {
                err.message = format!("{} The worktree at {} was kept.", err.message, wt.path);
            }
            return Err(err);
        }
        self.inner.sessions.upsert(s.clone())?;
        tracing::info!("created session {} ({})", s.name, s.backend_name);
        self.inner.events.sessions_changed();
        Ok(s)
    }

    pub fn session_stop(&self, id: &str) -> AppResult<()> {
        if let Some(s) = self.remote_session(id) {
            return self.remote_stop(&s);
        }
        let _g = lock(&self.inner.ops);
        let mut s = self.inner.sessions.get(id)?;
        self.backend_for(s.backend)?.kill(&s.backend_name)?;
        lock(&self.inner.live).remove(&(s.backend, s.backend_name.clone()));
        s.status = SessionStatus::Stopped;
        self.inner.sessions.upsert(s)?;
        self.inner.events.session_status(&SessionStatusEvent {
            id: id.to_string(),
            status: SessionStatus::Stopped,
        });
        Ok(())
    }

    /// Respawn a session with the same id, name, cwd, profile and command.
    pub fn session_restart(&self, id: &str) -> AppResult<Session> {
        if let Some(s) = self.remote_session(id) {
            return self.remote_restart(s);
        }
        let _g = lock(&self.inner.ops);
        let mut s = self.inner.sessions.get(id)?;
        let profile = match &s.profile {
            Some(p) => Some(self.inner.profiles.get(p)?),
            None => None,
        };
        Self::check_cwd(Path::new(&s.cwd))?;
        let launch = self.resolve_launch(
            profile.as_ref(),
            s.command.as_deref(),
            Path::new(&s.cwd),
            Vec::new(),
        )?;
        let backend = self.backend_for(s.backend)?;
        if let Err(err) = backend.kill(&s.backend_name) {
            tracing::warn!("stopping {} before restart failed: {err}", s.backend_name);
        }
        self.spawn_session(&s, profile.as_ref(), launch)?;
        s.status = SessionStatus::Idle;
        s.git_branch = worktree::current_branch(self.inner.runner.as_ref(), Path::new(&s.cwd));
        self.inner.sessions.upsert(s.clone())?;
        self.inner.events.session_status(&SessionStatusEvent {
            id: id.to_string(),
            status: SessionStatus::Idle,
        });
        self.inner.events.sessions_changed();
        Ok(s)
    }

    /// Change the display name only; `backendName` is stable.
    pub fn session_rename(&self, id: &str, name: &str) -> AppResult<Session> {
        let _g = lock(&self.inner.ops);
        let mut s = self.inner.sessions.get(id)?;
        let name = session::validate_session_name(name)?;
        if self
            .inner
            .sessions
            .list()
            .iter()
            .any(|o| o.id != id && o.name.eq_ignore_ascii_case(&name))
        {
            return Err(AppError::new(
                ErrorCode::SessionNameClash,
                format!("A session named \"{name}\" already exists. Pick another name."),
            ));
        }
        s.name = name;
        self.inner.sessions.upsert(s.clone())?;
        self.inner.events.sessions_changed();
        Ok(s)
    }

    /// Stop the session if needed and forget it. A git worktree is never
    /// deleted (it may hold uncommitted work); its path is logged and stays
    /// visible in the session's `worktree.path` until then.
    pub fn session_remove(&self, id: &str) -> AppResult<()> {
        if let Some(s) = self.remote_session(id) {
            return self.remote_remove(&s);
        }
        let _g = lock(&self.inner.ops);
        let s = self.inner.sessions.get(id)?;
        if let Some(backend) = self.backend(s.backend)
            && let Err(err) = backend.kill(&s.backend_name)
        {
            tracing::warn!("stopping {} on remove failed: {err}", s.backend_name);
        }
        self.inner.sessions.remove(id)?;
        status::clear_status(&self.inner.paths, id);
        lock(&self.inner.live).remove(&(s.backend, s.backend_name.clone()));
        if let Some(wt) = &s.worktree {
            tracing::info!(
                "session {} removed; its worktree is kept at {} (branch {})",
                s.name,
                wt.path,
                wt.branch
            );
        }
        self.inner.events.sessions_changed();
        Ok(())
    }

    // ---- pty ------------------------------------------------------------

    /// Attach to a session. Output is batched (flushed every
    /// [`BATCH_INTERVAL`] or [`BATCH_BYTES`]) and handed to `on_data`. When
    /// the stream ends by itself (the process exited, or the backend went
    /// away), or `on_data` reports the receiver gone, the attachment is
    /// cleaned up and `pty-exit` is emitted. A detach requested through
    /// [`Core::pty_detach`] or [`Core::detach_all`] emits nothing: the
    /// caller already knows.
    pub fn pty_attach(
        &self,
        session_id: &str,
        size: PtySize,
        on_data: DataSink,
    ) -> AppResult<String> {
        let s = self.inner.sessions.get(session_id)?;
        let remote = s.backend == BackendKind::Remote;
        let mut stream = if remote {
            self.remote_attach(&s, size)?
        } else {
            self.backend_for(s.backend)?.attach(&s.backend_name, size)?
        };
        let session_id = s.id;
        let attach_id = uuid::Uuid::new_v4().to_string();
        let reader = stream.take_reader();
        lock(&self.inner.attachments).insert(attach_id.clone(), stream);
        let Some(mut reader) = reader else {
            return Ok(attach_id);
        };
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::Builder::new()
            .name(format!("pty-read-{}", &attach_id[..8]))
            .spawn(move || {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if tx.send(buf[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                    }
                }
            })?;
        let weak = Arc::downgrade(&self.inner);
        let id = attach_id.clone();
        std::thread::Builder::new()
            .name(format!("pty-batch-{}", &attach_id[..8]))
            .spawn(move || {
                pump_batches(&rx, &on_data);
                if let Some(inner) = weak.upgrade() {
                    // Still registered = nobody detached it: the stream ended
                    // on its own. Removed already = an explicit detach.
                    let stream = lock(&inner.attachments).remove(&id);
                    if let Some(mut stream) = stream {
                        tracing::debug!("attachment {id} ended by itself");
                        let _ = stream.detach();
                        drop(stream);
                        let core = Core { inner };
                        if remote {
                            core.remote_dropped(&session_id);
                        }
                        let event = PtyExitEvent { attach_id: id };
                        core.inner.events.pty_exit(&event);
                        if remote {
                            core.remote_tick(host::now_ms());
                        }
                    }
                }
            })?;
        Ok(attach_id)
    }

    pub fn pty_write(&self, attach_id: &str, data: &[u8]) -> AppResult<()> {
        self.with_attachment(attach_id, |s| s.write(data))
    }

    pub fn pty_resize(&self, attach_id: &str, size: PtySize) -> AppResult<()> {
        self.with_attachment(attach_id, |s| s.resize(size))
    }

    /// Detach one attachment. Never stops the session. Unknown ids are Ok.
    pub fn pty_detach(&self, attach_id: &str) -> AppResult<()> {
        let stream = lock(&self.inner.attachments).remove(attach_id);
        match stream {
            Some(mut stream) => stream.detach(),
            None => Ok(()),
        }
    }

    /// Detach every attachment (window closed). Sessions keep running.
    pub fn detach_all(&self) {
        let all: Vec<_> = lock(&self.inner.attachments).drain().collect();
        for (_, mut stream) in all {
            let _ = stream.detach();
        }
    }

    fn with_attachment<T>(
        &self,
        attach_id: &str,
        f: impl FnOnce(&mut Box<dyn SessionStream>) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut map = lock(&self.inner.attachments);
        let stream = map.get_mut(attach_id).ok_or_else(|| {
            AppError::new(
                ErrorCode::SessionNotFound,
                "This terminal is no longer attached. Reopen the session.",
            )
        })?;
        f(stream)
    }

    // ---- layout & settings ---------------------------------------------

    /// The saved layout blob, `None` when there is none (or it is corrupt).
    pub fn layout_load(&self) -> AppResult<Option<serde_json::Value>> {
        match fsutil::read_json(&self.inner.paths.layout_file()) {
            Ok(v) => Ok(v),
            Err(err) => {
                tracing::warn!("layout.json unreadable ({err}); starting with an empty layout");
                Ok(None)
            }
        }
    }

    pub fn layout_save(&self, layout: serde_json::Value) -> AppResult<()> {
        fsutil::write_json(&self.inner.paths.layout_file(), &layout)
    }

    pub fn settings_get(&self) -> AppResult<Settings> {
        Ok(lock(&self.inner.settings).clone())
    }

    /// Save settings. A new backend preference applies to new sessions;
    /// existing sessions stay on the backend that owns them.
    pub fn settings_set(&self, settings: Settings) -> AppResult<()> {
        settings.save(&self.inner.paths.config_file())?;
        if !settings.share_tools {
            let _ = std::fs::remove_dir_all(self.inner.paths.tools_dir());
        }
        *lock(&self.inner.settings) = settings;
        Ok(())
    }

    /// The MCP servers and skills set up on this computer.
    pub fn tools_list(&self) -> Vec<ToolInfo> {
        Toolbox::find(&self.inner.home).list()
    }

    // ---- environment ----------------------------------------------------

    pub fn env_check(&self) -> AppResult<EnvInfo> {
        let agents = ["claude", "codex", "gemini", "aider"]
            .into_iter()
            .map(|a| (a.to_string(), self.inner.runner.which(a).is_some()))
            .collect();
        let tmux_version = self
            .inner
            .tmux_ctl
            .as_ref()
            .and_then(|t| t.version().ok().flatten());
        Ok(EnvInfo {
            backend: self.new_session_kind().unwrap_or(BackendKind::Native),
            tmux_version,
            agents,
            platform: std::env::consts::OS.to_string(),
            default_shell: launch::default_shell_name(self.inner.runner.as_ref()),
            home_dir: home_dir().to_string_lossy().into_owned(),
            windows_build: windows_build(),
        })
    }

    pub fn git_info(&self, path: &Path) -> AppResult<GitInfo> {
        worktree::git_info(self.inner.runner.as_ref(), path)
    }
}

/// Forward chunks from `rx` to `sink` in batches. Returns when the stream
/// ends or the sink is gone.
fn pump_batches(rx: &std::sync::mpsc::Receiver<Vec<u8>>, sink: &DataSink) {
    use std::sync::mpsc::RecvTimeoutError;
    while let Ok(mut batch) = rx.recv() {
        let deadline = Instant::now() + BATCH_INTERVAL;
        let mut ended = false;
        while batch.len() < BATCH_BYTES {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            match rx.recv_timeout(left) {
                Ok(more) => batch.extend_from_slice(&more),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    ended = true;
                    break;
                }
            }
        }
        if !sink(batch) || ended {
            return;
        }
    }
}

#[cfg(windows)]
#[allow(clippy::unnecessary_wraps)] // `None` on other systems.
fn windows_build() -> Option<u32> {
    Some(windows_version::OsVersion::current().build)
}

#[cfg(not(windows))]
fn windows_build() -> Option<u32> {
    None
}

fn home_dir() -> PathBuf {
    directories::BaseDirs::new()
        .map(|b| b.home_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// Expand a leading `~` to the home directory.
fn expand_home(p: &str) -> PathBuf {
    if p == "~" {
        return home_dir();
    }
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        return home_dir().join(rest);
    }
    PathBuf::from(p)
}

#[cfg(test)]
mod remote_tests;
#[cfg(test)]
mod tests;
