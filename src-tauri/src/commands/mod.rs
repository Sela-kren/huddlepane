//! Thin Tauri command wrappers over [`crate::core::Core`].
//!
//! Rules for this layer:
//! - no business logic: unpack args, call `Core`, return its result;
//! - every command is `async` (so it never runs on the main thread) and
//!   returns `Result<T, AppError>`;
//! - command names are snake_case, JS args are camelCase (Tauri converts
//!   `new_name` <-> `newName` automatically).

pub mod layout;
pub mod profile;
pub mod pty;
pub mod session;
pub mod system;

/// Shorthand for the managed core state.
pub(crate) type CoreState<'a> = tauri::State<'a, crate::core::Core>;
