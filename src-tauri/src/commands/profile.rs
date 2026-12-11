use crate::core::error::AppError;
use crate::core::profile::{AgentKind, DetectedAgent, Profile};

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

/// Agent logins already on this computer that are not linked yet.
#[tauri::command]
pub async fn agents_detect(core: CoreState<'_>) -> Result<Vec<DetectedAgent>, AppError> {
    blocking(&core, |c| Ok(c.agents_detect())).await
}

#[tauri::command]
pub async fn profile_link(
    core: CoreState<'_>,
    name: String,
    agent: AgentKind,
    color: String,
) -> Result<Profile, AppError> {
    blocking(&core, move |c| c.profile_link(&name, agent, &color)).await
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
