/**
 * Default keyboard shortcuts. Single source for the command palette, the
 * key handler and the README table. `other` = Windows/Linux, `mac` = macOS.
 * `Alt+Arrow` is shorthand for the four `pane.focus*` bindings below it.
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
  { id: 'account.add', title: 'Add account', other: 'Ctrl+Shift+A', mac: 'Cmd+Shift+A' },
  { id: 'pane.splitRight', title: 'Split right', other: 'Ctrl+\\', mac: 'Cmd+\\' },
  { id: 'pane.splitDown', title: 'Split down', other: 'Ctrl+Shift+\\', mac: 'Cmd+Shift+\\' },
  { id: 'tab.close', title: 'Close tab', other: 'Ctrl+W', mac: 'Cmd+W' },
  { id: 'tab.next', title: 'Next tab', other: 'Ctrl+Tab', mac: 'Ctrl+Tab' },
  { id: 'tab.prev', title: 'Previous tab', other: 'Ctrl+Shift+Tab', mac: 'Ctrl+Shift+Tab' },
  { id: 'pane.focus', title: 'Focus pane', other: 'Alt+Arrow', mac: 'Alt+Arrow' },
  { id: 'pane.maximize', title: 'Maximize pane', other: 'Ctrl+Shift+M', mac: 'Cmd+Shift+M' },
  { id: 'palette.open', title: 'Command palette', other: 'Ctrl+Shift+P', mac: 'Cmd+Shift+P' },
  {
    id: 'terminal.searchAll',
    title: 'Search all terminals',
    other: 'Ctrl+Shift+F',
    mac: 'Cmd+Shift+F',
  },
  { id: 'sidebar.toggle', title: 'Toggle sidebar', other: 'Ctrl+B', mac: 'Cmd+B' },
];

/** Bindings that are expanded from the shorthand rows above. */
export const EXTRA_KEYBINDINGS: readonly Keybinding[] = [
  { id: 'pane.focusLeft', title: 'Focus pane left', other: 'Alt+Left', mac: 'Alt+Left' },
  { id: 'pane.focusRight', title: 'Focus pane right', other: 'Alt+Right', mac: 'Alt+Right' },
  { id: 'pane.focusUp', title: 'Focus pane above', other: 'Alt+Up', mac: 'Alt+Up' },
  { id: 'pane.focusDown', title: 'Focus pane below', other: 'Alt+Down', mac: 'Alt+Down' },
  ...Array.from({ length: 9 }, (_, i) => ({
    id: `tab.focus${i + 1}`,
    title: `Focus tab ${i + 1}`,
    other: `Ctrl+${i + 1}`,
    mac: `Cmd+${i + 1}`,
  })),
];

/** Every concrete binding (shorthand rows excluded). */
export const ALL_KEYBINDINGS: readonly Keybinding[] = [
  ...KEYBINDINGS.filter((k) => k.other !== 'Alt+Arrow'),
  ...EXTRA_KEYBINDINGS,
];
