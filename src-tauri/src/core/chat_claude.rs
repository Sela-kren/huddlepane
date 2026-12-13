//! [`BotRunner`] for Claude Code: one `claude -p` process per turn.
//!
//! The prompt goes in on stdin and the reply comes back as JSON lines while it
//! is written ([`Stream`]), so the chat never depends on terminal output.
//! `--restricted` removes the tools that run commands, ignores the project's own settings and hooks, and confines
//! the file tools to the chat's folder; `--tools` leaves only reading and
//! searching; `--permission-prompts none` denies anything that would ask.
//!
//! A bot that may run commands or open web pages, or that shares a program
//! with other bots, asks instead: Claude prints a `can_use_tool` request, and
//! [`TurnHost::decide`] answers it on stdin. Claude itself allows commands that
//! only read in the chat's folder.
//!
//! A bot that may change files also gets Edit and Write. `--permission-mode
//! acceptEdits` approves them, except on the paths Claude Code protects, where
//! it asks, which here means no. A settings file ([`edit_rules`]) denies more.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use base64::prelude::{BASE64_STANDARD, Engine as _};
use serde_json::{Value, json};

use super::chat::{
    BotRunner, BotStep, BotTurn, LiveTurn, Reply, ToolAsk, TurnError, TurnHost, Verdict,
};
use super::chat_context::{self, BotContext};
use super::chat_process::{self, Follow, MAX_STEPS, MAX_TARGET_CHARS, Want};
use super::error::AppError;
use super::fsutil;
use super::profile::AgentKind;
use super::runner::CommandRunner;
use super::tools::{McpServer, Skill, write_mcp_config};

/// What a bot may never change, at any depth of the chat's folder: files that
/// run code by themselves, or that steer or unlock an agent later. Claude Code
/// protects some of these itself; a deny rule also holds where it does not.
const LOCKED: &[&str] = &[
    ".git",
    ".githooks",
    ".husky",
    ".github",
    ".claude",
    ".mcp.json",
    ".codex",
    ".gemini",
    ".cursor",
    ".vscode",
    ".idea",
    ".devcontainer",
    "CLAUDE.md",
    "CLAUDE.local.md",
    "AGENTS.md",
    "GEMINI.md",
];

/// Claude Code settings for a bot that may change files. An `Edit` rule covers
/// every tool that writes.
fn edit_rules(skills: &[Skill], images: &Path) -> Value {
    let mut deny: Vec<String> = LOCKED.iter().map(|p| format!("Edit({p})")).collect();
    // The bot may read its skills and the chat's pictures, and only that. `//`
    // starts an absolute path.
    let dirs = skills.iter().map(|s| &*s.dir).chain([images]);
    deny.extend(dirs.map(|dir| {
        let dir = dir.to_string_lossy().replace('\\', "/");
        let dir = match dir.split_once(":/") {
            Some((drive, rest)) => format!("/{}/{rest}", drive.to_lowercase()),
            None => dir,
        };
        format!("Edit(/{dir}/**)")
    }));
    json!({
        "permissions": {
            "deny": deny,
            "blockWritesOutsideWorkingDirectories": true,
        }
    })
}

/// Where a turn's [`edit_rules`] are written: next to the bot's instructions.
fn rules_file(turn: &BotTurn) -> PathBuf {
    turn.system_file.with_extension("rules.json")
}

/// Where a turn's MCP servers are written.
fn mcp_file(turn: &BotTurn) -> PathBuf {
    turn.system_file.with_extension("mcp.json")
}

pub struct ClaudeBotRunner {
    runner: Arc<dyn CommandRunner>,
}

impl ClaudeBotRunner {
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }
}

/// The turn needs answers on the way.
fn asks(turn: &BotTurn) -> bool {
    turn.run || turn.search || turn.tools.servers.iter().any(McpServer::is_program)
}

/// Arguments of a turn. None of them carries chat text.
fn claude_args(turn: &BotTurn) -> Vec<String> {
    let skills = &turn.tools.skills;
    let path = |p: &Path| p.to_string_lossy().into_owned();
    let mut tools = vec!["Read", "Glob", "Grep"];
    if turn.edit {
        tools.extend(["Edit", "Write"]);
    }
    if !skills.is_empty() {
        tools.push("Skill");
    }
    if turn.run {
        tools.extend(["Bash", "PowerShell"]);
    }
    if turn.search {
        tools.extend(["WebSearch", "WebFetch"]);
    }
    let tools = tools.join(",");
    let mut args: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--restricted",
        "--tools",
        &tools,
        "--strict-mcp-config",
        "--permission-prompts",
        if asks(turn) { "host" } else { "none" },
    ]
    .map(str::to_string)
    .to_vec();
    if asks(turn) {
        args.extend(
            [
                "--permission-prompt-tool",
                "stdio",
                "--input-format",
                "stream-json",
            ]
            .map(str::to_string),
        );
    }
    if skills.is_empty() {
        args.push("--disable-slash-commands".into());
    }
    for skill in skills {
        // The first loads the skill, the second lets the bot open its files.
        args.extend(["--plugin-dir".into(), path(&skill.dir)]);
        args.extend(["--add-dir".into(), path(&skill.dir)]);
    }
    if let Some(room) = &turn.room {
        // With the pictures of the other bots, which are next to it.
        args.extend(["--add-dir".into(), path(room.parent().unwrap_or(room))]);
    }
    if turn.images.is_dir() {
        args.extend(["--add-dir".into(), path(&turn.images)]);
    }
    let servers = &turn.tools.servers;
    if !servers.is_empty() {
        args.extend(["--mcp-config".into(), path(&mcp_file(turn))]);
    }
    let mut allowed: Vec<String> = servers
        .iter()
        .filter(|s| !s.is_program()) // Those ask, to take turns.
        .map(|s| format!("mcp__{}", s.name))
        .collect();
    if !skills.is_empty() {
        allowed.push("Skill".into());
    }
    if turn.search {
        allowed.push("WebSearch".into());
    }
    if turn.edit && turn.run {
        // And not the mode `acceptEdits`, which also lets it move and delete
        // files with commands.
        allowed.push("Edit(**)".into());
    }
    if !allowed.is_empty() {
        args.extend(["--allowedTools".into(), allowed.join(",")]);
    }
    if turn.edit {
        if !turn.run {
            args.extend(["--permission-mode", "acceptEdits"].map(str::to_string));
        }
        args.extend(["--settings".into(), path(&rules_file(turn))]);
    }
    if let Some(model) = &turn.model {
        args.extend(["--model".into(), model.clone()]);
    }
    if let Some(effort) = &turn.effort {
        args.extend(["--effort".into(), effort.clone()]);
    }
    args.push("--append-system-prompt-file".into());
    args.push(path(&turn.system_file));
    args.push(
        if turn.resume {
            "--resume"
        } else {
            "--session-id"
        }
        .into(),
    );
    args.push(turn.session_id.clone());
    args
}

/// What a turn leaves running in the background ends with it, so commands run in the foreground
/// and may take long (25 minutes, less than [`chat_process::turn_timeout`] with tools).
const COMMAND_ENV: &[(&str, &str)] = &[
    ("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1"),
    ("BASH_MAX_TIMEOUT_MS", "1500000"),
];

/// Turn what Claude printed into the reply, or a sentence the user can act on.
fn parse_reply(stdout: &str, stderr: &str, account: &str) -> Result<String, TurnError> {
    let out = stdout.trim();
    // Anything printed before the result (a warning) is on its own line.
    let json: Option<Value> = serde_json::from_str(out)
        .ok()
        .or_else(|| serde_json::from_str(out.lines().last()?).ok());
    let field = |name: &str| json.as_ref().and_then(|j| j.get(name));
    let is_error = json.is_none()
        || field("is_error")
            .and_then(Value::as_bool)
            .unwrap_or_default();
    let result = field("result").and_then(Value::as_str).unwrap_or("").trim();
    if !is_error && !result.is_empty() {
        return Ok(result.to_string());
    }
    let missing = "No conversation found";
    if stderr.contains(missing) || (is_error && out.contains(missing)) {
        return Err(TurnError::SessionMissing);
    }
    let raw = if json.is_none() { out } else { "" };
    let detail = [result, stderr.trim(), raw]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("Claude sent an empty reply. Press Try Again.");
    let lower = detail.to_lowercase();
    Err(TurnError::Failed(
        if lower.contains("/login") || lower.contains("not logged in") {
            format!(
                "The account \"{account}\" is not logged in. Open a session with it, run /login, \
                 then press Try Again."
            )
        } else if lower.contains("unknown option") {
            "Your Claude Code is too old for chats. Run \"claude update\", then press Try Again."
                .to_string()
        } else {
            let short: String = detail.chars().take(400).collect();
            format!("Account \"{account}\": {short}")
        },
    ))
}

/// Follows the JSON lines Claude prints during a turn.
#[derive(Default)]
struct Stream {
    live: LiveTurn,
    /// `live` changed since it was last reported.
    changed: bool,
    /// Returned by tools and not picked up yet.
    pictures: Vec<Vec<u8>>,
    /// Tool call ids, one per step.
    ids: Vec<String>,
    /// The next text starts a new message: it replaces the text so far.
    fresh: bool,
    /// The line with the outcome.
    result: String,
    /// Lines that are not JSON, such as warnings.
    other: String,
    /// Not picked up yet.
    wants: Vec<Want>,
    /// The model that answers, and the tokens that went to it last.
    model: String,
    prompt: u64,
}

impl Follow for Stream {
    fn line(&mut self, line: &str, cwd: &Path) {
        self.read(line, cwd);
    }

    fn news(&mut self) -> Option<LiveTurn> {
        std::mem::take(&mut self.changed).then(|| self.live.clone())
    }

    fn pictures(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.pictures)
    }

    fn asks(&mut self) -> Vec<Want> {
        std::mem::take(&mut self.wants)
    }

    fn answer(ask: &ToolAsk, verdict: &Verdict) -> String {
        let response = match verdict {
            Verdict::Allow => json!({"behavior": "allow", "updatedInput": ask.input}),
            Verdict::Deny(why) => json!({"behavior": "deny", "message": why}),
        };
        let line = json!({"type": "control_response", "response": {
            "subtype": "success", "request_id": ask.id, "response": response,
        }});
        format!("{line}\n")
    }

    fn finished(&self) -> bool {
        !self.result.is_empty()
    }
}

impl Stream {
    fn read(&mut self, line: &str, cwd: &Path) {
        let line = line.trim();
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            if !line.is_empty() && self.other.len() < 4000 {
                self.other.push_str(line);
                self.other.push('\n');
            }
            return;
        };
        match v["type"].as_str().unwrap_or_default() {
            // Claude's own short turn about a command that an earlier turn left running. It comes
            // before the answer to the message.
            "result" if v["origin"]["kind"] == "task-notification" => {}
            "result" => {
                self.result = line.to_string();
                self.window(&v["modelUsage"]);
            }
            "stream_event" => self.event(&v["event"]),
            "control_request" if v["request"]["subtype"] == "can_use_tool" => {
                let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
                self.wants.push(Want::Use(ToolAsk {
                    id: text(&v["request_id"]),
                    tool: text(&v["request"]["tool_name"]),
                    input: v["request"]["input"].clone(),
                }));
            }
            "control_cancel_request" => {
                let id = v["request_id"].as_str().unwrap_or_default();
                self.wants.push(Want::Drop(id.to_string()));
            }
            "assistant" => {
                for c in blocks(&v) {
                    if c["type"] == "tool_use" {
                        self.step(c, cwd);
                    }
                }
            }
            "user" => {
                for c in blocks(&v) {
                    if c["type"] != "tool_result" {
                        continue;
                    }
                    let id = c["tool_use_id"].as_str().unwrap_or_default();
                    let before = self.live.running.len();
                    self.live.running.retain(|(x, _)| x != id);
                    self.changed |= self.live.running.len() < before;
                    if c["is_error"] == true {
                        self.failed(id, &c["content"].to_string());
                    } else {
                        self.keep_pictures(id, &c["content"]);
                    }
                }
            }
            _ => {}
        }
    }

    fn event(&mut self, e: &Value) {
        match e["type"].as_str().unwrap_or_default() {
            "message_start" => {
                self.fresh = true;
                let message = &e["message"];
                self.model = message["model"].as_str().unwrap_or_default().to_string();
                self.prompt = chat_context::claude_prompt(&message["usage"]);
                self.count(&message["usage"]);
            }
            "message_delta" => self.count(&e["usage"]),
            "content_block_delta" => {
                let Some(text) = e["delta"]["text"].as_str() else {
                    return;
                };
                if std::mem::take(&mut self.fresh) {
                    self.live.text.clear();
                }
                self.live.text.push_str(text);
                self.changed = true;
            }
            _ => {}
        }
    }

    /// How full the conversation is, counting what was just written.
    fn count(&mut self, usage: &Value) {
        let used = self.prompt + usage["output_tokens"].as_u64().unwrap_or_default();
        if self.prompt == 0 || self.live.context.is_some_and(|c| c.used == used) {
            return;
        }
        let window = self.live.context.and_then(|c| c.window);
        self.live.context = Some(BotContext { used, window });
        self.changed = true;
    }

    /// How much fits. Other models in the list did small side jobs.
    fn window(&mut self, models: &Value) {
        let Some(context) = &mut self.live.context else {
            return;
        };
        let own = |name: &String| !self.model.is_empty() && name.starts_with(&self.model);
        let models = models.as_object();
        let size = |m: &Value| m["contextWindow"].as_u64();
        context.window = models
            .and_then(|all| size(all.iter().find(|(name, _)| own(name))?.1))
            .or_else(|| models?.values().filter_map(size).max());
        self.changed = true;
    }

    fn step(&mut self, call: &Value, cwd: &Path) {
        let id = call["id"].as_str().unwrap_or_default();
        if !self.live.running.iter().any(|(x, _)| x == id) {
            let tool = call["name"].as_str().unwrap_or_default();
            self.live.running.push((id.to_string(), tool.to_string()));
            self.changed = true;
        }
        if self.ids.len() >= MAX_STEPS || self.ids.iter().any(|x| x == id) {
            return;
        }
        let input = &call["input"];
        let keys = [
            "file_path",
            "pattern",
            "path",
            "skill",
            "command",
            "query",
            "url",
        ];
        let target = keys
            .iter()
            .find_map(|k| input[*k].as_str())
            .unwrap_or_default();
        let inside = Path::new(target)
            .strip_prefix(cwd)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| target.to_string());
        self.ids.push(id.to_string());
        self.live.steps.push(BotStep {
            tool: call["name"].as_str().unwrap_or("Tool").to_string(),
            target: inside.chars().take(MAX_TARGET_CHARS).collect(),
            failed: false,
            missing: false,
        });
        self.changed = true;
    }

    /// Pictures an MCP tool returned. Those the bot only opened to look at
    /// are not new.
    fn keep_pictures(&mut self, id: &str, content: &Value) {
        let Some(i) = self.ids.iter().position(|x| x == id) else {
            return;
        };
        if !self.live.steps[i].tool.starts_with("mcp__") {
            return;
        }
        for part in content.as_array().into_iter().flatten() {
            if part["type"] == "image"
                && let Some(data) = part["source"]["data"].as_str()
                && let Ok(bytes) = BASE64_STANDARD.decode(data)
            {
                self.pictures.push(bytes);
            }
        }
    }

    fn failed(&mut self, id: &str, why: &str) {
        if let Some(i) = self.ids.iter().position(|x| x == id) {
            let step = &mut self.live.steps[i];
            let looks = matches!(&*step.tool, "Read" | "Glob" | "Grep");
            step.missing = looks && why.contains("does not exist");
            step.failed = !step.missing;
            self.changed = true;
        }
    }

    /// What [`parse_reply`] reads: the outcome last.
    fn output(&self) -> String {
        format!("{}{}", self.other, self.result)
    }
}

/// The content blocks of a message line.
fn blocks(line: &Value) -> &[Value] {
    line["message"]["content"]
        .as_array()
        .map_or(&[], Vec::as_slice)
}

impl BotRunner for ClaudeBotRunner {
    fn reply(
        &self,
        turn: &BotTurn,
        cancel: &AtomicBool,
        host: &dyn TurnHost,
    ) -> Result<Reply, TurnError> {
        let failed = |e: AppError| TurnError::Failed(e.message);
        if turn.edit {
            fsutil::write_json(
                &rules_file(turn),
                &edit_rules(&turn.tools.skills, &turn.images),
            )
            .map_err(failed)?;
        }
        let mut cmd =
            chat_process::command(&*self.runner, &AgentKind::Claude, claude_args(turn), turn)?;
        cmd.envs(COMMAND_ENV.iter().copied());
        let servers = &turn.tools.servers;
        if !servers.is_empty() {
            write_mcp_config(&mcp_file(turn), servers).map_err(failed)?;
        }
        let timeout = chat_process::turn_timeout(turn);
        let ask = asks(turn);
        let prompt = match ask {
            true => {
                let message = json!({"role": "user", "content": turn.prompt});
                format!("{}\n", json!({"type": "user", "message": message}))
            }
            false => turn.prompt.clone(),
        };
        let done = chat_process::talk::<Stream>(cmd, turn, &prompt, ask, timeout, cancel, host);
        if !servers.is_empty() {
            let _ = std::fs::remove_file(mcp_file(turn)); // It can hold keys.
        }
        let (stream, stderr) = done?;
        let text = parse_reply(&stream.output(), &stderr, &turn.profile.name)?;
        Ok(Reply {
            context: stream.live.context,
            ..Reply::from(text)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::profile::Profile;
    use crate::core::testutil::TempDir;

    fn turn(resume: bool) -> BotTurn {
        BotTurn {
            profile: Profile {
                name: "work".into(),
                agent: AgentKind::Claude,
                color: "#fff".into(),
                config_dir: "/x".into(),
                linked: false,
            },
            cwd: "/tmp".into(),
            system_file: "/tmp/s.txt".into(),
            prompt: "secret prompt".into(),
            session_id: "sid".into(),
            resume,
            files: true,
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
    fn bots_are_read_only_by_default() {
        let read_only = |session: &str| {
            format!(
                "-p --output-format stream-json --verbose --include-partial-messages --restricted --tools Read,Glob,Grep --strict-mcp-config \
                 --permission-prompts none --disable-slash-commands \
                 --append-system-prompt-file /tmp/s.txt {session} sid"
            )
        };
        assert_eq!(
            claude_args(&turn(false)).join(" "),
            read_only("--session-id")
        );
        assert_eq!(claude_args(&turn(true)).join(" "), read_only("--resume"));
    }

    #[test]
    fn editing_bots_get_file_tools_only() {
        let edit = BotTurn {
            edit: true,
            ..turn(false)
        };
        let args = claude_args(&edit);
        let rules = rules_file(&edit).to_string_lossy().into_owned();
        assert!(rules.ends_with("s.rules.json"));
        assert_eq!(
            args.join(" "),
            format!(
                "-p --output-format stream-json --verbose --include-partial-messages --restricted --tools Read,Glob,Grep,Edit,Write \
                 --strict-mcp-config --permission-prompts none --disable-slash-commands \
                 --permission-mode acceptEdits --settings {rules} \
                 --append-system-prompt-file /tmp/s.txt --session-id sid"
            )
        );
    }

    #[test]
    fn a_missing_file_is_no_failure() {
        for (tool, why, missing) in [
            ("Grep", "Path does not exist: x.", true),
            ("Read", "File does not exist.", true),
            ("Read", "x is outside the folder", false),
            ("Edit", "File does not exist.", false),
        ] {
            let mut s = Stream::default();
            s.step(&json!({"id": "t1", "name": tool}), Path::new("/tmp"));
            s.failed("t1", why);
            let step = &s.live.steps[0];
            assert_eq!((step.missing, step.failed), (missing, !missing), "{why}");
        }
    }

    #[test]
    fn keeps_pictures_of_mcp_tools() {
        let mut s = Stream::default();
        let feed = |s: &mut Stream, v: Value| s.line(&v.to_string(), Path::new("/tmp"));
        for (id, name) in [("m1", "mcp__blender__screenshot"), ("r1", "Read")] {
            feed(
                &mut s,
                json!({"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": id, "name": name, "input": {}}]}}),
            );
            // Running until its result comes, so other bots wait for it.
            assert_eq!(s.live.running, [(id.to_string(), name.to_string())]);
            feed(
                &mut s,
                json!({"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": id, "content": [
                    {"type": "text", "text": "here"},
                    {"type": "image", "source": {"type": "base64",
                        "media_type": "image/png", "data": "aGk="}}]}]}}),
            );
            assert!(s.live.running.is_empty());
        }
        assert_eq!(s.pictures(), [b"hi"]);
        assert!(s.pictures().is_empty());
    }

    #[test]
    fn bots_get_the_tools_that_were_ticked() {
        let home = TempDir::new();
        crate::core::tools::tests::fill(home.path());
        let tools = crate::core::tools::Toolbox::find(home.path());
        let pick = |id: &str| BotTurn {
            tools: tools.pick(&[id.to_string()]).unwrap(),
            room: id.starts_with("mcp").then(|| "/room/bot".into()),
            ..turn(false)
        };
        let args = claude_args(&pick("mcp:blender")).join(" ");
        assert!(args.contains("--strict-mcp-config"), "{args}");
        assert!(args.contains("--add-dir /room "), "{args}");
        assert!(
            args.contains(".mcp.json --append") && args.contains("--permission-prompts host"),
            "{args}"
        );
        assert!(args.contains("--tools Read,Glob,Grep --"), "{args}");
        assert!(args.contains("--disable-slash-commands"));
        assert!(!args.contains("--allowedTools"), "{args}");

        // HuddlePane's own server needs no turn, so nobody is asked.
        let mut both = pick("mcp:blender");
        both.tools
            .servers
            .push(crate::core::tools::McpServer::huddle().unwrap());
        let args = claude_args(&both).join(" ");
        assert!(args.contains("--allowedTools mcp__huddle --"), "{args}");
        assert!(args.contains("--permission-prompts host"), "{args}");

        let skill = pick("skill:blender-3d");
        let args = claude_args(&skill).join(" ");
        assert!(args.contains("--tools Read,Glob,Grep,Skill --"), "{args}");
        assert!(args.contains("--plugin-dir") && args.contains("--add-dir"));
        assert!(!args.contains("--disable-slash-commands") && !args.contains("--mcp-config"));
        // It reads the skill, and cannot change it.
        let rules = edit_rules(&skill.tools.skills, Path::new("/images")).to_string();
        assert!(rules.contains("/.claude/skills/blender-3d/**)"), "{rules}");
    }

    #[test]
    fn bots_ask_before_commands_and_pages() {
        let ask = BotTurn {
            run: true,
            search: true,
            ..turn(false)
        };
        let args = claude_args(&ask).join(" ");
        for part in [
            "--tools Read,Glob,Grep,Bash,PowerShell,WebSearch,WebFetch --",
            "--permission-prompts host --permission-prompt-tool stdio --input-format stream-json",
            "--allowedTools WebSearch --append",
        ] {
            assert!(args.contains(part), "{args}");
        }
        let edit = BotTurn { edit: true, ..ask };
        let args = claude_args(&edit).join(" ");
        assert!(
            args.contains("--allowedTools WebSearch,Edit(**) --settings"),
            "{args}"
        );
        assert!(!args.contains("acceptEdits"), "{args}");
    }

    #[test]
    fn passes_questions_on() {
        let mut s = Stream::default();
        let mut line = |v: Value| s.read(&v.to_string(), Path::new("/tmp"));
        line(
            json!({"type": "control_request", "request_id": "r1", "request": {
            "subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "ls"}}}),
        );
        line(json!({"type": "control_cancel_request", "request_id": "r1"}));
        let wants = s.asks();
        let [Want::Use(ask), Want::Drop(id)] = &wants[..] else {
            panic!("{}", wants.len());
        };
        assert!(ask.tool == "Bash" && ask.id == "r1" && id == "r1");
        let yes: Value = serde_json::from_str(&Stream::answer(ask, &Verdict::Allow)).unwrap();
        assert_eq!(yes["response"]["request_id"], "r1");
        assert_eq!(yes["response"]["response"]["behavior"], "allow");
        assert_eq!(yes["response"]["response"]["updatedInput"]["command"], "ls");
        let no = Stream::answer(ask, &Verdict::Deny("no".into()));
        assert!(no.contains("\"deny\"") && no.ends_with('\n'));
        assert!(!s.finished());
        s.read(
            r#"{"type":"result","is_error":false,"result":"x"}"#,
            Path::new("/"),
        );
        assert!(s.finished());
    }

    #[test]
    fn edit_rules_lock_git_and_agent_files() {
        let rules = edit_rules(&[], Path::new("/images"));
        let permissions = &rules["permissions"];
        assert_eq!(permissions["blockWritesOutsideWorkingDirectories"], true);
        let deny = permissions["deny"].as_array().unwrap();
        for path in [".git", ".claude", ".mcp.json", "CLAUDE.md"] {
            assert!(deny.contains(&json!(format!("Edit({path})"))), "{path}");
        }
        // Nothing is allowed here; only `--permission-mode` grants edits.
        assert!(permissions.get("allow").is_none());
    }

    #[test]
    fn follows_a_reply() {
        let cwd = std::env::temp_dir().join("proj");
        let mut s = Stream::default();
        let mut feed = |v: Value| {
            s.line(&v.to_string(), &cwd);
            s.news()
        };
        let event = |e: Value| json!({"type": "stream_event", "event": e});
        let say = |t: &str| {
            event(json!({"type": "content_block_delta",
                "delta": {"type": "text_delta", "text": t}}))
        };
        let start = || event(json!({"type": "message_start"}));

        assert!(feed(json!({"type": "system", "subtype": "init"})).is_none());
        assert!(feed(start()).is_none());
        assert_eq!(feed(say("Let me ")).unwrap().text, "Let me ");
        assert_eq!(feed(say("look.")).unwrap().text, "Let me look.");
        let file = cwd.join("src").join("a.ts");
        let call = json!({"type": "assistant", "message": {"content": [
            {"type": "text", "text": "Let me look."},
            {"type": "tool_use", "id": "t1", "name": "Edit", "input": {"file_path": file}},
        ]}});
        let step = |failed| BotStep {
            tool: "Edit".into(),
            target: Path::new("src").join("a.ts").to_string_lossy().into_owned(),
            failed,
            missing: false,
        };
        assert_eq!(feed(call.clone()).unwrap().steps, [step(false)]);
        assert!(feed(call).is_none(), "a step counts once");
        let refused = json!({"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "t1", "is_error": true},
        ]}});
        assert_eq!(feed(refused).unwrap().steps, [step(true)]);

        // The text so far stays until the next message has some.
        assert!(feed(start()).is_none());
        assert_eq!(feed(say("Done")).unwrap().text, "Done");

        // How full the conversation is, and how much fits.
        let usage = json!({"input_tokens": 2, "cache_creation_input_tokens": 100,
            "cache_read_input_tokens": 900, "output_tokens": 1});
        let start = json!({"type": "message_start",
            "message": {"model": "claude-opus-5-5", "usage": usage}});
        assert_eq!(feed(event(start)).unwrap().context.unwrap().used, 1003);
        let delta = event(json!({"type": "message_delta", "usage": {"output_tokens": 48}}));
        let context = feed(delta.clone()).unwrap().context.unwrap();
        assert_eq!((context.used, context.window), (1050, None));
        assert!(feed(delta).is_none());
        let result = json!({"type": "result", "modelUsage": {
            "claude-haiku-5-5": {"contextWindow": 200_000},
            "claude-opus-5-5[1m]": {"contextWindow": 1_000_000}}});
        let context = feed(result).unwrap().context.unwrap();
        assert_eq!((context.used, context.window), (1050, Some(1_000_000)));

        // About a command that was left running: not the answer.
        let note = json!({"type": "result", "is_error": false, "result": "", "num_turns": 0,
            "origin": {"kind": "task-notification"}});
        let mut early = Stream::default();
        early.line(&note.to_string(), &cwd);
        assert!(!early.finished(), "the answer is still to come");

        // The outcome comes last, whatever else was printed.
        s.line(
            r#"{"type":"result","is_error":false,"result":"Done."}"#,
            &cwd,
        );
        s.line("a warning", &cwd);
        assert_eq!(parse_reply(&s.output(), "", "work"), Ok("Done.".into()));
    }

    #[test]
    fn parses_replies_and_errors() {
        let failed = |out: &str, err: &str| match parse_reply(out, err, "work") {
            Err(TurnError::Failed(m)) => m,
            other => panic!("{other:?}"),
        };
        let ok = r#"{"is_error":false,"result":" hi "}"#;
        assert_eq!(parse_reply(ok, "", "work"), Ok("hi".into()));
        assert_eq!(
            parse_reply(&format!("a warning\n{ok}\n"), "", "work"),
            Ok("hi".into())
        );
        // A reply may talk about the error text without being one.
        assert_eq!(
            parse_reply(
                r#"{"is_error":false,"result":"No conversation found is an error"}"#,
                "",
                "work"
            ),
            Ok("No conversation found is an error".into())
        );
        assert_eq!(
            parse_reply("", "No conversation found with session ID: x", "work"),
            Err(TurnError::SessionMissing)
        );
        let login = r#"{"is_error":true,"result":"Not logged in · Please run /login"}"#;
        assert!(failed(login, "").contains("account \"work\" is not logged in"));
        assert!(failed("", "error: unknown option '--restricted'").contains("claude update"));
        let limit = r#"{"is_error":true,"result":"You've hit your limit"}"#;
        assert!(failed(limit, "").contains("hit your limit"));
        assert!(failed(r#"{"is_error":false,"result":""}"#, "").contains("empty reply"));
        assert!(failed("", "").contains("empty reply"));
    }

    #[test]
    fn passes_the_model_and_effort() {
        let picked = BotTurn {
            model: Some("opus".into()),
            effort: Some("high".into()),
            ..turn(false)
        };
        assert!(
            claude_args(&picked)
                .join(" ")
                .contains("--model opus --effort high")
        );
        let plain = claude_args(&turn(false));
        assert!(!plain.iter().any(|a| a == "--model" || a == "--effort"));
    }
}
