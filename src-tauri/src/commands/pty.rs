//! Terminal streaming.
//!
//! Output is pushed over a `tauri::ipc::Channel<InvokeResponseBody>` as
//! `InvokeResponseBody::Raw(bytes)`, which the webview receives as an
//! `ArrayBuffer` (a `Channel<Vec<u8>>` would serialize to a JSON number
//! array instead; see the docs on `tauri::ipc::Channel`).

use tauri::ipc::{Channel, InvokeResponseBody};

use crate::core::error::AppError;
use crate::core::pty::PtySize;

use super::CoreState;

#[tauri::command]
pub async fn pty_attach(
    core: CoreState<'_>,
    session_id: String,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<String, AppError> {
    let sink = Box::new(move |bytes: Vec<u8>| on_data.send(InvokeResponseBody::Raw(bytes)).is_ok());
    core.pty_attach(&session_id, PtySize { cols, rows }, sink)
}

#[tauri::command]
pub async fn pty_write(
    core: CoreState<'_>,
    attach_id: String,
    data: String,
) -> Result<(), AppError> {
    core.pty_write(&attach_id, data.as_bytes())
}

#[tauri::command]
pub async fn pty_resize(
    core: CoreState<'_>,
    attach_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), AppError> {
    core.pty_resize(&attach_id, PtySize { cols, rows })
}

#[tauri::command]
pub async fn pty_detach(core: CoreState<'_>, attach_id: String) -> Result<(), AppError> {
    core.pty_detach(&attach_id)
}
