//! Terminal streaming.
//!
//! Output is pushed over a `tauri::ipc::Channel<InvokeResponseBody>` as
//! `InvokeResponseBody::Raw(bytes)`, which the webview receives as an
//! `ArrayBuffer` (a `Channel<Vec<u8>>` would serialize to a JSON number
//! array instead; see the docs on `tauri::ipc::Channel`). The core batches
//! output (about every 8 ms or 64 KiB) so busy terminals do not flood IPC.

use tauri::ipc::{Channel, InvokeResponseBody};

use crate::core::error::AppError;
use crate::core::pty::PtySize;

use super::{CoreState, blocking};

#[tauri::command]
pub async fn pty_attach(
    core: CoreState<'_>,
    session_id: String,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<String, AppError> {
    let sink = Box::new(move |bytes: Vec<u8>| on_data.send(InvokeResponseBody::Raw(bytes)).is_ok());
    blocking(&core, move |c| {
        c.pty_attach(&session_id, PtySize { cols, rows }, sink)
    })
    .await
}

#[tauri::command]
pub async fn pty_write(
    core: CoreState<'_>,
    attach_id: String,
    data: String,
) -> Result<(), AppError> {
    blocking(&core, move |c| c.pty_write(&attach_id, data.as_bytes())).await
}

#[tauri::command]
pub async fn pty_resize(
    core: CoreState<'_>,
    attach_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), AppError> {
    blocking(&core, move |c| {
        c.pty_resize(&attach_id, PtySize { cols, rows })
    })
    .await
}

#[tauri::command]
pub async fn pty_detach(core: CoreState<'_>, attach_id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.pty_detach(&attach_id)).await
}
