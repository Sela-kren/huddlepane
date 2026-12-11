/**
 * Pure operations on the workspace layout tree (ARCHITECTURE.md section 10).
 *
 * The tree is made of split nodes (row or column, N children with fractional
 * sizes that sum to 1) and tab-group leaves. Every operation returns a new
 * tree and never mutates its input. A session appears in at most one tab.
 * After each operation the tree is normalized: empty groups are removed
 * (except a lone root group, which is the empty workspace), splits with one
 * child are unwrapped and nested splits of the same direction are flattened.
 */

export type Direction = 'row' | 'column';
export type Edge = 'left' | 'right' | 'top' | 'bottom';
export type FocusDirection = 'left' | 'right' | 'up' | 'down';

export interface Tab {
  /** A session id, or a chat tab id (see `chatTabId`). */
  sessionId: string;
}

const CHAT_PREFIX = 'chat:';

/** Tab id of a chat. Session ids are UUIDs, so the two never clash. */
export function chatTabId(chatId: string): string {
  return CHAT_PREFIX + chatId;
}

/** The chat shown by a tab, or null when the tab is a session. */
export function chatIdOfTab(tabId: string): string | null {
  return tabId.startsWith(CHAT_PREFIX) ? tabId.slice(CHAT_PREFIX.length) : null;
}

export interface GroupNode {
  kind: 'group';
  id: string;
  tabs: Tab[];
  activeIndex: number;
}

export interface SplitNode {
  kind: 'split';
  id: string;
  direction: Direction;
  sizes: number[];
  children: PaneNode[];
}

export type PaneNode = GroupNode | SplitNode;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

let counter = 0;

/** Short unique id for a node. */
export function newId(prefix: 'g' | 's'): string {
  counter += 1;
  return `${prefix}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function createGroup(sessionIds: string[] = [], activeIndex = 0): GroupNode {
  return {
    kind: 'group',
    id: newId('g'),
    tabs: sessionIds.map((sessionId) => ({ sessionId })),
    activeIndex: sessionIds.length ? Math.min(activeIndex, sessionIds.length - 1) : 0,
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

// ---- queries ---------------------------------------------------------------

/** All groups in visual order (depth first, left to right, top to bottom). */
export function allGroups(root: PaneNode): GroupNode[] {
  if (root.kind === 'group') return [root];
  return root.children.flatMap(allGroups);
}

export function findGroup(root: PaneNode, groupId: string): GroupNode | undefined {
  return allGroups(root).find((g) => g.id === groupId);
}

export function findNode(root: PaneNode, id: string): PaneNode | undefined {
  if (root.id === id) return root;
  if (root.kind === 'split') {
    for (const child of root.children) {
      const found = findNode(child, id);
      if (found) return found;
    }
  }
  return undefined;
}

function findParent(root: PaneNode, id: string): { parent: SplitNode; index: number } | undefined {
  if (root.kind === 'group') return undefined;
  const index = root.children.findIndex((c) => c.id === id);
  if (index >= 0) return { parent: root, index };
  for (const child of root.children) {
    const found = findParent(child, id);
    if (found) return found;
  }
  return undefined;
}

export function groupOfSession(root: PaneNode, sessionId: string): GroupNode | undefined {
  return allGroups(root).find((g) => g.tabs.some((t) => t.sessionId === sessionId));
}

export function activeSessionOf(group: GroupNode | undefined): string | undefined {
  return group?.tabs[group.activeIndex]?.sessionId;
}

/** Session ids that have a tab anywhere in the tree. */
export function sessionIdsInTree(root: PaneNode): Set<string> {
  const ids = new Set<string>();
  for (const g of allGroups(root)) for (const t of g.tabs) ids.add(t.sessionId);
  return ids;
}

/** Session ids that are currently on screen (the active tab of every group). */
export function visibleSessionIds(root: PaneNode, maximizedGroupId?: string | null): Set<string> {
  const groups = allGroups(root).filter((g) => !maximizedGroupId || g.id === maximizedGroupId);
  const ids = new Set<string>();
  for (const g of groups) {
    const id = activeSessionOf(g);
    if (id) ids.add(id);
  }
  return ids;
}

export function isEmpty(root: PaneNode): boolean {
  return allGroups(root).every((g) => g.tabs.length === 0);
}

// ---- normalization ---------------------------------------------------------

function normalizeSizes(sizes: number[]): number[] {
  const clean = sizes.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (total <= 0) return clean.map(() => 1 / Math.max(1, clean.length));
  return clean.map((s) => s / total);
}

function fixActiveIndex(group: GroupNode): void {
  if (group.tabs.length === 0) group.activeIndex = 0;
  else group.activeIndex = Math.max(0, Math.min(group.activeIndex, group.tabs.length - 1));
}

/** Returns the normalized node, or null when it should disappear. */
function normalizeNode(node: PaneNode): PaneNode | null {
  if (node.kind === 'group') {
    fixActiveIndex(node);
    return node.tabs.length ? node : null;
  }
  const children: PaneNode[] = [];
  const sizes: number[] = [];
  const base = normalizeSizes(
    node.sizes.length === node.children.length ? node.sizes : node.children.map(() => 1),
  );
  node.children.forEach((child, i) => {
    const n = normalizeNode(child);
    if (!n) return;
    const size = base[i] ?? 0;
    if (n.kind === 'split' && n.direction === node.direction) {
      n.children.forEach((grandChild, j) => {
        children.push(grandChild);
        sizes.push(size * (n.sizes[j] ?? 0));
      });
    } else {
      children.push(n);
      sizes.push(size);
    }
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0] ?? null;
  return { ...node, children, sizes: normalizeSizes(sizes) };
}

/**
 * Normalize a tree. Mutates and returns `root` (callers pass a clone).
 * An all-empty tree collapses to a single empty group, reusing the first
 * group's id so focus can stay put.
 */
export function normalize(root: PaneNode): PaneNode {
  const firstId = allGroups(root)[0]?.id;
  const n = normalizeNode(root);
  if (n) return n;
  const empty = createGroup();
  if (firstId) empty.id = firstId;
  return empty;
}

// ---- tab operations ----------------------------------------------------------

/** Detach a session's tab without normalizing. Mutates `root`. */
function takeTab(root: PaneNode, sessionId: string): GroupNode | undefined {
  const group = groupOfSession(root, sessionId);
  if (!group) return undefined;
  const index = group.tabs.findIndex((t) => t.sessionId === sessionId);
  group.tabs.splice(index, 1);
  if (index < group.activeIndex || group.activeIndex >= group.tabs.length) {
    group.activeIndex = Math.max(0, group.activeIndex - 1);
  }
  return group;
}

export interface OpResult {
  root: PaneNode;
  /** Group that should receive focus after the operation. */
  groupId: string;
}

/**
 * Show a session. If it already has a tab, that tab is activated where it is.
 * Otherwise a tab is added to `groupId` (or the first group) after the active tab.
 */
export function openSession(root: PaneNode, groupId: string | null, sessionId: string): OpResult {
  const r = clone(root);
  const existing = groupOfSession(r, sessionId);
  if (existing) {
    existing.activeIndex = existing.tabs.findIndex((t) => t.sessionId === sessionId);
    return { root: r, groupId: existing.id };
  }
  const target = (groupId ? findGroup(r, groupId) : undefined) ?? allGroups(r)[0];
  if (!target) {
    const g = createGroup([sessionId]);
    return { root: g, groupId: g.id };
  }
  const at = target.tabs.length ? target.activeIndex + 1 : 0;
  target.tabs.splice(at, 0, { sessionId });
  target.activeIndex = at;
  return { root: normalize(r), groupId: target.id };
}

export function activateTab(root: PaneNode, groupId: string, index: number): PaneNode {
  const r = clone(root);
  const g = findGroup(r, groupId);
  if (g && index >= 0 && index < g.tabs.length) g.activeIndex = index;
  return r;
}

/** Cycle the active tab of a group by `delta`, wrapping around. */
export function cycleTab(root: PaneNode, groupId: string, delta: number): PaneNode {
  const g = findGroup(root, groupId);
  if (!g || g.tabs.length === 0) return root;
  const n = g.tabs.length;
  return activateTab(root, groupId, (((g.activeIndex + delta) % n) + n) % n);
}

/** Remove a session's tab wherever it is. */
export function removeSession(root: PaneNode, sessionId: string): PaneNode {
  const r = clone(root);
  if (!takeTab(r, sessionId)) return root;
  return normalize(r);
}

export function closeTab(root: PaneNode, groupId: string, index: number): PaneNode {
  const g = findGroup(root, groupId);
  const sessionId = g?.tabs[index]?.sessionId;
  return sessionId ? removeSession(root, sessionId) : root;
}

/** Close every tab of a group (the group then collapses). */
export function closeGroup(root: PaneNode, groupId: string): PaneNode {
  const r = clone(root);
  const g = findGroup(r, groupId);
  if (!g) return root;
  g.tabs = [];
  return normalize(r);
}

/** Drop every tab whose session is not in `live`. */
export function pruneSessions(root: PaneNode, live: ReadonlySet<string>): PaneNode {
  const ids = sessionIdsInTree(root);
  if ([...ids].every((id) => live.has(id))) return root;
  const r = clone(root);
  for (const g of allGroups(r)) {
    const active = activeSessionOf(g);
    g.tabs = g.tabs.filter((t) => live.has(t.sessionId));
    const idx = active ? g.tabs.findIndex((t) => t.sessionId === active) : -1;
    g.activeIndex = idx >= 0 ? idx : Math.min(g.activeIndex, Math.max(0, g.tabs.length - 1));
  }
  return normalize(r);
}

/**
 * Move a session's tab to `toGroupId` at `toIndex` (clamped). Works within a
 * group (reorder) and across groups. The moved tab becomes active.
 */
export function moveTab(
  root: PaneNode,
  sessionId: string,
  toGroupId: string,
  toIndex: number,
): OpResult {
  const r = clone(root);
  const from = groupOfSession(r, sessionId);
  const to = findGroup(r, toGroupId);
  if (!to) return { root, groupId: from?.id ?? toGroupId };
  // A session without a tab yet (dragged from the sidebar) is inserted.
  const fromIndex = from ? from.tabs.findIndex((t) => t.sessionId === sessionId) : -1;
  let index = toIndex;
  if (from === to && fromIndex < index) index -= 1;
  takeTab(r, sessionId);
  index = Math.max(0, Math.min(index, to.tabs.length));
  to.tabs.splice(index, 0, { sessionId });
  to.activeIndex = index;
  return { root: normalize(r), groupId: to.id };
}

/**
 * Put a new group next to `targetGroupId` on `edge`. When `sessionId` is
 * given its tab moves (or is added) into the new group. Splitting a group's
 * only tab off itself is a no-op.
 */
export function splitGroup(
  root: PaneNode,
  targetGroupId: string,
  edge: Edge,
  sessionId: string | null,
): OpResult {
  const r = clone(root);
  const target = findGroup(r, targetGroupId);
  if (!target) return { root, groupId: targetGroupId };
  if (sessionId) {
    const from = groupOfSession(r, sessionId);
    if (from === target && target.tabs.length === 1) return { root, groupId: target.id };
    takeTab(r, sessionId);
  }
  const fresh = createGroup(sessionId ? [sessionId] : []);
  const direction: Direction = edge === 'left' || edge === 'right' ? 'row' : 'column';
  const before = edge === 'left' || edge === 'top';
  const loc = findParent(r, target.id);

  let next: PaneNode = r;
  if (loc && loc.parent.direction === direction) {
    const { parent, index } = loc;
    const half = (parent.sizes[index] ?? 1 / parent.children.length) / 2;
    parent.sizes[index] = half;
    parent.children.splice(before ? index : index + 1, 0, fresh);
    parent.sizes.splice(before ? index : index + 1, 0, half);
  } else {
    const split: SplitNode = {
      kind: 'split',
      id: newId('s'),
      direction,
      sizes: [0.5, 0.5],
      children: before ? [fresh, target] : [target, fresh],
    };
    if (loc) loc.parent.children[loc.index] = split;
    else next = split;
  }

  // A freshly created empty group must survive normalization until it is
  // filled, so normalize with a placeholder tab.
  const placeholder = !sessionId;
  if (placeholder) fresh.tabs.push({ sessionId: '\0placeholder' });
  const normalized = normalize(next);
  if (placeholder) {
    const g = findGroup(normalized, fresh.id);
    if (g) g.tabs = [];
  }
  return { root: normalized, groupId: fresh.id };
}

/** Set the sizes of a split. Sizes are normalized to sum to 1. */
export function resizeSplit(root: PaneNode, splitId: string, sizes: number[]): PaneNode {
  const r = clone(root);
  const node = findNode(r, splitId);
  if (!node || node.kind !== 'split' || sizes.length !== node.children.length) return root;
  node.sizes = normalizeSizes(sizes);
  return r;
}

// ---- geometry ----------------------------------------------------------------

/** Rectangles of every group in unit coordinates (the workspace is 1 x 1). */
export function computeRects(
  root: PaneNode,
  rect: Rect = { x: 0, y: 0, w: 1, h: 1 },
  out: Map<string, Rect> = new Map(),
): Map<string, Rect> {
  if (root.kind === 'group') {
    out.set(root.id, rect);
    return out;
  }
  let offset = 0;
  root.children.forEach((child, i) => {
    const size = root.sizes[i] ?? 0;
    const childRect =
      root.direction === 'row'
        ? { x: rect.x + offset * rect.w, y: rect.y, w: size * rect.w, h: rect.h }
        : { x: rect.x, y: rect.y + offset * rect.h, w: rect.w, h: size * rect.h };
    offset += size;
    computeRects(child, childRect, out);
  });
  return out;
}

/** The group adjacent to `groupId` in direction `dir`, if any. */
export function neighborGroup(
  root: PaneNode,
  groupId: string,
  dir: FocusDirection,
): string | undefined {
  const rects = computeRects(root);
  const cur = rects.get(groupId);
  if (!cur) return undefined;
  const eps = 1e-6;
  let best: { id: string; dist: number; overlap: number } | undefined;
  for (const [id, r] of rects) {
    if (id === groupId) continue;
    let dist: number;
    let overlap: number;
    if (dir === 'left' || dir === 'right') {
      dist = dir === 'right' ? r.x - (cur.x + cur.w) : cur.x - (r.x + r.w);
      overlap = Math.min(cur.y + cur.h, r.y + r.h) - Math.max(cur.y, r.y);
    } else {
      dist = dir === 'down' ? r.y - (cur.y + cur.h) : cur.y - (r.y + r.h);
      overlap = Math.min(cur.x + cur.w, r.x + r.w) - Math.max(cur.x, r.x);
    }
    if (dist < -eps || overlap <= eps) continue;
    if (
      !best ||
      dist < best.dist - eps ||
      (Math.abs(dist - best.dist) <= eps && overlap > best.overlap)
    ) {
      best = { id, dist, overlap };
    }
  }
  return best?.id;
}

// ---- persistence -------------------------------------------------------------

export type SidebarView = 'sessions' | 'chat' | 'accounts' | 'explorer' | 'tasks' | 'settings';

export const SIDEBAR_VIEWS: readonly SidebarView[] = [
  'sessions',
  'chat',
  'accounts',
  'explorer',
  'tasks',
  'settings',
];

export interface SidebarState {
  visible: boolean;
  view: SidebarView;
  width: number;
}

/** Saved shape. Versioned; unknown versions are ignored on load. */
export interface LayoutV1 {
  version: 1;
  root: PaneNode;
  focusedGroupId: string | null;
  sidebar: SidebarState;
}

export const DEFAULT_SIDEBAR: SidebarState = { visible: true, view: 'sessions', width: 280 };

export function serializeLayout(
  root: PaneNode,
  focusedGroupId: string | null,
  sidebar: SidebarState,
): LayoutV1 {
  return { version: 1, root: clone(root), focusedGroupId, sidebar: { ...sidebar } };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate an untrusted node; returns null when it is malformed. */
function parseNode(v: unknown, seen: Set<string>, depth: number): PaneNode | null {
  if (!isRecord(v) || depth > 32) return null;
  const id = typeof v.id === 'string' && v.id ? v.id : null;
  if (v.kind === 'group') {
    const tabs: Tab[] = [];
    if (Array.isArray(v.tabs)) {
      for (const t of v.tabs) {
        if (isRecord(t) && typeof t.sessionId === 'string' && !seen.has(t.sessionId)) {
          seen.add(t.sessionId);
          tabs.push({ sessionId: t.sessionId });
        }
      }
    }
    const activeIndex = typeof v.activeIndex === 'number' ? Math.floor(v.activeIndex) : 0;
    return { kind: 'group', id: id ?? newId('g'), tabs, activeIndex };
  }
  if (v.kind === 'split') {
    if (v.direction !== 'row' && v.direction !== 'column') return null;
    if (!Array.isArray(v.children)) return null;
    const children: PaneNode[] = [];
    const sizes: number[] = [];
    const rawSizes: unknown[] = Array.isArray(v.sizes) ? v.sizes : [];
    const rawChildren: unknown[] = v.children;
    rawChildren.forEach((c, i) => {
      const n = parseNode(c, seen, depth + 1);
      if (!n) return;
      children.push(n);
      const s = rawSizes[i];
      sizes.push(typeof s === 'number' && s > 0 ? s : 1 / rawChildren.length);
    });
    return { kind: 'split', id: id ?? newId('s'), direction: v.direction, sizes, children };
  }
  return null;
}

/**
 * Restore a saved layout blob. Tabs whose session is not in `liveSessionIds`
 * are dropped, duplicate tabs are removed and empty groups collapse. Returns
 * null for anything that is not a valid `LayoutV1`.
 */
export function restoreLayout(blob: unknown, liveSessionIds: ReadonlySet<string>): LayoutV1 | null {
  if (!isRecord(blob) || blob.version !== 1) return null;
  const parsed = parseNode(blob.root, new Set(), 0);
  if (!parsed) return null;
  // Fix the active index against the unpruned tab list first, so the active
  // session survives pruning even when tabs before it are dropped.
  for (const g of allGroups(parsed)) fixActiveIndex(g);
  const root = pruneSessions(normalize(parsed), liveSessionIds);
  const groups = allGroups(root);
  const focused =
    typeof blob.focusedGroupId === 'string' && groups.some((g) => g.id === blob.focusedGroupId)
      ? blob.focusedGroupId
      : (groups[0]?.id ?? null);
  const sb = isRecord(blob.sidebar) ? blob.sidebar : {};
  const view = SIDEBAR_VIEWS.find((x) => x === sb.view) ?? DEFAULT_SIDEBAR.view;
  const width =
    typeof sb.width === 'number' && Number.isFinite(sb.width)
      ? Math.max(170, Math.min(800, sb.width))
      : DEFAULT_SIDEBAR.width;
  const visible = typeof sb.visible === 'boolean' ? sb.visible : DEFAULT_SIDEBAR.visible;
  return { version: 1, root, focusedGroupId: focused, sidebar: { visible, view, width } };
}
