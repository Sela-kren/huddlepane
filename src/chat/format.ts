/**
 * Turns chat text into plain data for `MessageText` to render as React
 * elements: code fences, inline code, bold and @mentions. Everything else
 * stays text, so a message can never inject HTML.
 */
import { findMentions } from './mentions';

export type Span =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'mention'; text: string }
  | { kind: 'bold'; spans: Span[] }
  | { kind: 'italic'; spans: Span[] }
  | { kind: 'link'; href: string; text: string };

export type Block =
  | { kind: 'paragraph'; spans: Span[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'heading'; level: number; spans: Span[] }
  | { kind: 'rule' }
  | { kind: 'quote'; blocks: Block[] }
  /** `start` is the first number, or `null` for bullets. */
  | { kind: 'list'; start: number | null; items: Block[][] }
  | { kind: 'table'; head: Span[][]; rows: Span[][][] };

export const FENCE = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;

/** The fenced code block that starts at line `i`, if one does. */
export function readFence(
  lines: readonly string[],
  i: number,
): { block: Block; next: number } | null {
  const open = FENCE.exec(lines[i] ?? '');
  if (!open?.[1]) return null;
  const fence = open[1];
  const code: string[] = [];
  // An unclosed fence runs to the end of the message.
  for (i++; i < lines.length; i++) {
    const inner = (lines[i] ?? '').trim();
    const closes = inner.length >= fence.length && [...inner].every((c) => c === fence.charAt(0));
    if (closes) break;
    code.push(lines[i] ?? '');
  }
  return {
    block: { kind: 'code', lang: (open[2] ?? '').trim(), text: code.join('\n') },
    next: i + 1,
  };
}

/** Split text into paragraphs and fenced code blocks, as the user typed it. */
export function parseMessage(text: string, names: readonly string[]): Block[] {
  const blocks: Block[] = [];
  let plain: string[] = [];
  const flush = () => {
    const body = plain.join('\n').replace(/^\n+|\s+$/g, '');
    if (body) blocks.push({ kind: 'paragraph', spans: parseSpans(body, names) });
    plain = [];
  };
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length;) {
    const fence = readFence(lines, i);
    if (fence) {
      flush();
      blocks.push(fence.block);
      i = fence.next;
    } else {
      plain.push(lines[i] ?? '');
      i++;
    }
  }
  flush();
  return blocks;
}

const INLINE = new RegExp(
  [
    '`([^`\\n]+)`',
    '\\*\\*(\\S(?:[^\\n]*?\\S)?)\\*\\*',
    '(?<![\\w*])\\*(?![\\s*])([^*\\n]+?)(?<!\\s)\\*(?![\\w*])',
    '\\[([^\\]\\n]+)\\]\\(([^()\\s]+)\\)',
    '(https?://[^\\s<>"\'`)\\]]+)',
  ].join('|'),
  'g',
);

/**
 * Inline code first (nothing inside it is special), then bold, italic, links
 * and mentions. Only web links become links.
 */
export function parseSpans(text: string, names: readonly string[]): Span[] {
  const out: Span[] = [];
  const re = new RegExp(INLINE);
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push(...parseMentions(text.slice(last, m.index), names));
    if (m[1] !== undefined) out.push({ kind: 'code', text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: 'bold', spans: parseSpans(m[2], names) });
    else if (m[3] !== undefined) out.push({ kind: 'italic', spans: parseSpans(m[3], names) });
    else if (m[4] !== undefined) {
      const href = m[5] ?? '';
      if (/^https?:\/\//.test(href)) out.push({ kind: 'link', href, text: m[4] });
      else out.push(...parseSpans(m[4], names));
    } else if (m[6] !== undefined) {
      const href = m[6].replace(/[.,;:!?*_]+$/, '');
      out.push({ kind: 'link', href, text: href });
      re.lastIndex = m.index + href.length;
    }
    last = re.lastIndex;
  }
  out.push(...parseMentions(text.slice(last), names));
  return out;
}

function parseMentions(text: string, names: readonly string[]): Span[] {
  const out: Span[] = [];
  let last = 0;
  for (const m of findMentions(text, names)) {
    if (m.start > last) out.push({ kind: 'text', text: text.slice(last, m.start) });
    out.push({ kind: 'mention', text: text.slice(m.start, m.end) });
    last = m.end;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

/** One line of plain text, for the sidebar. */
export function snippet(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** `14:05`, or with the date when it was not today. */
export function messageTime(at: string, now = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

/** `8s`, `1m 20s`, `1h 5m`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** `Worked for 1m 20s`, or nothing when it is not known. */
export function workedFor(ms: number | undefined): string {
  return ms === undefined ? '' : `Worked for ${formatDuration(Math.max(1000, ms))}`;
}

/** `just now`, `2 min ago`, `3 h ago`, then the date. */
export function timeAgo(at: string, now = new Date()): string {
  const min = Math.floor((now.getTime() - Date.parse(at)) / 60_000);
  if (Number.isNaN(min)) return '';
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`;
  return messageTime(at, now);
}
