/** Whether the team panel is shown next to a chat, how wide, and how the bots at work show. */
import { create } from 'zustand';

/** From this width (px) of a chat on, the panel fits next to the conversation. */
export const PANEL_FITS = 960;

export const PANEL_WIDTH = 350;
const MIN_WIDTH = 280;
const MAX_WIDTH = 520;
/** What the conversation keeps. */
const MIN_REST = 600;

const KEY = 'agentdeck.chats.team';
const FOLD_KEY = 'agentdeck.chats.workFolded';

interface PanelState {
  open: boolean;
  width: number;
}

/** A width that leaves room for the conversation, in a chat this wide. */
export function panelWidth(width: number, chatWidth = Infinity): number {
  const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, chatWidth - MIN_REST));
  return Math.round(Math.max(MIN_WIDTH, Math.min(max, width)));
}

/** Saved state; anything unusable gives the default. */
export function parsePanel(raw: string | null): PanelState {
  let open: unknown;
  let width: unknown;
  try {
    const value: unknown = JSON.parse(raw ?? '{}');
    if (typeof value === 'object' && value !== null) ({ open, width } = value as PanelState);
  } catch {
    // use the default
  }
  return {
    open: open !== false,
    width: typeof width === 'number' ? panelWidth(width) : PANEL_WIDTH,
  };
}

function load(): PanelState {
  try {
    return parsePanel(localStorage.getItem(KEY));
  } catch {
    return parsePanel(null);
  }
}

export const usePanelStore = create<PanelState>()(() => load());

export function savePanel(patch: Partial<PanelState>): void {
  usePanelStore.setState(patch);
  try {
    localStorage.setItem(KEY, JSON.stringify(usePanelStore.getState()));
  } catch {
    // ignore
  }
}

function loadFolded(): boolean {
  try {
    return localStorage.getItem(FOLD_KEY) === '1';
  } catch {
    return false;
  }
}

/** The bots at work are one row of names, instead of a line for each. */
export const useFoldStore = create<{ folded: boolean }>()(() => ({ folded: loadFolded() }));

export function saveFolded(folded: boolean): void {
  useFoldStore.setState({ folded });
  try {
    localStorage.setItem(FOLD_KEY, folded ? '1' : '0');
  } catch {
    // ignore
  }
}
