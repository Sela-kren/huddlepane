//! How full the conversations of chat bots are, in tokens.
//!
//! Claude reports it while it answers. For Codex, and for conversations from
//! before HuddlePane kept count, it is read from the end of the file in which
//! the agent keeps the conversation.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::profile::{AgentKind, Profile};

/// What an agent sends along with every message: all it remembers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotContext {
    /// Tokens.
    pub used: u64,
    /// The most that fits. `None` when the agent did not say.
    pub window: Option<u64>,
}

/// How much of the end of a file is searched. Conversations with pictures grow
/// to 100 MB; the newest count is at the end.
const TAIL: u64 = 2 * 1024 * 1024;

/// The tokens of a Claude `usage`, without those it wrote.
pub fn claude_prompt(usage: &Value) -> u64 {
    [
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ]
    .iter()
    .filter_map(|k| usage[*k].as_u64())
    .sum()
}

/// How full the conversation `session` is, as far as the agent wrote it down.
pub fn of_session(profile: &Profile, session: &str) -> Option<BotContext> {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-';
    if session.is_empty() || !session.chars().all(plain) {
        return None;
    }
    let dir = Path::new(&profile.config_dir);
    match profile.agent {
        AgentKind::Claude => {
            let name = format!("{session}.jsonl");
            let file = folders(&dir.join("projects"))
                .into_iter()
                .map(|d| d.join(&name))
                .find(|f| f.is_file())?;
            last(&file, "\"usage\"", claude_line)
        }
        AgentKind::Codex => {
            let file = codex_file(&dir.join("sessions"), &format!("{session}.jsonl"), 3)?;
            last(&file, "\"token_count\"", codex_line)
        }
        _ => None,
    }
}

/// The folders in `dir`, the last by name first.
fn folders(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    found.sort_by(|a, b| b.cmp(a));
    found
}

/// `<year>/<month>/<day>/rollout-<time>-<session>.jsonl`, newest days first.
fn codex_file(dir: &Path, end: &str, depth: usize) -> Option<PathBuf> {
    if depth > 0 {
        return folders(dir)
            .iter()
            .find_map(|d| codex_file(d, end, depth - 1));
    }
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().ends_with(end))
        })
}

/// The last line with `word` that `read` understands.
fn last(
    file: &Path,
    word: &str,
    read: impl Fn(&Value) -> Option<BotContext>,
) -> Option<BotContext> {
    let mut file = std::fs::File::open(file).ok()?;
    let size = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(TAIL))).ok()?;
    let mut bytes = Vec::new();
    file.take(TAIL).read_to_end(&mut bytes).ok()?;
    String::from_utf8_lossy(&bytes)
        .lines()
        .rev()
        .filter(|l| l.contains(word))
        .find_map(|l| read(&serde_json::from_str(l).ok()?))
}

fn claude_line(v: &Value) -> Option<BotContext> {
    if v["type"] != "assistant" || v["isSidechain"] == true {
        return None;
    }
    let usage = &v["message"]["usage"];
    let used = claude_prompt(usage) + usage["output_tokens"].as_u64().unwrap_or_default();
    // Claude writes errors down as answers without any.
    (used > 0).then_some(BotContext { used, window: None })
}

fn codex_line(v: &Value) -> Option<BotContext> {
    let info = &v["payload"]["info"];
    Some(BotContext {
        used: info["last_token_usage"]["total_tokens"].as_u64()?,
        window: info["model_context_window"].as_u64(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::testutil::TempDir;
    use serde_json::json;

    fn profile(agent: AgentKind, dir: &Path) -> Profile {
        Profile {
            name: "work".into(),
            agent,
            color: String::new(),
            config_dir: dir.to_string_lossy().into_owned(),
            linked: false,
        }
    }

    fn write(file: &Path, lines: &[Value]) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let text: Vec<String> = lines.iter().map(Value::to_string).collect();
        std::fs::write(file, text.join("\n")).unwrap();
    }

    #[test]
    fn reads_the_newest_count_of_claude() {
        let tmp = TempDir::new();
        let says = |read: u64, side: bool| {
            json!({"type": "assistant", "isSidechain": side, "message": {"usage": {
                "input_tokens": 2, "cache_creation_input_tokens": 10,
                "cache_read_input_tokens": read, "output_tokens": 8}}})
        };
        let error = json!({"type": "assistant", "message": {"usage": {
            "input_tokens": 0, "output_tokens": 0}}});
        let user = json!({"type": "user", "message": {"content": "what is \"usage\"?"}});
        write(
            &tmp.path().join("projects/b/s-1.jsonl"),
            &[
                says(100, false),
                says(980, false),
                says(5, true),
                error,
                user,
            ],
        );
        std::fs::create_dir_all(tmp.path().join("projects/c")).unwrap();
        let work = profile(AgentKind::Claude, tmp.path());
        let found = of_session(&work, "s-1").unwrap();
        assert_eq!((found.used, found.window), (1000, None));
        assert!(of_session(&work, "s-2").is_none());
        assert!(of_session(&work, "../b/s-1").is_none());
        assert!(of_session(&work, "").is_none());
    }

    #[test]
    fn reads_the_newest_count_of_codex() {
        let tmp = TempDir::new();
        let count = |n: u64| {
            json!({"type": "event_msg", "payload": {"type": "token_count", "info": {
                "total_token_usage": {"total_tokens": 99999},
                "last_token_usage": {"total_tokens": n}, "model_context_window": 258_400}}})
        };
        let limits = json!({"type": "event_msg",
            "payload": {"type": "token_count", "info": null}});
        let day = tmp.path().join("sessions/2026/12/11");
        write(
            &day.join("rollout-2026-12-11T10-00-00-t-1.jsonl"),
            &[count(5), count(13_709), limits],
        );
        std::fs::create_dir_all(tmp.path().join("sessions/2026/12/13")).unwrap();
        let found = of_session(&profile(AgentKind::Codex, tmp.path()), "t-1").unwrap();
        assert_eq!((found.used, found.window), (13_709, Some(258_400)));
    }
}
