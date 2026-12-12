//! The MCP servers and skills of the user's own Claude login.
//!
//! Every HuddlePane account has a config folder of its own, so its agent does
//! not see what the user added to `~/.claude`. Sessions of those accounts get
//! it through start arguments ([`Toolbox::session_args`]); chat bots get only
//! what the user ticked for them ([`Toolbox::pick`]).

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::error::AppResult;
use super::fsutil;
use super::profile::{AgentKind, Profile};

/// An MCP server as Claude's config describes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServer {
    pub name: String,
    /// Cleaned: Claude refuses to start when a definition is invalid.
    def: Value,
    /// Set up for this project folder only.
    folder: Option<String>,
    /// HuddlePane's own server ([`McpServer::huddle`]), not one of the user's.
    own: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skill {
    pub name: String,
    pub dir: PathBuf,
    pub description: String,
}

/// What a bot may use besides its own file tools.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BotTools {
    pub servers: Vec<McpServer>,
    pub skills: Vec<Skill>,
}

/// One entry of the list the user picks from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    /// `mcp:<name>` or `skill:<name>`.
    pub id: String,
    pub kind: &'static str,
    pub name: String,
    /// The program or host of a server, the description of a skill. Never a
    /// full definition: those hold keys.
    pub detail: String,
    pub folder: Option<String>,
}

#[derive(Debug, Default)]
pub struct Toolbox {
    servers: Vec<McpServer>,
    skills: Vec<Skill>,
}

fn plain_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A definition with only the parts known to be valid, or `None`.
fn clean(def: &Value) -> Option<Value> {
    let strings = |v: &Value| -> Map<String, Value> {
        v.as_object()
            .into_iter()
            .flatten()
            .filter(|(_, v)| v.is_string())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    };
    if let Some(url) = def["url"].as_str() {
        let kind = def["type"].as_str().unwrap_or("http");
        if !matches!(kind, "http" | "sse") {
            return None;
        }
        return Some(json!({"type": kind, "url": url, "headers": strings(&def["headers"])}));
    }
    let command = def["command"].as_str().filter(|c| !c.is_empty())?;
    let args: Vec<&Value> = def["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a.is_string())
        .collect();
    Some(json!({"type": "stdio", "command": command, "args": args, "env": strings(&def["env"])}))
}

/// A folder as it can be compared: Claude writes `D:/x` where we have `D:\x`.
fn folder_key(path: &str) -> String {
    let p = path.replace('\\', "/");
    let p = p.trim_end_matches('/');
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p.to_string()
    }
}

/// The `description:` of a SKILL.md, on one line.
fn description(text: &str) -> String {
    let lines = text.lines().skip_while(|l| l.trim() != "---").skip(1);
    let mut found: Vec<&str> = Vec::new();
    for line in lines.take_while(|l| l.trim() != "---") {
        if let Some(rest) = line.strip_prefix("description:") {
            let rest = rest.trim();
            let block = matches!(rest, ">" | "|" | ">-" | "|-");
            found.push(if block { "" } else { rest });
        } else if !found.is_empty() {
            if !line.starts_with([' ', '\t']) {
                break;
            }
            found.push(line.trim());
        }
    }
    let joined = found.join(" ");
    let text = joined.trim().trim_matches(['"', '\'']);
    text.chars().take(400).collect()
}

impl McpServer {
    /// Runs on this computer, so it may drive a program that only one bot can
    /// use at a time.
    pub fn is_program(&self) -> bool {
        self.def["url"].is_null() && !self.own
    }

    /// HuddlePane's own server, `agentdeck --jobs-mcp` (see [`super::jobs`]):
    /// it runs long Blender work in a Blender of its own. It drives no program
    /// that others use, so it never waits for a turn.
    pub fn huddle() -> Option<Self> {
        let exe = std::env::current_exe().ok()?;
        let def = json!({"command": exe.to_string_lossy(), "args": ["--jobs-mcp"]});
        Some(Self {
            name: super::jobs::SERVER_NAME.to_string(),
            def: clean(&def)?,
            folder: None,
            own: true,
        })
    }

    /// HuddlePane's own server, made by [`McpServer::huddle`].
    pub fn is_huddle(&self) -> bool {
        self.own
    }

    /// Drives Blender, by its name.
    pub fn is_blender(&self) -> bool {
        !self.own && self.name.to_lowercase().contains("blender")
    }

    /// Program or host, to tell servers apart.
    fn detail(&self) -> String {
        if let Some(url) = self.def["url"].as_str() {
            let rest = url.split_once("://").map_or(url, |(_, r)| r);
            let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
            // Not the user:password a URL may carry.
            return host.rsplit('@').next().unwrap_or_default().to_string();
        }
        let command = self.def["command"].as_str().unwrap_or_default();
        let program = command.rsplit(['/', '\\']).next();
        program.unwrap_or_default().to_string()
    }

    /// `-c` arguments that give the server to Codex. `None` if it needs keys,
    /// which would show in the process list, or has characters that cmd.exe
    /// would read as its own.
    pub fn codex_args(&self) -> Option<Vec<String>> {
        let empty = |k: &str| self.def[k].as_object().is_none_or(Map::is_empty);
        if !empty("env") || !empty("headers") || self.def["type"] == "sse" {
            return None;
        }
        let quoted = |v: &Value| {
            let s = v.as_str()?;
            let bad = |c: char| c.is_control() || "'\"%&|<>^!`$".contains(c);
            (!s.contains(bad)).then(|| format!("'{s}'"))
        };
        let key = format!("mcp_servers.{}", self.name);
        let mut args = Vec::new();
        if self.def["url"].is_string() {
            args.extend([
                "-c".into(),
                format!("{key}.url={}", quoted(&self.def["url"])?),
            ]);
        } else {
            let command = quoted(&self.def["command"])?;
            args.extend(["-c".into(), format!("{key}.command={command}")]);
            let list = self.def["args"].as_array()?;
            if !list.is_empty() {
                let list: Option<Vec<String>> = list.iter().map(quoted).collect();
                args.extend(["-c".into(), format!("{key}.args=[{}]", list?.join(","))]);
            }
        }
        Some(args)
    }
}

/// Write the servers to `file` in the form of `--mcp-config`.
pub fn write_mcp_config<'a>(
    file: &Path,
    servers: impl IntoIterator<Item = &'a McpServer>,
) -> AppResult<()> {
    let map: Map<String, Value> = servers
        .into_iter()
        .map(|s| (s.name.clone(), s.def.clone()))
        .collect();
    let text = serde_json::to_vec(&json!({ "mcpServers": map }))?;
    // The definitions can hold keys.
    fsutil::write_private(file, &text)
}

impl Toolbox {
    /// Read what is set up in the home folder `home`. Missing or unreadable
    /// files mean there is nothing.
    pub fn find(home: &Path) -> Self {
        let mut servers: Vec<McpServer> = Vec::new();
        let mut add = |list: &Value, folder: Option<&str>| {
            for (name, def) in list.as_object().into_iter().flatten() {
                let key = folder.map(folder_key);
                let known = servers
                    .iter()
                    .any(|s| s.name == *name && s.folder.as_deref().map(folder_key) == key);
                if plain_name(name)
                    && !known
                    && let Some(def) = clean(def)
                {
                    servers.push(McpServer {
                        name: name.clone(),
                        def,
                        folder: folder.map(str::to_string),
                        own: false,
                    });
                }
            }
        };
        let config: Option<Value> = fsutil::read_json(&home.join(".claude.json")).unwrap_or(None);
        if let Some(config) = config {
            add(&config["mcpServers"], None);
            for (folder, project) in config["projects"].as_object().into_iter().flatten() {
                add(&project["mcpServers"], Some(folder));
            }
        }

        let mut skills: Vec<Skill> = std::fs::read_dir(home.join(".claude").join("skills"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let dir = entry.path();
                // A folder with more than a skill in it would bring hooks and
                // servers along that nobody ticked.
                let more = ["hooks", ".mcp.json", ".claude-plugin"]
                    .iter()
                    .any(|f| dir.join(f).exists());
                if !plain_name(&name) || more {
                    return None;
                }
                let text = std::fs::read_to_string(dir.join("SKILL.md")).ok()?;
                Some(Skill {
                    name,
                    dir,
                    description: description(&text),
                })
            })
            .collect();
        skills.sort_by(|a, b| a.name.cmp(&b.name));
        Self { servers, skills }
    }

    /// Everything there is, each name once. A server set up everywhere hides
    /// one of the same name in a folder.
    pub fn list(&self) -> Vec<ToolInfo> {
        let mut all: Vec<ToolInfo> = Vec::new();
        for s in &self.servers {
            let id = format!("mcp:{}", s.name);
            if !all.iter().any(|t| t.id == id) {
                all.push(ToolInfo {
                    id,
                    kind: "mcp",
                    name: s.name.clone(),
                    detail: s.detail(),
                    folder: s.folder.clone(),
                });
            }
        }
        all.extend(self.skills.iter().map(|s| ToolInfo {
            id: format!("skill:{}", s.name),
            kind: "skill",
            name: s.name.clone(),
            detail: s.description.clone(),
            folder: None,
        }));
        all
    }

    /// The tools with these ids, or the first id that is gone.
    pub fn pick(&self, ids: &[String]) -> Result<BotTools, String> {
        let mut tools = BotTools::default();
        for id in ids {
            let found = match id.split_once(':') {
                Some(("mcp", name)) => self
                    .servers
                    .iter()
                    .find(|s| s.name == name)
                    .map(|s| tools.servers.push(s.clone())),
                Some(("skill", name)) => self
                    .skills
                    .iter()
                    .find(|s| s.name == name)
                    .map(|s| tools.skills.push(s.clone())),
                _ => None,
            };
            found.ok_or_else(|| id.clone())?;
        }
        Ok(tools)
    }

    /// The servers for a session in `cwd`: those set up everywhere, and those
    /// of the folder or one above it, which win.
    fn servers_for(&self, cwd: &Path) -> Vec<&McpServer> {
        let here = folder_key(&cwd.to_string_lossy());
        let applies = |s: &&McpServer| {
            s.folder
                .as_deref()
                .map(folder_key)
                .is_none_or(|f| here == f || here.starts_with(&format!("{f}/")))
        };
        let mut found: Vec<&McpServer> = self.servers.iter().filter(applies).collect();
        found.sort_by_key(|s| std::cmp::Reverse(s.folder.as_ref().map_or(0, String::len)));
        let mut names: Vec<&str> = Vec::new();
        found.retain(|s| {
            let new = !names.contains(&s.name.as_str());
            names.push(&s.name);
            new
        });
        found
    }

    /// Start arguments that give a session of `profile` in `cwd` the user's
    /// servers and skills. `dir` is where the server list is written.
    pub fn session_args(&self, profile: &Profile, cwd: &Path, dir: &Path) -> Vec<String> {
        match profile.agent {
            // A linked Claude account is the one they come from.
            AgentKind::Claude if !profile.linked => self.claude_args(profile, cwd, dir),
            AgentKind::Codex => self.codex_args(profile, cwd),
            _ => Vec::new(),
        }
    }

    fn claude_args(&self, profile: &Profile, cwd: &Path, dir: &Path) -> Vec<String> {
        let mut args = Vec::new();
        let own = Path::new(&profile.config_dir).join("skills");
        for skill in self.skills.iter().filter(|s| !own.join(&s.name).exists()) {
            args.push("--plugin-dir".to_string());
            args.push(skill.dir.to_string_lossy().into_owned());
        }
        let servers = self.servers_for(cwd);
        if servers.is_empty() {
            return args;
        }
        // One file for each set of servers, so that they do not pile up.
        let folder = servers.iter().find_map(|s| s.folder.as_deref());
        let name: String = folder
            .unwrap_or("all")
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let file = dir.join(format!("{name}.json"));
        match write_mcp_config(&file, servers) {
            Ok(()) => {
                args.push("--mcp-config".to_string());
                args.push(file.to_string_lossy().into_owned());
            }
            Err(err) => tracing::warn!("writing the MCP servers failed: {err}"),
        }
        args
    }

    fn codex_args(&self, profile: &Profile, cwd: &Path) -> Vec<String> {
        let config = std::fs::read_to_string(Path::new(&profile.config_dir).join("config.toml"));
        let config = config
            .ok()
            .and_then(|t| toml::from_str::<toml::Table>(&t).ok());
        let own: Vec<String> = config
            .as_ref()
            .and_then(|t| t.get("mcp_servers")?.as_table())
            .into_iter()
            .flat_map(|t| t.keys().map(|k| k.to_lowercase()))
            .collect();
        self.servers_for(cwd)
            .into_iter()
            .filter(|s| !own.contains(&s.name.to_lowercase()))
            .filter_map(McpServer::codex_args)
            .flatten()
            .collect()
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::core::testutil::TempDir;

    /// A home folder with servers and a skill.
    pub fn fill(home: &Path) {
        let skills = home.join(".claude").join("skills");
        let skill = |name: &str, text: &str| {
            std::fs::create_dir_all(skills.join(name)).unwrap();
            std::fs::write(skills.join(name).join("SKILL.md"), text).unwrap();
        };
        skill(
            "blender-3d",
            "---\nname: blender-3d\ndescription: Build 3D models.\n---\n# x\n",
        );
        skill("hooked", "---\ndescription: x\n---\n");
        std::fs::create_dir_all(skills.join("hooked").join("hooks")).unwrap();
        std::fs::create_dir_all(skills.join("synced")).unwrap();
        fsutil::write_json(
            &home.join(".claude.json"),
            &json!({
                "mcpServers": {
                    "blender": {"type": "stdio", "command": "C:\\a b\\blender-mcp.exe", "args": []},
                    "web": {"type": "http", "url": "https://me:pw@mcp.example.com/x?key=1",
                        "headers": {"Authorization": "secret"}},
                    "odd name": {"command": "x"},
                    "broken": {"type": "stdio"},
                },
                "projects": {"D:/planet": {"mcpServers": {
                    "unity": {"type": "http", "url": "http://localhost:8080/mcp"},
                    "blender": {"command": "other", "args": ["-x", 1]},
                }}},
            }),
        )
        .unwrap();
    }

    fn profile(agent: AgentKind, linked: bool, dir: &Path) -> Profile {
        Profile {
            name: "p".into(),
            agent,
            color: String::new(),
            config_dir: dir.to_string_lossy().into_owned(),
            linked,
        }
    }

    #[test]
    fn lists_what_is_set_up() {
        let home = TempDir::new();
        assert!(Toolbox::find(home.path()).list().is_empty());
        fill(home.path());
        let list = Toolbox::find(home.path()).list();
        let seen: Vec<(&str, &str)> = list.iter().map(|t| (&*t.id, &*t.detail)).collect();
        assert_eq!(
            seen,
            [
                ("mcp:blender", "blender-mcp.exe"),
                ("mcp:web", "mcp.example.com"),
                ("mcp:unity", "localhost:8080"),
                ("skill:blender-3d", "Build 3D models."),
            ]
        );
        assert_eq!(list[2].folder.as_deref(), Some("D:/planet"));
        let sent = serde_json::to_string(&list).unwrap();
        assert!(!sent.contains("secret") && !sent.contains("pw"), "{sent}");
    }

    #[test]
    fn a_claude_session_gets_servers_and_skills() {
        let home = TempDir::new();
        fill(home.path());
        let (tools, dir) = (Toolbox::find(home.path()), home.path().join("out"));
        let claude = profile(AgentKind::Claude, false, &home.path().join("acct"));
        let servers = |cwd: &str| -> Value {
            let args = tools.session_args(&claude, Path::new(cwd), &dir);
            assert_eq!(args[0], "--plugin-dir");
            assert!(args[1].ends_with("blender-3d"));
            assert_eq!((args.len(), &*args[2]), (4, "--mcp-config"));
            let v: Option<Value> = fsutil::read_json(Path::new(&args[3])).unwrap();
            v.unwrap()["mcpServers"].clone()
        };
        let s = servers("/elsewhere");
        assert_eq!(s["blender"]["command"], "C:\\a b\\blender-mcp.exe");
        assert!(s.get("unity").is_none() && s.get("broken").is_none());
        for cwd in ["D:/planet", "D:\\planet\\sub"] {
            let s = servers(cwd);
            assert_eq!(s["blender"]["command"], "other");
            assert_eq!(s["blender"]["args"], json!(["-x"]));
            assert!(s.get("unity").is_some() && s.get("web").is_some());
        }
        assert!(servers("D:/planets").get("unity").is_none());

        // The user's own login has them already.
        let own = profile(AgentKind::Claude, true, home.path());
        assert!(tools.session_args(&own, home.path(), &dir).is_empty());
        let aider = profile(AgentKind::Aider, false, home.path());
        assert!(tools.session_args(&aider, home.path(), &dir).is_empty());
    }

    #[test]
    fn a_codex_session_gets_servers_without_keys() {
        let home = TempDir::new();
        fill(home.path());
        let tools = Toolbox::find(home.path());
        let codex = profile(AgentKind::Codex, false, &home.path().join("cx"));
        let args = || tools.session_args(&codex, Path::new("/x"), home.path());
        assert_eq!(
            args(),
            [
                "-c",
                "mcp_servers.blender.command='C:\\a b\\blender-mcp.exe'"
            ]
        );
        std::fs::create_dir_all(home.path().join("cx")).unwrap();
        let config = "[mcp_servers.Blender]\ncommand = 'mine'\n";
        std::fs::write(home.path().join("cx/config.toml"), config).unwrap();
        assert!(args().is_empty());
    }

    #[test]
    fn codex_args_hold_nothing_for_a_shell_to_read() {
        let args = |def: Value| {
            let server = McpServer {
                name: "x".into(),
                def: clean(&def).unwrap(),
                folder: None,
                own: false,
            };
            server.codex_args()
        };
        assert_eq!(
            args(json!({"command": "npx", "args": ["-y", "a@1"]})).unwrap(),
            [
                "-c",
                "mcp_servers.x.command='npx'",
                "-c",
                "mcp_servers.x.args=['-y','a@1']"
            ]
        );
        assert!(args(json!({"command": "a", "args": ["b & c"]})).is_none());
        assert!(args(json!({"command": "a'b"})).is_none());
        assert!(args(json!({"command": "a", "env": {"K": "v"}})).is_none());
        assert!(args(json!({"url": "http://x/?a=1&b=2"})).is_none());
    }

    #[test]
    fn huddle_is_no_program_to_take_turns_in() {
        let huddle = McpServer::huddle().unwrap();
        assert_eq!(huddle.name, "huddle");
        assert!(huddle.is_huddle() && !huddle.is_program() && !huddle.is_blender());
        let exe = std::env::current_exe().unwrap();
        assert_eq!(huddle.def["command"], *exe.to_string_lossy());
        assert_eq!(huddle.def["args"], json!(["--jobs-mcp"]));
        let args = huddle.codex_args().unwrap();
        assert_eq!(args[3], "mcp_servers.huddle.args=['--jobs-mcp']");

        let home = TempDir::new();
        fill(home.path());
        let blender = Toolbox::find(home.path()).pick(&["mcp:blender".into()]);
        let blender = &blender.unwrap().servers[0];
        assert!(blender.is_program() && blender.is_blender());
    }

    #[test]
    fn picks_by_id() {
        let home = TempDir::new();
        fill(home.path());
        let tools = Toolbox::find(home.path());
        let pick = |id: &str| tools.pick(&[id.to_string()]);
        assert_eq!(
            pick("mcp:blender").unwrap().servers[0].detail(),
            "blender-mcp.exe"
        );
        assert_eq!(pick("skill:blender-3d").unwrap().skills.len(), 1);
        assert_eq!(pick("mcp:nope"), Err("mcp:nope".into()));
        assert!(pick("blender").is_err());
    }

    #[test]
    fn reads_descriptions() {
        assert_eq!(
            description("---\nname: a\ndescription: \"Hi there\"\n---\n"),
            "Hi there"
        );
        assert_eq!(
            description("---\ndescription: >\n  One\n  two\nname: a\n---\nbody"),
            "One two"
        );
        assert_eq!(description("no front matter"), "");
    }
}
