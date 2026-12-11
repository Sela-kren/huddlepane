import { create } from 'zustand';

import { profileAdd, profileDelete, profileLink, profileRename, profilesList } from '../ipc/api';
import type { AgentKind, AgentType, Profile } from '../ipc/types';

interface ProfilesState {
  profiles: Profile[];
  loaded: boolean;
  refresh: () => Promise<void>;
  add: (name: string, agent: AgentKind, color: string) => Promise<Profile>;
  /** Add the login an agent already has on this computer. */
  link: (name: string, agent: AgentKind, color: string) => Promise<Profile>;
  rename: (name: string, newName: string) => Promise<Profile>;
  remove: (name: string) => Promise<void>;
}

export const useProfilesStore = create<ProfilesState>()((set, get) => ({
  profiles: [],
  loaded: false,
  refresh: async () => {
    set({ profiles: await profilesList(), loaded: true });
  },
  add: async (name, agent, color) => {
    const p = await profileAdd(name, agent, color);
    set({ profiles: [...get().profiles, p] });
    return p;
  },
  link: async (name, agent, color) => {
    const p = await profileLink(name, agent, color);
    set({ profiles: [...get().profiles, p] });
    return p;
  },
  rename: async (name, newName) => {
    const p = await profileRename(name, newName);
    set({ profiles: get().profiles.map((x) => (x.name === name ? p : x)) });
    return p;
  },
  remove: async (name) => {
    await profileDelete(name);
    set({ profiles: get().profiles.filter((x) => x.name !== name) });
  },
}));

export function getProfile(name: string | null | undefined): Profile | undefined {
  if (!name) return undefined;
  return useProfilesStore.getState().profiles.find((p) => p.name === name);
}

export const AGENT_LABELS: Record<AgentType, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  aider: 'Aider',
  custom: 'Custom command',
};

export function agentLabel(agent: AgentKind): string {
  return agent.type === 'custom' ? agent.command || AGENT_LABELS.custom : AGENT_LABELS[agent.type];
}

/** Small colour palette offered when adding an account. */
export const PROFILE_COLORS = [
  '#d97757',
  '#e2c08d',
  '#89d185',
  '#4ec9b0',
  '#3794ff',
  '#b180d7',
  '#f14c4c',
  '#c5c5c5',
] as const;
