import type { ITheme } from '@xterm/xterm';

/** xterm.js color themes matching the app chrome. */
export const TERMINAL_THEMES: Record<'dark' | 'light', ITheme> = {
  dark: {
    background: '#1e1e1e',
    foreground: '#cccccc',
    cursor: '#d97757',
    selectionBackground: '#264f78',
  },
  light: {
    background: '#ffffff',
    foreground: '#333333',
    cursor: '#d97757',
    selectionBackground: '#add6ff',
  },
};
