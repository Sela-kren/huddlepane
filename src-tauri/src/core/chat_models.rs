//! The models a bot can run on, and how hard it thinks (effort).
//!
//! Claude Code takes `--model <alias>` and `--effort <level>`. Codex takes
//! `-m <model>` and `-c model_reasoning_effort=<level>`, and lists its models
//! with `codex debug models`, each with the levels it supports.

use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::error::{AppError, AppResult, ErrorCode};
use super::launch;
use super::profile::AgentKind;
use super::runner::CommandRunner;

/// One model a bot can pick.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    /// What the agent is given, such as `opus` or `gpt-6.2-sol`.
    pub id: String,
    pub name: String,
    pub description: String,
    /// The effort levels it takes, lowest first.
    pub efforts: Vec<String>,
    /// The level it uses when none is picked, when known.
    pub default_effort: Option<String>,
}

/// A bot's model and effort. `None` = what the account uses by default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BotModel {
    pub model: Option<String>,
    pub effort: Option<String>,
}

const CLAUDE_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
/// Every level either agent knows.
const EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];
const MAX_MODEL_CHARS: usize = 64;

fn claude_models() -> Vec<ModelChoice> {
    let efforts: Vec<String> = CLAUDE_EFFORTS.iter().map(|e| e.to_string()).collect();
    [
        (
            "fable",
            "Fable",
            "The most capable. Slower, and uses the most of your limit.",
        ),
        (
            "opus",
            "Opus",
            "Strong for hard work such as planning and big changes.",
        ),
        (
            "sonnet",
            "Sonnet",
            "Fast and good for everyday work. Uses less of your limit.",
        ),
        (
            "haiku",
            "Haiku",
            "The fastest, for small jobs. Uses the least of your limit.",
        ),
    ]
    .into_iter()
    .map(|(id, name, description)| ModelChoice {
        id: id.into(),
        name: name.into(),
        description: description.into(),
        efforts: efforts.clone(),
        default_effort: None,
    })
    .collect()
}

/// The models in what `codex debug models` printed, without hidden ones.
pub fn parse_codex_models(json: &str) -> Vec<ModelChoice> {
    let Ok(doc) = serde_json::from_str::<Value>(json) else {
        return Vec::new();
    };
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(str::to_string);
    let mut models: Vec<(i64, ModelChoice)> = doc
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|m| text(m, "visibility").is_none_or(|v| v == "list"))
        .filter_map(|m| {
            let id = text(m, "slug")?;
            valid_model(&id).ok()?;
            let efforts = m
                .get("supported_reasoning_levels")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|l| text(l, "effort"))
                .filter(|e| EFFORTS.contains(&e.as_str()))
                .collect();
            let priority = m
                .get("priority")
                .and_then(Value::as_i64)
                .unwrap_or(i64::MAX);
            Some((
                priority,
                ModelChoice {
                    name: text(m, "display_name").unwrap_or_else(|| id.clone()),
                    description: text(m, "description").unwrap_or_default(),
                    default_effort: text(m, "default_reasoning_level"),
                    efforts,
                    id,
                },
            ))
        })
        .collect();
    models.sort_by_key(|(p, _)| *p);
    models.into_iter().map(|(_, m)| m).collect()
}

/// The models `agent` can run on. Codex is asked; when that fails the list
/// is empty, and a bot keeps the account's own model.
pub fn models(runner: &dyn CommandRunner, agent: &AgentKind) -> Vec<ModelChoice> {
    match agent {
        AgentKind::Claude => claude_models(),
        AgentKind::Codex => codex_models(runner),
        _ => Vec::new(),
    }
}

fn codex_models(runner: &dyn CommandRunner) -> Vec<ModelChoice> {
    // Asked once per app run: it takes a moment.
    static KNOWN: Mutex<Vec<ModelChoice>> = Mutex::new(Vec::new());
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    if known.is_empty() {
        *known = ask_codex(runner);
    }
    known.clone()
}

fn ask_codex(runner: &dyn CommandRunner) -> Vec<ModelChoice> {
    let Some(bin) = runner.which("codex") else {
        return Vec::new();
    };
    // The list that comes with Codex: no network and no account needed.
    let l = launch::wrap_for_platform(
        &bin,
        ["debug", "models", "--bundled"].map(String::from).to_vec(),
    );
    let args: Vec<&str> = l.args.iter().map(String::as_str).collect();
    match runner.run_limited(&l.program, &args, &[], Duration::from_secs(20)) {
        Ok(Some(out)) if out.success() => parse_codex_models(&out.stdout),
        other => {
            tracing::warn!("codex models: {other:?}");
            Vec::new()
        }
    }
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::InvalidName, message)
}

fn valid_model(id: &str) -> AppResult<()> {
    let ok = !id.is_empty()
        && id.len() <= MAX_MODEL_CHARS
        && !id.starts_with('-')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-[]:".contains(c));
    match ok {
        true => Ok(()),
        false => Err(invalid(format!(
            "\"{id}\" is not a model name. Pick one from the list."
        ))),
    }
}

/// The arguments of Claude Code for `m`.
pub fn claude_args(m: &BotModel) -> Vec<String> {
    let m = m.for_agent(&AgentKind::Claude);
    let mut args = Vec::new();
    if let Some(model) = m.model {
        args.extend(["--model".to_string(), model]);
    }
    if let Some(effort) = m.effort {
        args.extend(["--effort".to_string(), effort]);
    }
    args
}

/// The arguments of Codex for `m`.
pub fn codex_args(m: &BotModel) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(model) = &m.model {
        args.extend(["-m".to_string(), model.clone()]);
    }
    if let Some(effort) = &m.effort {
        // Not valid TOML, so Codex reads it as text: no quotes for a shell to eat.
        args.extend(["-c".to_string(), format!("model_reasoning_effort={effort}")]);
    }
    args
}

impl BotModel {
    /// Blank values mean the account's default.
    pub fn new(model: Option<&str>, effort: Option<&str>) -> AppResult<Self> {
        let filled = |s: Option<&str>| {
            s.map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let (model, effort) = (filled(model), filled(effort).map(|e| e.to_lowercase()));
        if let Some(m) = &model {
            valid_model(m)?;
        }
        if let Some(e) = &effort
            && !EFFORTS.contains(&e.as_str())
        {
            return Err(invalid(format!(
                "\"{e}\" is not an effort level. Pick one from the list."
            )));
        }
        Ok(Self { model, effort })
    }

    /// The levels Claude Code takes. Codex ones like `ultra` are dropped for it.
    pub fn for_agent(&self, agent: &AgentKind) -> Self {
        let effort = match agent {
            AgentKind::Claude => self
                .effort
                .clone()
                .filter(|e| CLAUDE_EFFORTS.contains(&e.as_str())),
            _ => self.effort.clone(),
        };
        Self {
            model: self.model.clone(),
            effort,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_codex_list_in_order_without_hidden_models() {
        let json = r#"{"models":[
            {"slug":"b","display_name":"B","priority":2,"visibility":"list",
             "default_reasoning_level":"medium",
             "supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"weird"}]},
            {"slug":"hidden","visibility":"hide","priority":0},
            {"slug":"a","display_name":"A","description":"Fast","priority":1,"visibility":"list"},
            {"slug":"--bad","priority":0}
        ]}"#;
        let models = parse_codex_models(json);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
        assert_eq!(models[0].description, "Fast");
        assert_eq!(models[1].efforts, ["low", "medium"]);
        assert_eq!(models[1].default_effort.as_deref(), Some("medium"));
        assert!(parse_codex_models("not json").is_empty());
    }

    #[test]
    fn checks_what_a_bot_is_given() {
        let m = BotModel::new(Some(" opus "), Some("HIGH")).unwrap();
        assert_eq!(m.model.as_deref(), Some("opus"));
        assert_eq!(m.effort.as_deref(), Some("high"));
        assert_eq!(BotModel::new(Some(""), None).unwrap(), BotModel::default());
        assert!(BotModel::new(Some("--dangerously"), None).is_err());
        assert!(BotModel::new(Some("a b"), None).is_err());
        assert!(BotModel::new(None, Some("huge")).is_err());
        let codex = BotModel::new(None, Some("ultra")).unwrap();
        assert_eq!(codex.for_agent(&AgentKind::Claude).effort, None);
        assert_eq!(
            codex.for_agent(&AgentKind::Codex).effort.as_deref(),
            Some("ultra")
        );
    }

    #[test]
    fn claude_has_its_models() {
        let ids: Vec<String> = claude_models().into_iter().map(|m| m.id).collect();
        assert_eq!(ids, ["fable", "opus", "sonnet", "haiku"]);
    }
}
