//! Pictures bots make: renders, screenshots.
//!
//! They are copied to `chats/images/<chat id>/<hash>.<type>`, so a message
//! keeps its picture when the file is made again, and the app never opens a
//! file because of a name in a message.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::error::{AppError, AppResult};
use super::fsutil;

const MAX_BYTES: u64 = 20 * 1024 * 1024;
/// Most pictures kept of one turn.
const MAX_PER_TURN: usize = 12;
/// A file this fresh may still be written to.
const SETTLE: Duration = Duration::from_millis(700);

/// File type of a picture, from its first bytes.
fn kind(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xff, 0xd8, 0xff, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => Some("webp"),
        _ => None,
    }
}

fn looks_like_picture(path: &Path) -> bool {
    path.extension().is_some_and(|e| {
        let e = e.to_string_lossy().to_lowercase();
        matches!(&*e, "png" | "jpg" | "jpeg" | "gif" | "webp")
    })
}

/// Keep a picture. Returns its name.
fn save(dir: &Path, bytes: &[u8]) -> Option<String> {
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let mut hash = DefaultHasher::new();
    bytes.hash(&mut hash);
    let name = format!("{:016x}.{}", hash.finish(), kind(bytes)?);
    let path = dir.join(&name);
    if !path.exists()
        && let Err(err) = fsutil::write_atomic(&path, bytes)
    {
        tracing::warn!("keeping a picture failed: {err}");
        return None;
    }
    Some(name)
}

/// Keep a picture of the user. Returns its name.
pub fn keep(dir: &Path, bytes: &[u8]) -> AppResult<String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err(AppError::io(
            "That picture is too big. Use one under 20 MB.",
        ));
    }
    if kind(bytes).is_none() {
        return Err(AppError::io(
            "Only PNG, JPEG, GIF and WebP pictures can be sent.",
        ));
    }
    save(dir, bytes).ok_or_else(|| AppError::io("The picture could not be kept."))
}

/// Where a kept picture is.
pub fn find(dir: &Path, name: &str) -> AppResult<PathBuf> {
    let known = name.split_once('.').is_some_and(|(hash, ext)| {
        hash.len() == 16
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
            && matches!(ext, "png" | "jpg" | "gif" | "webp")
    });
    if !known {
        return Err(AppError::io("That is not a picture of this chat."));
    }
    let path = dir.join(name);
    if !path.is_file() {
        return Err(AppError::io("That picture is gone."));
    }
    Ok(path)
}

/// The bytes of a kept picture.
pub fn load(dir: &Path, name: &str) -> AppResult<Vec<u8>> {
    Ok(std::fs::read(find(dir, name)?)?)
}

/// The pictures of one turn.
pub struct Pictures {
    dir: PathBuf,
    /// Where the bot has pictures saved.
    room: Option<PathBuf>,
    since: SystemTime,
    /// Files already looked at, as they were then.
    seen: HashMap<PathBuf, (SystemTime, u64)>,
    pub names: Vec<String>,
}

impl Pictures {
    pub fn new(dir: &Path, room: Option<&Path>) -> Self {
        Self {
            dir: dir.to_path_buf(),
            room: room.map(Path::to_path_buf),
            // Some file systems keep only full seconds.
            since: SystemTime::now() - Duration::from_secs(2),
            seen: HashMap::new(),
            names: Vec::new(),
        }
    }

    /// Returns whether it is a new one.
    pub fn add(&mut self, bytes: &[u8]) -> bool {
        if self.names.len() >= MAX_PER_TURN {
            return false;
        }
        match save(&self.dir, bytes) {
            Some(name) if !self.names.contains(&name) => {
                self.names.push(name);
                true
            }
            _ => false,
        }
    }

    fn add_file(&mut self, path: &Path) -> bool {
        let small = std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() <= MAX_BYTES);
        small && std::fs::read(path).is_ok_and(|bytes| self.add(&bytes))
    }

    /// Pick up what was saved in the room since the turn started. While it
    /// goes on (`done` is false), files that may be half written are left for
    /// later. Returns whether there are new ones.
    pub fn scan(&mut self, done: bool) -> bool {
        let Some(room) = self.room.clone() else {
            return false;
        };
        let mut files: Vec<(SystemTime, u64, PathBuf)> = std::fs::read_dir(room)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| looks_like_picture(&e.path()))
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                let at = m.modified().ok()?;
                let settled = at.elapsed().is_ok_and(|age| age >= SETTLE);
                let file = m.is_file() && at >= self.since && (done || settled);
                file.then(|| (at, m.len(), e.path()))
            })
            .collect();
        files.sort();
        let mut new = false;
        for (at, len, path) in files {
            if self.seen.insert(path.clone(), (at, len)) != Some((at, len)) {
                new |= self.add_file(&path);
            }
        }
        new
    }

    /// Add the pictures an answer names, if they are in one of `folders`.
    pub fn add_named(&mut self, text: &str, folders: &[&Path]) {
        let real = |p: &Path| std::fs::canonicalize(p).ok();
        let folders: Vec<PathBuf> = folders.iter().filter_map(|f| real(f)).collect();
        for name in named(text) {
            let file = folders
                .iter()
                .filter_map(|f| real(&f.join(&name)))
                .find(|p| folders.iter().any(|f| p.starts_with(f)));
            if let Some(file) = file {
                self.add_file(&file);
            }
        }
    }
}

/// Paths of pictures in a message: in backticks, which may hold spaces, or
/// plain words.
fn named(text: &str) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    let mut look = |s: &str| {
        let s = s.trim_matches(|c: char| c.is_whitespace() || "()[]<>\"'*_,.;:!?".contains(c));
        let path = PathBuf::from(s);
        if looks_like_picture(&path) && !s.contains("://") && !found.contains(&path) {
            found.push(path);
        }
    };
    for (i, part) in text.split('`').enumerate() {
        if i % 2 == 1 {
            look(part);
        } else {
            part.split_whitespace().for_each(&mut look);
        }
    }
    found.truncate(MAX_PER_TURN);
    found
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::core::testutil::TempDir;

    pub const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

    #[test]
    fn keeps_only_pictures_and_each_once() {
        let tmp = TempDir::new();
        let mut p = Pictures::new(tmp.path(), None);
        assert!(p.add(PNG));
        assert!(!p.add(PNG));
        assert!(!p.add(b"#!/bin/sh"));
        assert!(!p.add(b"<svg onload=x>"));
        assert_eq!(p.names.len(), 1);
        assert_eq!(load(tmp.path(), &p.names[0]).unwrap(), PNG);
        assert!(!p.scan(true));
    }

    #[test]
    fn loads_only_kept_pictures() {
        let tmp = TempDir::new();
        std::fs::write(tmp.path().join("bots.json"), "x").unwrap();
        for name in ["bots.json", "../a.png", "..", "", "0123456789abcdef.svg"] {
            assert!(load(tmp.path(), name).is_err(), "{name}");
        }
    }

    #[test]
    fn finds_new_files_in_the_room() {
        let tmp = TempDir::new();
        let room = tmp.path().join("room");
        std::fs::create_dir_all(&room).unwrap();
        let file = |name: &str, bytes: &[u8]| std::fs::write(room.join(name), bytes).unwrap();
        file("old.png", b"\x89PNG old");
        let mut p = Pictures::new(&tmp.path().join("kept"), Some(&room));
        p.since = SystemTime::now() + Duration::from_secs(60);
        assert!(!p.scan(true), "older than the turn");
        p.since = SystemTime::UNIX_EPOCH;
        std::fs::remove_file(room.join("old.png")).unwrap();
        file("a.png", PNG);
        file("notes.txt", b"x");
        assert!(!p.scan(false), "may be half written");
        assert!(p.scan(true));
        assert!(!p.scan(true), "nothing new");
        file("a.png", b"\x89PNG made again");
        assert!(p.scan(true));
        assert_eq!(p.names.len(), 2);
    }

    #[test]
    fn finds_pictures_named_in_an_answer() {
        assert_eq!(
            named("See `C:\\my files\\a.png`, b.JPG. (out/c.webp) x.txt https://x.y/d.png a.png?"),
            ["C:\\my files\\a.png", "b.JPG", "out/c.webp", "a.png"].map(PathBuf::from)
        );
        let tmp = TempDir::new();
        let dir = |n: &str| {
            let d = tmp.path().join(n);
            std::fs::create_dir_all(&d).unwrap();
            d
        };
        let (here, other) = (dir("here"), dir("other"));
        std::fs::write(here.join("a.png"), PNG).unwrap();
        std::fs::write(other.join("secret.png"), b"\x89PNG secret").unwrap();
        let mut p = Pictures::new(&dir("kept"), None);
        p.add_named("../other/secret.png", &[&here]);
        p.add_named(
            &format!("`{}`", other.join("secret.png").display()),
            &[&here],
        );
        assert!(p.names.is_empty());
        p.add_named("made a.png", &[&here]);
        assert_eq!(p.names.len(), 1);
    }
}
