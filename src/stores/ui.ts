import { create } from 'zustand';

import type { EnvInfo } from '../ipc/types';

export type ActivityView = 'sessions' | 'profiles' | 'settings';

interface UiState {
  sidebarVisible: boolean;
  activeView: ActivityView;
  env: EnvInfo | null;
  toggleSidebar: () => void;
  /** Selecting the active view again toggles the sidebar, like VS Code. */
  selectView: (view: ActivityView) => void;
  setEnv: (env: EnvInfo) => void;
}

export const useUiStore = create<UiState>()((set) => ({
  sidebarVisible: true,
  activeView: 'sessions',
  env: null,
  toggleSidebar: () => set((s) => ({ sidebarVisible: !s.sidebarVisible })),
  selectView: (view) =>
    set((s) =>
      s.activeView === view
        ? { sidebarVisible: !s.sidebarVisible }
        : { activeView: view, sidebarVisible: true },
    ),
  setEnv: (env) => set({ env }),
}));
