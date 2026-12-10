//! AgentDeck: Tauri shell around the Tauri-free [`core`].
//!
//! Entry points (dispatched by `main.rs` before Tauri starts):
//! - [`run`]: the GUI.
//! - [`run_host_cli`]: `agentdeck --host`, the native session host daemon.
//! - [`run_hook_cli`]: `agentdeck hook <event>`, the Claude Code hook handler.

pub mod commands;
pub mod core;

use std::sync::Arc;

use tauri::{AppHandle, Emitter};

use crate::core::config::AppPaths;
use crate::core::runner::SystemRunner;
use crate::core::session::{PtyExitEvent, SessionStatusEvent, events};
use crate::core::{Core, EventSink};

/// [`EventSink`] backed by Tauri's global event bus.
struct TauriEvents(AppHandle);

impl EventSink for TauriEvents {
    fn session_status(&self, event: &SessionStatusEvent) {
        if let Err(err) = self.0.emit(events::SESSION_STATUS, event) {
            tracing::warn!("emit {} failed: {err}", events::SESSION_STATUS);
        }
    }

    fn sessions_changed(&self) {
        if let Err(err) = self.0.emit(events::SESSIONS_CHANGED, ()) {
            tracing::warn!("emit {} failed: {err}", events::SESSIONS_CHANGED);
        }
    }

    fn pty_exit(&self, event: &PtyExitEvent) {
        if let Err(err) = self.0.emit(events::PTY_EXIT, event) {
            tracing::warn!("emit {} failed: {err}", events::PTY_EXIT);
        }
    }
}

fn init_tracing() {
    use tracing_subscriber::EnvFilter;
    let filter =
        EnvFilter::try_from_env("AGENTDECK_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();
}

/// Start the GUI.
pub fn run() {
    init_tracing();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let paths = AppPaths::resolve()?;
            let core = Core::new(
                paths,
                Arc::new(SystemRunner),
                Arc::new(TauriEvents(app.handle().clone())),
            );
            tauri::Manager::manage(app, core);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::profile::profiles_list,
            commands::profile::profile_add,
            commands::profile::profile_rename,
            commands::profile::profile_delete,
            commands::session::sessions_list,
            commands::session::session_create,
            commands::session::session_stop,
            commands::session::session_restart,
            commands::session::session_rename,
            commands::session::session_remove,
            commands::pty::pty_attach,
            commands::pty::pty_write,
            commands::pty::pty_resize,
            commands::pty::pty_detach,
            commands::layout::layout_load,
            commands::layout::layout_save,
            commands::layout::settings_get,
            commands::layout::settings_set,
            commands::system::env_check,
            commands::system::git_info,
            commands::system::open_folder,
            commands::system::pick_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AgentDeck");
}

/// `agentdeck --host`. Returns the process exit code.
pub fn run_host_cli() -> i32 {
    init_tracing();
    let result = AppPaths::resolve().and_then(|paths| crate::core::host::run_host(&paths));
    match result {
        Ok(()) => 0,
        Err(err) => {
            tracing::error!("host: {err}");
            1
        }
    }
}

/// `agentdeck hook <event>`. Returns the process exit code.
///
/// Always returns 0 unless the event name is unknown, so a hook problem never
/// interrupts the agent. Errors go to stderr.
pub fn run_hook_cli(event: Option<&str>) -> i32 {
    let Some(event) = event else {
        eprintln!("usage: agentdeck hook <stop|notification|user-prompt-submit|...>");
        return 2;
    };
    if crate::core::hook::HookEvent::parse(event).is_none() {
        eprintln!("agentdeck hook: unknown event \"{event}\"");
        return 2;
    }
    let session = std::env::var(crate::core::hook::SESSION_ENV).ok();
    let mut stdin = std::io::stdin().lock();
    let result = AppPaths::resolve()
        .and_then(|paths| crate::core::hook::run_hook(&paths, event, &mut stdin, session));
    if let Err(err) = result {
        eprintln!("agentdeck hook: {err}");
    }
    0
}
