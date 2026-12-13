use base64::prelude::{BASE64_STANDARD, Engine as _};

use crate::core::chat::{
    Bot, BotModel, BotRights, ChatDetail, ChatKind, ChatSummary, CreateChatRequest,
};
use crate::core::chat_models::ModelChoice;
use crate::core::chat_tasks::TaskChange;
use crate::core::error::AppError;
use crate::core::session::Session;

use super::{CoreState, blocking};

#[tauri::command]
pub async fn bots_list(core: CoreState<'_>) -> Result<Vec<Bot>, AppError> {
    blocking(&core, |c| Ok(c.chats().bots_list())).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // They come from the frontend one by one.
pub async fn bot_save(
    core: CoreState<'_>,
    id: Option<String>,
    name: String,
    role: String,
    profile: String,
    can_edit: bool,
    can_run: bool,
    can_search: bool,
    auto_run: Option<bool>,
    tools: Vec<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<Bot, AppError> {
    let rights = BotRights {
        edit: can_edit,
        run: can_run,
        search: can_search,
        auto_run: auto_run.unwrap_or(false),
    };
    blocking(&core, move |c| {
        let brain = BotModel::new(model.as_deref(), effort.as_deref())?;
        c.chats().bot_save(
            id.as_deref(),
            &name,
            &role,
            &profile,
            rights,
            &tools,
            &brain,
        )
    })
    .await
}

/// Open a terminal to talk to a bot directly, from a copy of its conversation.
#[tauri::command]
pub async fn chat_terminal(
    core: CoreState<'_>,
    id: String,
    bot_id: String,
) -> Result<Session, AppError> {
    blocking(&core, move |c| c.chat_terminal(&id, &bot_id)).await
}

/// The models a bot with this account can pick, with their effort levels.
#[tauri::command]
pub async fn bot_models(
    core: CoreState<'_>,
    profile: String,
) -> Result<Vec<ModelChoice>, AppError> {
    blocking(&core, move |c| c.bot_models(&profile)).await
}

/// Delete a chat's pictures and bot files after `days`; `None` keeps them.
#[tauri::command]
pub async fn chat_set_cleanup(
    core: CoreState<'_>,
    id: String,
    days: Option<u32>,
) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| c.chats().chat_set_cleanup(&id, days)).await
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
    images: Vec<String>,
) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| c.chats().chat_send(&id, &text, &images)).await
}

/// `data` is base64.
#[tauri::command]
pub async fn chat_image_add(
    core: CoreState<'_>,
    id: String,
    data: String,
) -> Result<String, AppError> {
    blocking(&core, move |c| {
        let bytes = BASE64_STANDARD
            .decode(data)
            .map_err(|_| AppError::io("The picture could not be read."))?;
        c.chats().chat_image_add(&id, &bytes)
    })
    .await
}

#[tauri::command]
pub async fn chat_task(
    core: CoreState<'_>,
    id: String,
    change: TaskChange,
) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| c.chats().chat_task(&id, change)).await
}

#[tauri::command]
pub async fn chat_answer(
    core: CoreState<'_>,
    id: String,
    ask_id: String,
    allow: bool,
    always: bool,
) -> Result<(), AppError> {
    blocking(&core, move |c| {
        c.chats().chat_answer(&id, &ask_id, allow, always)
    })
    .await
}

#[tauri::command]
pub async fn chat_stop(
    core: CoreState<'_>,
    id: String,
    bot_id: Option<String>,
) -> Result<(), AppError> {
    blocking(&core, move |c| c.chats().chat_stop(&id, bot_id.as_deref())).await
}

#[tauri::command]
pub async fn chat_clear(
    core: CoreState<'_>,
    id: String,
    bot_id: Option<String>,
) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| c.chats().chat_clear(&id, bot_id.as_deref())).await
}

#[tauri::command]
pub async fn chat_compact(
    core: CoreState<'_>,
    id: String,
    bot_id: Option<String>,
) -> Result<ChatDetail, AppError> {
    blocking(&core, move |c| {
        c.chats().chat_compact(&id, bot_id.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn chat_image(
    core: CoreState<'_>,
    id: String,
    name: String,
) -> Result<tauri::ipc::Response, AppError> {
    let bytes = blocking(&core, move |c| c.chats().chat_image(&id, &name)).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn chat_continue(
    core: CoreState<'_>,
    id: String,
    bot_id: Option<String>,
) -> Result<(), AppError> {
    blocking(&core, move |c| match bot_id {
        Some(bot) => c.chats().chat_retry(&id, &bot),
        None => c.chats().chat_continue(&id),
    })
    .await
}
