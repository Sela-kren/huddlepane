//! tmux control (macOS/Linux persistence backend).
//!
//! Each HuddlePane session is one tmux session named `agentdeck-<slug>`,
//! created detached with `tmux new-session -d`. The GUI attaches by spawning
//! `tmux attach-session -t =<name>` inside a local PTY (see
//! [`attach_args`]). Management commands run through [`CommandRunner`], so
//! every argv is unit-tested with `MockRunner`.

use std::path::PathBuf;

use super::error::{AppError, AppResult, ErrorCode};
use super::runner::CommandRunner;

/// The tmux executable name (resolved on PATH by the runner / PTY).
pub const TMUX: &str = "tmux";

/// Format string for `list-sessions -F`. Tab separated.
pub const LIST_FORMAT: &str = "#{session_name}\t#{session_created}\t#{session_attached}\t#{session_activity}\t#{session_path}";

/// One row of `tmux list-sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TmuxSession {
    pub name: String,
    /// Unix time the session was created.
    pub created: Option<i64>,
    /// Number of attached clients.
    pub attached: u32,
    /// Unix time of the last activity (output or input) in the session.
    pub activity: Option<i64>,
    /// Session start directory.
    pub path: Option<String>,
}

/// Everything needed to start a tmux-hosted session.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NewSessionSpec {
    /// tmux session name, `agentdeck-<slug>`.
    pub name: String,
    pub cwd: PathBuf,
    pub cols: u16,
    pub rows: u16,
    /// Extra env vars, passed with `-e KEY=VALUE` (tmux >= 3.0).
    pub env: Vec<(String, String)>,
    /// Program + args to run. Empty = tmux's default shell.
    pub command: Vec<String>,
}

/// tmux operations needed by `TmuxBackend`.
pub trait Tmux: Send + Sync {
    /// `tmux -V`, e.g. `Some("3.4")`. `Ok(None)` when tmux is not installed.
    fn version(&self) -> AppResult<Option<String>>;
    /// All tmux sessions (caller filters on the `agentdeck-` prefix).
    /// An absent tmux server is an empty list, not an error.
    fn list_sessions(&self) -> AppResult<Vec<TmuxSession>>;
    /// `tmux has-session -t =<name>`.
    fn has_session(&self, name: &str) -> AppResult<bool>;
    /// `tmux new-session -d ...`.
    fn new_session(&self, spec: &NewSessionSpec) -> AppResult<()>;
    /// `tmux kill-session -t =<name>`. A missing session is not an error.
    fn kill_session(&self, name: &str) -> AppResult<()>;
    /// `tmux rename-session -t =<old> <new>`.
    fn rename_session(&self, old: &str, new: &str) -> AppResult<()>;
    /// `tmux show-environment -t =<name>`: the session environment.
    fn show_environment(&self, name: &str) -> AppResult<Vec<(String, String)>>;
    /// Last lines of the visible pane (`capture-pane -p`).
    fn capture_tail(&self, name: &str) -> AppResult<String>;
}

/// Quote one word for POSIX `sh`: `'...'` with `'` written as `'\''`.
pub fn sh_quote(word: &str) -> String {
    if !word.is_empty()
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./=:@%+,".contains(&b))
    {
        return word.to_string();
    }
    format!("'{}'", word.replace('\'', "'\\''"))
}

/// The single shell-command string tmux runs for a session: `exec` plus the
/// quoted argv, so the program replaces the shell and paths with spaces or
/// quotes survive tmux's `sh -c`.
pub fn shell_command(argv: &[String]) -> String {
    let mut out = String::from("exec");
    for word in argv {
        out.push(' ');
        out.push_str(&sh_quote(word));
    }
    out
}

/// argv (without `tmux`) of `new-session -d`.
pub fn new_session_args(spec: &NewSessionSpec) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "new-session".into(),
        "-d".into(),
        "-s".into(),
        spec.name.clone(),
        "-x".into(),
        spec.cols.to_string(),
        "-y".into(),
        spec.rows.to_string(),
        "-c".into(),
        spec.cwd.to_string_lossy().into_owned(),
    ];
    for (k, v) in &spec.env {
        args.push("-e".into());
        args.push(format!("{k}={v}"));
    }
    if !spec.command.is_empty() {
        args.push(shell_command(&spec.command));
    }
    args
}

/// argv (without `tmux`) the GUI runs in a local PTY to attach.
pub fn attach_args(name: &str) -> Vec<String> {
    vec!["attach-session".into(), "-t".into(), format!("={name}")]
}

/// Parse `list-sessions -F LIST_FORMAT` output.
pub fn parse_list(stdout: &str) -> Vec<TmuxSession> {
    stdout
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|line| {
            let mut f = line.split('\t');
            let name = f.next().unwrap_or_default().to_string();
            let created = f.next().and_then(|v| v.trim().parse().ok());
            let attached = f.next().and_then(|v| v.trim().parse().ok()).unwrap_or(0);
            let activity = f.next().and_then(|v| v.trim().parse().ok());
            let path = f.next().map(str::to_string).filter(|p| !p.is_empty());
            TmuxSession {
                name,
                created,
                attached,
                activity,
                path,
            }
        })
        .collect()
}

fn no_server(stderr: &str) -> bool {
    let e = stderr.to_ascii_lowercase();
    e.contains("no server running")
        || e.contains("error connecting to")
        || e.contains("no such file or directory")
}

fn tmux_error(what: &str, stderr: &str) -> AppError {
    AppError::new(
        ErrorCode::Io,
        format!(
            "tmux could not {what}: {}.",
            stderr.trim().trim_end_matches('.')
        ),
    )
}

/// tmux driven through its CLI.
pub struct CliTmux<R: CommandRunner + ?Sized> {
    runner: std::sync::Arc<R>,
}

impl<R: CommandRunner + ?Sized> CliTmux<R> {
    pub fn new(runner: std::sync::Arc<R>) -> Self {
        Self { runner }
    }

    fn run(&self, args: &[&str]) -> AppResult<super::runner::CommandOutput> {
        self.runner.run(TMUX, args, None).map_err(|e| {
            if e.code == ErrorCode::Io {
                AppError::new(
                    ErrorCode::TmuxNotInstalled,
                    "tmux was not found on PATH. Install tmux or switch the backend to \"native\" in Settings.",
                )
            } else {
                e
            }
        })
    }
}

impl<R: CommandRunner + ?Sized> Tmux for CliTmux<R> {
    fn version(&self) -> AppResult<Option<String>> {
        if self.runner.which(TMUX).is_none() {
            return Ok(None);
        }
        let out = self.run(&["-V"])?;
        if !out.success() {
            return Ok(None);
        }
        // "tmux 3.4" / "tmux next-3.5" / "tmux 3.3a"
        let v = out.stdout.trim();
        Ok(Some(v.strip_prefix("tmux ").unwrap_or(v).to_string()))
    }

    fn list_sessions(&self) -> AppResult<Vec<TmuxSession>> {
        let out = self.run(&["list-sessions", "-F", LIST_FORMAT])?;
        if out.success() {
            Ok(parse_list(&out.stdout))
        } else if no_server(&out.stderr) {
            Ok(Vec::new())
        } else {
            Err(tmux_error("list sessions", &out.stderr))
        }
    }

    fn has_session(&self, name: &str) -> AppResult<bool> {
        let target = format!("={name}");
        Ok(self.run(&["has-session", "-t", &target])?.success())
    }

    fn new_session(&self, spec: &NewSessionSpec) -> AppResult<()> {
        let args = new_session_args(spec);
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = self.run(&refs)?;
        if out.success() {
            Ok(())
        } else if out.stderr.contains("duplicate session") {
            Err(AppError::new(
                ErrorCode::SessionNameClash,
                format!("A tmux session named {} already exists.", spec.name),
            ))
        } else {
            Err(tmux_error("start the session", &out.stderr))
        }
    }

    fn kill_session(&self, name: &str) -> AppResult<()> {
        let target = format!("={name}");
        let out = self.run(&["kill-session", "-t", &target])?;
        if out.success() || out.stderr.contains("can't find session") || no_server(&out.stderr) {
            Ok(())
        } else {
            Err(tmux_error("stop the session", &out.stderr))
        }
    }

    fn rename_session(&self, old: &str, new: &str) -> AppResult<()> {
        let target = format!("={old}");
        let out = self.run(&["rename-session", "-t", &target, new])?;
        if out.success() {
            Ok(())
        } else {
            Err(tmux_error("rename the session", &out.stderr))
        }
    }

    fn show_environment(&self, name: &str) -> AppResult<Vec<(String, String)>> {
        let target = format!("={name}");
        let out = self.run(&["show-environment", "-t", &target])?;
        if !out.success() {
            return Ok(Vec::new());
        }
        Ok(out
            .stdout
            .lines()
            .filter_map(|l| l.split_once('='))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect())
    }

    fn capture_tail(&self, name: &str) -> AppResult<String> {
        let target = format!("={name}:");
        let out = self.run(&["capture-pane", "-p", "-t", &target])?;
        Ok(if out.success() {
            out.stdout
        } else {
            String::new()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::runner::MockRunner;
    use std::sync::Arc;

    fn args_of(m: &MockRunner, i: usize) -> Vec<String> {
        let call = &m.calls()[i];
        assert_eq!(call.program, "tmux");
        call.args.clone()
    }

    #[test]
    fn new_session_argv() {
        let m = Arc::new(MockRunner::new());
        let tmux = CliTmux::new(Arc::clone(&m));
        let spec = NewSessionSpec {
            name: "agentdeck-x".into(),
            cwd: PathBuf::from("/repo"),
            cols: 120,
            rows: 40,
            env: vec![
                ("AGENTDECK_SESSION".into(), "id-1".into()),
                ("CLAUDE_CONFIG_DIR".into(), "/p q".into()),
            ],
            command: vec![
                "/opt/my apps/claude".into(),
                "--model".into(),
                "it's".into(),
            ],
        };
        tmux.new_session(&spec).unwrap();
        let cwd = PathBuf::from("/repo").to_string_lossy().into_owned();
        assert_eq!(
            args_of(&m, 0),
            vec![
                "new-session",
                "-d",
                "-s",
                "agentdeck-x",
                "-x",
                "120",
                "-y",
                "40",
                "-c",
                cwd.as_str(),
                "-e",
                "AGENTDECK_SESSION=id-1",
                "-e",
                "CLAUDE_CONFIG_DIR=/p q",
                "exec '/opt/my apps/claude' --model 'it'\\''s'",
            ]
        );
    }

    #[test]
    fn duplicate_is_a_clash() {
        let m = Arc::new(MockRunner::new());
        m.push_output(1, "", "duplicate session: agentdeck-x\n");
        let tmux = CliTmux::new(Arc::clone(&m));
        let err = tmux
            .new_session(&NewSessionSpec {
                name: "agentdeck-x".into(),
                ..NewSessionSpec::default()
            })
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::SessionNameClash);
    }

    #[test]
    fn management_argv() {
        let m = Arc::new(MockRunner::new());
        let tmux = CliTmux::new(Arc::clone(&m));
        m.push_output(0, "", "");
        assert!(tmux.has_session("agentdeck-a").unwrap());
        m.push_output(1, "", "can't find session: agentdeck-b\n");
        assert!(!tmux.has_session("agentdeck-b").unwrap());
        m.push_output(1, "", "can't find session: agentdeck-a\n");
        tmux.kill_session("agentdeck-a").unwrap();
        m.push_output(0, "", "");
        tmux.rename_session("agentdeck-a", "agentdeck-b").unwrap();
        m.push_output(0, "AGENTDECK_SESSION=abc\n-REMOVED\nTERM=screen\n", "");
        let env = tmux.show_environment("agentdeck-a").unwrap();
        m.push_output(0, "$ ls\n", "");
        assert_eq!(tmux.capture_tail("agentdeck-a").unwrap(), "$ ls\n");
        assert_eq!(
            env,
            vec![
                ("AGENTDECK_SESSION".to_string(), "abc".to_string()),
                ("TERM".to_string(), "screen".to_string())
            ]
        );
        assert_eq!(args_of(&m, 0), vec!["has-session", "-t", "=agentdeck-a"]);
        assert_eq!(args_of(&m, 2), vec!["kill-session", "-t", "=agentdeck-a"]);
        assert_eq!(
            args_of(&m, 3),
            vec!["rename-session", "-t", "=agentdeck-a", "agentdeck-b"]
        );
        assert_eq!(
            args_of(&m, 4),
            vec!["show-environment", "-t", "=agentdeck-a"]
        );
        assert_eq!(
            args_of(&m, 5),
            vec!["capture-pane", "-p", "-t", "=agentdeck-a:"]
        );
        assert_eq!(
            attach_args("agentdeck-a"),
            vec!["attach-session", "-t", "=agentdeck-a"]
        );
    }

    #[test]
    fn list_parsing_and_no_server() {
        let m = Arc::new(MockRunner::new());
        let tmux = CliTmux::new(Arc::clone(&m));
        m.push_output(
            0,
            "agentdeck-a\t1700000000\t1\t1700000100\t/home/u/repo\nwork\t1700000001\t0\t1700000002\t\n",
            "",
        );
        let list = tmux.list_sessions().unwrap();
        assert_eq!(args_of(&m, 0), vec!["list-sessions", "-F", LIST_FORMAT]);
        assert_eq!(
            list[0],
            TmuxSession {
                name: "agentdeck-a".into(),
                created: Some(1_700_000_000),
                attached: 1,
                activity: Some(1_700_000_100),
                path: Some("/home/u/repo".into()),
            }
        );
        assert_eq!(list[1].path, None);
        m.push_output(1, "", "no server running on /tmp/tmux-1000/default\n");
        assert!(tmux.list_sessions().unwrap().is_empty());
        m.push_output(1, "", "something odd\n");
        assert!(tmux.list_sessions().is_err());
    }

    #[test]
    fn version_parsing() {
        let m = Arc::new(MockRunner::new());
        let tmux = CliTmux::new(Arc::clone(&m));
        assert_eq!(tmux.version().unwrap(), None, "not on PATH");
        m.add_on_path("tmux");
        m.push_output(0, "tmux 3.4\n", "");
        assert_eq!(tmux.version().unwrap().as_deref(), Some("3.4"));
    }

    #[test]
    fn quoting() {
        assert_eq!(sh_quote("abc"), "abc");
        assert_eq!(sh_quote(""), "''");
        assert_eq!(sh_quote("a b"), "'a b'");
        assert_eq!(sh_quote("$HOME"), "'$HOME'");
        assert_eq!(shell_command(&["claude".into()]), "exec claude".to_string());
    }
}
