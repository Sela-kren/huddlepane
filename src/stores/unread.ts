/**
 * Unread chat messages. `ChatSummary.replyCount` grows only with bot replies,
 * errors and notices, so "read up to here" is one number per chat. The numbers
 * are kept in localStorage: they belong to this window, not to the chat.
 */
import { create } from 'zustand';

import type { ChatSummary } from '../ipc/types';
import { chatTabId, visibleSessionIds } from '../panes/tree';
import { useChatsStore } from './chats';
import { useLayoutStore } from './layout';

const READ_KEY = 'agentdeck.chats.read';

/** How many replies the user has seen, by chat id. */
export type ReadCounts = Readonly<Record<string, number>>;

type Counted = Pick<ChatSummary, 'id' | 'replyCount'>;

/** A chat without a mark (first run with this feature) counts as read. */
export function unreadCount(chat: Counted, read: ReadCounts): number {
  return Math.max(0, chat.replyCount - (read[chat.id] ?? chat.replyCount));
}

/**
 * The marks after looking at the chats in `seen`: those are read to the end,
 * new chats get a mark and deleted chats lose theirs. Returns `read` itself
 * when nothing changed. Marks only go back to 0 (a cleared chat), so a late answer from the backend
 * cannot bring a badge back.
 */
export function updateRead(
  read: ReadCounts,
  chats: readonly Counted[],
  seen: ReadonlySet<string>,
): ReadCounts {
  const next: Record<string, number> = {};
  for (const c of chats) {
    // A chat that was cleared starts over.
    const mark = c.replyCount === 0 ? 0 : (read[c.id] ?? c.replyCount);
    next[c.id] = seen.has(c.id) ? Math.max(mark, c.replyCount) : mark;
  }
  const ids = Object.keys(next);
  const same = ids.length === Object.keys(read).length && ids.every((id) => next[id] === read[id]);
  return same ? read : next;
}

/** Read saved marks; anything unusable is dropped. */
export function parseRead(raw: string | null): ReadCounts {
  try {
    const value: unknown = JSON.parse(raw ?? '{}');
    if (typeof value !== 'object' || value === null) return {};
    return Object.fromEntries(
      Object.entries(value).filter((e): e is [string, number] => Number.isInteger(e[1])),
    );
  } catch {
    return {};
  }
}

function loadRead(): ReadCounts {
  try {
    return parseRead(localStorage.getItem(READ_KEY));
  } catch {
    return {};
  }
}

const useReadStore = create<{ read: ReadCounts }>()(() => ({ read: loadRead() }));

export function useUnread(chat: ChatSummary): number {
  return useReadStore((s) => unreadCount(chat, s.read));
}

/** Unread messages of all chats. */
export function useUnreadTotal(): number {
  const chats = useChatsStore((s) => s.chats);
  return useReadStore((s) => chats.reduce((sum, c) => sum + unreadCount(c, s.read), 0));
}

/** `5`, or `99+` when it would not fit a badge. */
export function badgeText(count: number): string {
  return count > 99 ? '99+' : String(count);
}

/** Mark the chats on screen as read. Nothing is on screen while the window is hidden. */
function sync(): void {
  const { chats, loaded } = useChatsStore.getState();
  const { root, maximizedGroupId, restored } = useLayoutStore.getState();
  if (!loaded || !restored) return;
  const tabs = document.hidden ? new Set<string>() : visibleSessionIds(root, maximizedGroupId);
  const seen = new Set(chats.map((c) => c.id).filter((id) => tabs.has(chatTabId(id))));
  const { read } = useReadStore.getState();
  const next = updateRead(read, chats, seen);
  if (next === read) return;
  useReadStore.setState({ read: next });
  try {
    localStorage.setItem(READ_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

/** Keep the marks up to date while the app runs. Returns a cleanup function. */
export function startUnread(): () => void {
  const stops = [useChatsStore.subscribe(sync), useLayoutStore.subscribe(sync)];
  document.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    stops.forEach((stop) => stop());
    document.removeEventListener('visibilitychange', sync);
  };
}
