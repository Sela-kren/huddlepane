/** Every theme is complete and readable. Contrast follows WCAG 2.1 AA. */
import { describe, expect, it } from 'vitest';

import indexHtml from '../../index.html?raw';
import bootJs from '../../public/theme-boot.js?raw';
import indexCss from '../index.css?raw';
import { sanitizeSettings, DEFAULT_SETTINGS } from '../stores/settings';
import { minimumContrast, SEARCH_COLORS, TERMINAL_THEMES } from '../terminal/theme';
import themesCss from './themes.css?raw';
import { isTheme, otherTheme, THEMES, themeKind } from './themes';

type Rgb = [number, number, number];

/** Parse `#rrggbb`, or `rgba()` blended over `base`. */
function parse(color: string, base: Rgb = [0, 0, 0]): Rgb {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(color);
  if (hex) return [1, 2, 3].map((i) => parseInt(hex[i] ?? '', 16)) as Rgb;
  const rgba = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(color);
  if (!rgba) throw new Error(`cannot parse color "${color}"`);
  const alpha = Number(rgba[4]);
  return base.map((b, i) => Number(rgba[i + 1]) * alpha + b * (1 - alpha)) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The custom properties of the first `<selector> { ... }` block. */
function tokens(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) return {};
  const block = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]),
  );
}

const TOKENS: Record<string, Record<string, string>> = {
  dark: tokens(indexCss, ':root'),
  light: tokens(indexCss, ':root.light'),
};
for (const t of THEMES) {
  TOKENS[t.id] ??= tokens(themesCss, `:root[data-theme='${t.id}']`);
}

/** Text on each background: 4.5 to 1, High Contrast 7 to 1. */
const TEXT: Record<string, string[]> = {
  bg: ['fg', 'fg-strong', 'dim', 'link', 'tab-unfocused-active-fg', 'waiting', 'error'],
  bar: ['fg', 'dim', 'link', 'tab-inactive-fg', 'waiting'],
  'widget-bg': ['fg', 'dim', 'highlight', 'error', 'kbd-fg'],
  'menu-bg': ['fg'],
  'input-bg': ['fg', 'input-placeholder'],
  hover: ['fg', 'dim', 'highlight', 'waiting'],
  'inactive-sel': ['fg', 'dim', 'waiting', 'link'],
  'active-sel': ['active-sel-fg', 'waiting'],
  'tab-hover-bg': ['tab-inactive-fg'],
  accent: ['accent-fg'],
  'accent-hover': ['accent-fg'],
  'badge-bg': ['badge-fg'],
  waiting: ['waiting-fg'],
  'menu-sel': ['menu-sel-fg'],
  'btn2-bg': ['btn2-fg'],
  'btn2-hover': ['btn2-fg'],
  'error-bg': ['fg'],
};

/** Icons, status dots, focus rings: 3 to 1. */
const GRAPHICS: Record<string, string[]> = {
  bg: ['icon', 'focus', 'accent', 'working', 'idle', 'stopped', 'info'],
  bar: [
    'icon',
    'activity-fg',
    'activity-inactive',
    'focus',
    'accent',
    'working',
    'idle',
    'waiting',
    'stopped',
  ],
  'widget-bg': ['focus', 'error', 'warning', 'info', 'stopped'],
};

/** Tokens that a theme may leave out, with the default from the CSS. */
const OPTIONAL: Record<string, string> = {
  'waiting-fg': '#1f1f1f',
};

function token(id: string, name: string): string {
  const own = TOKENS[id]?.[name];
  if (own) return own;
  const fallback = OPTIONAL[name];
  if (!fallback) throw new Error(`theme ${id} has no --${name}`);
  return fallback.startsWith('#') ? fallback : token(id, fallback);
}

/** The pairs with a contrast below `min`. */
function check(id: string, pairs: Record<string, string[]>, min: number) {
  const failures: string[] = [];
  for (const [bgName, fgNames] of Object.entries(pairs)) {
    const bg = parse(token(id, bgName), parse(token(id, 'bar')));
    for (const fgName of fgNames) {
      const ratio = contrast(parse(token(id, fgName)), bg);
      if (ratio < min) failures.push(`--${fgName} on --${bgName}: ${ratio.toFixed(2)}`);
    }
  }
  return failures;
}

const ANSI = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const;

describe.each(THEMES.map((t) => [t.id, t] as const))('theme %s', (id, theme) => {
  const term = TERMINAL_THEMES[id];

  it('sets every color token', () => {
    const missing = Object.keys(TOKENS.dark ?? {}).filter((k) => !TOKENS[id]?.[k]);
    expect(Object.keys(TOKENS.dark ?? {}).length).toBeGreaterThan(50);
    // Light Modern may inherit what Dark Modern sets, the others may not.
    expect(id === 'light' ? [] : missing).toEqual([]);
  });

  it('has readable text (4.5) and visible graphics (3)', () => {
    const text = check(id, TEXT, id === 'high-contrast' ? 7 : 4.5);
    const graphics = check(id, GRAPHICS, 3);
    expect([...text, ...graphics]).toEqual([]);
  });

  it('has a readable terminal', () => {
    const min = minimumContrast(id);
    const bg = parse(term.background ?? '');
    const fg = parse(term.foreground ?? '');
    expect(term.background).toBe(token(id, 'bg'));
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(min);
    expect(contrast(parse(term.cursor ?? ''), bg)).toBeGreaterThanOrEqual(3);
    for (const sel of [
      term.selectionBackground,
      term.selectionInactiveBackground,
      SEARCH_COLORS[id].match,
      SEARCH_COLORS[id].active,
    ]) {
      expect(contrast(fg, parse(sel ?? '')), `text on ${sel}`).toBeGreaterThanOrEqual(4.5);
    }

    // The colors of Dark and Light Modern are VS Code's own; xterm.js lifts
    // what falls short (`minimumContrastRatio`). Ours need no lift, but for
    // black, which is as dark as the background of a dark theme.
    if (id === 'dark' || id === 'light') return;
    for (const name of ANSI) {
      if (name === 'black' && theme.kind === 'dark') continue;
      expect(contrast(parse(term[name] ?? ''), bg), name).toBeGreaterThanOrEqual(min);
    }
  });

  it('paints its background first', () => {
    const selector =
      id === 'dark' ? 'html' : id === 'light' ? 'html.light' : `[data-theme='${id}']`;
    const rule = indexHtml.slice(indexHtml.indexOf(`${selector} {`));
    expect(/background: (#\w+)/.exec(rule)?.[1]).toBe(token(id, 'bg'));
    expect(bootJs.includes(`theme === '${id}'`)).toBe(theme.kind === 'light');
  });
});

describe('theme settings', () => {
  it('keeps saved themes and falls back to dark', () => {
    const load = (theme: unknown) =>
      sanitizeSettings({ ...DEFAULT_SETTINGS, theme: theme as never }).theme;
    for (const t of THEMES) expect(load(t.id)).toBe(t.id);
    expect(load('nope')).toBe('dark');
    expect(load(undefined)).toBe('dark');
    expect(isTheme('toString')).toBe(false);
  });

  it('toggles to the other kind', () => {
    expect(otherTheme('dark')).toBe('light');
    expect(otherTheme('high-contrast')).toBe('light');
    expect(otherTheme('paper')).toBe('dark');
    expect(themeKind('paper')).toBe('light');
  });
});
