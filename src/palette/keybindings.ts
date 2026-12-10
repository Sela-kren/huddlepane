/**
 * Default keyboard shortcuts. Single source for the command palette, the
 * key handler and the README table. `other` = Windows/Linux, `mac` = macOS.
 */
export interface Keybinding {
  id: string;
  title: string;
  other: string;
  mac: string;
}

export const KEYBINDINGS: readonly Keybinding[] = [
  { id: 'session.new', title: 'New session', other: 'Ctrl+Shift+N', mac: 'Cmd+Shift+N' },
  { id: 'shell.new', title: 'New shell', other: 'Ctrl+Shift+T', mac: 'Cmd+Shift+T' },
  { id: 'pane.splitRight', title: 'Split right', other: 'Ctrl+\\', mac: 'Cmd+\\' },
  { id: 'pane.splitDown', title: 'Split down', other: 'Ctrl+Shift+\\', mac: 'Cmd+Shift+\\' },
  { id: 'tab.close', title: 'Close tab', other: 'Ctrl+W', mac: 'Cmd+W' },
  { id: 'tab.next', title: 'Next tab', other: 'Ctrl+Tab', mac: 'Ctrl+Tab' },
  { id: 'tab.prev', title: 'Previous tab', other: 'Ctrl+Shift+Tab', mac: 'Ctrl+Shift+Tab' },
  { id: 'pane.focus', title: 'Focus pane', other: 'Alt+Arrow', mac: 'Alt+Arrow' },
  { id: 'pane.maximize', title: 'Maximize pane', other: 'Ctrl+Shift+M', mac: 'Cmd+Shift+M' },
  { id: 'palette.open', title: 'Command palette', other: 'Ctrl+Shift+P', mac: 'Cmd+Shift+P' },
  { id: 'sidebar.toggle', title: 'Toggle sidebar', other: 'Ctrl+B', mac: 'Cmd+B' },
];
