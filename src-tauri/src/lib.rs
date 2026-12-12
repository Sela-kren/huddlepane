//! HuddlePane: Tauri shell around the Tauri-free [`core`].
//!
//! Entry points (dispatched by `main.rs` before Tauri starts):
//! - [`run`]: the GUI.
//! - [`run_host_cli`]: `agentdeck --host`, the native session host daemon.
//! - [`run_hook_cli`]: `agentdeck hook <event>`, the Claude Code hook handler.
//! - [`run_jobs_mcp`]: `agentdeck --jobs-mcp`, the MCP server that runs long
//!   Blender work for chat bots, and [`run_jobs_keep`], which watches one job.

pub mod commands;
pub mod core;

use std::sync::Arc;

use tauri::{AppHandle, Emitter};

use crate::core::chat::ChatLiveEvent;
use crate::core::config::AppPaths;
use crate::core::session::{PtyExitEvent, SessionStatusEvent, events};
use crate::core::{Core, CoreConfig, EventSink};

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

    fn chat_changed(&self, id: Option<&str>) {
        let payload = serde_json::json!({ "id": id });
        if let Err(err) = self.0.emit(events::CHAT_CHANGED, payload) {
            tracing::warn!("emit {} failed: {err}", events::CHAT_CHANGED);
        }
    }

    fn chat_live(&self, event: &ChatLiveEvent) {
        if let Err(err) = self.0.emit(events::CHAT_LIVE, event) {
            tracing::warn!("emit {} failed: {err}", events::CHAT_LIVE);
        }
    }

    fn machines_changed(&self) {
        if let Err(err) = self.0.emit(events::MACHINES_CHANGED, ()) {
            tracing::warn!("emit {} failed: {err}", events::MACHINES_CHANGED);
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

/// Log to `<data root>/logs/host.log` (the host has no console). The file
/// is truncated when it grows past 5 MB.
fn init_host_logging(paths: &AppPaths) {
    use tracing_subscriber::EnvFilter;
    let _ = std::fs::create_dir_all(paths.logs_dir());
    let file_path = paths.logs_dir().join("host.log");
    let too_big = std::fs::metadata(&file_path).is_ok_and(|m| m.len() > 5 * 1024 * 1024);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(!too_big)
        .write(true)
        .truncate(too_big)
        .open(&file_path);
    let filter =
        EnvFilter::try_from_env("AGENTDECK_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    match file {
        Ok(file) => {
            let _ = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_ansi(false)
                .with_writer(std::sync::Mutex::new(file))
                .try_init();
        }
        Err(_) => init_tracing(),
    }
}

/// Start the GUI.
pub fn run() {
    init_tracing();
    #[cfg(unix)]
    crate::core::launch::import_login_shell_path();
    let app = tauri::Builder::default()
        // First: a second `agentdeck` (GUI) focuses this window and exits
        // before it creates a Core, so it never starts or talks to a host.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = tauri::Manager::get_webview_window(app, "main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let paths = AppPaths::resolve()?;
            let core = Core::new(
                CoreConfig::production(paths),
                Arc::new(TauriEvents(app.handle().clone())),
            )?;
            core.start_background();
            tauri::Manager::manage(app, core);
            commands::notify::init(app.handle());
            Ok(())
        })
        .on_page_load(|webview, payload| {
            // A (re)loaded page starts with no terminals. Attachments of the
            // previous page would otherwise keep streaming into dead channel
            // callbacks and, as the oldest attachments, swallow the terminal
            // queries the new page should answer.
            if payload.event() == tauri::webview::PageLoadEvent::Started
                && let Some(core) = tauri::Manager::try_state::<Core>(webview)
            {
                core.detach_all();
            }
        })
        .on_window_event(|window, event| {
            // Closing a window detaches its terminals; sessions keep running.
            if let tauri::WindowEvent::Destroyed = event
                && let Some(core) = tauri::Manager::try_state::<Core>(window)
            {
                core.detach_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::profile::profiles_list,
            commands::profile::profile_add,
            commands::profile::agents_detect,
            commands::profile::profile_link,
            commands::profile::profile_rename,
            commands::profile::profile_delete,
            commands::session::sessions_list,
            commands::session::session_create,
            commands::session::session_stop,
            commands::session::session_restart,
            commands::session::session_rename,
            commands::session::session_remove,
            commands::remote::machines_list,
            commands::remote::machine_save,
            commands::remote::machine_delete,
            commands::remote::machine_test,
            commands::remote::machine_reconnect,
            commands::remote::remote_session_create,
            commands::pty::pty_attach,
            commands::pty::pty_write,
            commands::pty::pty_resize,
            commands::pty::pty_detach,
            commands::layout::layout_load,
            commands::layout::layout_save,
            commands::layout::settings_get,
            commands::layout::settings_set,
            commands::system::env_check,
            commands::system::tools_list,
            commands::system::git_info,
            commands::system::open_folder,
            commands::system::open_url,
            commands::system::pick_folder,
            commands::notify::notify_show,
            commands::notify::window_focused,
            commands::chat::bots_list,
            commands::chat::bot_save,
            commands::chat::bot_models,
            commands::chat::chat_set_cleanup,
            commands::chat::chat_terminal,
            commands::chat::bot_delete,
            commands::chat::chats_list,
            commands::chat::chat_get,
            commands::chat::chat_create,
            commands::chat::chat_update,
            commands::chat::chat_delete,
            commands::chat::chat_send,
            commands::chat::chat_stop,
            commands::chat::chat_image,
            commands::chat::chat_image_add,
            commands::chat::chat_task,
            commands::chat::chat_answer,
            commands::chat::chat_clear,
            commands::chat::chat_compact,
            commands::chat::chat_continue,
        ])
        .build(tauri::generate_context!())
        .expect("error while building HuddlePane");
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event
            && let Some(core) = tauri::Manager::try_state::<Core>(handle)
        {
            core.detach_all();
            core.chats().stop_all();
            core.stop_background();
        }
    });
}

/// `agentdeck --host`. Returns the process exit code.
pub fn run_host_cli() -> i32 {
    let paths = match AppPaths::resolve() {
        Ok(p) => p,
        Err(err) => {
            init_tracing();
            tracing::error!("host: {err}");
            return 1;
        }
    };
    init_host_logging(&paths);
    match crate::core::host::run_host(&paths) {
        Ok(()) => 0,
        Err(err) => {
            tracing::error!("host: {err}");
            1
        }
    }
}

/// `agentdeck --host-running` (`stop == false`) and `agentdeck --stop-host`
/// (`stop == true`), used by the Windows installer before it replaces the
/// executable, which a running host keeps locked.
///
/// Exit codes: 0 = a host is running (`--host-running`) or was stopped
/// (`--stop-host`); 1 = no host is running; 2 = the host could not be
/// stopped. `--stop-host` ends every running session.
pub fn run_stop_host_cli(stop: bool) -> i32 {
    use crate::core::host_client::{HostLauncher, NativeHostBackend};
    let Ok(paths) = AppPaths::resolve() else {
        return 1;
    };
    let backend = NativeHostBackend::new(paths, HostLauncher::Never);
    let Some(info) = backend.running_host() else {
        return 1;
    };
    if !stop {
        return 0;
    }
    if let Err(err) = backend.shutdown_host(true) {
        eprintln!("agentdeck: could not stop the session host: {err}");
        return 2;
    }
    if crate::core::fsutil::wait_for_exit(info.pid, std::time::Duration::from_secs(10)) {
        0
    } else {
        eprintln!(
            "agentdeck: the session host (pid {}) did not exit",
            info.pid
        );
        2
    }
}

/// `agentdeck hook <event>`. Returns the process exit code.
///
/// Always 0, and never writes to stdout: Claude Code treats exit code 2 as
/// "block this action" and adds the stdout of some hooks to the model
/// context. Problems are reported on stderr only when `AGENTDECK_LOG` is
/// set.
pub fn run_hook_cli(event: Option<&str>) -> i32 {
    let verbose = std::env::var_os("AGENTDECK_LOG").is_some();
    let Some(event) = event else {
        if verbose {
            eprintln!("usage: agentdeck hook <stop|notification|user-prompt-submit|...>");
        }
        return 0;
    };
    let session = std::env::var(crate::core::hook::SESSION_ENV).ok();
    let mut stdin = std::io::stdin().lock();
    let result = AppPaths::resolve()
        .and_then(|paths| crate::core::hook::run_hook(&paths, event, &mut stdin, session));
    if let Err(err) = result
        && verbose
    {
        eprintln!("agentdeck hook: {err}");
    }
    0
}

/// `agentdeck --jobs-mcp`: HuddlePane's own MCP server for chat bots, on
/// stdin and stdout. Returns the process exit code. Never prints anything
/// else to stdout, which is the protocol.
pub fn run_jobs_mcp() -> i32 {
    match AppPaths::resolve() {
        Ok(paths) => crate::core::jobs::run_server(paths.root.join("jobs")),
        Err(err) => {
            eprintln!("agentdeck --jobs-mcp: {err}");
            1
        }
    }
}

/// `agentdeck --jobs-keep <dir>`: run the background job in `dir` until it
/// ends. Started by [`run_jobs_mcp`].
pub fn run_jobs_keep(dir: Option<std::ffi::OsString>) -> i32 {
    match dir {
        Some(dir) => crate::core::jobs::keep(std::path::Path::new(&dir)),
        None => 1,
    }
}
