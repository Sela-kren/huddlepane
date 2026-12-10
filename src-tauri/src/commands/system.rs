use std::path::PathBuf;

use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::core::EnvInfo;
use crate::core::error::{AppError, ErrorCode};
use crate::core::worktree::GitInfo;

use super::{CoreState, blocking};

#[tauri::command]
pub async fn env_check(core: CoreState<'_>) -> Result<EnvInfo, AppError> {
    blocking(&core, |c| c.env_check()).await
}

#[tauri::command]
pub async fn git_info(core: CoreState<'_>, path: String) -> Result<GitInfo, AppError> {
    blocking(&core, move |c| c.git_info(&PathBuf::from(path))).await
}

/// Open a folder in the OS file manager.
#[tauri::command]
pub async fn open_folder(app: AppHandle, path: String) -> Result<(), AppError> {
    if !std::path::Path::new(&path).is_dir() {
        return Err(AppError::new(
            ErrorCode::Io,
            format!("The folder {path} does not exist."),
        ));
    }
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| AppError::new(ErrorCode::Io, format!("Could not open the folder: {e}.")))
}

/// Show a native folder picker. Resolves to `null` when cancelled.
#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, AppError> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx
        .await
        .map_err(|_| AppError::internal("The folder picker closed unexpectedly."))?;
    match picked {
        None => Ok(None),
        Some(fp) => fp
            .into_path()
            .map(|p| Some(p.to_string_lossy().into_owned()))
            .map_err(|e| {
                AppError::new(
                    ErrorCode::Io,
                    format!("The selected folder is not usable: {e}."),
                )
            }),
    }
}
