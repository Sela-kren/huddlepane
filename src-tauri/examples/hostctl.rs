//! Developer tool: drive the native session host without the GUI, through
//! the same client and detached-start code the GUI uses.
//!
//! ```text
//! AGENTDECK_HOME=<dir> cargo run --example hostctl -- <agentdeck exe> <command> ...
//!   ensure                          start the host detached if needed, print host.json
//!   create <name> <program> [args]  create a session (cwd = current dir)
//!   list                            list sessions (with cwd and the env HuddlePane set)
//!   attach <name> <secs> [input]    attach, send input (\r appended), print output
//!   kill <name>                     kill a session
//!   shutdown [force]                ask the host to exit
//! ```

use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use agentdeck_lib::core::backend::{BackendSpawn, HostLauncher, NativeHostBackend, SessionBackend};
use agentdeck_lib::core::config::AppPaths;
use agentdeck_lib::core::error::AppResult;
use agentdeck_lib::core::host::read_host_info;
use agentdeck_lib::core::pty::PtySize;
use agentdeck_lib::core::status::strip_ansi;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 2 {
        eprintln!("usage: hostctl <agentdeck exe> <ensure|create|list|attach|kill|shutdown> ...");
        std::process::exit(2);
    }
    if let Err(err) = run(&args) {
        eprintln!("error [{}]: {}", err.code.as_str(), err.message);
        std::process::exit(1);
    }
}

fn run(args: &[String]) -> AppResult<()> {
    let paths = AppPaths::resolve()?;
    let client = NativeHostBackend::new(paths.clone(), HostLauncher::Exe(PathBuf::from(&args[0])));
    let rest = &args[2..];
    match args[1].as_str() {
        "ensure" => {
            let info = client.ensure_running()?;
            println!("host running: port {} pid {}", info.port, info.pid);
            println!("host version: {:?}", client.host_version());
            println!("host.json: {:?}", read_host_info(&paths)?);
        }
        "create" => {
            client.create(&BackendSpawn {
                backend_name: rest[0].clone(),
                program: rest[1].clone(),
                args: rest[2..].to_vec(),
                env: vec![("AGENTDECK_SESSION".into(), format!("manual-{}", rest[0]))],
                cwd: std::env::current_dir()?,
                size: PtySize {
                    cols: 100,
                    rows: 30,
                },
            })?;
            println!("created {}", rest[0]);
        }
        "list" => {
            for s in client.list()? {
                println!(
                    "{} alive={} exit={:?} created={:?} last_output_ms={:?} cwd={:?}",
                    s.backend_name, s.alive, s.exit_code, s.created, s.last_output_ms, s.cwd
                );
                for (k, v) in &s.env {
                    println!("    {k}={v}");
                }
            }
        }
        "attach" => {
            let secs: u64 = rest[1].parse().unwrap_or(3);
            let mut stream = client.attach(
                &rest[0],
                PtySize {
                    cols: 100,
                    rows: 30,
                },
            )?;
            let mut reader = stream.take_reader().expect("reader");
            let (tx, rx) = std::sync::mpsc::channel::<Option<Vec<u8>>>();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => {
                            let _ = tx.send(None);
                            break;
                        }
                        Ok(n) => {
                            let _ = tx.send(Some(buf[..n].to_vec()));
                        }
                    }
                }
            });
            println!("--- attached (pid {}) ---", std::process::id());
            let start = Instant::now();
            let mut sent = false;
            let mut all = Vec::new();
            while start.elapsed() < Duration::from_secs(secs) {
                if !sent && start.elapsed() > Duration::from_millis(1500) {
                    if let Some(input) = rest.get(2) {
                        stream.write(format!("{input}\r").as_bytes())?;
                    }
                    sent = true;
                }
                match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(Some(chunk)) => all.extend(chunk),
                    Ok(None) => {
                        println!("[stream ended]");
                        break;
                    }
                    Err(_) => {}
                }
            }
            let text = strip_ansi(&String::from_utf8_lossy(&all));
            let mut out = std::io::stdout().lock();
            for line in text.lines().filter(|l| !l.trim().is_empty()) {
                let _ = writeln!(out, "| {line}");
            }
            println!("--- {} bytes received ---", all.len());
        }
        "kill" => {
            client.kill(&rest[0])?;
            println!("killed {}", rest[0]);
        }
        "shutdown" => {
            client.shutdown_host(rest.first().is_some_and(|f| f == "force"))?;
            println!("shutdown requested");
        }
        other => eprintln!("unknown command {other}"),
    }
    Ok(())
}
