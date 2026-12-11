//! Remote machines and the sessions on them.

use crate::core::error::AppError;
use crate::core::remote::{Machine, MachineCheck, MachineInfo, RemoteSessionRequest};
use crate::core::session::Session;

use super::{CoreState, blocking};

#[tauri::command]
pub async fn machines_list(core: CoreState<'_>) -> Result<Vec<MachineInfo>, AppError> {
    blocking(&core, |c| Ok(c.machines_list())).await
}

#[tauri::command]
pub async fn machine_save(
    core: CoreState<'_>,
    id: Option<String>,
    name: String,
    destination: String,
    port: Option<u16>,
) -> Result<Machine, AppError> {
    blocking(&core, move |c| {
        c.machine_save(id.as_deref(), &name, &destination, port)
    })
    .await
}

#[tauri::command]
pub async fn machine_delete(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.machine_delete(&id)).await
}

#[tauri::command]
pub async fn machine_test(
    core: CoreState<'_>,
    destination: String,
    port: Option<u16>,
) -> Result<MachineCheck, AppError> {
    blocking(&core, move |c| c.machine_test(&destination, port)).await
}

#[tauri::command]
pub async fn machine_reconnect(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.machine_reconnect(&id)).await
}

#[tauri::command]
pub async fn remote_session_create(
    core: CoreState<'_>,
    machine: String,
    name: Option<String>,
    cwd: String,
    command: Option<String>,
) -> Result<Session, AppError> {
    let req = RemoteSessionRequest {
        machine,
        name,
        cwd,
        command,
    };
    blocking(&core, move |c| c.remote_session_create(req)).await
}
