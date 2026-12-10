//! Native host daemon (`agentdeck --host`) and its wire protocol.
//!
//! The host is the same executable started detached. It owns session PTYs,
//! keeps a scrollback ring buffer per session ([`SCROLLBACK_BYTES`]) that is
//! replayed on attach, and serves the GUI over loopback TCP.
//!
//! Discovery: on startup the host binds `127.0.0.1:0`, generates a random
//! token (UUID v4, 122 bits of randomness) and writes [`HostInfo`] to
//! `~/.agentdeck/host.json` (mode 0600 on Unix). The GUI reads that file,
//! checks the pid is alive, connects and authenticates; if anything fails it
//! starts a new host and retries.
//!
//! # Framing
//!
//! Every message in both directions is one frame:
//!
//! ```text
//! u32 big-endian LEN | u8 KIND | LEN-1 bytes PAYLOAD
//! ```
//!
//! `KIND` is [`FrameKind::Control`] (payload = UTF-8 JSON of [`ClientMsg`]
//! or [`HostMsg`]) or [`FrameKind::Data`] (payload = raw terminal bytes).
//! `LEN` includes the kind byte and is at most [`MAX_FRAME_LEN`].
//!
//! # Connections
//!
//! Every connection starts with `Hello { token, protocol }`; the host answers
//! `HelloOk` or `Error` and closes. After that a connection is either:
//!
//! - a **control** connection: request/response pairs correlated by `reqId`
//!   (`create`, `list`, `exists`, `kill`, `rename`, `shutdown`), or
//! - an **attach** connection: the first request is `attach`. The host replies
//!   `attached`, sends the scrollback replay as Data frames, then live output
//!   as Data frames. The client sends input as Data frames and `resize` /
//!   `detach` as Control frames. When the process exits the host sends
//!   `exited` and closes. Closing the socket equals `detach`.

use std::io::{self, Read, Write};

use serde::{Deserialize, Serialize};

use super::config::AppPaths;
use super::error::{AppError, AppResult};

/// Protocol version spoken by this build. Bump on breaking changes; the GUI
/// restarts a host that speaks a different version once no sessions run.
pub const PROTOCOL_VERSION: u32 = 1;

/// Maximum frame length (kind byte + payload).
pub const MAX_FRAME_LEN: usize = 1024 * 1024;

/// Per-session scrollback ring buffer size kept by the host.
pub const SCROLLBACK_BYTES: usize = 256 * 1024;

/// Contents of `~/.agentdeck/host.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    /// Loopback TCP port (the host always binds 127.0.0.1).
    pub port: u16,
    /// Shared secret the client must present in `Hello`.
    pub token: String,
    /// Host process id, used to detect a stale file.
    pub pid: u32,
}

/// Frame kind byte.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    Control = 1,
    Data = 2,
}

impl FrameKind {
    pub fn from_byte(b: u8) -> Option<Self> {
        match b {
            1 => Some(Self::Control),
            2 => Some(Self::Data),
            _ => None,
        }
    }
}

/// Spawn request sent to the host (serializable form of `BackendSpawn`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSpawn {
    pub name: String,
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

/// One session as reported by the host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSessionInfo {
    pub name: String,
    pub alive: bool,
    pub pid: Option<u32>,
    /// Unix time the host spawned it.
    pub created: i64,
    pub exit_code: Option<i32>,
}

/// Client -> host control messages. JSON: `{"op":"create","reqId":1,...}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ClientMsg {
    Hello {
        token: String,
        protocol: u32,
    },
    Create {
        req_id: u64,
        spec: HostSpawn,
    },
    List {
        req_id: u64,
    },
    Exists {
        req_id: u64,
        name: String,
    },
    Kill {
        req_id: u64,
        name: String,
    },
    Rename {
        req_id: u64,
        name: String,
        new_name: String,
    },
    /// Ask the host to exit once it has no live sessions (or now if `force`).
    Shutdown {
        req_id: u64,
        force: bool,
    },
    /// Turns this connection into an attach connection.
    Attach {
        name: String,
        cols: u16,
        rows: u16,
    },
    Resize {
        cols: u16,
        rows: u16,
    },
    Detach,
}

/// Host -> client control messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HostMsg {
    HelloOk {
        pid: u32,
        protocol: u32,
        version: String,
    },
    Ok {
        req_id: u64,
    },
    Sessions {
        req_id: u64,
        sessions: Vec<HostSessionInfo>,
    },
    Exists {
        req_id: u64,
        exists: bool,
    },
    Error {
        req_id: Option<u64>,
        error: AppError,
    },
    Attached {
        name: String,
    },
    Exited {
        name: String,
        code: Option<i32>,
    },
}

/// Encode one frame.
pub fn encode_frame(kind: FrameKind, payload: &[u8]) -> io::Result<Vec<u8>> {
    let len = payload.len() + 1;
    if len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "frame too large",
        ));
    }
    let mut out = Vec::with_capacity(4 + len);
    out.extend_from_slice(&(len as u32).to_be_bytes());
    out.push(kind as u8);
    out.extend_from_slice(payload);
    Ok(out)
}

/// Write one frame to a blocking writer.
pub fn write_frame<W: Write>(w: &mut W, kind: FrameKind, payload: &[u8]) -> io::Result<()> {
    w.write_all(&encode_frame(kind, payload)?)
}

/// Read one frame from a blocking reader.
pub fn read_frame<R: Read>(r: &mut R) -> io::Result<(FrameKind, Vec<u8>)> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf)?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "bad frame length",
        ));
    }
    let mut kind = [0u8; 1];
    r.read_exact(&mut kind)?;
    let kind = FrameKind::from_byte(kind[0])
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "bad frame kind"))?;
    let mut payload = vec![0u8; len - 1];
    r.read_exact(&mut payload)?;
    Ok((kind, payload))
}

/// Read `host.json` if present.
pub fn read_host_info(paths: &AppPaths) -> AppResult<Option<HostInfo>> {
    match std::fs::read_to_string(paths.host_file()) {
        Ok(text) => Ok(Some(serde_json::from_str(&text)?)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// Entry point of `agentdeck --host`. Blocks until the host shuts down.
///
/// Scaffold: not implemented.
pub fn run_host(_paths: &AppPaths) -> AppResult<()> {
    Err(AppError::not_implemented("The native session host"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_roundtrip() {
        let bytes = encode_frame(FrameKind::Data, b"hello").unwrap();
        assert_eq!(&bytes[..5], &[0, 0, 0, 6, 2]);
        let (kind, payload) = read_frame(&mut bytes.as_slice()).unwrap();
        assert_eq!(kind, FrameKind::Data);
        assert_eq!(payload, b"hello");
    }

    #[test]
    fn control_json_shape() {
        let msg = ClientMsg::Rename {
            req_id: 7,
            name: "a".into(),
            new_name: "b".into(),
        };
        let v = serde_json::to_value(&msg).unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "op": "rename", "reqId": 7, "name": "a", "newName": "b" })
        );
        let back: ClientMsg = serde_json::from_value(v).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn host_info_shape() {
        let v = serde_json::to_value(HostInfo {
            port: 1,
            token: "t".into(),
            pid: 2,
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "port": 1, "token": "t", "pid": 2 }));
    }
}
