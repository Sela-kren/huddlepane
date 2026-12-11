import { describe, expect, it } from 'vitest';

import {
  activateTab,
  allGroups,
  chatIdOfTab,
  chatTabId,
  closeGroup,
  closeTab,
  computeRects,
  createGroup,
  cycleTab,
  groupOfSession,
  isEmpty,
  moveTab,
  neighborGroup,
  normalize,
  openSession,
  pruneSessions,
  removeSession,
  resizeSplit,
  restoreLayout,
  serializeLayout,
  sessionIdsInTree,
  splitGroup,
  visibleSessionIds,
  DEFAULT_SIDEBAR,
  type GroupNode,
  type PaneNode,
  type SplitNode,
} from './tree';

const tabs = (g: GroupNode | undefined) => g?.tabs.map((t) => t.sessionId);

function sumSizes(node: PaneNode): void {
  if (node.kind === 'split') {
    expect(node.sizes.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    expect(node.sizes).toHaveLength(node.children.length);
    node.children.forEach(sumSizes);
  }
}

/** A workspace with groups A (a1, a2) | B (b1). */
function twoGroups() {
  let root: PaneNode = createGroup(['a1', 'a2'], 1);
  const a = root.id;
  const r = splitGroup(root, a, 'right', null);
  root = openSession(r.root, r.groupId, 'b1').root;
  return { root, a, b: r.groupId };
}

describe('openSession', () => {
  it('adds a tab after the active one and activates it', () => {
    const g = createGroup(['x', 'y'], 0);
    const r = openSession(g, g.id, 'z');
    const group = allGroups(r.root)[0];
    expect(tabs(group)).toEqual(['x', 'z', 'y']);
    expect(group?.activeIndex).toBe(1);
  });

  it('focuses an existing tab instead of duplicating it', () => {
    const { root, a, b } = twoGroups();
    const r = openSession(root, b, 'a1');
    expect(r.groupId).toBe(a);
    expect(sessionIdsInTree(r.root).size).toBe(3);
    expect(groupOfSession(r.root, 'a1')?.activeIndex).toBe(0);
  });

  it('does not mutate its input', () => {
    const g = createGroup(['x']);
    const before = JSON.stringify(g);
    openSession(g, g.id, 'y');
    expect(JSON.stringify(g)).toBe(before);
  });
});

describe('splitGroup', () => {
  it('creates a row split and moves the tab into the new group', () => {
    const g = createGroup(['a', 'b'], 1);
    const r = splitGroup(g, g.id, 'right', 'b');
    const root = r.root as SplitNode;
    expect(root.kind).toBe('split');
    expect(root.direction).toBe('row');
    expect(root.sizes).toEqual([0.5, 0.5]);
    expect(tabs(allGroups(root)[0])).toEqual(['a']);
    expect(tabs(allGroups(root)[1])).toEqual(['b']);
    expect(allGroups(root)[1]?.id).toBe(r.groupId);
  });

  it('inserts into a parent split of the same direction instead of nesting', () => {
    const { root, b } = twoGroups();
    const r = splitGroup(root, b, 'right', 'a2');
    const split = r.root as SplitNode;
    expect(split.children).toHaveLength(3);
    expect(split.sizes[0]).toBeCloseTo(0.5);
    expect(split.sizes[1]).toBeCloseTo(0.25);
    expect(split.sizes[2]).toBeCloseTo(0.25);
    sumSizes(split);
  });

  it('nests a column split for top/bottom edges', () => {
    const { root, b } = twoGroups();
    const r = splitGroup(root, b, 'bottom', 'a2');
    const split = r.root as SplitNode;
    expect(split.direction).toBe('row');
    const right = split.children[1] as SplitNode;
    expect(right.kind).toBe('split');
    expect(right.direction).toBe('column');
    expect(tabs(right.children[1] as GroupNode)).toEqual(['a2']);
  });

  it('puts the new group first for left/top edges', () => {
    const g = createGroup(['a', 'b']);
    const r = splitGroup(g, g.id, 'top', 'b');
    const split = r.root as SplitNode;
    expect(split.direction).toBe('column');
    expect(tabs(split.children[0] as GroupNode)).toEqual(['b']);
  });

  it('is a no-op when splitting a lone tab off its own group', () => {
    const g = createGroup(['a']);
    const r = splitGroup(g, g.id, 'right', 'a');
    expect(r.root).toBe(g);
  });

  it('collapses the source group when its last tab moves out', () => {
    const { root, a, b } = twoGroups();
    const r = splitGroup(root, a, 'bottom', 'b1');
    expect(findIds(r.root)).not.toContain(b);
    expect(allGroups(r.root)).toHaveLength(2);
    sumSizes(r.root);
  });

  it('keeps an empty new group when no session is given', () => {
    const g = createGroup(['a']);
    const r = splitGroup(g, g.id, 'right', null);
    expect(allGroups(r.root)).toHaveLength(2);
    expect(tabs(allGroups(r.root)[1])).toEqual([]);
  });
});

function findIds(root: PaneNode): string[] {
  return allGroups(root).map((g) => g.id);
}

describe('moveTab', () => {
  it('reorders within a group', () => {
    const g = createGroup(['a', 'b', 'c']);
    const r = moveTab(g, 'a', g.id, 3);
    expect(tabs(allGroups(r.root)[0])).toEqual(['b', 'c', 'a']);
    expect(allGroups(r.root)[0]?.activeIndex).toBe(2);
    const r2 = moveTab(g, 'c', g.id, 0);
    expect(tabs(allGroups(r2.root)[0])).toEqual(['c', 'a', 'b']);
  });

  it('moves across groups and collapses the emptied group', () => {
    const { root, a } = twoGroups();
    const r = moveTab(root, 'b1', a, 1);
    expect(r.root.kind).toBe('group');
    expect(tabs(r.root as GroupNode)).toEqual(['a1', 'b1', 'a2']);
    expect(r.groupId).toBe(a);
  });

  it('clamps the index', () => {
    const { root, b } = twoGroups();
    const r = moveTab(root, 'a1', b, 99);
    expect(tabs(groupOfSession(r.root, 'a1'))).toEqual(['b1', 'a1']);
  });

  it('inserts a session that has no tab yet', () => {
    const { root, b } = twoGroups();
    const r = moveTab(root, 'new', b, 0);
    expect(tabs(groupOfSession(r.root, 'new'))).toEqual(['new', 'b1']);
    expect(groupOfSession(r.root, 'new')?.activeIndex).toBe(0);
    expect(r.groupId).toBe(b);
  });

  it('splits a group with a session that has no tab yet', () => {
    const { root, b } = twoGroups();
    const r = splitGroup(root, b, 'bottom', 'new');
    expect(tabs(groupOfSession(r.root, 'new'))).toEqual(['new']);
    expect(tabs(groupOfSession(r.root, 'b1'))).toEqual(['b1']);
  });
});

describe('closing', () => {
  it('closeTab fixes the active index', () => {
    const g = createGroup(['a', 'b', 'c'], 2);
    const r = closeTab(g, g.id, 2) as GroupNode;
    expect(tabs(r)).toEqual(['a', 'b']);
    expect(r.activeIndex).toBe(1);
    const r2 = closeTab(createGroup(['a', 'b', 'c'], 2), allGroups(g)[0]?.id ?? '', 0);
    expect(r2).toBeDefined();
  });

  it('keeps the active tab when an earlier tab closes', () => {
    const g = createGroup(['a', 'b', 'c'], 2);
    const r = removeSession(g, 'a') as GroupNode;
    expect(tabs(r)).toEqual(['b', 'c']);
    expect(r.activeIndex).toBe(1);
  });

  it('collapses empty groups and unwraps single-child splits', () => {
    const { root, b } = twoGroups();
    const r = removeSession(root, 'b1');
    expect(r.kind).toBe('group');
    expect(findIds(r)).not.toContain(b);
  });

  it('closing the last tab leaves one empty root group with a stable id', () => {
    const g = createGroup(['a']);
    const r = removeSession(g, 'a');
    expect(r.kind).toBe('group');
    expect(r.id).toBe(g.id);
    expect(isEmpty(r)).toBe(true);
  });

  it('closeGroup removes every tab of the group', () => {
    const { root, a } = twoGroups();
    const r = closeGroup(root, a);
    expect(tabs(r as GroupNode)).toEqual(['b1']);
  });

  it('pruneSessions drops missing sessions and keeps the active one', () => {
    const g = createGroup(['gone', 'a', 'b'], 2);
    const r = pruneSessions(g, new Set(['a', 'b'])) as GroupNode;
    expect(tabs(r)).toEqual(['a', 'b']);
    expect(r.activeIndex).toBe(1);
    expect(pruneSessions(g, new Set(['gone', 'a', 'b']))).toBe(g);
  });
});

describe('normalize', () => {
  it('flattens nested splits of the same direction', () => {
    const inner: SplitNode = {
      kind: 'split',
      id: 's-in',
      direction: 'row',
      sizes: [0.5, 0.5],
      children: [createGroup(['b']), createGroup(['c'])],
    };
    const outer: SplitNode = {
      kind: 'split',
      id: 's-out',
      direction: 'row',
      sizes: [0.5, 0.5],
      children: [createGroup(['a']), inner],
    };
    const n = normalize(structuredClone(outer)) as SplitNode;
    expect(n.children).toHaveLength(3);
    expect(n.sizes).toEqual([0.5, 0.25, 0.25]);
  });

  it('repairs bad sizes', () => {
    const s: SplitNode = {
      kind: 'split',
      id: 's',
      direction: 'column',
      sizes: [0, Number.NaN],
      children: [createGroup(['a']), createGroup(['b'])],
    };
    const n = normalize(s) as SplitNode;
    expect(n.sizes).toEqual([0.5, 0.5]);
  });
});

describe('resizeSplit', () => {
  it('normalizes the new sizes', () => {
    const { root } = twoGroups();
    const r = resizeSplit(root, root.id, [3, 1]) as SplitNode;
    expect(r.sizes).toEqual([0.75, 0.25]);
  });

  it('ignores a wrong number of sizes or an unknown id', () => {
    const { root } = twoGroups();
    expect(resizeSplit(root, root.id, [1])).toBe(root);
    expect(resizeSplit(root, 'nope', [1, 1])).toBe(root);
  });
});

describe('navigation', () => {
  it('cycles tabs with wrap-around', () => {
    const g = createGroup(['a', 'b', 'c'], 2);
    expect((cycleTab(g, g.id, 1) as GroupNode).activeIndex).toBe(0);
    expect((cycleTab(g, g.id, -1) as GroupNode).activeIndex).toBe(1);
    expect((activateTab(g, g.id, 9) as GroupNode).activeIndex).toBe(2);
  });

  it('computes rects and neighbours', () => {
    // A | (B over C)
    const { root, b } = twoGroups();
    const r = splitGroup(root, b, 'bottom', null);
    const filled = openSession(r.root, r.groupId, 'c1').root;
    const [ga, gb, gc] = allGroups(filled);
    const rects = computeRects(filled);
    expect(rects.get(ga?.id ?? '')).toEqual({ x: 0, y: 0, w: 0.5, h: 1 });
    expect(rects.get(gc?.id ?? '')).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
    expect(neighborGroup(filled, ga?.id ?? '', 'right')).toBe(gb?.id);
    expect(neighborGroup(filled, gb?.id ?? '', 'down')).toBe(gc?.id);
    expect(neighborGroup(filled, gc?.id ?? '', 'left')).toBe(ga?.id);
    expect(neighborGroup(filled, ga?.id ?? '', 'left')).toBeUndefined();
  });

  it('lists visible sessions, honouring a maximized group', () => {
    const { root, a, b } = twoGroups();
    expect([...visibleSessionIds(root)].sort()).toEqual(['a2', 'b1']);
    expect([...visibleSessionIds(root, b)]).toEqual(['b1']);
    expect([...visibleSessionIds(root, a)]).toEqual(['a2']);
  });
});

describe('serialize and restore', () => {
  it('round-trips a layout', () => {
    const { root, b } = twoGroups();
    const saved = JSON.parse(JSON.stringify(serializeLayout(root, b, DEFAULT_SIDEBAR))) as unknown;
    const restored = restoreLayout(saved, new Set(['a1', 'a2', 'b1']));
    expect(restored?.root).toEqual(root);
    expect(restored?.focusedGroupId).toBe(b);
    expect(restored?.sidebar).toEqual(DEFAULT_SIDEBAR);
  });

  it('drops tabs of missing sessions and collapses empty groups', () => {
    const { root, b } = twoGroups();
    const saved = serializeLayout(root, b, { visible: false, view: 'accounts', width: 300 });
    const restored = restoreLayout(saved, new Set(['a2']));
    expect(restored?.root.kind).toBe('group');
    expect(tabs(restored?.root as GroupNode)).toEqual(['a2']);
    // the focused group vanished, so focus falls back to the remaining one
    expect(restored?.focusedGroupId).toBe(restored?.root.id);
    expect(restored?.sidebar).toEqual({ visible: false, view: 'accounts', width: 300 });
  });

  it('keeps the active tab when tabs before it are dropped', () => {
    const g = createGroup(['x', 'y', 'z'], 2);
    const restored = restoreLayout(serializeLayout(g, g.id, DEFAULT_SIDEBAR), new Set(['y', 'z']));
    const group = restored?.root as GroupNode;
    expect(tabs(group)).toEqual(['y', 'z']);
    expect(group.activeIndex).toBe(1);
  });

  it('returns an empty workspace when no session survives', () => {
    const { root } = twoGroups();
    const restored = restoreLayout(serializeLayout(root, null, DEFAULT_SIDEBAR), new Set());
    expect(restored && isEmpty(restored.root)).toBe(true);
  });

  it('rejects garbage and unknown versions', () => {
    expect(restoreLayout(null, new Set())).toBeNull();
    expect(restoreLayout('x', new Set())).toBeNull();
    expect(restoreLayout({ version: 2, root: createGroup() }, new Set())).toBeNull();
    expect(restoreLayout({ version: 1, root: { kind: 'weird' } }, new Set())).toBeNull();
  });

  it('removes duplicate tabs and sanitizes the sidebar', () => {
    const blob = {
      version: 1,
      root: {
        kind: 'split',
        id: 's',
        direction: 'row',
        sizes: [1, 'x'],
        children: [
          {
            kind: 'group',
            id: 'g1',
            tabs: [{ sessionId: 'a' }, { sessionId: 'a' }],
            activeIndex: 5,
          },
          {
            kind: 'group',
            id: 'g2',
            tabs: [{ sessionId: 'a' }, { sessionId: 'b' }],
            activeIndex: 0,
          },
        ],
      },
      focusedGroupId: 'g2',
      sidebar: { visible: 'yes', view: 'nope', width: 99999 },
    };
    const restored = restoreLayout(blob, new Set(['a', 'b']));
    expect(sessionIdsInTree(restored?.root ?? createGroup()).size).toBe(2);
    expect(tabs(allGroups(restored?.root ?? createGroup())[0])).toEqual(['a']);
    expect(tabs(allGroups(restored?.root ?? createGroup())[1])).toEqual(['b']);
    expect(restored?.sidebar).toEqual({ visible: true, view: 'sessions', width: 800 });
    sumSizes(restored?.root ?? createGroup());
  });
});

describe('chat tabs', () => {
  it('tells chat tabs from session tabs', () => {
    expect(chatIdOfTab(chatTabId('c1'))).toBe('c1');
    expect(chatIdOfTab('c1')).toBeNull();
  });

  it('restores chat tabs that still exist, next to sessions', () => {
    const a = createGroup(['s1', chatTabId('c1')], 1);
    const r = splitGroup(a, a.id, 'right', chatTabId('gone'));
    const blob = serializeLayout(r.root, r.groupId, { ...DEFAULT_SIDEBAR, view: 'chat' });
    const restored = restoreLayout(
      JSON.parse(JSON.stringify(blob)),
      new Set(['s1', chatTabId('c1')]),
    );
    expect(restored?.sidebar.view).toBe('chat');
    const groups = restored ? allGroups(restored.root) : [];
    expect(groups.map(tabs)).toEqual([['s1', chatTabId('c1')]]);
  });

  it('prunes a deleted chat and keeps the rest', () => {
    const g = createGroup(['s1', chatTabId('c1'), chatTabId('c2')], 2);
    const r = pruneSessions(g, new Set(['s1', chatTabId('c2')])) as GroupNode;
    expect(tabs(r)).toEqual(['s1', chatTabId('c2')]);
    expect(r.activeIndex).toBe(1);
  });
});
