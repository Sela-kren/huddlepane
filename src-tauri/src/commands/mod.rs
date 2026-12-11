//! Thin Tauri command wrappers over [`crate::core::Core`].
//!
//! Rules for this layer:
//! - no business logic: unpack args, call `Core`, return its result;
//! - every command is `async` and runs the (blocking) core call on Tauri's
//!   blocking thread pool via [`blocking`], so neither the main thread nor
//!   the async runtime stalls on git, tmux or host round trips;
//! - command names are snake_case, JS args are camelCase (Tauri converts
//!   `new_name` <-> `newName` automatically).

pub mod chat;
pub mod layout;
pub mod notify;
pub mod profile;
pub mod pty;
pub mod remote;
pub mod session;
pub mod system;

use crate::core::Core;
use crate::core::error::AppError;

/// Shorthand for the managed core state.
pub(crate) type CoreState<'a> = tauri::State<'a, Core>;

/// Run `f` with a clone of the core on the blocking pool.
pub(crate) async fn blocking<T, F>(core: &CoreState<'_>, f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(Core) -> Result<T, AppError> + Send + 'static,
{
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || f(core))
        .await
        .map_err(|e| AppError::internal(format!("A background task failed: {e}.")))?
}
