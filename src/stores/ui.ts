import { create } from 'zustand';

import type {
  Bot,
  ChatKind,
  ChatSummary,
  DetectedAgent,
  EnvInfo,
  Machine,
  Profile,
} from '../ipc/types';

export interface MenuItem {
  id: string;
  label: string;
  icon?: string;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  run: () => void;
}

export type MenuEntry = MenuItem | 'separator';

export interface ContextMenuState {
  x: number;
  y: number;
  items: MenuEntry[];
  /** Element to refocus when the menu closes. */
  returnFocus?: HTMLElement | null;
}

export interface NewSessionPreset {
  profile?: string | null;
  cwd?: string;
  /** Id of the remote machine to start it on. */
  machine?: string;
}

/** What was typed in the New Chat dialog, kept while a bot is made from it. */
export interface ChatDraft {
  kind: ChatKind;
  name: string;
  cwd: string;
  botIds: string[];
  /** Delete pictures and bot files after this many days; null keeps them. */
  cleanDays?: number | null;
}

export interface ChatDialogState {
  kind: 'chat';
  /** Set when editing. */
  chat?: ChatSummary;
  draft?: ChatDraft;
}

export type DialogState =
  | ChatDialogState
  /** `returnTo`: the chat dialog to go back to, with the new bot picked. */
  | { kind: 'bot'; bot?: Bot; copyOf?: Bot; returnTo?: ChatDialogState }
  | { kind: 'newSession'; preset?: NewSessionPreset }
  /** `newSession`: go on to start a session on the new machine. */
  | { kind: 'machine'; machine?: Machine; newSession?: boolean }
  | { kind: 'addAccount' }
  | { kind: 'importAccounts'; found: DetectedAgent[] }
  | { kind: 'searchTerminals' }
  | { kind: 'chatHelp' }
  /** The pictures of a chat, starting with the one called `name`. */
  | { kind: 'pictures'; chatId: string; name: string }
  | { kind: 'accountAdded'; profile: Profile }
  | {
      kind: 'confirm';
      title: string;
      message: string;
      detail?: string;
      confirmLabel: string;
      danger?: boolean;
      onConfirm: () => void | Promise<void>;
    };

export type ToastKind = 'info' | 'warning' | 'error';

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  detail?: string;
  actions?: ToastAction[];
  /** Auto-dismiss after ms; 0 keeps it until dismissed. */
  timeout: number;
  /** Toasts with the same key replace each other. */
  key?: string;
}

export type RenameTarget = { kind: 'session'; id: string } | { kind: 'account'; id: string };

interface UiState {
  env: EnvInfo | null;
  paletteOpen: boolean;
  paletteInitial: string;
  dialog: DialogState | null;
  menu: ContextMenuState | null;
  toasts: Toast[];
  renaming: RenameTarget | null;
  setEnv: (env: EnvInfo) => void;
  openPalette: (initial?: string) => void;
  closePalette: () => void;
  openDialog: (d: DialogState) => void;
  closeDialog: () => void;
  openMenu: (m: ContextMenuState) => void;
  closeMenu: () => void;
  pushToast: (t: Omit<Toast, 'id' | 'timeout'> & { timeout?: number }) => number;
  dismissToast: (id: number) => void;
  setRenaming: (t: RenameTarget | null) => void;
}

let toastSeq = 0;

export const useUiStore = create<UiState>()((set, get) => ({
  env: null,
  paletteOpen: false,
  paletteInitial: '',
  dialog: null,
  menu: null,
  toasts: [],
  renaming: null,
  setEnv: (env) => set({ env }),
  openPalette: (initial = '') => set({ paletteOpen: true, paletteInitial: initial, menu: null }),
  closePalette: () => set({ paletteOpen: false }),
  openDialog: (dialog) => set({ dialog, paletteOpen: false, menu: null }),
  closeDialog: () => set({ dialog: null }),
  openMenu: (menu) => set({ menu }),
  closeMenu: () => set({ menu: null }),
  pushToast: (t) => {
    const id = ++toastSeq;
    const toast: Toast = { timeout: t.kind === 'error' ? 10000 : 6000, ...t, id };
    const rest = t.key ? get().toasts.filter((x) => x.key !== t.key) : get().toasts;
    set({ toasts: [...rest, toast].slice(-5) });
    return id;
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  setRenaming: (renaming) => set({ renaming }),
}));
