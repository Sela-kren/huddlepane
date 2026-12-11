/**
 * @mentions in chat text. Mirrors `mentions` in `src-tauri/src/core/chat.rs`:
 * names match case-insensitively as whole words, the longest name wins, and
 * `@all` / `@everyone` mean every bot.
 */

/** One mention in a text. `name` is the matched bot name, or `null` for everyone. */
export interface Mention {
  start: number;
  end: number;
  name: string | null;
}

const WORD = /[\p{Alphabetic}\p{N}_]/u;

const EVERYONE = ['all', 'everyone'];

function isWord(ch: string | undefined): boolean {
  return ch !== undefined && WORD.test(ch);
}

/** The character that ends just before `index` (handles surrogate pairs). */
function charBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const low = text.charCodeAt(index - 1);
  const pair = low >= 0xdc00 && low <= 0xdfff && index > 1;
  return text.slice(pair ? index - 2 : index - 1, index);
}

function charAt(text: string, index: number): string | undefined {
  const code = text.codePointAt(index);
  return code === undefined ? undefined : String.fromCodePoint(code);
}

/** End index of `name` when it stands at `start` as a whole word, else -1. */
function matchAt(text: string, start: number, name: string): number {
  const end = start + name.length;
  if (text.slice(start, end).toLowerCase() !== name.toLowerCase()) return -1;
  return isWord(charAt(text, end)) ? -1 : end;
}

/** Every mention of `names` in `text`, in order. */
export function findMentions(text: string, names: readonly string[]): Mention[] {
  const out: Mention[] = [];
  const byLength = [...names].sort((a, b) => b.length - a.length);
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    if (isWord(charBefore(text, at))) continue;
    let hit: Mention | null = null;
    for (const name of byLength) {
      const end = matchAt(text, at + 1, name);
      if (end > 0) {
        hit = { start: at, end, name };
        break;
      }
    }
    for (const word of EVERYONE) {
      if (hit) break;
      const end = matchAt(text, at + 1, word);
      if (end > 0) hit = { start: at, end, name: null };
    }
    if (hit) out.push(hit);
  }
  return out;
}

/** Names mentioned in `text`, once each, in order of appearance. */
export function mentionedNames(text: string, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const m of findMentions(text, names)) {
    for (const name of m.name === null ? names : [m.name]) {
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

/** The mention being typed right before the caret: `@Cod|` gives `Cod`. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0 || isWord(charBefore(before, at))) return null;
  const query = before.slice(at + 1);
  return /\s/.test(query) ? null : { start: at, query };
}

/** Names (and `all`) that complete `query`. */
export function mentionOptions(query: string, names: readonly string[]): string[] {
  const q = query.toLowerCase();
  const all = names.length > 1 ? [...names, 'all'] : [...names];
  return all.filter((n) => n.toLowerCase().startsWith(q));
}

/**
 * Mention a bot (or `all`) at the start of `text`, or take its mentions out
 * when there are some. `all` replaces single bots, and the other way around.
 */
export function toggleMention(text: string, name: string, names: readonly string[]): string {
  const found = findMentions(text, names);
  const all = name === 'all';
  const on = found.some((m) => (all ? m.name === null : m.name === name));
  let rest = text;
  for (const m of [...found].reverse()) {
    const mine = all ? m.name === null : m.name === name;
    const clash = all ? m.name !== null : m.name === null;
    if (on ? !mine : !clash) continue;
    rest = rest.slice(0, m.start) + rest.slice(m.end).replace(/^ /, '');
  }
  if (on) return rest;
  // After the mentions that already lead the text.
  let at = 0;
  for (const m of findMentions(rest, names)) {
    if (rest.slice(at, m.start).trim()) break;
    at = m.end;
  }
  const head = rest.slice(0, at);
  return `${head}${head ? ' ' : ''}@${name} ${rest.slice(at).trimStart()}`;
}
