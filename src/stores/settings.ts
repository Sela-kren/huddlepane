import { create } from 'zustand';

import { settingsGet, settingsSet } from '../ipc/api';
import type { Settings, Theme } from '../ipc/types';
import { isTheme, rememberTheme, themeKind } from '../themes/themes';

export const DEFAULT_FONT_FAMILY =
  '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", monospace';

export const DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  backend: 'auto',
  fontSize: 14,
  fontFamily: DEFAULT_FONT_FAMILY,
  scrollback: 10000,
  notifyInput: true,
  notifyFinished: false,
  shareTools: true,
};

/** localStorage key read by `public/theme-boot.js` before first paint. */
export const THEME_CACHE_KEY = 'agentdeck.theme';

export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const kind = themeKind(theme);
  root.classList.toggle('light', kind === 'light');
  root.classList.toggle('dark', kind === 'dark');
  root.dataset.theme = theme;
  root.style.colorScheme = kind;
  rememberTheme(theme);
  try {
    localStorage.setItem(THEME_CACHE_KEY, theme);
  } catch {
    // storage unavailable; the theme still applies for this run
  }
}

/** Clamp user-entered values to sane ranges. */
export function sanitizeSettings(s: Settings): Settings {
  const clamp = (v: number, lo: number, hi: number, d: number) =>
    Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d;
  return {
    theme: isTheme(s.theme) ? s.theme : 'dark',
    backend: s.backend === 'tmux' || s.backend === 'native' ? s.backend : 'auto',
    fontSize: clamp(s.fontSize, 6, 40, DEFAULT_SETTINGS.fontSize),
    fontFamily: s.fontFamily.trim() || DEFAULT_FONT_FAMILY,
    scrollback: clamp(s.scrollback, 0, 1_000_000, DEFAULT_SETTINGS.scrollback),
    notifyInput: s.notifyInput !== false,
    notifyFinished: s.notifyFinished === true,
    shareTools: s.shareTools !== false,
  };
}

interface SettingsState {
  settings: Settings;
  loaded: boolean;
  load: () => Promise<void>;
  /** Apply locally at once and persist through `settings_set`. */
  update: (patch: Partial<Settings>) => Promise<void>;
}

export const useSettingsStore = create<SettingsState>()((set, get) => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,
  load: async () => {
    const s = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(await settingsGet()) });
    applyTheme(s.theme);
    set({ settings: s, loaded: true });
  },
  update: async (patch) => {
    const next = sanitizeSettings({ ...get().settings, ...patch });
    if (patch.theme) applyTheme(next.theme);
    set({ settings: next });
    await settingsSet(next);
  },
}));
