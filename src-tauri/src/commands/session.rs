use crate::core::error::AppError;
use crate::core::session::{CreateSessionRequest, Session};

use super::CoreState;

#[tauri::command]
pub async fn sessions_list(core: CoreState<'_>) -> Result<Vec<Session>, AppError> {
    core.sessions_list()
}

#[tauri::command]
pub async fn session_create(
    core: CoreState<'_>,
    name: Option<String>,
    profile: Option<String>,
    cwd: String,
    command: Option<String>,
    worktree: bool,
) -> Result<Session, AppError> {
    core.session_create(CreateSessionRequest {
        name,
        profile,
        cwd,
        command,
        worktree,
    })
}

#[tauri::command]
pub async fn session_stop(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    core.session_stop(&id)
}

#[tauri::command]
pub async fn session_restart(core: CoreState<'_>, id: String) -> Result<Session, AppError> {
    core.session_restart(&id)
}

#[tauri::command]
pub async fn session_rename(
    core: CoreState<'_>,
    id: String,
    name: String,
) -> Result<Session, AppError> {
    core.session_rename(&id, &name)
}

#[tauri::command]
pub async fn session_remove(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    core.session_remove(&id)
}
