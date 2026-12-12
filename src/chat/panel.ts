/** Whether the team panel is shown next to a chat, and how wide. Kept for this window. */
import { create } from 'zustand';

/** From this width (px) of a chat on, the panel fits next to the conversation. */
export const PANEL_FITS = 960;

export const PANEL_WIDTH = 350;
const MIN_WIDTH = 280;
const MAX_WIDTH = 520;
/** What the conversation keeps. */
const MIN_REST = 600;

const KEY = 'agentdeck.chats.team';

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
