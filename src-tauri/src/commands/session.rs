use crate::core::error::AppError;
use crate::core::session::{CreateSessionRequest, Session};

use super::{CoreState, blocking};

#[tauri::command]
pub async fn sessions_list(core: CoreState<'_>) -> Result<Vec<Session>, AppError> {
    blocking(&core, |c| c.sessions_list()).await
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
    let req = CreateSessionRequest {
        name,
        profile,
        cwd,
        command,
        worktree,
    };
    blocking(&core, move |c| c.session_create(req)).await
}

#[tauri::command]
pub async fn session_stop(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.session_stop(&id)).await
}

#[tauri::command]
pub async fn session_restart(core: CoreState<'_>, id: String) -> Result<Session, AppError> {
    blocking(&core, move |c| c.session_restart(&id)).await
}

#[tauri::command]
pub async fn session_rename(
    core: CoreState<'_>,
    id: String,
    name: String,
) -> Result<Session, AppError> {
    blocking(&core, move |c| c.session_rename(&id, &name)).await
}

#[tauri::command]
pub async fn session_remove(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.session_remove(&id)).await
}
