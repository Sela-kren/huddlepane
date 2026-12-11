import { create } from 'zustand';

import { botsList, chatGet, chatsList, toAppError } from '../ipc/api';
import type { Bot, ChatDetail, ChatLiveEvent, ChatSummary } from '../ipc/types';
import { PROFILE_COLORS } from './profiles';

interface ChatsState {
  bots: Bot[];
  chats: ChatSummary[];
  /** Messages of the chats opened so far, by chat id. */
  details: Record<string, ChatDetail>;
  /** What a bot is writing right now, by chat id. */
  live: Record<string, ChatLiveEvent>;
  loaded: boolean;
  /** Reload bots and chats. Resolves with data at least as new as this call. */
  refresh: () => Promise<void>;
  /** Reload the messages of a chat. */
  loadDetail: (id: string) => Promise<void>;
  /** Put a chat returned by a command in place, without waiting for a reload. */
  applyDetail: (detail: ChatDetail) => void;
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
  const { messages, ...summary } = detail;
  return { ...summary, lastMessage: messages[messages.length - 1] ?? null };
}

const detailLoaders = new Map<string, () => Promise<void>>();

export const useChatsStore = create<ChatsState>()((set, get) => {
  const refresh = coalesce(async () => {
    const [bots, chats] = await Promise.all([botsList(), chatsList()]);
    const live = new Set(chats.map((c) => c.id));
    const details = Object.fromEntries(
      Object.entries(get().details).filter(([id]) => live.has(id)),
    );
    const { live: writing } = get();
    const kept = Object.entries(writing).filter(([id]) =>
      chats.some((c) => c.id === id && c.state === 'working'),
    );
    set({ bots, chats, details, live: Object.fromEntries(kept), loaded: true });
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
          try {
            get().applyDetail(await chatGet(id));
          } catch (err) {
            if (toAppError(err).code !== 'chat_not_found') throw err;
            detailLoaders.delete(id);
          }
        });
        detailLoaders.set(id, load);
      }
      return load();
    },

    applyDetail: (detail) => {
      const { chats, details, live } = get();
      const summary = toSummary(detail);
      set({
        details: { ...details, [detail.id]: detail },
        chats: chats.some((c) => c.id === detail.id)
          ? chats.map((c) => (c.id === detail.id ? summary : c))
          : [...chats, summary],
      });
      // The finished message takes the place of the one being written.
      if (live[detail.id] && live[detail.id]?.botId !== detail.workingBotId) {
        const { [detail.id]: _done, ...rest } = live;
        set({ live: rest });
      }
    },

    applyLive: (event) => set({ live: { ...get().live, [event.id]: event } }),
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

/** Claude accounts, the only ones that can be bots. */
export function isBotAccount(agentType: string): boolean {
  return agentType === 'claude';
}
