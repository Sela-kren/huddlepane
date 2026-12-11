/**
 * The built-in color themes. Their colors are in `themes.css` (app), with
 * Dark Modern and Light Modern in `index.css`, and `terminal/theme.ts`.
 * To add one, also add it to `Theme` here and in `core/config.rs`, and to
 * `public/theme-boot.js` and `index.html` (first paint).
 */
import type { Theme } from '../ipc/types';

export type ThemeKind = 'dark' | 'light';

export interface ThemeInfo {
  id: Theme;
  label: string;
  kind: ThemeKind;
}

export const THEMES: readonly ThemeInfo[] = [
  { id: 'dark', label: 'Dark Modern', kind: 'dark' },
  { id: 'midnight', label: 'Midnight', kind: 'dark' },
  { id: 'ember', label: 'Ember', kind: 'dark' },
  { id: 'high-contrast', label: 'High Contrast', kind: 'dark' },
  { id: 'light', label: 'Light Modern', kind: 'light' },
  { id: 'paper', label: 'Paper', kind: 'light' },
];

export function isTheme(value: unknown): value is Theme {
  return THEMES.some((t) => t.id === value);
}

export function themeKind(id: Theme): ThemeKind {
  return THEMES.find((t) => t.id === id)?.kind ?? 'dark';
}

const LAST_KEY = 'agentdeck.theme.last';

/** Remember the theme for `otherTheme`. */
export function rememberTheme(id: Theme): void {
  try {
    localStorage.setItem(`${LAST_KEY}.${themeKind(id)}`, id);
  } catch {
    // storage unavailable: the toggle goes to Dark or Light Modern
  }
}

/** The theme that "Toggle Light/Dark" switches to: the last used one of the other kind. */
export function otherTheme(id: Theme): Theme {
  const kind: ThemeKind = themeKind(id) === 'dark' ? 'light' : 'dark';
  try {
    const last = localStorage.getItem(`${LAST_KEY}.${kind}`);
    if (isTheme(last) && themeKind(last) === kind) return last;
  } catch {
    // storage unavailable
  }
  return kind;
}
