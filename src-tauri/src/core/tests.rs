//! Core service tests with an in-memory backend and a mock runner.

use super::*;
use crate::core::runner::MockRunner;
use crate::core::testutil::TempDir;

/// In-memory backend: records spawns, lets tests flip liveness.
#[derive(Default)]
pub(super) struct FakeBackend {
    sessions: Mutex<Vec<(BackendSpawn, bool)>>,
    output: Vec<u8>,
    /// Streams stay open until detached (like a live process).
    hold_open: bool,
}

/// Reader that yields queued chunks and ends when its sender is dropped.
struct ChanReader(std::sync::mpsc::Receiver<Vec<u8>>);

impl Read for ChanReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.0.recv() {
            Ok(chunk) => {
                let n = chunk.len().min(buf.len());
                buf[..n].copy_from_slice(&chunk[..n]);
                Ok(n)
            }
            Err(_) => Ok(0),
        }
    }
}

impl FakeBackend {
    fn spawns(&self) -> Vec<BackendSpawn> {
        lock(&self.sessions)
            .iter()
            .map(|(s, _)| s.clone())
            .collect()
    }
    fn set_alive(&self, name: &str, alive: bool) {
        for (s, a) in lock(&self.sessions).iter_mut() {
            if s.backend_name == name {
                *a = alive;
            }
        }
    }
    fn insert_foreign(&self, spec: BackendSpawn) {
        lock(&self.sessions).push((spec, true));
    }
}

struct FakeStream(
    Option<Box<dyn Read + Send>>,
    Arc<Mutex<Vec<u8>>>,
    Option<std::sync::mpsc::Sender<Vec<u8>>>,
);

impl SessionStream for FakeStream {
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>> {
        self.0.take()
    }
    fn write(&mut self, data: &[u8]) -> AppResult<()> {
        lock(&self.1).extend_from_slice(data);
        Ok(())
    }
    fn resize(&mut self, _size: PtySize) -> AppResult<()> {
        Ok(())
    }
    fn detach(&mut self) -> AppResult<()> {
        self.2 = None;
        Ok(())
    }
}

impl SessionBackend for FakeBackend {
    fn kind(&self) -> BackendKind {
        BackendKind::Native
    }
    fn create(&self, spec: &BackendSpawn) -> AppResult<()> {
        let mut all = lock(&self.sessions);
        if all
            .iter()
            .any(|(s, alive)| s.backend_name == spec.backend_name && *alive)
        {
            return Err(AppError::new(ErrorCode::SessionNameClash, "clash"));
        }
        all.retain(|(s, _)| s.backend_name != spec.backend_name);
        all.push((spec.clone(), true));
        Ok(())
    }
    fn list(&self) -> AppResult<Vec<BackendSession>> {
        Ok(lock(&self.sessions)
            .iter()
            .map(|(s, alive)| BackendSession {
                backend_name: s.backend_name.clone(),
                alive: *alive,
                created: Some(chrono::Utc::now().timestamp() - 5),
                cwd: Some(s.cwd.to_string_lossy().into_owned()),
                env: s.env.clone(),
                tail: Some(String::new()),
                ..BackendSession::default()
            })
            .collect())
    }
    fn exists(&self, name: &str) -> AppResult<bool> {
        Ok(lock(&self.sessions)
            .iter()
            .any(|(s, _)| s.backend_name == name))
    }
    fn kill(&self, name: &str) -> AppResult<()> {
        lock(&self.sessions).retain(|(s, _)| s.backend_name != name);
        Ok(())
    }
    fn rename(&self, _a: &str, _b: &str) -> AppResult<()> {
        Ok(())
    }
    fn attach(&self, name: &str, _size: PtySize) -> AppResult<Box<dyn SessionStream>> {
        if !self.exists(name)? {
            return Err(AppError::session_not_found(name));
        }
        if self.hold_open {
            let (tx, rx) = std::sync::mpsc::channel();
            tx.send(self.output.clone()).unwrap();
            return Ok(Box::new(FakeStream(
                Some(Box::new(ChanReader(rx))),
                Arc::new(Mutex::new(Vec::new())),
                Some(tx),
            )));
        }
        Ok(Box::new(FakeStream(
            Some(Box::new(std::io::Cursor::new(self.output.clone()))),
            Arc::new(Mutex::new(Vec::new())),
            None,
        )))
    }
}

/// Chat bots are covered by `chat_tests.rs`.
pub(super) struct NoBots;

impl chat::BotRunner for NoBots {
    fn reply(
        &self,
        _turn: &chat::BotTurn,
        _cancel: &AtomicBool,
        _host: &dyn chat::TurnHost,
    ) -> Result<chat::Reply, chat::TurnError> {
        Err(chat::TurnError::Failed("no bots here".into()))
    }
}

#[derive(Default)]
struct RecordingEvents {
    statuses: Mutex<Vec<SessionStatusEvent>>,
    exits: Mutex<Vec<String>>,
    changed: Mutex<u32>,
}

impl EventSink for RecordingEvents {
    fn session_status(&self, event: &SessionStatusEvent) {
        lock(&self.statuses).push(event.clone());
    }
    fn sessions_changed(&self) {
        *lock(&self.changed) += 1;
    }
    fn pty_exit(&self, event: &PtyExitEvent) {
        lock(&self.exits).push(event.attach_id.clone());
    }
}

struct Fixture {
    tmp: TempDir,
    runner: Arc<MockRunner>,
    backend: Arc<FakeBackend>,
    events: Arc<RecordingEvents>,
    core: Core,
}

fn fixture_with(output: &[u8]) -> Fixture {
    fixture_opts(output, false)
}

fn fixture_opts(output: &[u8], hold_open: bool) -> Fixture {
    let tmp = TempDir::new();
    let paths = AppPaths::at(tmp.path().join("home"));
    let runner = Arc::new(MockRunner::new());
    let backend = Arc::new(FakeBackend {
        output: output.to_vec(),
        hold_open,
        ..FakeBackend::default()
    });
    let events = Arc::new(RecordingEvents::default());
    let core = Core::new(
        CoreConfig {
            paths,
            runner: Arc::clone(&runner) as Arc<dyn CommandRunner>,
            pty: Arc::new(pty::MockPtyBackend::default()),
            native: Arc::clone(&backend) as Arc<dyn SessionBackend>,
            tmux: None,
            tmux_ctl: None,
            exe: Some(PathBuf::from(if cfg!(windows) {
                r"C:\Apps\HuddlePane\agentdeck.exe"
            } else {
                "/opt/agentdeck/agentdeck"
            })),
            home: tmp.path().join("user"),
            bots: Arc::new(NoBots),
        },
        Arc::clone(&events) as Arc<dyn EventSink>,
    )
    .unwrap();
    Fixture {
        tmp,
        runner,
        backend,
        events,
        core,
    }
}

fn fixture() -> Fixture {
    fixture_with(b"")
}

fn req(f: &Fixture, name: Option<&str>, profile: Option<&str>) -> CreateSessionRequest {
    CreateSessionRequest {
        name: name.map(str::to_string),
        profile: profile.map(str::to_string),
        cwd: f.tmp.path().to_string_lossy().into_owned(),
        command: None,
        worktree: false,
    }
}

#[test]
fn env_check_shape() {
    let f = fixture();
    let info = f.core.env_check().unwrap();
    let v = serde_json::to_value(&info).unwrap();
    for key in [
        "backend",
        "tmuxVersion",
        "agents",
        "platform",
        "defaultShell",
        "homeDir",
        "windowsBuild",
    ] {
        assert!(v.get(key).is_some(), "missing {key}");
    }
    assert_eq!(v["agents"]["claude"], false);
    assert_eq!(v["backend"], "native");
}

#[test]
fn unknown_session_errors() {
    let f = fixture();
    assert_eq!(
        f.core.session_stop("nope").unwrap_err().code,
        ErrorCode::SessionNotFound
    );
    assert!(f.core.pty_detach("nope").is_ok());
    assert_eq!(
        f.core.pty_write("nope", b"x").unwrap_err().code,
        ErrorCode::SessionNotFound
    );
}

#[test]
fn layout_and_settings_persist() {
    let f = fixture();
    assert!(f.core.layout_load().unwrap().is_none());
    f.core.layout_save(serde_json::json!({ "v": 1 })).unwrap();
    assert_eq!(f.core.layout_load().unwrap().unwrap()["v"], 1);
    let s = Settings {
        font_size: 18,
        ..Settings::default()
    };
    f.core.settings_set(s.clone()).unwrap();
    assert_eq!(Settings::load(&f.core.paths().config_file()).unwrap(), s);
}

#[test]
fn create_shell_session_and_lifecycle() {
    let f = fixture();
    let s = f.core.session_create(req(&f, None, None)).unwrap();
    assert_eq!(s.name, "shell 1");
    assert_eq!(s.backend_name, "agentdeck-shell-1");
    assert_eq!(s.status, SessionStatus::Idle);
    assert!(s.profile.is_none());
    let spawn = &f.backend.spawns()[0];
    let env: HashMap<_, _> = spawn.env.iter().cloned().collect();
    assert_eq!(env[ENV_SESSION_ID], s.id);
    assert_eq!(env[HOME_ENV], f.core.paths().root.to_string_lossy());
    assert!(!spawn.program.is_empty());
    assert_eq!(*lock(&f.events.changed), 1);

    // Second unnamed session gets the next number; explicit names clash
    // case-insensitively.
    let s2 = f.core.session_create(req(&f, None, None)).unwrap();
    assert_eq!(s2.name, "shell 2");
    let err = f
        .core
        .session_create(req(&f, Some("SHELL 1"), None))
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::SessionNameClash);

    // Persisted.
    let raw = std::fs::read_to_string(f.core.paths().sessions_file()).unwrap();
    assert!(raw.contains(&s.id));

    // Rename keeps the backend name.
    let r = f.core.session_rename(&s.id, "  build box ").unwrap();
    assert_eq!(r.name, "build box");
    assert_eq!(r.backend_name, s.backend_name);
    assert_eq!(
        f.core.session_rename(&s.id, "shell 2").unwrap_err().code,
        ErrorCode::SessionNameClash
    );

    // Stop -> stopped, entry kept; restart -> same id, alive again.
    f.core.session_stop(&s.id).unwrap();
    let listed = f.core.sessions_list().unwrap();
    let st = listed.iter().find(|x| x.id == s.id).unwrap();
    assert_eq!(st.status, SessionStatus::Stopped);
    let again = f.core.session_restart(&s.id).unwrap();
    assert_eq!(again.id, s.id);
    assert_eq!(
        f.backend.spawns().len(),
        2,
        "restart respawned (old one killed)"
    );
    let listed = f.core.sessions_list().unwrap();
    assert_ne!(
        listed.iter().find(|x| x.id == s.id).unwrap().status,
        SessionStatus::Stopped
    );

    // Process exits by itself -> stopped on the next list.
    f.backend.set_alive(&s.backend_name, false);
    let listed = f.core.sessions_list().unwrap();
    assert_eq!(
        listed.iter().find(|x| x.id == s.id).unwrap().status,
        SessionStatus::Stopped
    );

    f.core.session_remove(&s.id).unwrap();
    assert_eq!(f.core.sessions_list().unwrap().len(), 1);
    assert_eq!(
        f.core.session_remove(&s.id).unwrap_err().code,
        ErrorCode::SessionNotFound
    );
}

#[test]
fn create_validation_errors() {
    let f = fixture();
    let mut r = req(&f, None, None);
    r.cwd = f.tmp.path().join("missing").to_string_lossy().into_owned();
    assert_eq!(f.core.session_create(r).unwrap_err().code, ErrorCode::Io);
    let mut r = req(&f, None, None);
    r.cwd = "relative/dir".into();
    assert_eq!(f.core.session_create(r).unwrap_err().code, ErrorCode::Io);
    assert_eq!(
        f.core
            .session_create(req(&f, Some("a\nb"), None))
            .unwrap_err()
            .code,
        ErrorCode::InvalidName
    );
    assert_eq!(
        f.core
            .session_create(req(&f, None, Some("ghost")))
            .unwrap_err()
            .code,
        ErrorCode::ProfileNotFound
    );
    f.core
        .profile_add("work", AgentKind::Codex, "#fff")
        .unwrap();
    let err = f
        .core
        .session_create(req(&f, None, Some("work")))
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::AgentNotOnPath);
    assert!(err.message.contains("@openai/codex"));
    let mut r = req(&f, None, None);
    r.command = Some("definitely-not-a-tool --x".into());
    assert_eq!(
        f.core.session_create(r).unwrap_err().code,
        ErrorCode::AgentNotOnPath
    );
    assert!(f.backend.spawns().is_empty());
    assert!(f.core.sessions_list().unwrap().is_empty());
}

#[test]
fn worktree_not_a_repo() {
    let f = fixture();
    f.runner.push_output(128, "", "fatal: not a git repository"); // current_branch? no: create_worktree first
    let mut r = req(&f, None, None);
    r.worktree = true;
    let err = f.core.session_create(r).unwrap_err();
    assert_eq!(err.code, ErrorCode::NotAGitRepo);
}

#[test]
fn claude_session_installs_hooks_and_env() {
    let f = fixture();
    f.runner.add_on_path("claude");
    let p = f
        .core
        .profile_add("work", AgentKind::Claude, "#d97757")
        .unwrap();
    // Existing user settings must survive.
    std::fs::write(
        Path::new(&p.config_dir).join("settings.json"),
        br#"{"theme":"dark","hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}}"#,
    )
    .unwrap();
    // `git rev-parse` for the branch (not a repo), then `claude --version`.
    f.runner.push_output(128, "", "fatal: not a git repository");
    f.runner.push_output(0, "2.1.300 (Claude Code)\n", "");
    let s = f.core.session_create(req(&f, None, Some("work"))).unwrap();
    assert_eq!(s.name, "work 1");
    assert_eq!(s.profile.as_deref(), Some("work"));
    let spawn = &f.backend.spawns()[0];
    let env: HashMap<_, _> = spawn.env.iter().cloned().collect();
    assert_eq!(env["CLAUDE_CONFIG_DIR"], p.config_dir);
    assert_eq!(env[ENV_PROFILE], "work");
    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(Path::new(&p.config_dir).join("settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["theme"], "dark");
    let stop = settings["hooks"]["Stop"].as_array().unwrap();
    assert_eq!(stop[0]["hooks"][0]["command"], "say done");
    assert_eq!(
        stop[1]["hooks"][0]["args"],
        serde_json::json!(["hook", "stop"])
    );
    // The version check went through the runner.
    assert!(
        f.runner
            .calls()
            .iter()
            .any(|c| c.args.iter().any(|a| a == "--version"))
    );
}

#[test]
fn linked_claude_session_leaves_the_users_folder_alone() {
    let f = fixture();
    f.runner.add_on_path("claude");
    let dir = f.tmp.path().join("user").join(".claude");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(".credentials.json"), b"login").unwrap();
    let found = f.core.agents_detect();
    assert_eq!(found.len(), 1);
    assert!(found[0].installed);
    let p = f
        .core
        .profile_link("mine", AgentKind::Claude, "#d97757")
        .unwrap();
    assert!(p.linked);
    f.runner.push_output(0, "2.1.300 (Claude Code)\n", "");
    let s = f.core.session_create(req(&f, None, Some("mine"))).unwrap();
    let spawn = &f.backend.spawns()[0];
    let env: HashMap<_, _> = spawn.env.iter().cloned().collect();
    assert!(!env.contains_key("CLAUDE_CONFIG_DIR"));
    assert_eq!(env[ENV_PROFILE], "mine");
    // Only its login file is in there: no settings.json of ours.
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    // The status hooks come from a file of ours.
    let at = spawn.args.iter().position(|a| a == "--settings").unwrap();
    let file = std::fs::read(&spawn.args[at + 1]).unwrap();
    let hooks: serde_json::Value = serde_json::from_slice(&file).unwrap();
    assert!(hooks["hooks"]["Stop"].is_array());

    f.core.session_stop(&s.id).unwrap();
    f.core.profile_delete("mine").unwrap();
    assert!(dir.join(".credentials.json").is_file());
}

#[test]
fn profile_rename_and_delete_guarded_by_live_sessions() {
    let f = fixture();
    f.runner.add_on_path("codex");
    f.core
        .profile_add("work", AgentKind::Codex, "#fff")
        .unwrap();
    let s = f.core.session_create(req(&f, None, Some("work"))).unwrap();
    assert_eq!(
        f.core.profile_rename("work", "job").unwrap_err().code,
        ErrorCode::ProfileInUse
    );
    let err = f.core.profile_delete("work").unwrap_err();
    assert_eq!(err.code, ErrorCode::ProfileInUse);
    assert!(err.message.contains("work 1"), "{}", err.message);

    f.core.session_stop(&s.id).unwrap();
    let p = f.core.profile_rename("work", "job").unwrap();
    assert_eq!(p.name, "job");
    let listed = f.core.sessions_list().unwrap();
    assert_eq!(
        listed[0].profile.as_deref(),
        Some("job"),
        "stopped session follows"
    );
    let restarted = f.core.session_restart(&s.id).unwrap();
    assert_eq!(restarted.profile.as_deref(), Some("job"));
    let env: HashMap<_, _> = f
        .backend
        .spawns()
        .last()
        .unwrap()
        .env
        .iter()
        .cloned()
        .collect();
    assert_eq!(env["CODEX_HOME"], p.config_dir);

    f.core.session_stop(&s.id).unwrap();
    f.core.profile_delete("job").unwrap();
    assert!(f.core.profiles_list().unwrap().is_empty());
    assert_eq!(
        f.core.session_restart(&s.id).unwrap_err().code,
        ErrorCode::ProfileNotFound
    );
}

#[test]
fn discovery_readopts_running_sessions() {
    let f = fixture();
    f.core
        .profile_add("work", AgentKind::Codex, "#fff")
        .unwrap();
    let id = session::new_session_id();
    f.backend.insert_foreign(BackendSpawn {
        backend_name: "agentdeck-lost".into(),
        env: vec![
            (ENV_SESSION_ID.into(), id.clone()),
            (ENV_NAME.into(), "Lost one".into()),
            (ENV_PROFILE.into(), "work".into()),
        ],
        cwd: f.tmp.path().to_path_buf(),
        ..BackendSpawn::default()
    });
    f.backend.insert_foreign(BackendSpawn {
        backend_name: "not-ours".into(),
        ..BackendSpawn::default()
    });
    let listed = f.core.sessions_list().unwrap();
    assert_eq!(listed.len(), 1);
    let s = &listed[0];
    assert_eq!(s.id, id);
    assert_eq!(s.name, "Lost one");
    assert_eq!(s.profile.as_deref(), Some("work"));
    assert_eq!(s.backend_name, "agentdeck-lost");
    // Persisted, and not adopted twice.
    assert_eq!(f.core.sessions_list().unwrap().len(), 1);
    let raw = std::fs::read_to_string(f.core.paths().sessions_file()).unwrap();
    assert!(raw.contains(&id));
}

#[test]
fn slug_avoids_live_backend_names() {
    let f = fixture();
    f.backend.insert_foreign(BackendSpawn {
        backend_name: "agentdeck-dev".into(),
        ..BackendSpawn::default()
    });
    let s = f.core.session_create(req(&f, Some("Dev"), None)).unwrap();
    assert_eq!(s.backend_name, "agentdeck-dev-2");
}

#[test]
fn hook_status_drives_session_status() {
    let f = fixture();
    let s = f.core.session_create(req(&f, None, None)).unwrap();
    f.core.sessions_list().unwrap();
    hook::run_hook(
        f.core.paths(),
        "notification",
        &mut &br#"{"notification_type":"permission_prompt"}"#[..],
        Some(s.id.clone()),
    )
    .unwrap();
    f.core.on_status_file(&s.id);
    let ev = lock(&f.events.statuses).last().cloned().unwrap();
    assert_eq!(ev.id, s.id);
    assert_eq!(ev.status, SessionStatus::Waiting);
    assert_eq!(
        f.core.sessions_list().unwrap()[0].status,
        SessionStatus::Waiting
    );
    // Process exit beats the hook.
    f.backend.set_alive(&s.backend_name, false);
    f.core.tick(0);
    let ev = lock(&f.events.statuses).last().cloned().unwrap();
    assert_eq!(ev.status, SessionStatus::Stopped);
}

#[test]
fn attach_streams_batches_and_emits_exit() {
    let f = fixture_with(b"hello world");
    let s = f.core.session_create(req(&f, None, None)).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let tx = Mutex::new(tx);
    let id = f
        .core
        .pty_attach(
            &s.id,
            PtySize::default(),
            Box::new(move |bytes| lock(&tx).send(bytes).is_ok()),
        )
        .unwrap();
    let got = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(got, b"hello world");
    for _ in 0..200 {
        if !lock(&f.events.exits).is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(lock(&f.events.exits).as_slice(), std::slice::from_ref(&id));
    // The attachment was cleaned up.
    assert_eq!(
        f.core.pty_write(&id, b"x").unwrap_err().code,
        ErrorCode::SessionNotFound
    );
}

/// `pty-exit` means "the stream ended by itself"; an explicit detach (tab
/// closed, window closed) must not fire it.
#[test]
fn detach_does_not_emit_exit() {
    let f = fixture_opts(b"prompt> ", true);
    let s = f.core.session_create(req(&f, None, None)).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let tx = Mutex::new(tx);
    let id = f
        .core
        .pty_attach(
            &s.id,
            PtySize::default(),
            Box::new(move |bytes| lock(&tx).send(bytes).is_ok()),
        )
        .unwrap();
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        b"prompt> "
    );
    f.core.pty_detach(&id).unwrap();
    let id2 = f
        .core
        .pty_attach(&s.id, PtySize::default(), Box::new(|_| true))
        .unwrap();
    f.core.detach_all();
    std::thread::sleep(Duration::from_millis(200));
    assert!(lock(&f.events.exits).is_empty(), "detach emitted pty-exit");
    assert_ne!(id, id2);
}

#[test]
fn batching_merges_chunks() {
    let (tx, rx) = std::sync::mpsc::channel();
    for _ in 0..10 {
        tx.send(vec![b'a'; 10]).unwrap();
    }
    drop(tx);
    let got = Arc::new(Mutex::new(Vec::new()));
    let g = Arc::clone(&got);
    let sink: DataSink = Box::new(move |b| {
        lock(&g).push(b.len());
        true
    });
    pump_batches(&rx, &sink);
    assert_eq!(lock(&got).as_slice(), [100]);
    // Size cap splits batches.
    let (tx, rx) = std::sync::mpsc::channel();
    tx.send(vec![0u8; BATCH_BYTES]).unwrap();
    tx.send(vec![0u8; 5]).unwrap();
    drop(tx);
    let got = Arc::new(Mutex::new(Vec::new()));
    let g = Arc::clone(&got);
    let sink: DataSink = Box::new(move |b| {
        lock(&g).push(b.len());
        true
    });
    pump_batches(&rx, &sink);
    assert_eq!(lock(&got).as_slice(), [BATCH_BYTES, 5]);
}

#[test]
fn home_expansion() {
    assert_eq!(expand_home("~"), home_dir());
    assert_eq!(expand_home("~/x"), home_dir().join("x"));
    assert_eq!(expand_home("/abs"), PathBuf::from("/abs"));
}

#[test]
fn a_chat_bot_opens_in_one_terminal() {
    let f = fixture_opts(b"", true);
    f.runner.add_on_path("codex");
    f.core.profile_add("cx", AgentKind::Codex, "#fff").unwrap();
    let chats = f.core.chats();
    let brain = chat::BotModel::new(Some("gpt-6-luna"), Some("high")).unwrap();
    let bot = chats
        .bot_save(
            None,
            "Cx",
            "",
            "cx",
            chat::BotRights::default(),
            &[],
            &brain,
        )
        .unwrap();
    let chat = chats
        .chat_create(chat::CreateChatRequest {
            kind: chat::ChatKind::Group,
            name: Some("Team".into()),
            cwd: None,
            bot_ids: vec![bot.id.clone()],
        })
        .unwrap();
    let id = &chat.summary.id;
    let s = f.core.chat_terminal(id, &bot.id).unwrap();
    assert_eq!(s.name, "Cx - Team");
    assert_eq!(s.profile.as_deref(), Some("cx"));
    let spawn = &f.backend.spawns()[0];
    let args = spawn.args.join(" ");
    assert!(
        args.contains("-m gpt-6-luna -c model_reasoning_effort=high"),
        "{args}"
    );
    assert_eq!(spawn.cwd, f.core.paths().chat_room_dir(id));
    // Again: the same terminal, not one more agent.
    let again = f.core.chat_terminal(id, &bot.id).unwrap();
    assert_eq!(again.id, s.id);
    assert_eq!(f.backend.spawns().len(), 1);
}
