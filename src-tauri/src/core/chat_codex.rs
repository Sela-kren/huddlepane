//! [`BotRunner`] for Codex: one `codex exec` process per turn.
//!
//! Codex has no tools that only read: it looks at files by running commands.
//! They run in its read-only sandbox, where nothing can be changed and the
//! network is off. They can read files outside the chat's folder, which Codex
//! cannot prevent on Windows. In a chat without a folder there is nothing to
//! look at, so commands are off altogether. The user's own Codex settings (MCP
//! servers, hooks, rules) are not loaded.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use base64::prelude::{BASE64_STANDARD, Engine as _};
use serde_json::Value;

use super::chat::{BotModel, BotRunner, BotStep, BotTurn, LiveTurn, Reply, TurnError, TurnHost};
use super::chat_context;
use super::chat_models;
use super::chat_process::{self, Follow, MAX_STEPS, MAX_TARGET_CHARS};
use super::profile::AgentKind;
use super::runner::CommandRunner;

/// Parts of Codex that reach beyond the chat's folder. An older Codex that
/// does not know one of them refuses to start, which is better than a bot with
/// more tools than it should have.
const OFF: &[&str] = &[
    "apps",
    "plugins",
    "remote_plugin",
    "hooks",
    "browser_use",
    "browser_use_external",
    "computer_use",
    "in_app_browser",
    "image_generation",
    "multi_agent",
    "goals",
    "skill_mcp_dependency_install",
    "tool_suggest",
];

/// What runs commands or opens files.
const FILE_TOOLS: &[&str] = &["shell_tool", "unified_exec", "view_image"];

pub struct CodexBotRunner {
    runner: Arc<dyn CommandRunner>,
}

impl CodexBotRunner {
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }
}

/// Arguments of a turn. None of them carries chat text.
fn codex_args(turn: &BotTurn) -> Vec<String> {
    let pictures: Vec<String> = turn
        .pictures
        .iter()
        .map(|p| format!("--image={}", p.display()))
        .collect();
    let mut args = vec!["exec"];
    if turn.resume {
        args.extend(["resume", &turn.session_id]);
    }
    args.extend(pictures.iter().map(String::as_str));
    args.extend([
        "--json",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
    ]);
    // `-c` and not `--sandbox`, which `resume` does not take.
    for set in [
        "sandbox_mode=read-only",
        "approval_policy=never",
        if turn.search {
            "web_search=cached"
        } else {
            "web_search=disabled"
        },
        // Do not run the user's shell start-up scripts.
        "allow_login_shell=false",
    ] {
        args.extend(["-c", set]);
    }
    for name in OFF {
        args.extend(["--disable", name]);
    }
    // Skills are files too.
    if turn.files || !turn.tools.skills.is_empty() {
        // Without it Codex refuses every command on Windows.
        args.extend(["-c", "windows.sandbox=unelevated"]);
    } else {
        // It can still look at pictures its servers made.
        let off = FILE_TOOLS
            .iter()
            .filter(|t| **t != "view_image" || turn.room.is_none());
        for name in off {
            args.extend(["--disable", name]);
        }
    }
    let mut args: Vec<String> = args.into_iter().map(str::to_string).collect();
    args.extend(chat_models::codex_args(&BotModel {
        model: turn.model.clone(),
        effort: turn.effort.clone(),
    }));
    for server in &turn.tools.servers {
        args.extend(server.codex_args().into_iter().flatten());
        // The user allowed it when they ticked it; nobody is there to ask.
        args.push("-c".into());
        args.push(format!(
            "mcp_servers.{}.default_tools_approval_mode=approve",
            server.name
        ));
        if server.is_huddle() {
            // Its waits take up to 5 minutes; Codex gives up on a tool after
            // 60 s by default. And Codex passes only some variables on.
            for set in [
                "tool_timeout_sec=360",
                "env_vars=['BLENDER_PATH','AGENTDECK_HOME']",
            ] {
                args.extend(["-c".into(), format!("mcp_servers.{}.{set}", server.name)]);
            }
        }
    }
    args.push("-".into());
    args
}

/// Follows the JSON lines of `codex exec --json`.
#[derive(Default)]
struct Stream {
    live: LiveTurn,
    changed: bool,
    /// Returned by tools and not picked up yet.
    pictures: Vec<Vec<u8>>,
    /// Item ids, one per step.
    ids: Vec<String>,
    /// The conversation, to resume it later.
    thread: Option<String>,
    error: String,
    done: bool,
}

impl Follow for Stream {
    fn line(&mut self, line: &str, _cwd: &Path) {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
            return;
        };
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        match v["type"].as_str().unwrap_or_default() {
            "thread.started" => self.thread = v["thread_id"].as_str().map(str::to_string),
            "item.started" => self.item(&v["item"], false),
            "item.completed" => self.item(&v["item"], true),
            "turn.completed" => self.done = true,
            "turn.failed" => self.error = text(&v["error"]["message"]),
            "error" => self.error = text(&v["message"]),
            _ => {}
        }
    }

    fn news(&mut self) -> Option<LiveTurn> {
        std::mem::take(&mut self.changed).then(|| self.live.clone())
    }

    fn pictures(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.pictures)
    }
}

impl Stream {
    fn item(&mut self, item: &Value, completed: bool) {
        let (tool, target) = match item["type"].as_str().unwrap_or_default() {
            "agent_message" => {
                // The last one is the answer; those before it say what is next.
                if let (true, Some(text)) = (completed, item["text"].as_str()) {
                    self.live.text = text.to_string();
                    self.changed = true;
                }
                return;
            }
            "command_execution" => (
                "Shell".to_string(),
                short_command(item["command"].as_str().unwrap_or_default()),
            ),
            "web_search" => (
                "WebSearch".to_string(),
                [&item["query"], &item["action"]["query"]]
                    .iter()
                    .find_map(|q| q.as_str().filter(|q| !q.is_empty()))
                    .unwrap_or_default(),
            ),
            "mcp_tool_call" => {
                let parts = item["result"]["content"].as_array();
                for part in parts.into_iter().flatten().filter(|_| completed) {
                    if part["type"] == "image"
                        && let Some(data) = part["data"].as_str()
                        && let Ok(bytes) = BASE64_STANDARD.decode(data)
                    {
                        self.pictures.push(bytes);
                    }
                }
                let part = |k: &str| item[k].as_str().unwrap_or_default();
                (format!("mcp__{}__{}", part("server"), part("tool")), "")
            }
            _ => return,
        };
        let id = item["id"].as_str().unwrap_or_default();
        // A command that fails often only found nothing.
        let failed = item["status"] == "declined"
            || (item["status"] == "failed" && item["type"] == "mcp_tool_call");
        match self.ids.iter().position(|x| x == id) {
            Some(i) => {
                let step = &mut self.live.steps[i];
                // What it searches for is known only at the end.
                let named = step.target.is_empty() && !target.is_empty();
                if step.failed == failed && !named {
                    return;
                }
                step.failed = failed;
                if named {
                    step.target = target.chars().take(MAX_TARGET_CHARS).collect();
                }
            }
            None if self.ids.len() >= MAX_STEPS => return,
            None => {
                self.ids.push(id.to_string());
                self.live.steps.push(BotStep {
                    tool,
                    target: target.chars().take(MAX_TARGET_CHARS).collect(),
                    failed,
                    missing: false,
                });
            }
        }
        self.changed = true;
    }
}

/// A command without the shell that runs it: `"…\powershell.exe" -Command "dir"`
/// is `dir`.
fn short_command(line: &str) -> &str {
    for flag in [" -Command ", " -lc ", " -c ", " /c "] {
        if let Some((shell, command)) = line.split_once(flag)
            && shell.len() < 120
        {
            let command = command.trim();
            return ['"', '\'']
                .iter()
                .find_map(|q| command.strip_prefix(*q)?.strip_suffix(*q))
                .unwrap_or(command);
        }
    }
    line
}

/// The reply, or a sentence the user can act on.
fn outcome(stream: Stream, stderr: &str, account: &str) -> Result<Reply, TurnError> {
    let text = stream.live.text.trim();
    if stream.done && !text.is_empty() {
        return Ok(Reply {
            text: text.to_string(),
            session_id: stream.thread,
            context: None,
        });
    }
    if stderr.contains("no rollout found") {
        return Err(TurnError::SessionMissing);
    }
    let detail = [stream.error.trim(), stderr.trim()]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("Codex sent an empty reply. Press Continue to try again.");
    let lower = detail.to_lowercase();
    let says = |words: &[&str]| words.iter().any(|w| lower.contains(w));
    Err(TurnError::Failed(
        if says(&[
            "not logged in",
            "401 unauthorized",
            "codex login",
            "sign in again",
        ]) {
            format!(
                "The account \"{account}\" is not signed in. Open a session with it and sign in, \
                 then press Continue."
            )
        } else if says(&["unknown feature", "unexpected argument"]) {
            "Your Codex has another version than HuddlePane expects. Run \"npm install -g \
             @openai/codex@latest\", then press Continue."
                .to_string()
        } else {
            let short: String = detail.chars().take(400).collect();
            format!("Account \"{account}\": {short}")
        },
    ))
}

impl BotRunner for CodexBotRunner {
    fn reply(
        &self,
        turn: &BotTurn,
        cancel: &AtomicBool,
        host: &dyn TurnHost,
    ) -> Result<Reply, TurnError> {
        let cmd = chat_process::command(&*self.runner, &AgentKind::Codex, codex_args(turn), turn)?;
        // Codex has no flag for extra instructions, so they open the
        // conversation. Resumed ones have them already.
        let prompt = if turn.resume {
            turn.prompt.clone()
        } else {
            let system = std::fs::read_to_string(&turn.system_file)
                .map_err(|e| TurnError::Failed(format!("The bot's instructions are gone: {e}.")))?;
            format!("{system}\n{}", turn.prompt)
        };
        let timeout = chat_process::turn_timeout(turn);
        let (stream, stderr) =
            chat_process::talk::<Stream>(cmd, turn, &prompt, false, timeout, cancel, host)?;
        let mut reply = outcome(stream, &stderr, &turn.profile.name)?;
        // What it prints is the sum of all its calls, not what it remembers.
        let session = reply.session_id.as_ref().unwrap_or(&turn.session_id);
        reply.context = chat_context::of_session(&turn.profile, session);
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::profile::Profile;
    use crate::core::testutil::TempDir;
    use crate::core::tools::McpServer;
    use serde_json::json;

    fn turn(resume: bool, files: bool) -> BotTurn {
        BotTurn {
            profile: Profile {
                name: "codex".into(),
                agent: AgentKind::Codex,
                color: String::new(),
                config_dir: String::new(),
                linked: false,
            },
            cwd: "/tmp".into(),
            system_file: "/tmp/s.txt".into(),
            prompt: "hi".into(),
            session_id: "sid".into(),
            resume,
            files,
            edit: false,
            run: false,
            search: false,
            auto_run: false,
            pictures: Vec::new(),
            model: None,
            effort: None,
            tools: Default::default(),
            room: None,
            images: "/images".into(),
        }
    }

    #[test]
    fn args_never_let_a_bot_change_anything() {
        for (resume, files) in [(false, false), (false, true), (true, false), (true, true)] {
            let args = codex_args(&turn(resume, files)).join(" ");
            for part in [
                "-c sandbox_mode=read-only",
                "-c approval_policy=never",
                "--ignore-user-config",
                "--disable apps",
                "--disable plugins",
                "--disable hooks",
            ] {
                assert!(args.contains(part), "{part}: {args}");
            }
            assert!(!args.contains("bypass") && !args.contains("workspace-write"));
            assert_eq!(args.starts_with("exec resume sid "), resume);
            // Commands only where there are files to look at.
            assert_eq!(args.contains("--disable shell_tool"), !files);
            assert_eq!(args.contains("windows.sandbox"), files);
            // Safe to pass through cmd.exe as they are.
            let plain = |c: char| c.is_ascii_alphanumeric() || "-_.= ".contains(c);
            assert!(args.chars().all(plain), "{args}");
        }
    }

    #[test]
    fn follows_a_reply() {
        let mut s = Stream::default();
        let mut feed = |v: Value| {
            s.line(&v.to_string(), Path::new("/tmp"));
            s.news()
        };
        assert!(feed(json!({"type": "thread.started", "thread_id": "t1"})).is_none());
        let say = |t: &str| {
            json!({"type": "item.completed",
            "item": {"id": "i0", "type": "agent_message", "text": t}})
        };
        assert_eq!(feed(say("I will look.")).unwrap().text, "I will look.");
        let run = |kind: &str, status: &str| {
            json!({"type": kind, "item": {"id": "i1", "type": "command_execution",
                "command": "\"C:\\x\\powershell.exe\" -Command \"Get-Content a.txt\"",
                "status": status}})
        };
        let step = &feed(run("item.started", "in_progress")).unwrap().steps[0];
        assert_eq!((&*step.tool, &*step.target), ("Shell", "Get-Content a.txt"));
        // A command that found nothing is not a problem.
        assert!(feed(run("item.completed", "failed")).is_none());
        assert_eq!(feed(say(" Done. ")).unwrap().text, " Done. ");
        assert!(feed(json!({"type": "turn.completed"})).is_none());
        assert_eq!(
            outcome(s, "a warning", "codex"),
            Ok(Reply {
                text: "Done.".into(),
                session_id: Some("t1".into()),
                context: None,
            })
        );
    }

    #[test]
    fn ticked_tools_work_without_asking() {
        let home = TempDir::new();
        crate::core::tools::tests::fill(home.path());
        let tools = crate::core::tools::Toolbox::find(home.path());
        let args = |id: &str| {
            let mut t = turn(false, false);
            t.tools = tools.pick(&[id.to_string()]).unwrap();
            codex_args(&t).join(" ")
        };
        let server = args("mcp:blender");
        assert!(server.contains("-c mcp_servers.blender.command="));
        assert!(server.contains("mcp_servers.blender.default_tools_approval_mode=approve -"));
        assert!(server.contains("--disable shell_tool"));
        // To read a skill it needs its file tools.
        assert!(!args("skill:blender-3d").contains("--disable shell_tool"));
        assert!(!server.contains("tool_timeout_sec"));

        // HuddlePane's own server may wait longer than Codex's usual minute.
        let mut t = turn(false, false);
        t.tools.servers.push(McpServer::huddle().unwrap());
        let huddle = codex_args(&t).join(" ");
        assert!(
            huddle.contains("-c mcp_servers.huddle.command='"),
            "{huddle}"
        );
        assert!(huddle.contains("-c mcp_servers.huddle.args=['--jobs-mcp']"));
        assert!(huddle.contains("-c mcp_servers.huddle.default_tools_approval_mode=approve"));
        assert!(huddle.contains("-c mcp_servers.huddle.tool_timeout_sec=360"));
        assert!(
            huddle.contains("-c mcp_servers.huddle.env_vars=['BLENDER_PATH','AGENTDECK_HOME']")
        );

        let mut s = Stream::default();
        s.item(
            &json!({"id": "i1", "type": "mcp_tool_call", "server": "blender",
                "tool": "get_objects_summary", "status": "failed",
                "result": {"content": [{"type": "image", "data": "aGk="}]}}),
            true,
        );
        assert_eq!(s.pictures(), [b"hi"]);
        assert_eq!(s.live.steps[0].tool, "mcp__blender__get_objects_summary");
        assert!(s.live.steps[0].failed);
    }

    #[test]
    fn refused_commands_are_marked() {
        let mut s = Stream::default();
        let item = json!({"id": "i1", "type": "command_execution", "command": "rm x",
            "status": "declined"});
        s.item(&item, true);
        assert!(s.live.steps[0].failed);
    }

    #[test]
    fn explains_errors() {
        let failed = |line: Value, stderr: &str| {
            let mut s = Stream::default();
            s.line(&line.to_string(), Path::new("/tmp"));
            match outcome(s, stderr, "codex") {
                Err(TurnError::Failed(m)) => m,
                other => panic!("{other:?}"),
            }
        };
        let turn = |m: &str| json!({"type": "turn.failed", "error": {"message": m}});
        assert!(failed(turn("You have hit your usage limit."), "").contains("usage limit"));
        assert!(failed(turn("401 Unauthorized"), "").contains("sign in"));
        assert!(failed(json!({}), "error: Unknown feature flag: x").contains("npm install"));
        assert!(failed(json!({}), "").contains("empty reply"));
        // A half-finished answer is not an answer.
        let half = json!({"type": "item.completed",
            "item": {"id": "i", "type": "agent_message", "text": "I will look."}});
        assert!(failed(half, "stream ended").contains("stream ended"));
        let gone = outcome(
            Stream::default(),
            "thread/resume failed: no rollout found for thread id x",
            "codex",
        );
        assert_eq!(gone, Err(TurnError::SessionMissing));
    }

    #[test]
    fn shortens_commands() {
        assert_eq!(short_command("bash -lc 'ls -la'"), "ls -la");
        assert_eq!(short_command("/bin/zsh -lc \"cat a\""), "cat a");
        assert_eq!(short_command("git status"), "git status");
    }

    #[test]
    fn passes_the_model_and_effort() {
        let picked = BotTurn {
            model: Some("gpt-6.2-sol".into()),
            effort: Some("ultra".into()),
            ..turn(true, false)
        };
        let args = codex_args(&picked).join(" ");
        assert!(args.contains("-m gpt-6.2-sol"), "{args}");
        assert!(args.contains("-c model_reasoning_effort=ultra"), "{args}");
        assert!(!codex_args(&turn(true, false)).iter().any(|a| a == "-m"));
    }
}
