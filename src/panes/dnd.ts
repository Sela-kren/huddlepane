/**
 * Pointer-based drag and drop of sessions: tabs, and rows of the Sessions
 * view in the sidebar. HTML5 drag and drop is avoided on purpose:
 * Tauri's file-drop handler intercepts it on Windows, and pointer events give
 * full control over the drop overlay.
 */
import { create } from 'zustand';

import { useLayoutStore } from '../stores/layout';
import { findGroup, groupOfSession } from './tree';

export type DropZone = 'center' | 'left' | 'right' | 'top' | 'bottom';

export type DropTarget =
  | { kind: 'tabs'; groupId: string; index: number; markerX: number }
  | { kind: 'zone'; groupId: string; zone: DropZone };

export interface DragState {
  sessionId: string;
  /** Group holding the session's tab, or null when it has none yet. */
  fromGroupId: string | null;
  label: string;
  x: number;
  y: number;
}

interface DndStore {
  drag: DragState | null;
  target: DropTarget | null;
}

export const useDndStore = create<DndStore>()(() => ({ drag: null, target: null }));

const THRESHOLD = 5;
/** Fraction of the pane size near an edge that splits instead of merging. */
const EDGE = 0.25;

/** Compute the drop zone for a point inside a group body rect. */
export function zoneAt(rect: DOMRect, x: number, y: number): DropZone {
  const rx = (x - rect.left) / Math.max(1, rect.width);
  const ry = (y - rect.top) / Math.max(1, rect.height);
  const d = { left: rx, right: 1 - rx, top: ry, bottom: 1 - ry };
  let best: DropZone = 'center';
  let min = EDGE;
  for (const k of ['left', 'right', 'top', 'bottom'] as const) {
    if (d[k] < min) {
      min = d[k];
      best = k;
    }
  }
  return best;
}

function hitTest(x: number, y: number): DropTarget | null {
  const els = document.elementsFromPoint(x, y);
  for (const el of els) {
    if (!(el instanceof HTMLElement)) continue;
    const strip = el.closest<HTMLElement>('[data-tabstrip]');
    if (strip?.dataset.tabstrip) {
      const groupId = strip.dataset.tabstrip;
      const tabs = [...strip.querySelectorAll<HTMLElement>('[data-tab-index]')];
      const stripRect = strip.getBoundingClientRect();
      let index = tabs.length;
      let markerX = tabs.length
        ? (tabs[tabs.length - 1]?.getBoundingClientRect().right ?? stripRect.left) - stripRect.left
        : 0;
      for (let i = 0; i < tabs.length; i++) {
        const r = tabs[i]?.getBoundingClientRect();
        if (r && x < r.left + r.width / 2) {
          index = i;
          markerX = r.left - stripRect.left;
          break;
        }
      }
      return { kind: 'tabs', groupId, index, markerX };
    }
    const body = el.closest<HTMLElement>('[data-group-body]');
    if (body?.dataset.groupBody) {
      return {
        kind: 'zone',
        groupId: body.dataset.groupBody,
        zone: zoneAt(body.getBoundingClientRect(), x, y),
      };
    }
  }
  return null;
}

/** Whether dropping here would change anything. */
function meaningful(drag: DragState, target: DropTarget): boolean {
  if (target.kind === 'tabs') return true;
  const group = findGroup(useLayoutStore.getState().root, target.groupId);
  if (!group) return false;
  if (target.zone === 'center') return target.groupId !== drag.fromGroupId;
  // Splitting a lone tab off its own group does nothing.
  return !(target.groupId === drag.fromGroupId && group.tabs.length === 1);
}

function commit(drag: DragState, target: DropTarget): void {
  const layout = useLayoutStore.getState();
  if (target.kind === 'tabs') {
    layout.move(drag.sessionId, target.groupId, target.index);
  } else if (target.zone === 'center') {
    const g = findGroup(layout.root, target.groupId);
    layout.move(drag.sessionId, target.groupId, g?.tabs.length ?? 0);
  } else {
    layout.split(target.groupId, target.zone, drag.sessionId);
  }
}

/**
 * Begin tracking a possible drag from a tab. Calls `onClick` instead when the
 * pointer is released without moving past the threshold.
 */
export function beginTabDrag(
  e: { button: number; clientX: number; clientY: number },
  info: { sessionId: string; groupId: string; label: string },
  onClick: () => void,
): void {
  beginDrag(e, info, onClick, () => undefined);
}

/**
 * Begin tracking a possible drag of a session from the sidebar onto a tab
 * strip, into a pane or onto a pane edge. `onDropped` runs after the layout
 * changed, for example to start a stopped session.
 */
export function beginSessionDrag(
  e: { button: number; clientX: number; clientY: number },
  info: { sessionId: string; label: string },
  onDropped: () => void,
): void {
  const from = groupOfSession(useLayoutStore.getState().root, info.sessionId);
  beginDrag(e, { ...info, groupId: from?.id ?? null }, () => undefined, onDropped);
}

function beginDrag(
  e: { button: number; clientX: number; clientY: number },
  info: { sessionId: string; groupId: string | null; label: string },
  onClick: () => void,
  onDropped: () => void,
): void {
  if (e.button !== 0) return;
  const startX = e.clientX;
  const startY = e.clientY;
  let dragging = false;

  const move = (ev: PointerEvent) => {
    if (!dragging) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < THRESHOLD) return;
      dragging = true;
      document.body.style.cursor = 'grabbing';
    }
    const drag: DragState = {
      sessionId: info.sessionId,
      fromGroupId: info.groupId,
      label: info.label,
      x: ev.clientX,
      y: ev.clientY,
    };
    const t = hitTest(ev.clientX, ev.clientY);
    useDndStore.setState({ drag, target: t && meaningful(drag, t) ? t : null });
  };

  const end = (commitDrop: boolean) => {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('blur', cancel);
    document.body.style.cursor = '';
    const { drag, target } = useDndStore.getState();
    useDndStore.setState({ drag: null, target: null });
    if (commitDrop && drag && target) {
      commit(drag, target);
      onDropped();
    }
  };
  const up = (ev: PointerEvent) => {
    if (!dragging) {
      end(false);
      if (ev.button === 0) onClick();
      return;
    }
    end(true);
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    }
  };
  const cancel = () => end(false);

  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('keydown', key, true);
  window.addEventListener('blur', cancel);
}
