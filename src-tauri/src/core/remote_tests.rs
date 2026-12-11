//! Remote sessions end to end: `Core` on one side, a real `sh` as the
//! machine's login shell on the other, with a fake ssh between them and a
//! fake tmux on the machine. Skipped where there is no `sh` (Windows without
//! Git).

use std::time::{Duration, Instant};

use super::remote::{LinkState, RemoteSessionRequest};
use super::runner::{CommandOutput, MockRunner};
use super::tests::{FakeBackend, NoBots};
use super::testutil::TempDir;
use super::*;
use pty::{PtyHandle, PtySpawn};

/// Set up by the fake login before it runs the remote command.
const LOGIN: &str = r#"D=$(cd "$(dirname "$0")" && pwd)
HOME="$D/home"; SHELL="$D/bin/shell"; PATH="$D/bin:$PATH"; export D HOME SHELL PATH
cd "$HOME"
echo "Welcome to the machine!"
"#;

/// The user's shell: `shell -lic COMMAND`.
const SHELL: &str = "#!/bin/sh\necho 'printed by .profile'\nexec sh -c \"$2\"\n";

const TMUX: &str = r##"#!/bin/sh
S="$D/sessions"
[ "$1" = -u ] && shift
cmd=$1; [ $# -gt 0 ] && shift
name() { while [ $# -gt 0 ]; do case $1 in -t) n=${2#=}; echo "${n%:}"; return;; esac; shift; done; }
case $cmd in
  -V) echo "tmux 3.4";;
  new-session)
    n=$3
    [ -e "$S/$n" ] && { echo "duplicate session: $n" >&2; exit 1; }
    : > "$S/$n"
    pwd > "$D/last.cwd"
    for a in "$@"; do printf '%s\n' "$a"; done > "$D/last.args";;
  list-sessions)
    [ "$(ls "$S")" ] || { echo "no server running on /tmp/tmux-0/default"; exit 1; }
    ls "$S";;
  set-environment) echo "$3=$4" > "$S/$(name "$@")";;
  show-environment) cat "$S/$(name "$@")";;
  set-option) ;;
  kill-session) rm "$S/$(name "$@")";;
  attach-session)
    n=$(name "$@")
    [ -e "$S/$n" ] || { echo "can't find session: $n"; exit 1; }
    echo "screen of $n"
    while [ -e "$S/$n" ] && [ ! -e "$D/drop" ]; do sleep 0.1; done
    [ -e "$D/drop" ] && { echo "client_loop: send disconnect: Connection reset"; exit 255; }
    echo "[exited]";;
  *) echo "unknown command: $cmd" >&2; exit 1;;
esac
"##;

/// The machine, and the ssh that leads to it.
struct FakeSsh {
    dir: PathBuf,
    sh: PathBuf,
    /// What ssh says instead of connecting. `"timeout"` = nothing at all.
    down: Mutex<Option<String>>,
    /// argv of every background command.
    calls: Mutex<Vec<Vec<String>>>,
    spawns: Mutex<Vec<PtySpawn>>,
}

impl FakeSsh {
    /// The remote command of an ssh argv as a script for `sh`.
    fn login(&self, args: &[String]) -> String {
        let at = args.iter().position(|a| a == "--").expect("no --");
        assert_eq!(args.len(), at + 3, "{args:?}");
        let script = self.dir.join(format!("login-{}.sh", uuid::Uuid::new_v4()));
        std::fs::write(&script, format!("{LOGIN}{}\n", args[at + 2])).unwrap();
        script.to_string_lossy().replace('\\', "/")
    }

    fn set_down(&self, why: Option<&str>) {
        *lock(&self.down) = why.map(str::to_string);
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    fn tmux_sessions(&self) -> Vec<String> {
        std::fs::read_dir(self.path("sessions"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    }
}

/// The runner and PTY backend `Core` gets.
struct Local(Arc<FakeSsh>);

impl CommandRunner for Local {
    fn run(&self, p: &str, a: &[&str], cwd: Option<&Path>) -> AppResult<CommandOutput> {
        MockRunner::new().run(p, a, cwd)
    }

    fn which(&self, program: &str) -> Option<PathBuf> {
        (program == "ssh").then(|| PathBuf::from("ssh"))
    }

    fn run_limited(
        &self,
        program: &str,
        args: &[&str],
        env_remove: &[&str],
        _limit: Duration,
    ) -> AppResult<Option<CommandOutput>> {
        assert_eq!(program, "ssh");
        assert!(env_remove.contains(&"CLAUDE_CONFIG_DIR"));
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        lock(&self.0.calls).push(args.clone());
        match lock(&self.0.down).as_deref() {
            Some("timeout") => return Ok(None),
            Some(why) => {
                return Ok(Some(CommandOutput {
                    status: 255,
                    stdout: String::new(),
                    stderr: why.to_string(),
                }));
            }
            None => {}
        }
        let script = self.0.login(&args);
        SystemRunner.run_limited(
            &self.0.sh.to_string_lossy(),
            &[&script],
            &[],
            Duration::from_secs(60),
        )
    }
}

impl PtyBackend for Local {
    fn spawn(&self, spec: &PtySpawn) -> AppResult<Box<dyn PtyHandle>> {
        assert_eq!(spec.program, "ssh");
        lock(&self.0.spawns).push(spec.clone());
        let args = match lock(&self.0.down).as_deref() {
            Some(why) => vec!["-c".into(), format!("echo '{why}'; exit 255")],
            None => vec![self.0.login(&spec.args)],
        };
        PortablePtyBackend.spawn(&PtySpawn {
            program: self.0.sh.to_string_lossy().into_owned(),
            args,
            ..spec.clone()
        })
    }
}

#[derive(Default)]
struct Events {
    statuses: Mutex<Vec<SessionStatus>>,
    exits: Mutex<u32>,
    machines: Mutex<u32>,
}

impl EventSink for Events {
    fn session_status(&self, event: &SessionStatusEvent) {
        lock(&self.statuses).push(event.status);
    }
    fn sessions_changed(&self) {}
    fn pty_exit(&self, _event: &PtyExitEvent) {
        *lock(&self.exits) += 1;
    }
    fn machines_changed(&self) {
        *lock(&self.machines) += 1;
    }
}

struct Fixture {
    tmp: TempDir,
    ssh: Arc<FakeSsh>,
    events: Arc<Events>,
    core: Core,
    machine: String,
}

fn start_core(tmp: &TempDir, ssh: &Arc<FakeSsh>) -> (Core, Arc<Events>) {
    let local = Arc::new(Local(Arc::clone(ssh)));
    let events = Arc::new(Events::default());
    let core = Core::new(
        CoreConfig {
            home: tmp.path().join("user"),
            paths: AppPaths::at(tmp.path().join("home")),
            runner: Arc::clone(&local) as Arc<dyn CommandRunner>,
            pty: local,
            native: Arc::new(FakeBackend::default()),
            tmux: None,
            tmux_ctl: None,
            exe: None,
            bots: Arc::new(NoBots),
        },
        Arc::clone(&events) as Arc<dyn EventSink>,
    )
    .unwrap();
    (core, events)
}

fn fixture() -> Option<Fixture> {
    let Some(sh) = SystemRunner.which("sh") else {
        eprintln!("skipped: no sh");
        return None;
    };
    let tmp = TempDir::new();
    let dir = tmp.path().join("machine");
    for d in ["home/proj", "bin", "sessions"] {
        std::fs::create_dir_all(dir.join(d)).unwrap();
    }
    for (name, text) in [
        ("shell", SHELL),
        ("tmux", TMUX),
        ("claude", "#!/bin/sh\nexit 0\n"),
    ] {
        let file = dir.join("bin").join(name);
        std::fs::write(&file, text).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let ssh = Arc::new(FakeSsh {
        dir,
        sh,
        down: Mutex::default(),
        calls: Mutex::default(),
        spawns: Mutex::default(),
    });
    let (core, events) = start_core(&tmp, &ssh);
    let machine = core
        .machine_save(None, "Build box", "me@box", Some(2222))
        .unwrap()
        .id;
    Some(Fixture {
        tmp,
        ssh,
        events,
        core,
        machine,
    })
}

impl Fixture {
    fn req(&self, cwd: &str, command: Option<&str>) -> RemoteSessionRequest {
        RemoteSessionRequest {
            machine: self.machine.clone(),
            name: None,
            cwd: cwd.into(),
            command: command.map(str::to_string),
        }
    }

    fn create(&self) -> Session {
        self.core
            .remote_session_create(self.req("~/proj", None))
            .unwrap()
    }

    fn status(&self, s: &Session) -> SessionStatus {
        let all = self.core.sessions_list().unwrap();
        all.iter().find(|x| x.id == s.id).unwrap().status
    }

    fn link(&self) -> LinkState {
        self.core.machines_list()[0].link
    }

    /// Open a terminal on `s`; returns its id and what it shows.
    fn attach(&self, s: &Session) -> (String, Arc<Mutex<String>>) {
        let seen = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&seen);
        let id = self
            .core
            .pty_attach(
                &s.id,
                PtySize::default(),
                Box::new(move |data| {
                    lock(&sink).push_str(&String::from_utf8_lossy(&data));
                    true
                }),
            )
            .unwrap();
        (id, seen)
    }
}

fn eventually(what: &str, check: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(30);
    while !check() {
        assert!(Instant::now() < end, "{what} did not happen");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn is_live(s: SessionStatus) -> bool {
    !matches!(s, SessionStatus::Stopped | SessionStatus::Disconnected)
}

#[test]
fn test_button() {
    let Some(f) = fixture() else { return };
    let r = f.core.machine_test("me@box", None).unwrap();
    assert!(r.reachable, "{r:?}");
    assert_eq!(r.tmux.as_deref(), Some("3.4"));
    assert!(r.agents["claude"]);

    f.ssh
        .set_down(Some("me@box: Permission denied (publickey)."));
    let r = f.core.machine_test("me@box", None).unwrap();
    assert!(!r.reachable && r.sign_in);
    f.ssh.set_down(Some("timeout"));
    let r = f.core.machine_test("me@box", None).unwrap();
    assert!(!r.reachable && !r.sign_in && r.message.unwrap().contains("in time"));

    let calls = lock(&f.ssh.calls).len();
    let err = f
        .core
        .machine_test("-oProxyCommand=calc", None)
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidName);
    assert_eq!(lock(&f.ssh.calls).len(), calls, "ssh did not run");
}

#[test]
fn machines_are_saved_and_checked() {
    let Some(f) = fixture() else { return };
    for (name, dest, port) in [
        ("", "box", None),
        ("a\nb", "box", None),
        ("build BOX", "box", None),
        ("other", "-oProxyCommand=calc", None),
        ("other", "box", Some(0)),
    ] {
        let err = f.core.machine_save(None, name, dest, port).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidName, "{name:?} {dest}");
    }
    let m = f
        .core
        .machine_save(Some(&f.machine), "Build box", "box2", None)
        .unwrap();
    assert_eq!(m.id, f.machine);
    let (again, _) = start_core(&f.tmp, &f.ssh);
    let v = serde_json::to_value(again.machines_list()).unwrap();
    assert_eq!(
        v,
        serde_json::json!([{
            "id": f.machine, "name": "Build box", "destination": "box2",
            "port": null, "link": "unknown", "message": null,
        }])
    );
    assert_eq!(
        f.core
            .machine_save(Some("x"), "n", "box", None)
            .unwrap_err()
            .code,
        ErrorCode::MachineNotFound
    );

    let s = f.create();
    let err = f.core.machine_delete(&f.machine).unwrap_err();
    assert_eq!(err.code, ErrorCode::MachineInUse);
    f.core.session_remove(&s.id).unwrap();
    f.core.machine_delete(&f.machine).unwrap();
    assert!(f.core.machines_list().is_empty());
}

#[test]
fn starts_in_remote_tmux() {
    let Some(f) = fixture() else { return };
    let s = f
        .core
        .remote_session_create(f.req("~/proj", Some("claude --model x")))
        .unwrap();
    assert_eq!(s.name, "Build box 1");
    assert_eq!(s.machine.as_deref(), Some(f.machine.as_str()));
    assert_eq!(s.profile, None);
    assert!(s.backend_name.starts_with("agentdeck-build-box-1-"));
    assert_eq!(f.ssh.tmux_sessions(), std::slice::from_ref(&s.backend_name));
    let cwd = std::fs::read_to_string(f.ssh.path("last.cwd")).unwrap();
    assert!(cwd.trim().ends_with("/home/proj"), "{cwd}");
    let args = std::fs::read_to_string(f.ssh.path("last.args")).unwrap();
    assert!(args.ends_with("\n-lic\nclaude --model x \n"), "{args}");
    assert_eq!(f.status(&s), SessionStatus::Idle);
    assert_eq!(f.link(), LinkState::Connected);
    let argv = lock(&f.ssh.calls)[0].clone();
    assert!(argv.windows(2).any(|w| w == ["-p", "2222"]));
    assert!(argv.contains(&"BatchMode=yes".to_string()));

    f.core.session_rename(&s.id, "other name").unwrap();
    f.core.session_stop(&s.id).unwrap();
    assert!(f.ssh.tmux_sessions().is_empty());
    assert_eq!(f.status(&s), SessionStatus::Stopped);
    let s = f.core.session_restart(&s.id).unwrap();
    assert_eq!(f.ssh.tmux_sessions(), std::slice::from_ref(&s.backend_name));
    assert!(is_live(f.status(&s)));
    f.core.session_remove(&s.id).unwrap();
    assert!(f.ssh.tmux_sessions().is_empty());
}

/// Hostile text goes through the real shell and comes out as typed.
#[test]
fn hostile_folder_and_command_are_only_text() {
    let Some(f) = fixture() else { return };
    let mut evil = String::from("a'b $(touch pwned) `touch pwned`; touch pwned #{x} #(y) %n !");
    if cfg!(unix) {
        evil.push_str("\"; touch pwned; \\");
    }
    std::fs::create_dir(f.ssh.path("home").join(&evil)).unwrap();
    for command in [
        "'; touch pwned; '",
        "\"; touch pwned; \"",
        "$(touch pwned)",
        "`touch pwned`",
        "\\'; touch pwned; \\",
        "%s\\n\\0101 #(touch pwned) !! ~ * ;",
    ] {
        let s = f
            .core
            .remote_session_create(f.req(&format!("~/{evil}"), Some(command)))
            .unwrap();
        let cwd = std::fs::read_to_string(f.ssh.path("last.cwd")).unwrap();
        assert!(cwd.trim_end().ends_with(&evil), "{cwd}");
        let args = std::fs::read_to_string(f.ssh.path("last.args")).unwrap();
        assert!(args.ends_with(&format!("\n-lic\n{command} \n")), "{args}");
        f.core.session_remove(&s.id).unwrap();
    }
    for dir in ["", "home", "home/proj"] {
        assert!(!f.ssh.path(dir).join("pwned").exists());
    }
    assert!(!f.ssh.path("home").join(&evil).join("pwned").exists());
}

#[test]
fn start_errors_are_plain_and_leave_nothing() {
    let Some(f) = fixture() else { return };
    let fail = |cwd: &str, command: Option<&str>| {
        f.core
            .remote_session_create(f.req(cwd, command))
            .unwrap_err()
    };
    let e = fail("~/nope", None);
    assert_eq!(e.message, "The folder ~/nope does not exist on Build box.");
    assert_eq!(fail("nope", None).code, ErrorCode::Io);
    let e = fail("~", Some("no-such-agent-x"));
    assert_eq!(e.code, ErrorCode::AgentNotOnPath);
    std::fs::remove_file(f.ssh.path("bin/tmux")).unwrap();
    if SystemRunner.which("tmux").is_none() {
        assert_eq!(fail("~", None).code, ErrorCode::TmuxNotInstalled);
    }
    for down in ["timeout", "ssh: connect to host box: Connection refused"] {
        f.ssh.set_down(Some(down));
        assert_eq!(fail("~", None).code, ErrorCode::MachineUnreachable);
    }
    assert!(f.core.sessions_list().unwrap().is_empty());
}

/// Goal: a dropped link is not the end of the session, and it comes back.
#[test]
fn drop_and_reconnect() {
    let Some(f) = fixture() else { return };
    let s = f.create();
    let (_, seen) = f.attach(&s);
    eventually("output", || lock(&seen).contains("screen of"));
    assert!(is_live(f.status(&s)));
    {
        let spawn = &lock(&f.ssh.spawns)[0];
        assert!(spawn.env_remove.contains(&"CLAUDE_CONFIG_DIR".to_string()));
        assert!(!spawn.args.iter().any(|a| a.contains("BatchMode")));
    }

    // The link drops and the machine cannot be reached.
    f.ssh
        .set_down(Some("ssh: connect to host box: Connection timed out"));
    std::fs::write(f.ssh.path("drop"), "").unwrap();
    eventually("exit", || *lock(&f.events.exits) == 1);
    eventually("retrying", || f.link() == LinkState::Retrying);
    assert_eq!(f.status(&s), SessionStatus::Disconnected);
    assert_eq!(
        f.core.session_stop(&s.id).unwrap_err().code,
        ErrorCode::MachineUnreachable
    );
    let later = || {
        let calls = lock(&f.ssh.calls).len();
        f.core.remote_tick(host::now_ms() + 25_000);
        eventually("check", || {
            lock(&f.ssh.calls).len() > calls && f.link() != LinkState::Checking
        });
    };
    later();
    assert_eq!(f.status(&s), SessionStatus::Disconnected);

    // It can be reached again.
    f.ssh.set_down(None);
    std::fs::remove_file(f.ssh.path("drop")).unwrap();
    f.core.machine_reconnect(&f.machine).unwrap();
    eventually("connected", || f.link() == LinkState::Connected);
    assert_eq!(f.status(&s), SessionStatus::Idle);
    assert!(!lock(&f.events.statuses).contains(&SessionStatus::Stopped));
    let (_, seen) = f.attach(&s);
    eventually("output", || lock(&seen).contains("screen of"));

    // Now the session itself ends.
    std::fs::remove_file(f.ssh.path("sessions").join(&s.backend_name)).unwrap();
    eventually("stopped", || f.status(&s) == SessionStatus::Stopped);
}

#[test]
fn closing_a_tab_keeps_the_session() {
    let Some(f) = fixture() else { return };
    let s = f.create();
    let (id, seen) = f.attach(&s);
    eventually("output", || lock(&seen).contains("screen of"));
    f.core.pty_detach(&id).unwrap();
    assert_eq!(f.ssh.tmux_sessions(), std::slice::from_ref(&s.backend_name));
    assert_eq!(f.status(&s), SessionStatus::Idle);
    assert_eq!(*lock(&f.events.exits), 0);
}

/// Goal: after a restart the sessions are listed, and found again.
#[test]
fn app_restart() {
    let Some(f) = fixture() else { return };
    let s = f.create();
    let gone = f.create();
    std::fs::remove_file(f.ssh.path("sessions").join(&gone.backend_name)).unwrap();
    f.ssh.set_down(Some("ssh: Could not resolve hostname box"));
    let (core, events) = start_core(&f.tmp, &f.ssh);
    let f = Fixture { core, events, ..f };
    assert_eq!(f.status(&s), SessionStatus::Disconnected);
    f.core.remote_tick(host::now_ms());
    eventually("retrying", || f.link() == LinkState::Retrying);
    assert!(f.core.machines_list()[0].message.is_some());
    // Unreachable: both may still be running.
    assert_eq!(f.status(&s), SessionStatus::Disconnected);
    assert_eq!(f.status(&gone), SessionStatus::Disconnected);

    f.ssh.set_down(None);
    f.core.machine_reconnect(&f.machine).unwrap();
    eventually("connected", || f.link() == LinkState::Connected);
    assert_eq!(f.status(&s), SessionStatus::Idle);
    assert_eq!(f.status(&gone), SessionStatus::Stopped);
    // Saved a moment after the link is up.
    eventually("saved", || {
        let file = AppPaths::at(f.tmp.path().join("home")).sessions_file();
        std::fs::read_to_string(file).is_ok_and(|t| t.contains("\"stopped\""))
    });
    // Stays so after another restart, reachable or not.
    let (core, _) = start_core(&f.tmp, &f.ssh);
    let all = core.sessions_list().unwrap();
    let status = |id: &str| all.iter().find(|s| s.id == id).unwrap().status;
    assert_eq!(status(&gone.id), SessionStatus::Stopped);
    assert_eq!(status(&s.id), SessionStatus::Disconnected);
}

#[test]
fn gives_up_after_a_while_and_at_once_when_sign_in_is_needed() {
    let Some(f) = fixture() else { return };
    let s = f.create();
    f.ssh.set_down(Some("timeout"));
    let mut tries = 0;
    f.core.machine_reconnect(&f.machine).unwrap();
    let mut now = host::now_ms();
    loop {
        eventually("check", || f.link() != LinkState::Checking);
        tries += 1;
        if f.link() == LinkState::Offline {
            break;
        }
        assert!(tries < 100);
        for _ in 0..3 {
            now += 25_000;
            f.core.remote_tick(now);
        }
    }
    assert!((10..=21).contains(&tries), "{tries}");
    assert_eq!(f.status(&s), SessionStatus::Disconnected);

    // Waking up starts over.
    f.ssh.set_down(Some("Host key verification failed."));
    f.core.remote_tick(now + 100_000);
    f.core.remote_tick(now + 103_000);
    eventually("offline", || f.link() == LinkState::Offline);
    let calls = lock(&f.ssh.calls).len();
    for i in 0..10 {
        f.core.remote_tick(now + 103_000 + i * 20_000);
    }
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(lock(&f.ssh.calls).len(), calls, "no retry");
    assert_eq!(f.status(&s), SessionStatus::Disconnected);
}

/// A session HuddlePane did not start is never stopped or listed.
#[test]
fn leaves_other_tmux_sessions_alone() {
    let Some(f) = fixture() else { return };
    let s = f.create();
    let sessions = f.ssh.path("sessions");
    std::fs::write(sessions.join("work"), "").unwrap();
    std::fs::write(sessions.join("agentdeck-not-mine"), "").unwrap();
    // Somebody else's session under our name.
    std::fs::write(sessions.join(&s.backend_name), "AGENTDECK_SESSION=other\n").unwrap();
    assert!(f.core.session_stop(&s.id).is_err());
    assert_eq!(f.ssh.tmux_sessions().len(), 3);
    f.core.machine_reconnect(&f.machine).unwrap();
    eventually("connected", || f.link() == LinkState::Connected);
    assert_eq!(f.core.sessions_list().unwrap().len(), 1);
}

#[test]
fn a_wrong_address_does_not_lose_sessions() {
    let Some(f) = fixture() else { return };
    let s = f.create();
    // Another machine answers: the session is not there.
    let other = f.ssh.path("elsewhere");
    std::fs::rename(f.ssh.path("sessions"), &other).unwrap();
    std::fs::create_dir(f.ssh.path("sessions")).unwrap();
    let save = |dest: &str| {
        f.core
            .machine_save(Some(&f.machine), "Build box", dest, None)
            .unwrap();
        f.core.remote_tick(host::now_ms());
        eventually("connected", || f.link() == LinkState::Connected);
        f.core.tick(0);
    };
    save("wrong");
    assert_eq!(f.status(&s), SessionStatus::Stopped);
    std::fs::remove_dir(f.ssh.path("sessions")).unwrap();
    std::fs::rename(&other, f.ssh.path("sessions")).unwrap();
    save("me@box");
    assert_eq!(f.status(&s), SessionStatus::Idle);
}

#[test]
fn removing_while_disconnected_only_forgets() {
    let Some(f) = fixture() else { return };
    let s = f.create();
    f.ssh.set_down(Some("timeout"));
    let (core, _) = start_core(&f.tmp, &f.ssh);
    core.sessions_list().unwrap();
    let calls = lock(&f.ssh.calls).len();
    core.session_remove(&s.id).unwrap();
    assert!(core.sessions_list().unwrap().is_empty());
    assert_eq!(lock(&f.ssh.calls).len(), calls);
    assert_eq!(f.ssh.tmux_sessions().len(), 1);
}
