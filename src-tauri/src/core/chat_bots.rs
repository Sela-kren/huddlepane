//! [`BotRunner`] that runs every bot with the agent of its account.

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use super::chat::{BotRunner, BotTurn, Reply, TurnError, TurnHost};
use super::chat_claude::ClaudeBotRunner;
use super::chat_codex::CodexBotRunner;
use super::profile::AgentKind;
use super::runner::CommandRunner;

pub struct AgentBots {
    claude: ClaudeBotRunner,
    codex: CodexBotRunner,
}

impl AgentBots {
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self {
            claude: ClaudeBotRunner::new(Arc::clone(&runner)),
            codex: CodexBotRunner::new(runner),
        }
    }
}

impl BotRunner for AgentBots {
    fn reply(
        &self,
        turn: &BotTurn,
        cancel: &AtomicBool,
        host: &dyn TurnHost,
    ) -> Result<Reply, TurnError> {
        match turn.profile.agent {
            AgentKind::Claude => self.claude.reply(turn, cancel, host),
            AgentKind::Codex => self.codex.reply(turn, cancel, host),
            _ => Err(TurnError::Failed(format!(
                "The account \"{}\" cannot be a chat bot. Edit the bot and pick another account.",
                turn.profile.name
            ))),
        }
    }
}
