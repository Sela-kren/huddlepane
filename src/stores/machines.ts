import { create } from 'zustand';

import { machinesList } from '../ipc/api';
import type { Machine } from '../ipc/types';

interface MachinesState {
  machines: Machine[];
  refresh: () => Promise<void>;
}

let latest = 0;

export const useMachinesStore = create<MachinesState>()((set) => ({
  machines: [],
  refresh: async () => {
    // Connection changes come in bursts: an older answer must not win.
    const seq = ++latest;
    const machines = await machinesList();
    if (seq === latest) set({ machines });
  },
}));

export function useMachine(id: string | null | undefined): Machine | undefined {
  return useMachinesStore((st) => (id ? st.machines.find((m) => m.id === id) : undefined));
}
