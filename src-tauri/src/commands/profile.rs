use crate::core::error::AppError;
use crate::core::profile::{AgentKind, Profile};

use super::CoreState;

#[tauri::command]
pub async fn profiles_list(core: CoreState<'_>) -> Result<Vec<Profile>, AppError> {
    core.profiles_list()
}

#[tauri::command]
pub async fn profile_add(
    core: CoreState<'_>,
    name: String,
    agent: AgentKind,
    color: String,
) -> Result<Profile, AppError> {
    core.profile_add(&name, agent, &color)
}

#[tauri::command]
pub async fn profile_rename(
    core: CoreState<'_>,
    name: String,
    new_name: String,
) -> Result<Profile, AppError> {
    core.profile_rename(&name, &new_name)
}

#[tauri::command]
pub async fn profile_delete(core: CoreState<'_>, name: String) -> Result<(), AppError> {
    core.profile_delete(&name)
}
