//! Desktop notifications, through `tauri-plugin-notification`.
//!
//! The frontend decides when to notify (`src/app/notifyRules.ts`); this only
//! shows the notification and reports clicks. Never pass terminal or chat
//! content in `title` or `body`.

use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_notification::NotificationExt;

use crate::core::error::AppError;

/// Event for the frontend. Payload: `{ "target": string }`.
const CLICK_EVENT: &str = "notification-click";

/// Key of the tab id in a notification's extra data.
const TARGET: &str = "target";

/// Longest title or body, in characters.
const MAX_CHARS: usize = 120;

/// Show a desktop notification. Clicking it brings the window forward and,
/// with a `target` (a tab id), emits `notification-click` so the frontend
/// opens that tab.
pub fn show(
    app: &AppHandle,
    title: &str,
    body: &str,
    target: Option<&str>,
) -> Result<(), AppError> {
    let mut builder = app
        .notification()
        .builder()
        .title(clip(title))
        .body(clip(body));
    if let Some(target) = target {
        builder = builder.extra(TARGET, target);
    }
    builder
        .show()
        .map_err(|e| AppError::internal(format!("Could not show a notification: {e}.")))
}

/// Report notification clicks. The plugin only reports clicks on
/// notifications shown after this ran.
pub(crate) fn init(app: &AppHandle) {
    let handle = app.clone();
    let result = app.notification().on_action(move |performed| {
        if performed.action_id() != "tap" {
            return;
        }
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        let target = performed
            .notification()
            .and_then(|n| n.extra().get(TARGET))
            .and_then(|v| v.as_str());
        if let Some(target) = target {
            let payload = serde_json::json!({ "target": target });
            if let Err(err) = handle.emit(CLICK_EVENT, payload) {
                tracing::warn!("emit {CLICK_EVENT} failed: {err}");
            }
        }
    });
    if let Err(err) = result {
        tracing::warn!("notification clicks are not reported: {err}");
    }
}

#[tauri::command]
pub async fn notify_show(
    app: AppHandle,
    title: String,
    body: String,
    target: Option<String>,
) -> Result<(), AppError> {
    show(&app, &title, &body, target.as_deref())
}

/// Whether the window is in front, so the user can see it.
#[tauri::command]
pub async fn window_focused(window: WebviewWindow) -> bool {
    in_front(&window)
}

/// Asks Windows directly: tao's `is_focused` is false while the webview
/// inside the window has the keyboard, and the blur event (from WebView2) is
/// not sent when the window is minimized.
#[cfg(windows)]
fn in_front(window: &WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic};
    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    // SAFETY: both calls accept any window handle.
    unsafe { GetForegroundWindow() == hwnd.0 && IsIconic(hwnd.0) == 0 }
}

#[cfg(not(windows))]
fn in_front(window: &WebviewWindow) -> bool {
    window.is_focused().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
}

/// One line of at most [`MAX_CHARS`] characters.
fn clip(text: &str) -> String {
    let line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let line = line.trim();
    if line.chars().count() <= MAX_CHARS {
        return line.to_string();
    }
    let cut: String = line.chars().take(MAX_CHARS - 3).collect();
    format!("{}...", cut.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_to_one_short_line() {
        assert_eq!(clip(" shop-api\n"), "shop-api");
        assert_eq!(clip("a\r\nb"), "a  b");
        let long = clip(&"é".repeat(500));
        assert_eq!(long.chars().count(), MAX_CHARS);
        assert!(long.ends_with("..."));
    }

    /// Clicks carry the target the way the plugin reports it.
    #[test]
    fn click_carries_the_target() {
        let performed: tauri_plugin_notification::ActionPerformed =
            serde_json::from_value(serde_json::json!({
                "actionId": "tap",
                "inputValue": null,
                "notification": { "id": 1, "extra": { (TARGET): "chat:1" } },
            }))
            .unwrap();
        let target = performed.notification().unwrap().extra().get(TARGET);
        assert_eq!(target.and_then(|v| v.as_str()), Some("chat:1"));
    }
}
