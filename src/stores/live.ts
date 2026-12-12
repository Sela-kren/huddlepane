/** The turns that bots are working on right now, as plain data. */
import type { ChatLiveEvent } from '../ipc/types';

export interface LiveTurn extends ChatLiveEvent {
  /** The last thing the bot did was write, not use a tool. */
  writing: boolean;
  /** Number of the live event it came with. */
  seq: number;
}

/** By bot id. */
export type LiveTurns = Readonly<Record<string, LiveTurn>>;

/** By chat id. */
export type LiveChats = Readonly<Record<string, LiveTurns>>;

/** Take in a live event. One from an older turn of the bot changes nothing. */
export function addLive(live: LiveChats, e: ChatLiveEvent, seq: number): LiveChats {
  const turns = live[e.id] ?? {};
  const known = turns[e.botId];
  if (known && known.startedAt > e.startedAt) return live;
  const before = known?.startedAt === e.startedAt ? known : undefined;
  let writing = before?.writing ?? e.text !== '';
  if (before && e.steps.length > before.steps.length) writing = false;
  else if (before && e.text.length > before.text.length) writing = true;
  return { ...live, [e.id]: { ...turns, [e.botId]: { ...e, writing, seq } } };
}

/**
 * Drop the turns of a chat whose bots are no longer working. What the chat
 * says may be older than the newest live events: turns that were heard of
 * after event number `asOf` stay.
 */
export function dropOver(
  live: LiveChats,
  chatId: string,
  working: readonly string[],
  asOf: number,
): LiveChats {
  const turns = Object.entries(live[chatId] ?? {});
  const kept = turns.filter(([botId, t]) => working.includes(botId) || t.seq > asOf);
  if (kept.length === turns.length) return live;
  const { [chatId]: _, ...rest } = live;
  return kept.length ? { ...rest, [chatId]: Object.fromEntries(kept) } : rest;
}

/** The bots at work, the one that started first in front. */
export function writersOf(
  chat: { botIds: readonly string[]; workingBotIds: readonly string[] },
  turns: LiveTurns = {},
): string[] {
  const start = (id: string) => turns[id]?.startedAt ?? 0;
  return chat.botIds
    .filter((id) => turns[id] || chat.workingBotIds.includes(id))
    .sort((a, b) => start(a) - start(b));
}
