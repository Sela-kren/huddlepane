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
  | { kind: 'bold'; spans: Span[] };

export type Block =
  { kind: 'paragraph'; spans: Span[] } | { kind: 'code'; lang: string; text: string };

const FENCE = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;

/** Split text into paragraphs and fenced code blocks. */
export function parseMessage(text: string, names: readonly string[]): Block[] {
  const blocks: Block[] = [];
  let plain: string[] = [];
  const flush = () => {
    const body = plain.join('\n').replace(/^\n+|\s+$/g, '');
    if (body) blocks.push({ kind: 'paragraph', spans: parseSpans(body, names) });
    plain = [];
  };
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const open = FENCE.exec(line);
    if (!open?.[1]) {
      plain.push(line);
      continue;
    }
    const fence = open[1];
    const code: string[] = [];
    // An unclosed fence runs to the end of the message.
    for (i++; i < lines.length; i++) {
      const inner = (lines[i] ?? '').trim();
      const closes = inner.length >= fence.length && [...inner].every((c) => c === fence.charAt(0));
      if (closes) break;
      code.push(lines[i] ?? '');
    }
    flush();
    blocks.push({ kind: 'code', lang: (open[2] ?? '').trim(), text: code.join('\n') });
  }
  flush();
  return blocks;
}

/** Inline code first (nothing inside it is special), then bold, then mentions. */
export function parseSpans(text: string, names: readonly string[]): Span[] {
  const out: Span[] = [];
  const re = /`([^`\n]+)`|\*\*(\S(?:[^\n]*?\S)?)\*\*/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out.push(...parseMentions(text.slice(last, m.index), names));
    if (m[1] !== undefined) out.push({ kind: 'code', text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: 'bold', spans: parseSpans(m[2], names) });
    last = m.index + m[0].length;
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
