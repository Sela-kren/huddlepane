//! What a session runs: resolve the agent, command override or default
//! shell to an absolute program plus arguments.
//!
//! # Windows
//!
//! Agents are often npm shims (`claude.cmd`, `codex.cmd`), which are batch
//! files, not executables. Programs are resolved with PATH + PATHEXT and:
//! - `.exe` / `.com` run directly;
//! - `.cmd` / `.bat` run as `cmd.exe /d /c <path> <args...>` (`/d` skips
//!   AutoRun). When the path contains spaces and an argument needs quoting,
//!   the 8.3 short path is used so cmd's quote handling stays simple;
//! - `.ps1` runs as `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`.
//!
//! The agent is the session's process: when it exits the session is
//! `stopped` and the terminal shows an exit notice from the host. This keeps
//! status exact and avoids guessing whether a wrapper shell is idle.

use std::path::{Path, PathBuf};

use super::error::{AppError, AppResult, ErrorCode};
use super::profile::AgentKind;
use super::runner::CommandRunner;

/// Program + args, ready to spawn.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
}

/// Install hint for a missing agent binary.
pub fn install_hint(agent: &AgentKind) -> &'static str {
    match agent {
        AgentKind::Claude => {
            "Install Claude Code (see https://code.claude.com/docs/en/setup), then restart HuddlePane."
        }
        AgentKind::Codex => {
            "Install it with \"npm install -g @openai/codex\", then restart HuddlePane."
        }
        AgentKind::Gemini => {
            "Install it with \"npm install -g @google/gemini-cli\", then restart HuddlePane."
        }
        AgentKind::Aider => {
            "Install it with \"python -m pip install aider-install\" and \"aider-install\", then restart HuddlePane."
        }
        AgentKind::Custom { .. } => "Check the command in the profile settings.",
    }
}

fn not_on_path(program: &str, hint: &str) -> AppError {
    AppError::new(
        ErrorCode::AgentNotOnPath,
        format!("\"{program}\" was not found on PATH. {hint}"),
    )
}

/// Split a command line into words. Double quotes group words on every
/// platform; on Unix single quotes and backslash escapes work too.
pub fn split_command(line: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut in_word = false;
    let mut chars = line.chars().peekable();
    let unix = !cfg!(windows);
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                in_word = true;
                while let Some(c) = chars.next() {
                    match c {
                        '"' => break,
                        '\\' if unix && matches!(chars.peek(), Some('"' | '\\' | '$' | '`')) => {
                            cur.push(chars.next().expect("peeked"));
                        }
                        _ => cur.push(c),
                    }
                }
            }
            '\'' if unix => {
                in_word = true;
                for c in chars.by_ref() {
                    if c == '\'' {
                        break;
                    }
                    cur.push(c);
                }
            }
            '\\' if unix => {
                in_word = true;
                if let Some(n) = chars.next() {
                    cur.push(n);
                }
            }
            c if c.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut cur));
                    in_word = false;
                }
            }
            c => {
                in_word = true;
                cur.push(c);
            }
        }
    }
    if in_word {
        words.push(cur);
    }
    words
}

/// Resolve `program` to an absolute path: absolute or relative paths must
/// exist, bare names are looked up on PATH (with PATHEXT on Windows).
pub fn resolve_program(runner: &dyn CommandRunner, program: &str) -> Option<PathBuf> {
    let has_sep = program.contains('/') || (cfg!(windows) && program.contains('\\'));
    if has_sep || Path::new(program).is_absolute() {
        let p = PathBuf::from(program);
        if p.is_file() {
            return Some(p);
        }
        if cfg!(windows) {
            for ext in ["exe", "cmd", "bat", "com"] {
                let with = p.with_extension(ext);
                if with.is_file() {
                    return Some(with);
                }
            }
        }
        return None;
    }
    runner.which(program)
}

fn ext_lower(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Build the launch for a resolved program and its args, wrapping Windows
/// batch and PowerShell scripts.
pub fn wrap_for_platform(resolved: &Path, args: Vec<String>) -> Launch {
    let path = resolved.to_string_lossy().into_owned();
    if !cfg!(windows) {
        return Launch {
            program: path,
            args,
        };
    }
    match ext_lower(resolved).as_str() {
        "cmd" | "bat" => {
            let needs_quotes = |s: &str| s.is_empty() || s.contains([' ', '\t', '"']);
            let script = if needs_quotes(&path) && args.iter().any(|a| needs_quotes(a)) {
                short_path(resolved).unwrap_or(path)
            } else {
                path
            };
            let mut all = vec!["/d".to_string(), "/c".to_string(), script];
            all.extend(args);
            Launch {
                program: comspec(),
                args: all,
            }
        }
        "ps1" => {
            let mut all = vec![
                "-NoProfile".to_string(),
                "-ExecutionPolicy".to_string(),
                "Bypass".to_string(),
                "-File".to_string(),
                path,
            ];
            all.extend(args);
            Launch {
                program: "powershell.exe".to_string(),
                args: all,
            }
        }
        _ => Launch {
            program: path,
            args,
        },
    }
}

/// Set by a running Claude Code for the programs it starts. When HuddlePane
/// itself was started from one, they must not reach our sessions: the agent
/// there would think it runs inside another one.
pub const PARENT_AGENT_ENV: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
];

/// `%ComSpec%`, or `cmd.exe` from System32.
pub fn comspec() -> String {
    std::env::var("ComSpec").unwrap_or_else(|_| {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        format!("{root}\\System32\\cmd.exe")
    })
}

#[cfg(windows)]
fn short_path(path: &Path) -> Option<String> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut buf = vec![0u16; 1024];
    // SAFETY: valid NUL-terminated input and a buffer of the stated size.
    let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    if n == 0 || n as usize >= buf.len() {
        return None;
    }
    let s = std::ffi::OsString::from_wide(&buf[..n as usize])
        .to_string_lossy()
        .into_owned();
    (!s.contains(' ')).then_some(s)
}

#[cfg(not(windows))]
fn short_path(_path: &Path) -> Option<String> {
    None
}

/// Resolve a user command line (`command` override or a custom agent).
pub fn resolve_command_line(
    runner: &dyn CommandRunner,
    line: &str,
    hint: &str,
) -> AppResult<Launch> {
    let mut words = split_command(line);
    if words.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidName,
            "The command is empty. Enter a program to run.",
        ));
    }
    let program = words.remove(0);
    let resolved = resolve_program(runner, &program).ok_or_else(|| not_on_path(&program, hint))?;
    Ok(wrap_for_platform(&resolved, words))
}

/// Resolve the program for a profile's agent. `args` are added to the
/// command (not for custom agents).
pub fn resolve_agent(
    runner: &dyn CommandRunner,
    agent: &AgentKind,
    args: Vec<String>,
) -> AppResult<Launch> {
    match agent {
        AgentKind::Custom { command } => resolve_command_line(runner, command, install_hint(agent)),
        other => {
            let bin = other.binary().expect("non-custom agents have a binary");
            let resolved = runner
                .which(bin)
                .ok_or_else(|| not_on_path(bin, install_hint(other)))?;
            Ok(wrap_for_platform(&resolved, args))
        }
    }
}

/// Shell for plain-shell sessions.
///
/// Windows: `pwsh` if installed, else Windows PowerShell, else `cmd.exe`.
/// Unix: `$SHELL` (or `/bin/sh`) as a login shell (`-l`), like a terminal
/// emulator, so the user's PATH from their profile is set up.
pub fn default_shell(runner: &dyn CommandRunner) -> Launch {
    if cfg!(windows) {
        for name in ["pwsh", "powershell"] {
            if let Some(p) = runner.which(name) {
                return Launch {
                    program: p.to_string_lossy().into_owned(),
                    args: vec!["-NoLogo".into()],
                };
            }
        }
        Launch {
            program: comspec(),
            args: Vec::new(),
        }
    } else {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/bin/sh".into());
        Launch {
            program: shell,
            args: vec!["-l".into()],
        }
    }
}

/// Display name of the default shell (for `EnvInfo`).
pub fn default_shell_name(runner: &dyn CommandRunner) -> String {
    let launch = default_shell(runner);
    Path::new(&launch.program)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or(launch.program)
}

/// GUI apps on macOS (and some Linux launchers) do not inherit the PATH a
/// login shell sets up, so `claude` in `/opt/homebrew/bin` or `~/.local/bin`
/// would not be found. Ask the login shell for its PATH (3 s timeout) and
/// prepend the entries that are missing. Call once at startup, before any
/// thread is spawned.
#[cfg(unix)]
pub fn import_login_shell_path() {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/sh".into());
    let Ok(mut child) = Command::new(&shell)
        .args(["-l", "-c", "printf '__AGENTDECK_PATH__%s' \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
    }
    let mut out = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        use std::io::Read;
        let _ = stdout.read_to_string(&mut out);
    }
    let Some(login) = out
        .rsplit("__AGENTDECK_PATH__")
        .next()
        .filter(|p| !p.is_empty())
    else {
        return;
    };
    let current = std::env::var("PATH").unwrap_or_default();
    let mut entries: Vec<String> = login
        .split(':')
        .filter(|e| !e.is_empty())
        .map(str::to_string)
        .collect();
    for e in current.split(':') {
        if !e.is_empty() && !entries.iter().any(|x| x == e) {
            entries.push(e.to_string());
        }
    }
    // SAFETY: called at startup before other threads exist.
    unsafe { std::env::set_var("PATH", entries.join(":")) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::runner::MockRunner;

    #[test]
    fn splitting() {
        assert_eq!(split_command("claude"), vec!["claude"]);
        assert_eq!(
            split_command("  claude --model  opus "),
            vec!["claude", "--model", "opus"]
        );
        assert_eq!(
            split_command(r#""C:\Program Files\x\a.exe" --flag "two words""#),
            vec![r"C:\Program Files\x\a.exe", "--flag", "two words"]
        );
        assert_eq!(split_command(r#"a """#), vec!["a", ""]);
        if !cfg!(windows) {
            assert_eq!(split_command(r"a\ b 'c d'"), vec!["a b", "c d"]);
        }
        assert!(split_command("   ").is_empty());
    }

    #[test]
    fn missing_agent_has_hint() {
        let m = MockRunner::new();
        let err = resolve_agent(&m, &AgentKind::Codex, Vec::new()).unwrap_err();
        assert_eq!(err.code, ErrorCode::AgentNotOnPath);
        assert!(err.message.contains("@openai/codex"), "{}", err.message);
        let err = resolve_agent(&m, &AgentKind::Claude, Vec::new()).unwrap_err();
        assert!(err.message.contains("code.claude.com"));
        let err = resolve_command_line(&m, "nope --x", "Check it.").unwrap_err();
        assert_eq!(err.code, ErrorCode::AgentNotOnPath);
        assert!(err.message.contains("\"nope\""));
    }

    #[test]
    fn found_agent() {
        let m = MockRunner::new();
        m.add_on_path("claude");
        let l = resolve_agent(&m, &AgentKind::Claude, Vec::new()).unwrap();
        assert!(l.program.ends_with("claude"), "{l:?}");
        assert!(l.args.is_empty());
        let l = resolve_command_line(&m, "claude --resume", "").unwrap();
        assert_eq!(l.args, vec!["--resume"]);
    }

    #[cfg(windows)]
    #[test]
    fn windows_wrapping() {
        let l = wrap_for_platform(Path::new(r"C:\npm\claude.cmd"), vec!["--x".into()]);
        assert!(l.program.to_ascii_lowercase().ends_with("cmd.exe"), "{l:?}");
        assert_eq!(l.args, vec!["/d", "/c", r"C:\npm\claude.cmd", "--x"]);
        let l = wrap_for_platform(Path::new(r"C:\bin\tool.exe"), vec![]);
        assert_eq!(l.program, r"C:\bin\tool.exe");
        let l = wrap_for_platform(Path::new(r"C:\s\x.PS1"), vec![]);
        assert_eq!(l.program, "powershell.exe");
        assert_eq!(l.args.last().unwrap(), r"C:\s\x.PS1");
        // A real cmd.exe resolves through PATHEXT.
        let sys = crate::core::runner::SystemRunner;
        let cmd = resolve_program(&sys, "cmd").unwrap();
        assert_eq!(ext_lower(&cmd), "exe");
    }

    #[test]
    fn shell_choice() {
        let m = MockRunner::new();
        let l = default_shell(&m);
        if cfg!(windows) {
            assert!(l.program.to_ascii_lowercase().ends_with("cmd.exe"));
            m.add_on_path("powershell");
            assert!(default_shell(&m).program.ends_with("powershell"));
            m.add_on_path("pwsh");
            assert!(default_shell(&m).program.ends_with("pwsh"));
            assert_eq!(default_shell_name(&m), "pwsh");
        } else {
            assert_eq!(l.args, vec!["-l"]);
        }
    }
}
