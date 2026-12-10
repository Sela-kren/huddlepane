use crate::core::config::Settings;
use crate::core::error::AppError;

use super::{CoreState, blocking};

/// Returns the opaque layout blob saved by the frontend, or `null`.
#[tauri::command]
pub async fn layout_load(core: CoreState<'_>) -> Result<Option<serde_json::Value>, AppError> {
    blocking(&core, |c| c.layout_load()).await
}

#[tauri::command]
pub async fn layout_save(core: CoreState<'_>, layout: serde_json::Value) -> Result<(), AppError> {
    blocking(&core, move |c| c.layout_save(layout)).await
}

#[tauri::command]
pub async fn settings_get(core: CoreState<'_>) -> Result<Settings, AppError> {
    blocking(&core, |c| c.settings_get()).await
}

#[tauri::command]
pub async fn settings_set(core: CoreState<'_>, settings: Settings) -> Result<(), AppError> {
    blocking(&core, move |c| c.settings_set(settings)).await
}
