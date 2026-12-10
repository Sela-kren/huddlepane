//! Real end-to-end test of the native host: an in-process host on a random
//! loopback port with real PTYs (ConPTY on Windows), driven through the
//! GUI-side client (`NativeHostBackend`).
//!
//! Flow: create a shell session, attach, see output, detach, re-attach and
//! get the replay, two simultaneous attachments, kill; plus a short-lived
//! command whose exit stays visible (alive=false, exit code, replay).

use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use agentdeck_lib::core::backend::{
    BackendSpawn, HostLauncher, NativeHostBackend, SessionBackend, SessionStream,
};
use agentdeck_lib::core::config::AppPaths;
use agentdeck_lib::core::host::{HostOptions, HostThread};
use agentdeck_lib::core::pty::{PortablePtyBackend, PtySize};
use agentdeck_lib::core::testutil::TempDir;

fn shell() -> (String, Vec<String>) {
    if cfg!(windows) {
        let comspec =
            std::env::var("ComSpec").unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".into());
        (comspec, vec!["/d".into(), "/q".into()])
    } else {
        ("/bin/sh".into(), vec![])
    }
}

fn one_shot(text: &str) -> (String, Vec<String>) {
    if cfg!(windows) {
        let (cmd, _) = shell();
        (cmd, vec!["/d".into(), "/c".into(), format!("echo {text}")])
    } else {
        ("/bin/sh".into(), vec!["-c".into(), format!("echo {text}")])
    }
}

/// Pump a stream's reader into a channel of accumulated text.
fn pump(stream: &mut Box<dyn SessionStream>) -> Receiver<Vec<u8>> {
    let mut reader = stream.take_reader().expect("reader");
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    rx
}

/// Wait until the accumulated output contains `needle`. Returns all output.
fn wait_for(rx: &Receiver<Vec<u8>>, acc: &mut Vec<u8>, needle: &str, secs: u64) -> String {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        let text = String::from_utf8_lossy(acc).into_owned();
        if text.contains(needle) {
            return text;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(
            !left.is_zero(),
            "timed out waiting for {needle:?}; got:\n{text}"
        );
        match rx.recv_timeout(left) {
            Ok(chunk) => acc.extend(chunk),
            Err(_) => panic!("stream ended or timed out waiting for {needle:?}; got:\n{text}"),
        }
    }
}

/// Wait for EOF on the stream (session exited or detached).
fn wait_eof(rx: &Receiver<Vec<u8>>, acc: &mut Vec<u8>, secs: u64) {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(!left.is_zero(), "no EOF");
        match rx.recv_timeout(left) {
            Ok(chunk) => acc.extend(chunk),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => panic!("no EOF"),
        }
    }
}

#[test]
fn native_host_end_to_end() {
    let tmp = TempDir::new();
    let paths = AppPaths::at(tmp.path().join("home"));
    let host = HostThread::start(&paths, Arc::new(PortablePtyBackend), HostOptions::default())
        .expect("host starts");
    let client = NativeHostBackend::new(paths.clone(), HostLauncher::Never);
    let cwd: PathBuf = tmp.path().to_path_buf();

    // 1. Long-lived shell session.
    let (program, args) = shell();
    client
        .create(&BackendSpawn {
            backend_name: "agentdeck-it-shell".into(),
            program,
            args,
            env: vec![("AGENTDECK_SESSION".into(), "it-1".into())],
            cwd: cwd.clone(),
            size: PtySize {
                cols: 100,
                rows: 30,
            },
        })
        .expect("create");
    assert!(client.exists("agentdeck-it-shell").unwrap());

    // Let the shell start with nobody attached (exercises the host's own
    // answer to ConPTY's cursor position request).
    std::thread::sleep(Duration::from_millis(800));

    // 2. Attach, run a command, see its output.
    let mut a = client
        .attach(
            "agentdeck-it-shell",
            PtySize {
                cols: 100,
                rows: 30,
            },
        )
        .expect("attach");
    let rx = pump(&mut a);
    let mut acc = Vec::new();
    a.write(b"echo marker-%AGENTDECK_SESSION%-$AGENTDECK_SESSION\r")
        .unwrap();
    let marker = if cfg!(windows) {
        "marker-it-1-$AGENTDECK_SESSION"
    } else {
        "marker-%AGENTDECK_SESSION%-it-1"
    };
    wait_for(&rx, &mut acc, marker, 20);
    a.resize(PtySize {
        cols: 120,
        rows: 40,
    })
    .unwrap();

    // 3. A second simultaneous attachment sees the replay and live output.
    let mut b = client
        .attach(
            "agentdeck-it-shell",
            PtySize {
                cols: 120,
                rows: 40,
            },
        )
        .expect("second attach");
    let rx_b = pump(&mut b);
    let mut acc_b = Vec::new();
    wait_for(&rx_b, &mut acc_b, marker, 20);
    a.write(b"echo second-line\r").unwrap();
    wait_for(&rx, &mut acc, "second-line", 20);
    wait_for(&rx_b, &mut acc_b, "second-line", 20);

    // 4. Detach both: the session survives.
    a.detach().unwrap();
    wait_eof(&rx, &mut acc, 10);
    b.detach().unwrap();
    wait_eof(&rx_b, &mut acc_b, 10);
    let list = client.list().unwrap();
    let s = list
        .iter()
        .find(|s| s.backend_name == "agentdeck-it-shell")
        .unwrap();
    assert!(s.alive, "session survives detach");
    assert!(s.env.contains(&("AGENTDECK_SESSION".into(), "it-1".into())));

    // 5. Re-attach: replay contains the earlier output.
    let mut c = client
        .attach(
            "agentdeck-it-shell",
            PtySize {
                cols: 100,
                rows: 30,
            },
        )
        .expect("re-attach");
    let rx_c = pump(&mut c);
    let mut acc_c = Vec::new();
    wait_for(&rx_c, &mut acc_c, "second-line", 20);

    // 6. Kill: the attachment gets the stop notice and EOF; the session is gone.
    client.kill("agentdeck-it-shell").unwrap();
    wait_eof(&rx_c, &mut acc_c, 15);
    assert!(String::from_utf8_lossy(&acc_c).contains("Session stopped"));
    assert!(!client.exists("agentdeck-it-shell").unwrap());

    // 7. Short-lived command: exits, stays listed as not alive with its code,
    //    and attaching replays its output plus the exit notice.
    let (program, args) = one_shot("one-shot-output");
    client
        .create(&BackendSpawn {
            backend_name: "agentdeck-it-once".into(),
            program,
            args,
            env: vec![],
            cwd: cwd.clone(),
            size: PtySize::default(),
        })
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    let info = loop {
        let list = client.list().unwrap();
        if let Some(s) = list
            .iter()
            .find(|s| s.backend_name == "agentdeck-it-once" && !s.alive)
        {
            break s.clone();
        }
        assert!(Instant::now() < deadline, "one-shot never exited: {list:?}");
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(info.exit_code, Some(0));
    let mut d = client
        .attach("agentdeck-it-once", PtySize::default())
        .unwrap();
    let rx_d = pump(&mut d);
    let mut acc_d = Vec::new();
    wait_eof(&rx_d, &mut acc_d, 10);
    let text = String::from_utf8_lossy(&acc_d);
    assert!(text.contains("one-shot-output"), "{text}");
    assert!(text.contains("Process exited with code 0"), "{text}");

    // 8. Create replaces the dead session with the same name.
    let (program, args) = one_shot("again");
    client
        .create(&BackendSpawn {
            backend_name: "agentdeck-it-once".into(),
            program,
            args,
            env: vec![],
            cwd,
            size: PtySize::default(),
        })
        .unwrap();

    client.shutdown_host(true).unwrap();
    host.stop();
    assert!(!paths.host_file().exists());
}
