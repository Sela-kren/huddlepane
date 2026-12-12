/**
 * Registers every built-in action with the registry. Ids match
 * `palette/keybindings.ts` so shortcuts resolve automatically.
 */
import { useChatsStore } from '../stores/chats';
import { useMachinesStore } from '../stores/machines';
import { agentLabel, useProfilesStore } from '../stores/profiles';
import { useLayoutStore } from '../stores/layout';
import { useSessionsStore } from '../stores/sessions';
import { useUiStore } from '../stores/ui';
import { terminals } from '../terminal/registry';
import { registry, type Action } from '../palette/registry';
import { useSessionFilter } from '../components/views/sessionFilter';
import { useSettingsStore } from '../stores/settings';
import { THEMES } from '../themes/themes';
import {
  activeChatId,
  compactChat,
  confirmClearChat,
  newBotDialog,
  newChatDialog,
  openChatTab,
} from './chatCommands';
import { importAccounts } from './importAccounts';
import {
  activeSession,
  activeSessionId,
  changeFontSize,
  closeActiveTab,
  confirmRemoveSession,
  focusedGroup,
  newSessionDialog,
  newShell,
  openSessionFolder,
  reportError,
  restartSession,
  setTheme,
  splitActive,
  startOrOpen,
  stopSession,
  toggleTheme,
} from './commands';

const hasActive = () => activeSession() !== undefined;
const hasChat = () => activeChatId() !== null;
const hasTabs = () => (focusedGroup()?.tabs.length ?? 0) > 0;
const isMulti = () => {
  const root = useLayoutStore.getState().root;
  return root.kind === 'split';
};

export function registerActions(): () => void {
  const layout = () => useLayoutStore.getState();
  const actions: Action[] = [
    // Session
    {
      id: 'session.new',
      title: 'New Session...',
      category: 'Session',
      icon: 'add',
      run: () => newSessionDialog(),
    },
    {
      id: 'shell.new',
      title: 'New Shell',
      category: 'Session',
      icon: 'terminal',
      run: () => newShell(),
    },
    {
      id: 'session.stopActive',
      title: 'Stop Active Session',
      category: 'Session',
      icon: 'debug-stop',
      when: () => activeSession()?.status !== undefined && activeSession()?.status !== 'stopped',
      run: () => {
        const id = activeSessionId();
        if (id) return stopSession(id);
      },
    },
    {
      id: 'session.restartActive',
      title: 'Restart Active Session',
      category: 'Session',
      icon: 'debug-restart',
      when: hasActive,
      run: () => {
        const id = activeSessionId();
        if (id) return restartSession(id);
      },
    },
    {
      id: 'session.renameActive',
      title: 'Rename Active Session',
      category: 'Session',
      icon: 'edit',
      when: hasActive,
      run: () => {
        const id = activeSessionId();
        if (!id) return;
        layout().selectView('sessions', { forceShow: true });
        useUiStore.getState().setRenaming({ kind: 'session', id });
      },
    },
    {
      id: 'session.removeActive',
      title: 'Remove Active Session',
      category: 'Session',
      icon: 'trash',
      when: hasActive,
      run: () => {
        const id = activeSessionId();
        if (id) confirmRemoveSession(id);
      },
    },
    {
      id: 'session.openFolderActive',
      title: 'Open Active Session Folder',
      category: 'Session',
      icon: 'folder-opened',
      when: hasActive,
      run: () => {
        const id = activeSessionId();
        if (id) return openSessionFolder(id);
      },
    },
    {
      id: 'sessions.refresh',
      title: 'Refresh Sessions',
      category: 'Session',
      icon: 'refresh',
      run: async () => {
        try {
          await useSessionsStore.getState().refresh();
        } catch (err) {
          reportError(err, 'Could not refresh sessions');
        }
      },
    },
    {
      id: 'sessions.filter',
      title: 'Filter Sessions',
      category: 'Session',
      icon: 'filter',
      run: () => {
        layout().selectView('sessions', { forceShow: true });
        useSessionFilter.getState().focus();
      },
    },
    // Chat
    {
      id: 'chat.new',
      title: 'New Chat...',
      category: 'Chat',
      icon: 'comment-discussion',
      run: () => newChatDialog(),
    },
    {
      id: 'bot.new',
      title: 'New Bot...',
      category: 'Chat',
      icon: 'hubot',
      run: () => newBotDialog(),
    },
    {
      id: 'chat.compactActive',
      title: 'Shorten Memory of Active Chat',
      category: 'Chat',
      icon: 'fold',
      when: hasChat,
      run: async () => {
        const id = activeChatId();
        if (id) await compactChat(id);
      },
    },
    {
      id: 'chat.clearActive',
      title: 'Clear Active Chat...',
      category: 'Chat',
      icon: 'clear-all',
      when: hasChat,
      run: () => {
        const id = activeChatId();
        if (id) confirmClearChat(id);
      },
    },
    // Accounts
    {
      id: 'account.add',
      title: 'Add Account...',
      category: 'Accounts',
      icon: 'add',
      run: () => useUiStore.getState().openDialog({ kind: 'addAccount' }),
    },
    {
      id: 'account.import',
      title: 'Use Existing Accounts...',
      category: 'Accounts',
      icon: 'desktop-download',
      run: () => void importAccounts(),
    },
    // Remote
    {
      id: 'machine.add',
      title: 'Add Remote Machine...',
      category: 'Remote',
      icon: 'remote',
      run: () => useUiStore.getState().openDialog({ kind: 'machine' }),
    },
    // Layout
    {
      id: 'pane.splitRight',
      title: 'Split Right',
      category: 'View',
      icon: 'split-horizontal',
      run: () => splitActive('right'),
    },
    {
      id: 'pane.splitDown',
      title: 'Split Down',
      category: 'View',
      icon: 'split-vertical',
      run: () => splitActive('bottom'),
    },
    {
      id: 'tab.close',
      title: 'Close Tab',
      category: 'View',
      icon: 'close',
      when: hasTabs,
      run: closeActiveTab,
    },
    {
      id: 'group.close',
      title: 'Close Pane',
      category: 'View',
      when: hasTabs,
      run: () => {
        const g = focusedGroup();
        if (g) layout().closeGroup(g.id);
      },
    },
    {
      id: 'tab.next',
      title: 'Next Tab',
      category: 'View',
      when: hasTabs,
      run: () => layout().cycle(1),
    },
    {
      id: 'tab.prev',
      title: 'Previous Tab',
      category: 'View',
      when: hasTabs,
      run: () => layout().cycle(-1),
    },
    {
      id: 'pane.focusLeft',
      title: 'Focus Pane Left',
      category: 'View',
      when: isMulti,
      run: () => void layout().focusNeighbor('left'),
    },
    {
      id: 'pane.focusRight',
      title: 'Focus Pane Right',
      category: 'View',
      when: isMulti,
      run: () => void layout().focusNeighbor('right'),
    },
    {
      id: 'pane.focusUp',
      title: 'Focus Pane Above',
      category: 'View',
      when: isMulti,
      run: () => void layout().focusNeighbor('up'),
    },
    {
      id: 'pane.focusDown',
      title: 'Focus Pane Below',
      category: 'View',
      when: isMulti,
      run: () => void layout().focusNeighbor('down'),
    },
    {
      id: 'pane.maximize',
      title: 'Toggle Maximized Pane',
      category: 'View',
      icon: 'screen-full',
      when: () => isMulti() || layout().maximizedGroupId !== null,
      run: () => layout().toggleMaximize(),
    },
    ...Array.from({ length: 9 }, (_, i): Action => ({
      id: `tab.focus${i + 1}`,
      title: `Focus Tab ${i + 1}`,
      category: 'View',
      hidden: true,
      when: () => (focusedGroup()?.tabs.length ?? 0) > i,
      run: () => {
        const g = focusedGroup();
        if (g) layout().activate(g.id, i);
      },
    })),
    {
      id: 'palette.open',
      title: 'Show All Commands',
      category: 'View',
      hidden: true,
      run: () => {
        const ui = useUiStore.getState();
        if (ui.paletteOpen) ui.closePalette();
        else ui.openPalette();
      },
    },
    {
      id: 'sidebar.toggle',
      title: 'Toggle Sidebar Visibility',
      category: 'View',
      icon: 'layout-sidebar-left',
      run: () => layout().toggleSidebar(),
    },
    {
      id: 'view.sessions',
      title: 'Show Sessions',
      category: 'View',
      icon: 'layers',
      run: () => layout().selectView('sessions', { forceShow: true }),
    },
    {
      id: 'view.chat',
      title: 'Show Chats',
      category: 'View',
      icon: 'comment-discussion',
      run: () => layout().selectView('chat', { forceShow: true }),
    },
    {
      id: 'view.accounts',
      title: 'Show Accounts',
      category: 'View',
      icon: 'account',
      run: () => layout().selectView('accounts', { forceShow: true }),
    },
    {
      id: 'view.settings',
      title: 'Open Settings',
      category: 'Preferences',
      icon: 'settings-gear',
      run: () => layout().selectView('settings', { forceShow: true }),
    },
    // Terminal
    {
      id: 'terminal.find',
      title: 'Find in Terminal',
      category: 'Terminal',
      icon: 'search',
      when: hasActive,
      run: () => {
        const id = activeSessionId();
        if (id) terminals.openSearch(id);
      },
    },
    {
      id: 'terminal.searchAll',
      title: 'Search All Terminals...',
      category: 'Terminal',
      icon: 'search',
      run: () => useUiStore.getState().openDialog({ kind: 'searchTerminals' }),
    },
    {
      id: 'terminal.clear',
      title: 'Clear Terminal',
      category: 'Terminal',
      icon: 'clear-all',
      when: hasActive,
      run: () => {
        const id = activeSessionId();
        if (id) terminals.get(id)?.term.clear();
      },
    },
    {
      id: 'terminal.fontBigger',
      title: 'Increase Font Size',
      category: 'Terminal',
      run: () => changeFontSize(1),
    },
    {
      id: 'terminal.fontSmaller',
      title: 'Decrease Font Size',
      category: 'Terminal',
      run: () => changeFontSize(-1),
    },
    // Preferences
    {
      id: 'theme.toggle',
      title: 'Toggle Light/Dark Theme',
      category: 'Preferences',
      icon: 'color-mode',
      run: toggleTheme,
    },
    ...THEMES.map((t): Action => ({
      id: `theme.${t.id}`,
      title: `Switch Theme: ${t.label}`,
      category: 'Preferences',
      icon: 'color-mode',
      when: () => useSettingsStore.getState().settings.theme !== t.id,
      run: () => setTheme(t.id),
    })),
  ];

  const disposers = actions.map((a) => registry.register(a));

  disposers.push(
    registry.registerProvider(() =>
      useChatsStore.getState().chats.map((c): Action => ({
        id: `chat.open:${c.id}`,
        title: `Open Chat: ${c.name}`,
        category: 'Chat',
        icon: c.kind === 'group' ? 'organization' : 'comment',
        run: () => openChatTab(c.id),
      })),
    ),
    registry.registerProvider(() =>
      useSessionsStore.getState().sessions.map((s): Action => ({
        id: `session.open:${s.id}`,
        title: `Open Session: ${s.name}`,
        category: 'Session',
        icon: s.profile ? 'layers' : 'terminal',
        run: () => startOrOpen(s.id),
      })),
    ),
    registry.registerProvider(() =>
      useProfilesStore.getState().profiles.map((p): Action => ({
        id: `session.newWith:${p.name}`,
        title: `New Session with Account: ${p.name} (${agentLabel(p.agent)})`,
        category: 'Session',
        icon: 'add',
        run: () => newSessionDialog({ profile: p.name }),
      })),
    ),
    registry.registerProvider(() =>
      useMachinesStore.getState().machines.map((m): Action => ({
        id: `session.newOn:${m.id}`,
        title: `New Session on Machine: ${m.name}`,
        category: 'Session',
        icon: 'remote',
        run: () => newSessionDialog({ machine: m.id }),
      })),
    ),
  );

  return () => disposers.forEach((d) => d());
}
