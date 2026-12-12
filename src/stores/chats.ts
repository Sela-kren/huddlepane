import { useMemo } from 'react';
import { create } from 'zustand';

import { botsList, chatGet, chatsList, toAppError } from '../ipc/api';
import type { Bot, ChatDetail, ChatLiveEvent, ChatSummary } from '../ipc/types';
import { addLive, dropOver, type LiveChats } from './live';
import { PROFILE_COLORS } from './profiles';

interface ChatsState {
  bots: Bot[];
  chats: ChatSummary[];
  /** Messages of the chats opened so far, by chat id. */
  details: Record<string, ChatDetail>;
  /** What the bots are writing right now, by chat id and bot id. */
  live: LiveChats;
  loaded: boolean;
  /** Reload bots and chats. Resolves with data at least as new as this call. */
  refresh: () => Promise<void>;
  /** Reload the messages of a chat. */
  loadDetail: (id: string) => Promise<void>;
  /**
   * Put a chat returned by a command in place, without waiting for a reload.
   * `asOf` is the live event after which it was asked for, see `live.ts`.
   */
  applyDetail: (detail: ChatDetail, asOf?: number) => void;
  applyLive: (event: ChatLiveEvent) => void;
}

/**
 * Run `load` for every burst of calls: a call during a run starts one more
 * run afterwards, so the last result is never older than the last call.
 */
function coalesce(load: () => Promise<void>): () => Promise<void> {
  let current: Promise<void> | null = null;
  let next: Promise<void> | null = null;
  const start = (): Promise<void> => {
    const run = load().finally(() => {
      if (current === run) current = null;
    });
    current = run;
    return run;
  };
  return () => {
    if (!current) return start();
    if (!next) {
      const waiting = current
        .catch(() => undefined)
        .then(() => {
          next = null;
          return start();
        });
      next = waiting;
    }
    return next;
  };
}

function toSummary(detail: ChatDetail): ChatSummary {
  const { messages, tasks: _, ...summary } = detail;
  return { ...summary, lastMessage: messages[messages.length - 1] ?? null };
}

/** Counts live events. */
let lastLive = 0;
/** Start of the last turn that is over, by chat and bot. */
const over = new Map<string, number>();

/** Drop turns that are over, and remember them in case an event comes late. */
function prune(
  live: LiveChats,
  chat: Pick<ChatSummary, 'id' | 'workingBotIds'>,
  asOf: number,
): LiveChats {
  const next = dropOver(live, chat.id, chat.workingBotIds, asOf);
  if (next === live) return live;
  for (const turn of Object.values(live[chat.id] ?? {})) {
    if (!next[chat.id]?.[turn.botId]) over.set(`${chat.id} ${turn.botId}`, turn.startedAt);
  }
  return next;
}

/** Some bot has a turn here, though its chat says it is not working. */
function hasStray(live: LiveChats, chats: readonly ChatSummary[]): boolean {
  return chats.some((c) =>
    Object.keys(live[c.id] ?? {}).some((botId) => !c.workingBotIds.includes(botId)),
  );
}

/** Wait this long before looking again, in ms. */
const LOOK_AGAIN = 300;

const detailLoaders = new Map<string, () => Promise<void>>();

export const useChatsStore = create<ChatsState>()((set, get) => {
  const refresh = coalesce(async () => {
    const asOf = lastLive;
    const [bots, chats] = await Promise.all([botsList(), chatsList()]);
    const ids = new Set(chats.map((c) => c.id));
    const details = Object.fromEntries(Object.entries(get().details).filter(([id]) => ids.has(id)));
    const before = get().live;
    let live = Object.keys(before).every((id) => ids.has(id))
      ? before
      : Object.fromEntries(Object.entries(before).filter(([id]) => ids.has(id)));
    for (const c of chats) live = prune(live, c, asOf);
    set({ bots, chats, details, live, loaded: true });
    // The last event of a turn can come after its end was asked about, and
    // then nothing else would take the turn away.
    if (hasStray(live, chats)) {
      setTimeout(
        () =>
          void get()
            .refresh()
            .catch(() => undefined),
        LOOK_AGAIN,
      );
    }
  });

  return {
    bots: [],
    chats: [],
    details: {},
    live: {},
    loaded: false,
    refresh,

    loadDetail: (id) => {
      let load = detailLoaders.get(id);
      if (!load) {
        load = coalesce(async () => {
          const asOf = lastLive;
          try {
            get().applyDetail(await chatGet(id), asOf);
          } catch (err) {
            if (toAppError(err).code !== 'chat_not_found') throw err;
            detailLoaders.delete(id);
          }
        });
        detailLoaders.set(id, load);
      }
      return load();
    },

    applyDetail: (detail, asOf = 0) => {
      const { chats, details, live } = get();
      const summary = toSummary(detail);
      set({
        details: { ...details, [detail.id]: detail },
        chats: chats.some((c) => c.id === detail.id)
          ? chats.map((c) => (c.id === detail.id ? summary : c))
          : [...chats, summary],
        // The finished message takes the place of the one being written.
        live: prune(live, summary, asOf),
      });
    },

    applyLive: (event) => {
      lastLive += 1;
      if ((over.get(`${event.id} ${event.botId}`) ?? 0) >= event.startedAt) return;
      set({ live: addLive(get().live, event, lastLive) });
    },
  };
});

export function getChat(id: string): ChatSummary | undefined {
  return useChatsStore.getState().chats.find((c) => c.id === id);
}

export function getBot(id: string): Bot | undefined {
  return useChatsStore.getState().bots.find((b) => b.id === id);
}

/** Badge colour of a bot: its place in the bot list picks one. */
export function botColor(bots: readonly Bot[], id: string | null): string | undefined {
  const i = bots.findIndex((b) => b.id === id);
  // Start at the blue end, away from the usual account colours.
  return i < 0 ? undefined : PROFILE_COLORS[(i + 3) % PROFILE_COLORS.length];
}

/** The chats where a bot waits for the user to allow something. */
export function useAskingChats(): ChatSummary[] {
  const chats = useChatsStore((s) => s.chats);
  return useMemo(() => chats.filter((c) => c.asks.length > 0), [chats]);
}

/** Claude and Codex accounts can be bots. */
export function isBotAccount(agentType: string): boolean {
  return agentType === 'claude' || agentType === 'codex';
}

/** Only Claude bots can be allowed to change files and run commands. */
export function canEditFiles(agentType: string | undefined): boolean {
  return agentType === 'claude';
}
