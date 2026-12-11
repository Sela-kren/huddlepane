/** Context menu definitions shared by the sidebar, tabs and terminals. */
import { shortcutFor } from '../palette/keys';
import { chatIdOfTab, findGroup } from '../panes/tree';
import { useLayoutStore } from '../stores/layout';
import { getSession } from '../stores/sessions';
import { useUiStore, type MenuEntry } from '../stores/ui';
import { terminals } from '../terminal/registry';
import { chatMenuItems } from './chatCommands';
import {
  closeSessionTab,
  confirmRemoveSession,
  openSessionFolder,
  reconnectSession,
  restartSession,
  splitSession,
  startOrOpen,
  stopSession,
} from './commands';

export function sessionMenuItems(id: string): MenuEntry[] {
  const s = getSession(id);
  if (!s) return [];
  const stopped = s.status === 'stopped';
  const ui = useUiStore.getState();
  return [
    {
      id: 'open',
      label: stopped ? 'Start' : 'Open',
      icon: stopped ? 'play' : 'go-to-file',
      run: () => void startOrOpen(id),
    },
    ...(s.status === 'disconnected'
      ? [
          {
            id: 'reconnect',
            label: 'Reconnect',
            icon: 'debug-disconnect',
            run: () => void reconnectSession(id),
          },
        ]
      : []),
    {
      id: 'stop',
      label: 'Stop',
      icon: 'debug-stop',
      disabled: stopped,
      run: () => void stopSession(id),
    },
    { id: 'restart', label: 'Restart', icon: 'debug-restart', run: () => void restartSession(id) },
    'separator',
    {
      id: 'rename',
      label: 'Rename',
      icon: 'edit',
      shortcut: 'F2',
      run: () => {
        useLayoutStore.getState().selectView('sessions', { forceShow: true });
        ui.setRenaming({ kind: 'session', id });
      },
    },
    {
      id: 'folder',
      label: 'Open Folder',
      icon: 'folder-opened',
      disabled: Boolean(s.machine),
      run: () => void openSessionFolder(id),
    },
    'separator',
    {
      id: 'remove',
      label: 'Remove',
      icon: 'trash',
      danger: true,
      run: () => confirmRemoveSession(id),
    },
  ];
}

export function openSessionMenu(
  id: string,
  x: number,
  y: number,
  returnFocus?: HTMLElement | null,
): void {
  useUiStore.getState().openMenu({ x, y, items: sessionMenuItems(id), returnFocus });
}

export function tabMenuItems(groupId: string, sessionId: string): MenuEntry[] {
  const layout = useLayoutStore.getState();
  const chatId = chatIdOfTab(sessionId);
  const own = chatId ? chatMenuItems(chatId) : sessionMenuItems(sessionId);
  return [
    {
      id: 'close',
      label: 'Close',
      shortcut: shortcutFor('tab.close'),
      run: () => closeSessionTab(sessionId),
    },
    {
      id: 'closeOthers',
      label: 'Close Others',
      run: () => {
        const st = useLayoutStore.getState();
        const others = (findGroup(st.root, groupId)?.tabs ?? [])
          .map((t) => t.sessionId)
          .filter((x) => x !== sessionId);
        others.forEach((x) => useLayoutStore.getState().closeSession(x));
      },
    },
    'separator',
    {
      id: 'splitRight',
      label: 'Split Right',
      shortcut: shortcutFor('pane.splitRight'),
      run: () => void splitSession(sessionId, 'right'),
    },
    {
      id: 'splitDown',
      label: 'Split Down',
      shortcut: shortcutFor('pane.splitDown'),
      run: () => void splitSession(sessionId, 'bottom'),
    },
    {
      id: 'maximize',
      label: layout.maximizedGroupId ? 'Restore Pane' : 'Maximize Pane',
      shortcut: shortcutFor('pane.maximize'),
      disabled: layout.root.kind !== 'split' && !layout.maximizedGroupId,
      run: () => useLayoutStore.getState().toggleMaximize(groupId),
    },
    ...(own.length ? (['separator'] as const) : []),
    ...own.filter((e) => e === 'separator' || e.id !== 'open'),
  ];
}

export function terminalContextMenu(sessionId: string, x: number, y: number): void {
  const entry = terminals.get(sessionId);
  if (!entry) return;
  const hasSel = entry.term.hasSelection();
  useUiStore.getState().openMenu({
    x,
    y,
    returnFocus: entry.term.textarea ?? null,
    items: [
      {
        id: 'copy',
        label: 'Copy',
        icon: 'copy',
        shortcut: 'Ctrl+Shift+C',
        disabled: !hasSel,
        run: () => entry.copy(),
      },
      { id: 'paste', label: 'Paste', shortcut: 'Ctrl+Shift+V', run: () => void entry.paste() },
      { id: 'selectAll', label: 'Select All', run: () => entry.term.selectAll() },
      'separator',
      { id: 'clear', label: 'Clear Terminal', icon: 'clear-all', run: () => entry.term.clear() },
      {
        id: 'find',
        label: 'Find',
        icon: 'search',
        shortcut: 'Ctrl+F',
        run: () => terminals.openSearch(sessionId),
      },
      'separator',
      {
        id: 'splitRight',
        label: 'Split Right',
        icon: 'split-horizontal',
        shortcut: shortcutFor('pane.splitRight'),
        run: () => void splitSession(sessionId, 'right'),
      },
      {
        id: 'splitDown',
        label: 'Split Down',
        icon: 'split-vertical',
        shortcut: shortcutFor('pane.splitDown'),
        run: () => void splitSession(sessionId, 'bottom'),
      },
    ],
  });
}
