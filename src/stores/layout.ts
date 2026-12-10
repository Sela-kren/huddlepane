/**
 * Workspace layout store: the pane tree, focus, maximize and sidebar state.
 * All tree edits go through the pure functions in `panes/tree.ts`. Changes
 * are saved through `layout_save`, debounced, once the saved layout has been
 * restored (so the empty startup state never overwrites it).
 */
import { create } from 'zustand';

import { layoutSave } from '../ipc/api';
import {
  activateTab,
  allGroups,
  closeGroup,
  closeTab,
  createGroup,
  cycleTab,
  DEFAULT_SIDEBAR,
  findGroup,
  moveTab,
  neighborGroup,
  openSession,
  pruneSessions,
  removeSession,
  resizeSplit,
  restoreLayout,
  serializeLayout,
  splitGroup,
  type Edge,
  type FocusDirection,
  type PaneNode,
  type SidebarState,
  type SidebarView,
} from '../panes/tree';

export const SIDEBAR_MIN = 170;
export const SIDEBAR_MAX = 720;

interface LayoutState {
  root: PaneNode;
  focusedGroupId: string | null;
  maximizedGroupId: string | null;
  sidebar: SidebarState;
  restored: boolean;

  restore: (blob: unknown, liveSessionIds: ReadonlySet<string>) => void;
  open: (sessionId: string, groupId?: string | null) => void;
  activate: (groupId: string, index: number) => void;
  closeTabAt: (groupId: string, index: number) => void;
  closeSession: (sessionId: string) => void;
  closeGroup: (groupId: string) => void;
  move: (sessionId: string, toGroupId: string, toIndex: number) => void;
  split: (groupId: string, edge: Edge, sessionId: string | null) => string;
  resize: (splitId: string, sizes: number[]) => void;
  focusGroup: (groupId: string) => void;
  focusNeighbor: (dir: FocusDirection) => boolean;
  cycle: (delta: number) => void;
  toggleMaximize: (groupId?: string) => void;
  prune: (liveSessionIds: ReadonlySet<string>) => void;
  setSidebarWidth: (width: number) => void;
  toggleSidebar: () => void;
  /** Selecting the active view again toggles the sidebar, like VS Code. */
  selectView: (view: SidebarView, opts?: { forceShow?: boolean }) => void;
}

function validFocus(root: PaneNode, id: string | null): string | null {
  const groups = allGroups(root);
  if (id && groups.some((g) => g.id === id)) return id;
  return groups[0]?.id ?? null;
}

function validMax(root: PaneNode, id: string | null): string | null {
  if (!id || allGroups(root).length < 2) return null;
  return findGroup(root, id) ? id : null;
}

const initialRoot = createGroup();

export const useLayoutStore = create<LayoutState>()((set, get) => {
  /** Apply a new tree and keep focus/maximize valid. */
  const commit = (root: PaneNode, focus?: string | null) => {
    const st = get();
    const focusedGroupId = validFocus(root, focus === undefined ? st.focusedGroupId : focus);
    set({ root, focusedGroupId, maximizedGroupId: validMax(root, st.maximizedGroupId) });
  };

  return {
    root: initialRoot,
    focusedGroupId: initialRoot.id,
    maximizedGroupId: null,
    sidebar: DEFAULT_SIDEBAR,
    restored: false,

    restore: (blob, live) => {
      const layout = restoreLayout(blob, live);
      if (layout) {
        set({
          root: layout.root,
          focusedGroupId: validFocus(layout.root, layout.focusedGroupId),
          sidebar: layout.sidebar,
          maximizedGroupId: null,
          restored: true,
        });
      } else {
        set({ restored: true });
      }
    },

    open: (sessionId, groupId) => {
      const st = get();
      // When a pane is maximized, open into it so the tab is visible.
      const target = groupId ?? st.maximizedGroupId ?? st.focusedGroupId;
      const r = openSession(st.root, target, sessionId);
      commit(r.root, r.groupId);
    },

    activate: (groupId, index) => commit(activateTab(get().root, groupId, index), groupId),

    closeTabAt: (groupId, index) => commit(closeTab(get().root, groupId, index)),

    closeSession: (sessionId) => commit(removeSession(get().root, sessionId)),

    closeGroup: (groupId) => commit(closeGroup(get().root, groupId)),

    move: (sessionId, toGroupId, toIndex) => {
      const r = moveTab(get().root, sessionId, toGroupId, toIndex);
      commit(r.root, r.groupId);
    },

    split: (groupId, edge, sessionId) => {
      const r = splitGroup(get().root, groupId, edge, sessionId);
      set({ maximizedGroupId: null });
      commit(r.root, r.groupId);
      return r.groupId;
    },

    resize: (splitId, sizes) => commit(resizeSplit(get().root, splitId, sizes)),

    focusGroup: (groupId) => {
      if (get().focusedGroupId !== groupId && findGroup(get().root, groupId)) {
        set({ focusedGroupId: groupId });
      }
    },

    focusNeighbor: (dir) => {
      const { root, focusedGroupId, maximizedGroupId } = get();
      if (!focusedGroupId || maximizedGroupId) return false;
      const next = neighborGroup(root, focusedGroupId, dir);
      if (next) set({ focusedGroupId: next });
      return Boolean(next);
    },

    cycle: (delta) => {
      const { root, focusedGroupId } = get();
      if (focusedGroupId) commit(cycleTab(root, focusedGroupId, delta));
    },

    toggleMaximize: (groupId) => {
      const { root, maximizedGroupId, focusedGroupId } = get();
      const id = groupId ?? focusedGroupId;
      if (maximizedGroupId) set({ maximizedGroupId: null });
      else if (id && allGroups(root).length > 1) set({ maximizedGroupId: id, focusedGroupId: id });
    },

    prune: (live) => commit(pruneSessions(get().root, live)),

    setSidebarWidth: (width) =>
      set({
        sidebar: {
          ...get().sidebar,
          width: Math.round(Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, width))),
        },
      }),

    toggleSidebar: () => set({ sidebar: { ...get().sidebar, visible: !get().sidebar.visible } }),

    selectView: (view, opts) => {
      const sb = get().sidebar;
      if (sb.view === view && sb.visible && !opts?.forceShow) {
        set({ sidebar: { ...sb, visible: false } });
      } else {
        set({ sidebar: { ...sb, view, visible: true } });
      }
    },
  };
});

// ---- persistence ---------------------------------------------------------------

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let lastSaved = '';

export function snapshotLayout(): string {
  const { root, focusedGroupId, sidebar } = useLayoutStore.getState();
  return JSON.stringify(serializeLayout(root, focusedGroupId, sidebar));
}

/** Save now if anything changed since the last save. */
export async function flushLayoutSave(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!useLayoutStore.getState().restored) return;
  const snap = snapshotLayout();
  if (snap === lastSaved) return;
  lastSaved = snap;
  await layoutSave(JSON.parse(snap) as unknown);
}

/** Start debounced saving (about 500 ms after the last change). */
export function startLayoutAutosave(delay = 500): () => void {
  const unsub = useLayoutStore.subscribe((st, prev) => {
    if (!st.restored) return;
    if (
      st.root === prev.root &&
      st.focusedGroupId === prev.focusedGroupId &&
      st.sidebar === prev.sidebar
    ) {
      return;
    }
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushLayoutSave().catch((err: unknown) => console.warn('layout_save failed', err));
    }, delay);
  });
  return unsub;
}
