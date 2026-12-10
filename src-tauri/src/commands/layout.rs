use crate::core::config::Settings;
use crate::core::error::AppError;

use super::CoreState;

/// Returns the opaque layout blob saved by the frontend, or `null`.
#[tauri::command]
pub async fn layout_load(core: CoreState<'_>) -> Result<Option<serde_json::Value>, AppError> {
    core.layout_load()
}

#[tauri::command]
pub async fn layout_save(core: CoreState<'_>, layout: serde_json::Value) -> Result<(), AppError> {
    core.layout_save(layout)
}

#[tauri::command]
pub async fn settings_get(core: CoreState<'_>) -> Result<Settings, AppError> {
    core.settings_get()
}

#[tauri::command]
pub async fn settings_set(core: CoreState<'_>, settings: Settings) -> Result<(), AppError> {
    core.settings_set(settings)
}
