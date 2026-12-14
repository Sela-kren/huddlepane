/**
 * Desktop notifications. `sendNotification` is for any feature; the rest
 * watches the sessions and notifies about those the user is not looking at.
 */
import { notifyShow, onNotificationClick, windowFocused } from '../ipc/api';
import { chatIdOfTab, chatTabId, visibleSessionIds } from '../panes/tree';
import { getChat, useChatsStore } from '../stores/chats';
import { useLayoutStore } from '../stores/layout';
import { getSession, useSessionsStore } from '../stores/sessions';
import { useSettingsStore } from '../stores/settings';
import { useTermUiStore } from '../terminal/registry';
import { NotifyTracker, type NotifyKind } from './notifyRules';

export interface DesktopNotification {
  title: string;
  /** A fixed sentence. Never put terminal or chat content here. */
  body: string;
  /** Tab to open when the notification is clicked: a session id or `chatTabId()`. */
  tabId?: string;
}

/**
 * Show a desktop notification. Never rejects. Callers check first whether
 * the user is already looking (`isLookingAt`).
 */
export async function sendNotification(n: DesktopNotification): Promise<void> {
  try {
    await notifyShow(n.title, n.body, n.tabId);
  } catch (err) {
    console.warn('notification failed', err);
  }
}

function visibleTabs(): Set<string> {
  const { root, maximizedGroupId } = useLayoutStore.getState();
  return visibleSessionIds(root, maximizedGroupId);
}

/** Whether the window is in front and the tab (session id or `chatTabId()`) is visible. */
export async function isLookingAt(tabId: string): Promise<boolean> {
  return visibleTabs().has(tabId) && (await windowFocused().catch(() => document.hasFocus()));
}

const BODIES: Record<NotifyKind, string> = {
  input: 'Needs your input.',
  finished: 'Finished its work.',
};

/** Open the tab of a clicked notification, if it still exists. */
function openTarget(tabId: string): void {
  const chatId = chatIdOfTab(tabId);
  if (chatId ? getChat(chatId) : getSession(tabId)) useLayoutStore.getState().open(tabId);
}

const CHAT_BODIES: Record<NotifyKind, string> = {
  input: 'The bots are paused and need you.',
  finished: 'The bots have finished.',
};

/** A chat whose bots just stopped writing, or ask for something. */
async function notifyChat(
  id: string,
  name: string,
  kind: NotifyKind,
  body = CHAT_BODIES[kind],
): Promise<void> {
  const { notifyInput, notifyFinished } = useSettingsStore.getState().settings;
  if (!(kind === 'input' ? notifyInput : notifyFinished)) return;
  const tabId = chatTabId(id);
  if (await isLookingAt(tabId)) return;
  await sendNotification({ title: name, body, tabId });
}

/** Start notifying. Call once the session list and the layout are loaded. */
export function startNotifications(): () => void {
  const tracker = new NotifyTracker(Date.now());

  const check = (focused: boolean) => {
    const { sessions } = useSessionsStore.getState();
    const { settings } = useSettingsStore.getState();
    tracker.retain(new Set(sessions.map((s) => s.id)));
    const visible = visibleTabs();
    for (const s of sessions) {
      const looking = focused && visible.has(s.id);
      const kind = tracker.update(s.id, s.status, { now: Date.now(), looking, settings });
      if (kind) void sendNotification({ title: s.name, body: BODIES[kind], tabId: s.id });
    }
  };
  check(true);

  // Using the app is looking at what it shows.
  const look = () => visibleTabs().forEach((id) => tracker.seen(id));
  const LOOK_EVENTS = ['focus', 'keydown', 'pointerdown'] as const;
  for (const e of LOOK_EVENTS) window.addEventListener(e, look, true);

  const unlisten = onNotificationClick((e) => openTarget(e.target));
  unlisten.catch((err: unknown) => console.warn('listen notification-click failed', err));

  const cleanups = [
    useSessionsStore.subscribe((st, prev) => {
      if (st.sessions === prev.sessions) return;
      windowFocused()
        .catch(() => document.hasFocus())
        .then(check)
        .catch((err: unknown) => console.warn('notifications failed', err));
    }),
    useChatsStore.subscribe((st, prev) => {
      if (st.chats === prev.chats) return;
      for (const c of st.chats) {
        const old = prev.chats.find((p) => p.id === c.id);
        // Once for all that wait at the same time.
        if (old?.asks.length === 0 && c.asks.length > 0) {
          void notifyChat(c.id, c.name, 'input', 'A bot asks you for permission.');
        }
        // The others go on, so this is not the end of the work.
        const last = c.lastMessage;
        if (c.state === 'working' && last?.kind === 'error' && old?.lastMessage?.id !== last.id) {
          void notifyChat(c.id, c.name, 'input', 'A bot could not answer.');
        }
        const before = old?.state;
        if (before !== 'working' || c.state === 'working') continue;
        void notifyChat(c.id, c.name, c.state === 'paused' ? 'input' : 'finished');
      }
    }),
    useLayoutStore.subscribe(look),
    useTermUiStore.subscribe((st, prev) => {
      for (const [id, ui] of Object.entries(st.terms)) {
        if (ui.phase === 'attached' && prev.terms[id]?.phase !== 'attached') {
          tracker.attached(id, Date.now());
        }
      }
    }),
  ];
  return () => {
    cleanups.forEach((c) => c());
    for (const e of LOOK_EVENTS) window.removeEventListener(e, look, true);
    unlisten.then((fn) => fn()).catch(() => undefined);
  };
}
