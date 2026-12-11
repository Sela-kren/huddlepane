//! The `ssh` command lines HuddlePane runs, and what comes back from them.
//!
//! HuddlePane drives the system's OpenSSH client; there is no SSH library
//! and no stored password or key. Everything here is pure (no I/O), so the
//! exact argv and the quoting are unit-tested.
//!
//! # Quoting
//!
//! `ssh` hands the remote command to the remote user's login shell as one
//! string, and that shell may be bash, zsh, fish or something else. So:
//!
//! - the remote command is always `sh -c '<script>'`, where the script is
//!   fixed text without `'` or newlines ([`sh`]), which every shell reads
//!   the same way;
//! - every value that came from the user (folder, command) is written as
//!   `"$(printf %b "...")"` with each byte outside `[A-Za-z0-9_./-]` as an
//!   octal escape ([`value`]), so no shell parses what the user typed on the
//!   way.
//!
//! # Security
//!
//! Destinations are limited to a strict character set, can never start with
//! `-` ([`parse_destination`]) and come after `--`. Host key checking is
//! left as the user's ssh sets it up. Agent, X11 and port forwarding are
//! off.

use std::collections::BTreeMap;

use super::error::{AppError, AppResult, ErrorCode};
use super::session;

/// Longest folder or command, in characters.
const MAX_TEXT: usize = 2000;

/// Agents the Test button looks for.
const AGENTS: [&str; 4] = ["claude", "codex", "gemini", "aider"];

/// Local variables that say which account or HuddlePane session something
/// belongs to. Taken out of ssh's environment, so that not even a broad
/// `SendEnv` in the user's ssh config sends them to the machine.
pub const LOCAL_ENV: &[&str] = &[
    "AGENTDECK_SESSION",
    "AGENTDECK_NAME",
    "AGENTDECK_PROFILE",
    "AGENTDECK_HOME",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
];

// ---- input -----------------------------------------------------------------

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::InvalidName, message)
}

/// Validate an ssh destination: `[user@]host`, where host is a name, an
/// address or an alias of the user's ssh config.
///
/// The character set is strict on purpose: no leading `-` (ssh would read an
/// option), no whitespace, no control or shell characters (a `ProxyCommand`
/// with `%h` or `%r` in the ssh config would pass them to a shell).
pub fn parse_destination(text: &str) -> AppResult<String> {
    let dest = text.trim();
    if dest.is_empty() {
        return Err(invalid("Enter an SSH address, for example user@host."));
    }
    let (user, host) = match dest.rsplit_once('@') {
        Some((user, host)) => (Some(user), host),
        None => (None, dest),
    };
    let word = |s: &str, extra: &[u8]| {
        s.bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_')
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b) || extra.contains(&b))
    };
    let host_ok = match host.bytes().filter(|b| *b == b':').count() {
        0 => word(host, b""),
        1 => {
            return Err(invalid(
                "Leave the port out of the address and put it in the Port box.",
            ));
        }
        // An IPv6 address.
        _ => host.bytes().all(|b| b.is_ascii_hexdigit() || b == b':'),
    };
    if dest.len() > 255 || !host_ok || !user.is_none_or(|u| word(u, b"+")) {
        return Err(invalid(format!(
            "\"{}\" is not a valid SSH address. Use user@host or a name from your SSH config: letters, digits, dots, dashes and underscores.",
            printable(dest, 80)
        )));
    }
    Ok(dest.to_string())
}

/// Validate a folder on a machine: an absolute path, `~` or `~/...`. Empty
/// means the home folder.
pub fn parse_folder(text: &str) -> AppResult<String> {
    let folder = text.trim();
    if folder.is_empty() {
        return Ok("~".into());
    }
    if folder.chars().count() > MAX_TEXT || folder.chars().any(char::is_control) {
        return Err(invalid("That folder name cannot be used."));
    }
    if folder == "~" || folder.starts_with("~/") || folder.starts_with('/') {
        Ok(folder.to_string())
    } else {
        Err(AppError::io(format!(
            "\"{}\" is not a full folder path. Use a path such as /home/you/project or ~/project.",
            printable(folder, 80)
        )))
    }
}

/// Validate a command to run on a machine. `None` = a plain shell.
pub fn parse_command(text: Option<&str>) -> AppResult<Option<String>> {
    let Some(command) = text.map(str::trim).filter(|c| !c.is_empty()) else {
        return Ok(None);
    };
    if command.chars().count() > MAX_TEXT || command.chars().any(char::is_control) {
        return Err(invalid("That command cannot be used. Keep it on one line."));
    }
    Ok(Some(command.to_string()))
}

/// `text` without control characters, at most `max` characters.
fn printable(text: &str, max: usize) -> String {
    text.chars().filter(|c| !c.is_control()).take(max).collect()
}

// ---- argv ------------------------------------------------------------------

/// Options of every connection. Agent (`-a`) and X11 (`-x`) forwarding are
/// off, as are port forwards from the user's config. Connections are not
/// shared (`ControlPath=none`): a shared one that died in a sleep would hang
/// everything that uses it. Nothing here touches host key checking.
const COMMON: &[&str] = &[
    "-a",
    "-x",
    "-o",
    "ConnectTimeout=10",
    // Notice a dead link within half a minute.
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "RemoteCommand=none",
];

fn args(first: &[&str], dest: &str, port: Option<u16>, remote: String) -> Vec<String> {
    let mut args: Vec<String> = [first, COMMON]
        .concat()
        .into_iter()
        .map(str::to_string)
        .collect();
    if let Some(port) = port {
        args.push("-p".into());
        args.push(port.to_string());
    }
    args.push("--".into());
    args.push(dest.into());
    args.push(remote);
    args
}

/// argv (without `ssh`) of a background command. `BatchMode` makes ssh fail
/// instead of asking for a password or about a host key.
pub fn background_args(dest: &str, port: Option<u16>, remote: String) -> Vec<String> {
    args(&["-T", "-n", "-o", "BatchMode=yes"], dest, port, remote)
}

/// argv (without `ssh`) that a terminal tab runs. ssh may ask questions
/// here. `-e none`: typing `~.` must not end the connection.
pub fn terminal_args(dest: &str, port: Option<u16>, remote: String) -> Vec<String> {
    args(&["-tt", "-e", "none"], dest, port, remote)
}

// ---- remote scripts --------------------------------------------------------

/// Where tmux is often installed but a non-login shell does not look.
const PRELUDE: &str = "PATH=$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin; export PATH; ";

/// The remote user's own shell, with their PATH and aliases loaded.
const USER_SHELL: &str = r#""${SHELL:-/bin/sh}" -lic"#;

/// Wrap a fixed script for the remote login shell. See the module docs.
fn sh(script: &str) -> String {
    debug_assert!(
        !script.contains(['\'', '\n', '!']),
        "would need quoting: {script}"
    );
    format!("sh -c '{PRELUDE}{script}'")
}

/// A user-supplied value as one word of a script. See the module docs.
fn value(text: &str) -> String {
    let mut out = String::from(r#""$(printf %b ""#);
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"_./-".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("\\0{b:03o}"));
        }
    }
    out.push_str(r#"")""#);
    out
}

fn folder_word(folder: &str) -> String {
    match folder.strip_prefix('~') {
        Some(rest) => {
            let rest = rest.trim_start_matches('/');
            if rest.is_empty() {
                r#""$HOME""#.into()
            } else {
                format!(r#""$HOME"/{}"#, value(rest))
            }
        }
        None => value(folder),
    }
}

/// The program a command starts, when it is plain enough to look for.
pub fn program_of(command: &str) -> Option<&str> {
    let word = command.split_whitespace().next()?;
    let plain = word
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"_./+-".contains(&b));
    (plain && !word.starts_with('-')).then_some(word)
}

/// The app makes these names itself, but they go into scripts unquoted, so
/// check them all the same (they also come back from `sessions.json`).
fn check_names(name: &str, id: &str) -> AppResult<()> {
    if name.starts_with(session::BACKEND_NAME_PREFIX)
        && session::is_valid_session_id(name)
        && session::is_valid_session_id(id)
    {
        Ok(())
    } else {
        Err(AppError::internal(
            "This session has a name that is not safe to use.",
        ))
    }
}

/// Start a detached tmux session. Prints one `agentdeck:` line.
///
/// The folder goes through `cd`, not `new-session -c`: tmux would expand
/// `#(...)` in it, which runs a command. The user's command is one argv word
/// of their own shell; the space after it keeps a trailing `;` from being
/// read as tmux's command separator.
pub fn create_script(
    name: &str,
    id: &str,
    folder: &str,
    command: Option<&str>,
    cols: u16,
    rows: u16,
) -> AppResult<String> {
    check_names(name, id)?;
    let mut s =
        String::from("command -v tmux >/dev/null 2>&1 || { echo agentdeck:no-tmux; exit 0; }; ");
    s += &format!(
        "cd -- {} >/dev/null 2>&1 || {{ echo agentdeck:no-folder; exit 0; }}; ",
        folder_word(folder)
    );
    let mut run = String::new();
    if let Some(command) = command {
        if let Some(program) = program_of(command) {
            s += &format!(
                r#"{USER_SHELL} "command -v {program} >/dev/null 2>&1" </dev/null >/dev/null 2>&1 || {{ echo agentdeck:no-command; exit 0; }}; "#
            );
        }
        run = format!(" {USER_SHELL} {}", value(&format!("{command} ")));
    }
    s += &format!("tmux new-session -d -s {name} -x {cols} -y {rows}{run} || exit 1; ");
    // Marks the session as ours, see `kill_script`.
    s += &format!("tmux set-environment -t ={name} AGENTDECK_SESSION {id}; ");
    // The tab takes the place of the status bar. And when the session ends,
    // the terminal must end too instead of showing another session.
    for opt in ["status off", "detach-on-destroy on"] {
        s += &format!("tmux set-option -t ={name}: {opt} >/dev/null 2>&1; ");
    }
    s += "echo agentdeck:created";
    Ok(sh(&s))
}

/// Attach to a tmux session, in a terminal. `-u`: the terminal is UTF-8
/// whatever the machine's locale says.
pub fn attach_script(name: &str) -> AppResult<String> {
    check_names(name, name)?;
    Ok(sh(&format!("exec tmux -u attach-session -t ={name}")))
}

const LIST: &str = r##"o=$(tmux list-sessions -F "#{session_name}" 2>&1); r=$?; echo agentdeck:list:$r; echo "$o"; echo agentdeck:end"##;

/// List the tmux sessions, see [`parse_list`].
pub fn list_script() -> String {
    sh(LIST)
}

/// Stop a tmux session, but only if it carries the id HuddlePane gave it.
/// Then list what is left.
pub fn kill_script(name: &str, id: &str) -> AppResult<String> {
    check_names(name, id)?;
    Ok(sh(&format!(
        r#"if [ "$(tmux show-environment -t ={name} AGENTDECK_SESSION 2>/dev/null)" = AGENTDECK_SESSION={id} ]; then tmux kill-session -t ={name} && echo agentdeck:killed; fi; {LIST}"#
    )))
}

/// Check what the Test button reports, see [`parse_check`].
pub fn check_script() -> String {
    let agents: Vec<String> = AGENTS
        .iter()
        .map(|a| format!("command -v {a} >/dev/null 2>&1 && echo agentdeck:agent:{a}"))
        .collect();
    sh(&format!(
        r#"echo agentdeck:ok; command -v tmux >/dev/null 2>&1 && echo agentdeck:tmux:$(tmux -V 2>&1); {USER_SHELL} "{}" </dev/null 2>/dev/null; echo agentdeck:end"#,
        agents.join("; ")
    ))
}

// ---- results ---------------------------------------------------------------

/// Whether a script printed `agentdeck:<what>`. Login scripts may print
/// anything around it.
pub fn has_mark(stdout: &str, what: &str) -> bool {
    let mark = format!("agentdeck:{what}");
    stdout.lines().any(|l| l.trim_end().ends_with(&mark))
}

/// The tmux sessions a script listed: `Some` only when the machine said so
/// for sure (an empty list included). `None` = we do not know, which must
/// never be taken for "the session ended".
pub fn parse_list(stdout: &str) -> Option<Vec<String>> {
    let mut lines = stdout.lines().map(str::trim_end);
    let code = lines.find_map(|l| Some(l.split_once("agentdeck:list:")?.1))?;
    let mut body = Vec::new();
    loop {
        match lines.next()? {
            "agentdeck:end" => break,
            l => body.push(l),
        }
    }
    if code == "0" {
        return Some(
            body.into_iter()
                .filter(|l| !l.is_empty())
                .map(str::to_string)
                .collect(),
        );
    }
    let text = body.join(" ").to_ascii_lowercase();
    let no_server = text.contains("no server running")
        || (text.contains("error connecting to") && text.contains("no such file"));
    no_server.then(Vec::new)
}

/// What [`check_script`] found: tmux's version and which agents are there.
pub fn parse_check(stdout: &str) -> Option<(Option<String>, BTreeMap<String, bool>)> {
    if !has_mark(stdout, "ok") || !has_mark(stdout, "end") {
        return None;
    }
    let tmux = stdout.lines().find_map(|l| {
        let v = l.split_once("agentdeck:tmux:")?.1.trim();
        Some(printable(v.strip_prefix("tmux ").unwrap_or(v), 40))
    });
    let agents = AGENTS
        .iter()
        .map(|a| (a.to_string(), has_mark(stdout, &format!("agent:{a}"))))
        .collect();
    Some((tmux, agents))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    /// Could not connect. Worth trying again.
    Unreachable,
    /// ssh would have asked something (a password, a new host key).
    SignIn,
    /// Trying again will not help.
    Broken,
}

/// Why a background ssh command did not work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub kind: FailureKind,
    /// A sentence for the user.
    pub message: String,
}

impl Failure {
    pub fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn timed_out(machine: &str) -> Self {
        Self::new(
            FailureKind::Unreachable,
            format!("{machine} did not answer in time. Check that it is on and reachable."),
        )
    }

    /// The remote script did not answer. `status` is ssh's exit code (255 =
    /// ssh itself failed), `machine` the name the user knows.
    pub fn from_output(machine: &str, status: i32, stderr: &str) -> Self {
        use FailureKind::*;
        let e = stderr.to_ascii_lowercase();
        let has = |words: &[&str]| words.iter().any(|w| e.contains(w));
        let (kind, message) = if status != 255 {
            (
                Broken,
                format!(
                    "{machine} answered, but HuddlePane could not run its commands there. It needs macOS or Linux."
                ),
            )
        } else if has(&["identification has changed"]) {
            (
                Broken,
                format!(
                    "The identity of {machine} has changed, so ssh refused to connect. Someone may be intercepting the connection. Find out why before you go on."
                ),
            )
        } else if has(&["host key verification failed"]) {
            (
                SignIn,
                format!(
                    "This computer has not connected to {machine} before. Open a terminal to it once and check the key it shows."
                ),
            )
        } else if has(&["permission denied", "too many authentication failures"]) {
            (
                SignIn,
                format!(
                    "{machine} did not let you in without a password. Set up an SSH key for it, then try again."
                ),
            )
        } else if has(&["could not resolve hostname"]) {
            (
                Unreachable,
                format!(
                    "Could not find {machine}. Check the address, and that your VPN or Tailscale is on."
                ),
            )
        } else if has(&["connection refused"]) {
            (
                Unreachable,
                format!("{machine} refused the connection. Check that SSH is on there."),
            )
        } else if has(&["timed out", "timeout", "no route to host", "unreachable"]) {
            (
                Unreachable,
                format!("Could not reach {machine}. Check that it is on and reachable."),
            )
        } else {
            let last = stderr
                .lines()
                .rev()
                .map(|l| printable(l.trim(), 200))
                .find(|l| !l.is_empty());
            (
                Unreachable,
                match last {
                    Some(l) => format!("Could not connect to {machine}: {l}"),
                    None => format!("Could not connect to {machine}."),
                },
            )
        };
        Self::new(kind, message)
    }
}

impl From<Failure> for AppError {
    fn from(f: Failure) -> Self {
        AppError::new(ErrorCode::MachineUnreachable, f.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const N: &str = "agentdeck-a-12345678";
    const ID: &str = "12345678-0000-4000-8000-000000000000";

    /// Things people (or a hostile config file) could put anywhere.
    const HOSTILE: &[&str] = &[
        "'; touch /tmp/pwned; '",
        "\"; touch /tmp/pwned; \"",
        "$(touch /tmp/pwned)",
        "`touch /tmp/pwned`",
        "#(touch /tmp/pwned)",
        "#{pane_id}",
        "a\\' ; touch /tmp/pwned #",
        "a\\",
        "&& touch /tmp/pwned",
        "| sh",
        "-oProxyCommand=touch /tmp/pwned",
        "%n%s\\n",
        "!!",
        "* ? [a]",
        "naïve 日本語",
    ];

    #[test]
    fn destinations() {
        for ok in [
            "buildbox",
            "me@buildbox",
            "me@box.tail1234.ts.net",
            "me@100.101.102.103",
            "fe80::1",
            "me@2001:db8::2",
            "first.last@my_host-2",
            "  me@host  ",
        ] {
            assert_eq!(parse_destination(ok).unwrap(), ok.trim());
        }
        for bad in [
            "",
            "   ",
            "-oProxyCommand=calc",
            "--",
            "me@-oProxyCommand=calc",
            "-l@host",
            "@host",
            "me@",
            "me@@host",
            "a b",
            "me@host cmd",
            "host\tx",
            "host\nProxyCommand x",
            "host\0",
            "host;id",
            "host|id",
            "$(id)",
            "`id`@host",
            "me@host/x",
            "ssh://host",
            "me\\x@host",
            "\"host\"",
            "'host'",
            "host%h",
            "~",
            "hôst",
            "me@host:22",
        ] {
            assert_eq!(
                parse_destination(bad).unwrap_err().code,
                ErrorCode::InvalidName,
                "{bad:?}"
            );
        }
        for bad in HOSTILE {
            assert!(parse_destination(bad).is_err(), "{bad}");
            assert!(parse_destination(&format!("me@{bad}")).is_err(), "{bad}");
            assert!(parse_destination(&format!("{bad}@host")).is_err(), "{bad}");
        }
        assert!(parse_destination(&"a".repeat(256)).is_err());
    }

    #[test]
    fn folders_and_commands() {
        assert_eq!(parse_folder("  ").unwrap(), "~");
        assert_eq!(parse_folder(" ~/a b ").unwrap(), "~/a b");
        assert_eq!(parse_folder("/srv/x").unwrap(), "/srv/x");
        for bad in ["src", "-P", "~root", "C:\\x", "./x", "/a\nb", "/a\x1b[0m"] {
            assert!(parse_folder(bad).is_err(), "{bad}");
        }
        assert_eq!(parse_command(Some("  ")).unwrap(), None);
        assert_eq!(
            parse_command(Some(" claude --x ")).unwrap().as_deref(),
            Some("claude --x")
        );
        assert!(parse_command(Some("a\nb")).is_err());
        assert_eq!(program_of("claude --x"), Some("claude"));
        assert_eq!(program_of("/opt/x/claude"), Some("/opt/x/claude"));
        for odd in ["-x", "\"a b\" c", "a;b", "~/x", "$x"] {
            assert_eq!(program_of(odd), None);
        }
    }

    #[test]
    fn background_argv() {
        assert_eq!(
            background_args("me@box", Some(2222), "sh -c 'true'".into()),
            [
                "-T",
                "-n",
                "-o",
                "BatchMode=yes",
                "-a",
                "-x",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=10",
                "-o",
                "ServerAliveCountMax=3",
                "-o",
                "ClearAllForwardings=yes",
                "-o",
                "ControlMaster=no",
                "-o",
                "ControlPath=none",
                "-o",
                "PermitLocalCommand=no",
                "-o",
                "RemoteCommand=none",
                "-p",
                "2222",
                "--",
                "me@box",
                "sh -c 'true'",
            ]
        );
    }

    #[test]
    fn terminal_argv() {
        let args = terminal_args("box", None, attach_script(N).unwrap());
        assert_eq!(args[..3], ["-tt", "-e", "none"]);
        assert!(!args.iter().any(|a| a.contains("BatchMode")));
        assert!(!args.contains(&"-p".to_string()));
        assert_eq!(
            args[args.len() - 3..],
            [
                "--",
                "box",
                "sh -c 'PATH=$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin; export PATH; exec tmux -u attach-session -t =agentdeck-a-12345678'",
            ]
        );
    }

    #[test]
    fn never_weakens_ssh() {
        for args in [
            background_args("box", None, list_script()),
            terminal_args("box", None, attach_script(N).unwrap()),
        ] {
            assert!(!args.contains(&"-A".to_string()));
            let all = args.join(" ").to_ascii_lowercase();
            for word in [
                "hostkey",
                "knownhosts",
                "password",
                "identity",
                "forwardagent",
            ] {
                assert!(!all.contains(word), "{word}");
            }
        }
    }

    /// The remote command is one `'...'` word after `sh -c`, whatever the
    /// user typed, and the typed text is not readable in it.
    #[test]
    fn hostile_text_never_reaches_a_shell() {
        for bad in HOSTILE {
            let folder = format!("/srv/{bad}");
            let script = create_script(N, ID, &folder, Some(bad), 80, 24).unwrap();
            let inner = script
                .strip_prefix("sh -c '")
                .and_then(|s| s.strip_suffix('\''))
                .unwrap();
            assert!(!inner.contains('\''), "{script}");
            assert!(script.is_ascii() && !script.contains(['\n', '`', '!']));
            assert!(!script.contains("touch /tmp"), "{script}");
            assert!(!script.contains("#("), "{script}");
            // Backslashes only as octal escapes: `\'` and `\\` mean
            // different things in fish.
            for (i, _) in inner.match_indices('\\') {
                let esc = &inner[i + 1..i + 5];
                assert!(
                    esc.starts_with('0') && esc.bytes().all(|b| (b'0'..b'8').contains(&b)),
                    "{script}"
                );
            }
        }
        assert_eq!(value("a b'"), r#""$(printf %b "a\0040b\0047")""#);
        assert_eq!(folder_word("~"), r#""$HOME""#);
        assert_eq!(folder_word("~/x y"), r#""$HOME"/"$(printf %b "x\0040y")""#);
    }

    #[test]
    fn hostile_session_names_are_refused() {
        for bad in HOSTILE {
            assert!(create_script(bad, ID, "~", None, 80, 24).is_err());
            assert!(create_script(N, bad, "~", None, 80, 24).is_err());
            assert!(kill_script(bad, ID).is_err());
            assert!(kill_script(N, bad).is_err());
            assert!(attach_script(bad).is_err());
            // Slugs made from them are fine.
            let name = session::backend_name_for(&session::slugify(bad));
            assert!(attach_script(&name).is_ok());
        }
        // Only sessions with the HuddlePane prefix.
        assert!(attach_script("work").is_err());
        assert!(kill_script("work", ID).is_err());
    }

    #[test]
    fn create_script_shape() {
        let s = create_script(N, ID, "~/p", Some("claude;"), 120, 32).unwrap();
        assert!(s.contains(r#"cd -- "$HOME"/"$(printf %b "p")" "#), "{s}");
        assert!(
            s.contains(&format!(
                r#"tmux new-session -d -s {N} -x 120 -y 32 "${{SHELL:-/bin/sh}}" -lic "$(printf %b "claude\0073\0040")" || exit 1;"#
            )),
            "{s}"
        );
        assert!(!s.contains(" -c \"$"), "no tmux -c: {s}");
        let shell = create_script(N, ID, "~", None, 120, 32).unwrap();
        assert!(!shell.contains("-lic"), "{shell}");
    }

    #[test]
    fn list_is_only_trusted_when_sure() {
        let list = |body: &str, code: i32| {
            parse_list(&format!(
                "Welcome!\nagentdeck:list:{code}\n{body}\nagentdeck:end\n"
            ))
        };
        assert_eq!(list("a\nagentdeck-b", 0).unwrap(), ["a", "agentdeck-b"]);
        assert_eq!(
            list("no server running on /tmp/tmux-1/default", 1),
            Some(vec![])
        );
        assert_eq!(
            list("error connecting to /tmp/x (No such file or directory)", 1),
            Some(vec![])
        );
        // A newer client than the running server, no tmux, a cut-off answer.
        assert_eq!(list("server version is too old for client", 1), None);
        assert_eq!(list("sh: tmux: not found", 127), None);
        assert_eq!(parse_list("agentdeck:list:0\nagentdeck-b\n"), None);
        assert_eq!(parse_list(""), None);
    }

    #[test]
    fn check_result() {
        let (tmux, agents) = parse_check(
            "motd agentdeck:ok\nagentdeck:tmux:tmux 3.4\n\x1b[0magentdeck:agent:claude\nagentdeck:end\n",
        )
        .unwrap();
        assert_eq!(tmux.as_deref(), Some("3.4"));
        assert!(agents["claude"] && !agents["codex"]);
        assert!(parse_check("agentdeck:ok\n").is_none());
    }

    #[test]
    fn failures() {
        use FailureKind::*;
        for (text, want) in [
            (
                "ssh: connect to host x port 22: Connection timed out",
                Unreachable,
            ),
            ("ssh: Could not resolve hostname x: nope", Unreachable),
            ("me@x: Permission denied (publickey,password).", SignIn),
            ("Host key verification failed.", SignIn),
            (
                "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.",
                Broken,
            ),
            (
                "banner\nkex_exchange_identification: read: reset",
                Unreachable,
            ),
        ] {
            assert_eq!(Failure::from_output("box", 255, text).kind, want, "{text}");
        }
        let f = Failure::from_output("box", 1, "'sh' is not recognized");
        assert_eq!(f.kind, Broken);
        let f = Failure::from_output("box", 255, "x\x1b[31m odd\n\n");
        assert_eq!(f.message, "Could not connect to box: x[31m odd");
    }
}
