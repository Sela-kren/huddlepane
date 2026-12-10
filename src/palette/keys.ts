/**
 * Keyboard chord parsing and matching. Chords are written like
 * `Ctrl+Shift+N`, `Cmd+\`, `Alt+Left`. Matching uses `KeyboardEvent.code`
 * so it does not depend on the keyboard layout or on Shift changing the
 * produced character (Shift+\ gives `|`).
 */
import { ALL_KEYBINDINGS, type Keybinding } from './keybindings';

export interface Chord {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** Normalized key name: `A`..`Z`, `0`..`9`, `\`, `Tab`, `Left`, `F1`, ... */
  key: string;
}

export interface KeyLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
}

const KEY_ALIASES: Record<string, string> = {
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Enter',
  tab: 'Tab',
  space: 'Space',
  left: 'Left',
  right: 'Right',
  up: 'Up',
  down: 'Down',
  backspace: 'Backspace',
  delete: 'Delete',
};

export function parseChord(text: string): Chord {
  // Split on "+" but keep a literal "+" key ("Ctrl++").
  const parts = text.split(/\+(?!$)/);
  const chord: Chord = { ctrl: false, shift: false, alt: false, meta: false, key: '' };
  for (const raw of parts) {
    const p = raw.trim();
    const lower = p.toLowerCase();
    if (lower === 'ctrl' || lower === 'control') chord.ctrl = true;
    else if (lower === 'shift') chord.shift = true;
    else if (lower === 'alt' || lower === 'option') chord.alt = true;
    else if (lower === 'cmd' || lower === 'meta' || lower === 'super') chord.meta = true;
    else chord.key = KEY_ALIASES[lower] ?? (p.length === 1 ? p.toUpperCase() : p);
  }
  return chord;
}

const CODE_KEYS: Record<string, string> = {
  Backslash: '\\',
  IntlBackslash: '\\',
  Slash: '/',
  Comma: ',',
  Period: '.',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Tab: 'Tab',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Escape: 'Escape',
  Space: 'Space',
  Backspace: 'Backspace',
  Delete: 'Delete',
};

/** Normalized key name of an event, or '' for bare modifier presses. */
export function eventKey(e: KeyLike): string {
  const { code } = e;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
  if (/^F[0-9]{1,2}$/.test(code)) return code;
  const mapped = CODE_KEYS[code];
  if (mapped) return mapped;
  if (/^(Control|Shift|Alt|Meta|OS)/.test(code)) return '';
  // Unknown code (some virtual keyboards): fall back to the produced key.
  return e.key.length === 1 ? e.key.toUpperCase() : e.key;
}

export function eventToChord(e: KeyLike): Chord {
  return {
    ctrl: e.ctrlKey,
    shift: e.shiftKey,
    alt: e.altKey,
    meta: e.metaKey,
    key: eventKey(e),
  };
}

export function chordMatches(chord: Chord, e: KeyLike): boolean {
  const key = eventKey(e);
  return (
    key !== '' &&
    key === chord.key &&
    chord.ctrl === e.ctrlKey &&
    chord.shift === e.shiftKey &&
    chord.alt === e.altKey &&
    chord.meta === e.metaKey
  );
}

export function bindingFor(b: Keybinding, mac = isMacPlatform()): string {
  return mac ? b.mac : b.other;
}

/** Look up the shortcut text of an action id for the current platform. */
export function shortcutFor(id: string, mac = isMacPlatform()): string | undefined {
  const b = ALL_KEYBINDINGS.find((k) => k.id === id);
  return b ? bindingFor(b, mac) : undefined;
}

/** Find the action id bound to a keyboard event. */
export function matchKeybinding(
  e: KeyLike,
  bindings: readonly Keybinding[] = ALL_KEYBINDINGS,
  mac = isMacPlatform(),
): string | undefined {
  for (const b of bindings) {
    if (chordMatches(parseChord(bindingFor(b, mac)), e)) return b.id;
  }
  return undefined;
}

const MAC_SYMBOLS: Record<string, string> = {
  Ctrl: '⌃',
  Shift: '⇧',
  Alt: '⌥',
  Cmd: '⌘',
};

/** Split a chord into display parts, e.g. `['Ctrl', 'Shift', 'N']` or `['⌘', '⇧', 'N']`. */
export function chordParts(text: string, mac = isMacPlatform()): string[] {
  const c = parseChord(text);
  const parts: string[] = [];
  if (c.ctrl) parts.push('Ctrl');
  if (c.shift) parts.push('Shift');
  if (c.alt) parts.push('Alt');
  if (c.meta) parts.push('Cmd');
  const keyLabel = { Left: '←', Right: '→', Up: '↑', Down: '↓' }[c.key] ?? c.key;
  parts.push(keyLabel);
  return mac ? parts.map((p) => MAC_SYMBOLS[p] ?? p) : parts;
}
