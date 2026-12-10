import { create } from 'zustand';

import { sessionsList } from '../ipc/api';
import type { Session, SessionStatusEvent } from '../ipc/types';

interface SessionsState {
  sessions: Session[];
  loaded: boolean;
  /** Reload from `sessions_list` (coalesces concurrent calls). */
  refresh: () => Promise<Session[]>;
  applyStatus: (e: SessionStatusEvent) => void;
  upsert: (s: Session) => void;
  removeLocal: (id: string) => void;
}

let inflight: Promise<Session[]> | null = null;

export const useSessionsStore = create<SessionsState>()((set, get) => ({
  sessions: [],
  loaded: false,
  refresh: () => {
    if (!inflight) {
      inflight = sessionsList()
        .then((sessions) => {
          set({ sessions, loaded: true });
          return sessions;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  },
  applyStatus: ({ id, status }) => {
    const { sessions } = get();
    if (!sessions.some((s) => s.id === id && s.status !== status)) return;
    set({ sessions: sessions.map((s) => (s.id === id ? { ...s, status } : s)) });
  },
  upsert: (session) => {
    const { sessions } = get();
    const exists = sessions.some((s) => s.id === session.id);
    set({
      sessions: exists
        ? sessions.map((s) => (s.id === session.id ? session : s))
        : [...sessions, session],
    });
  },
  removeLocal: (id) => set({ sessions: get().sessions.filter((s) => s.id !== id) }),
}));

export function getSession(id: string): Session | undefined {
  return useSessionsStore.getState().sessions.find((s) => s.id === id);
}

export function useSession(id: string | null | undefined): Session | undefined {
  return useSessionsStore((st) => (id ? st.sessions.find((s) => s.id === id) : undefined));
}
