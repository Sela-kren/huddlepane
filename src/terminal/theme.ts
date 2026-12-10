import type { ITheme } from '@xterm/xterm';

import type { Theme } from '../ipc/types';

/**
 * xterm.js themes using VS Code's default terminal colours (Dark Modern and
 * Light Modern). The background equals the workspace background.
 */
export const TERMINAL_THEMES: Record<Theme, ITheme> = {
  dark: {
    background: '#1f1f1f',
    foreground: '#cccccc',
    cursor: '#aeafad',
    cursorAccent: '#1f1f1f',
    selectionBackground: '#264f78',
    selectionInactiveBackground: '#3a3d41',
    scrollbarSliderBackground: 'rgba(121, 121, 121, 0.4)',
    scrollbarSliderHoverBackground: 'rgba(100, 100, 100, 0.7)',
    scrollbarSliderActiveBackground: 'rgba(191, 191, 191, 0.4)',
    overviewRulerBorder: '#2b2b2b',
    black: '#000000',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#e5e5e5',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#e5e5e5',
  },
  light: {
    background: '#ffffff',
    foreground: '#3b3b3b',
    cursor: '#000000',
    cursorAccent: '#ffffff',
    selectionBackground: '#add6ff',
    selectionInactiveBackground: '#e5ebf1',
    scrollbarSliderBackground: 'rgba(100, 100, 100, 0.4)',
    scrollbarSliderHoverBackground: 'rgba(100, 100, 100, 0.7)',
    scrollbarSliderActiveBackground: 'rgba(0, 0, 0, 0.6)',
    overviewRulerBorder: '#e5e5e5',
    black: '#000000',
    red: '#cd3131',
    green: '#107c10',
    yellow: '#949800',
    blue: '#0451a5',
    magenta: '#bc05bc',
    cyan: '#0598bc',
    white: '#555555',
    brightBlack: '#666666',
    brightRed: '#cd3131',
    brightGreen: '#14ce14',
    brightYellow: '#b5ba00',
    brightBlue: '#0451a5',
    brightMagenta: '#bc05bc',
    brightCyan: '#0598bc',
    brightWhite: '#a5a5a5',
  },
};

/** Search highlight colours (must be #RRGGBB for xterm decorations). */
export const SEARCH_COLORS: Record<
  Theme,
  { match: string; active: string; activeBorder: string; ruler: string }
> = {
  dark: { match: '#623315', active: '#515c6a', activeBorder: '#74879f', ruler: '#d186167e' },
  light: { match: '#f6d3b0', active: '#a8ac94', activeBorder: '#8f9178', ruler: '#d186167e' },
};
