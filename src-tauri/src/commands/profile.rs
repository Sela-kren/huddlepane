use crate::core::error::AppError;
use crate::core::profile::{AgentKind, Profile};

use super::{CoreState, blocking};

#[tauri::command]
pub async fn profiles_list(core: CoreState<'_>) -> Result<Vec<Profile>, AppError> {
    blocking(&core, |c| c.profiles_list()).await
}

#[tauri::command]
pub async fn profile_add(
    core: CoreState<'_>,
    name: String,
    agent: AgentKind,
    color: String,
) -> Result<Profile, AppError> {
    blocking(&core, move |c| c.profile_add(&name, agent, &color)).await
}

#[tauri::command]
pub async fn profile_rename(
    core: CoreState<'_>,
    name: String,
    new_name: String,
) -> Result<Profile, AppError> {
    blocking(&core, move |c| c.profile_rename(&name, &new_name)).await
}

#[tauri::command]
pub async fn profile_delete(core: CoreState<'_>, name: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.profile_delete(&name)).await
}
