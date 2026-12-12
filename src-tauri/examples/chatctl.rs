//! Developer tool: run a real direct chat and a real group chat between bots
//! of two Claude accounts, without the GUI.
//!
//! ```text
//! cargo run --example chatctl -- <account> <account>
//! ```
//!
//! Chats and bots live in a temp folder that is removed afterwards. The
//! accounts are the real profiles of `~/.agentdeck` (only their folder is
//! passed to `claude`), so every reply uses their plan limits. Each chat is
//! stopped after a few replies.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use agentdeck_lib::core::NoopEvents;
use agentdeck_lib::core::chat::{
    BotModel, BotRights, BotRunner, BotTurn, ChatKind, ChatService, ChatState, CreateChatRequest,
    MessageKind, Reply, TurnError, TurnHost,
};
use agentdeck_lib::core::chat_claude::ClaudeBotRunner;
use agentdeck_lib::core::config::AppPaths;
use agentdeck_lib::core::error::AppResult;
use agentdeck_lib::core::profile::{AgentKind, ProfileStore};
use agentdeck_lib::core::runner::SystemRunner;

const MAX_REPLIES: usize = 4;

/// The real runner, with each account's folder taken from the real data root.
struct RealAccounts {
    root: AppPaths,
    claude: ClaudeBotRunner,
}

impl BotRunner for RealAccounts {
    fn reply(
        &self,
        turn: &BotTurn,
        cancel: &AtomicBool,
        host: &dyn TurnHost,
    ) -> Result<Reply, TurnError> {
        let mut turn = turn.clone();
        let dir = self.root.profile_dir(&turn.profile.name);
        turn.profile.config_dir = dir.to_string_lossy().into_owned();
        self.claude.reply(&turn, cancel, host)
    }
}

fn talk(svc: &ChatService, req: CreateChatRequest, text: &str) -> AppResult<()> {
    let id = svc.chat_create(req)?.summary.id;
    println!("\n== {} ==", svc.chat_get(&id)?.summary.name);
    svc.chat_send(&id, text, &[])?;
    let deadline = Instant::now() + Duration::from_secs(180);
    let mut shown = 0;
    let mut stopped = false;
    loop {
        let chat = svc.chat_get(&id)?;
        for m in &chat.messages[shown..] {
            println!("{}: {}", m.name, m.text);
        }
        shown = chat.messages.len();
        if chat.summary.state != ChatState::Working {
            println!("({:?})", chat.summary.state);
            return Ok(());
        }
        let replies = chat.messages.iter().filter(|m| m.kind == MessageKind::Bot);
        if !stopped && (replies.count() >= MAX_REPLIES || Instant::now() > deadline) {
            svc.chat_stop(&id, None)?;
            stopped = true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn run(home: &PathBuf, a: &str, b: &str) -> AppResult<()> {
    let root = AppPaths::resolve()?;
    for name in [a, b] {
        if !root.profile_dir(name).is_dir() {
            eprintln!("chatctl: no account named {name}");
            std::process::exit(2);
        }
    }
    let paths = AppPaths::at(home);
    paths.ensure()?;
    let profiles = Arc::new(ProfileStore::load(paths.clone())?);
    profiles.add(a, AgentKind::Claude, "#d97757")?;
    if a != b {
        profiles.add(b, AgentKind::Claude, "#e2c08d")?;
    }
    let svc = ChatService::load(
        paths,
        profiles,
        Arc::new(NoopEvents),
        Arc::new(RealAccounts {
            root,
            claude: ClaudeBotRunner::new(Arc::new(SystemRunner)),
        }),
        home.clone(),
    );
    let coder = svc.bot_save(
        None,
        "Coder",
        "Writes code",
        a,
        BotRights::default(),
        &[],
        &BotModel::default(),
    )?;
    let reviewer = svc.bot_save(
        None,
        "Reviewer",
        "Finds bugs in code",
        b,
        BotRights::default(),
        &[],
        &BotModel::default(),
    )?;
    let chat = |kind, name: &str| CreateChatRequest {
        kind,
        name: Some(name.to_string()),
        cwd: None,
        bot_ids: vec![coder.id.clone(), reviewer.id.clone()],
    };
    talk(
        &svc,
        chat(ChatKind::Direct, "Direct"),
        "Agree on one name for a to-do app. One short sentence each, then end.",
    )?;
    talk(
        &svc,
        chat(ChatKind::Group, "Group"),
        "Coder, write a one-line JavaScript function isEven(n), then ask Reviewer to check it. \
         Reviewer, answer in one sentence.",
    )
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [a, b] = args.as_slice() else {
        eprintln!("usage: chatctl <account> <account>");
        std::process::exit(2);
    };
    let home = std::env::temp_dir().join(format!("agentdeck-chatctl-{}", std::process::id()));
    let result = run(&home, a, b);
    let _ = std::fs::remove_dir_all(&home);
    if let Err(err) = result {
        eprintln!("chatctl: {err}");
        std::process::exit(1);
    }
}
