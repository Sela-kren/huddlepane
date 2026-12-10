//! Small filesystem helpers shared by the stores: atomic writes and JSON
//! files that may be missing.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;

use super::error::AppResult;

fn temp_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let rand = uuid::Uuid::new_v4().simple().to_string();
    path.with_file_name(format!(".{name}.{}.tmp", &rand[..12]))
}

/// Write `data` to `path` atomically: write a temp file in the same dir,
/// flush it, then rename it over `path`. Readers see either the old or the
/// new content, never a torn file.
pub fn write_atomic(path: &Path, data: &[u8]) -> AppResult<()> {
    write_atomic_impl(path, data, false)
}

/// Like [`write_atomic`] but the file is readable by the current user only
/// (mode 0600 on Unix). On Windows the file inherits the ACL of its folder;
/// `~/.agentdeck` lives in the user profile, which is private to the user.
pub fn write_private(path: &Path, data: &[u8]) -> AppResult<()> {
    write_atomic_impl(path, data, true)
}

fn write_atomic_impl(path: &Path, data: &[u8], private: bool) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = temp_path(path);
    let result = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            if private {
                opts.mode(0o600);
            }
        }
        #[cfg(not(unix))]
        let _ = private;
        let mut file = opts.open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        rename_retry(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(result?)
}

/// `rename` that retries briefly: on Windows a rename over a file that
/// another process has open (a reader, an antivirus scan) fails with
/// "access denied" for a moment.
fn rename_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last = None;
    for attempt in 0..20 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last = Some(err);
                std::thread::sleep(std::time::Duration::from_millis(5 * (attempt + 1)));
            }
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

/// Serialize `value` as pretty JSON and write it atomically.
pub fn write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> AppResult<()> {
    let mut text = serde_json::to_vec_pretty(value)?;
    text.push(b'\n');
    write_atomic(path, &text)
}

/// Read and parse a JSON file; `Ok(None)` when it does not exist.
pub fn read_json<T: DeserializeOwned>(path: &Path) -> AppResult<Option<T>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// Wait until process `pid` has exited, up to `timeout`. True when it is
/// gone (or never existed).
pub fn wait_for_exit(pid: u32, timeout: std::time::Duration) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
        };
        // SAFETY: FFI with plain values; a null handle means the process is
        // gone or inaccessible, which we treat as gone.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            return true;
        }
        let ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX);
        // SAFETY: `handle` is a valid process handle we own.
        let r = unsafe { WaitForSingleObject(handle, ms) };
        // SAFETY: as above.
        unsafe { CloseHandle(handle) };
        r != WAIT_TIMEOUT
    }
    #[cfg(unix)]
    {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            // SAFETY: signal 0 only checks for existence.
            let gone = unsafe { libc::kill(pid as libc::pid_t, 0) } != 0;
            if gone {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_for_exit_times_out_then_sees_exit() {
        use std::time::Duration;
        let mut child = if cfg!(windows) {
            std::process::Command::new("cmd")
                .args(["/c", "ping -n 3 127.0.0.1 >nul"])
                .spawn()
        } else {
            std::process::Command::new("sleep").arg("1").spawn()
        }
        .unwrap();
        let pid = child.id();
        assert!(!wait_for_exit(pid, Duration::from_millis(100)));
        // On Unix an exited child stays a zombie (and `kill(pid, 0)` keeps
        // succeeding) until its parent reaps it. In production the waiter is
        // never the parent; here it is, so reap on another thread, as
        // `spawn_detached_host` does.
        let reaper = std::thread::spawn(move || child.wait());
        assert!(wait_for_exit(pid, Duration::from_secs(10)));
        let _ = reaper.join();
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp() {
        let dir = crate::core::testutil::TempDir::new();
        let file = dir.path().join("a.json");
        write_json(&file, &serde_json::json!({ "v": 1 })).unwrap();
        write_json(&file, &serde_json::json!({ "v": 2 })).unwrap();
        let back: serde_json::Value = read_json(&file).unwrap().unwrap();
        assert_eq!(back["v"], 2);
        let names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 1, "{names:?}");
        assert!(
            read_json::<serde_json::Value>(&dir.path().join("missing.json"))
                .unwrap()
                .is_none()
        );
    }

    #[cfg(unix)]
    #[test]
    fn private_file_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::core::testutil::TempDir::new();
        let file = dir.path().join("host.json");
        write_private(&file, b"{}").unwrap();
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
