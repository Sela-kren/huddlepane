// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Dispatch the non-GUI entry points BEFORE Tauri starts, so the host
    // daemon and the hook handler never create a window or a webview.
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    match first.as_ref().and_then(|a| a.to_str()) {
        Some("--host") => std::process::exit(agentdeck_lib::run_host_cli()),
        Some("--host-running") => std::process::exit(agentdeck_lib::run_stop_host_cli(false)),
        Some("--stop-host") => std::process::exit(agentdeck_lib::run_stop_host_cli(true)),
        Some("--jobs-mcp") => std::process::exit(agentdeck_lib::run_jobs_mcp()),
        Some("--jobs-keep") => std::process::exit(agentdeck_lib::run_jobs_keep(args.next())),
        Some("hook") => {
            let event = args.next();
            let event = event.as_ref().and_then(|a| a.to_str());
            std::process::exit(agentdeck_lib::run_hook_cli(event))
        }
        _ => agentdeck_lib::run(),
    }
}
