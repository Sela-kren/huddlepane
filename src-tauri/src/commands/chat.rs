use crate::core::chat::{Bot, ChatDetail, ChatKind, ChatSummary, CreateChatRequest};
use crate::core::error::AppError;

use super::{CoreState, blocking};

#[tauri::command]
pub async fn bots_list(core: CoreState<'_>) -> Result<Vec<Bot>, AppError> {
    blocking(&core, |c| Ok(c.chats().bots_list())).await
}

#[tauri::command]
pub async fn bot_save(
    core: CoreState<'_>,
    id: Option<String>,
    name: String,
    role: String,
    profile: String,
    can_edit: bool,
) -> Result<Bot, AppError> {
    blocking(&core, move |c| {
        c.chats()
            .bot_save(id.as_deref(), &name, &role, &profile, can_edit)
    })
    .await
}

#[tauri::command]
pub async fn bot_delete(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.chats().bot_delete(&id)).await
}

#[tauri::command]
pub async fn chats_list(core: CoreState<'_>) -> Result<Vec<ChatSummary>, AppError> {
    blocking(&core, |c| Ok(c.chats().chats_list())).await
}

#[tauri::command]
pub async fn chat_get(core: CoreState<'_>, id: String) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| c.chats().chat_get(&id)).await
}

#[tauri::command]
pub async fn chat_create(
    core: CoreState<'_>,
    kind: ChatKind,
    name: Option<String>,
    cwd: Option<String>,
    bot_ids: Vec<String>,
) -> Result<ChatDetail, AppError> {
    let req = CreateChatRequest {
        kind,
        name,
        cwd,
        bot_ids,
    };
    blocking(&core, move |c| c.chats().chat_create(req)).await
}

#[tauri::command]
pub async fn chat_update(
    core: CoreState<'_>,
    id: String,
    name: String,
    cwd: Option<String>,
    bot_ids: Vec<String>,
) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| {
        c.chats().chat_update(&id, &name, cwd, &bot_ids)
    })
    .await
}

#[tauri::command]
pub async fn chat_delete(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.chats().chat_delete(&id)).await
}

#[tauri::command]
pub async fn chat_send(
    core: CoreState<'_>,
    id: String,
    text: String,
) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| c.chats().chat_send(&id, &text)).await
}

#[tauri::command]
pub async fn chat_stop(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.chats().chat_stop(&id)).await
}

#[tauri::command]
pub async fn chat_continue(core: CoreState<'_>, id: String) -> Result<(), AppError> {
    blocking(&core, move |c| c.chats().chat_continue(&id)).await
}
