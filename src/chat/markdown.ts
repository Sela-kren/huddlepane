/**
 * The Markdown bots write, as plain data for `MessageText`: headings, lists,
 * quotes, tables, code and paragraphs. Like `format.ts`, what it does not know
 * stays text, so a message can never inject HTML.
 */
import { FENCE, parseSpans, readFence, type Block } from './format';

const HEADING = /^ {0,3}(#{1,6})\s+(\S.*)$/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
/** Lists and quotes inside each other, at most. */
const MAX_DEPTH = 6;

export function parseMarkdown(text: string, names: readonly string[]): Block[] {
  return parseLines(text.replace(/\r\n?/g, '\n').split('\n'), names, 0);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isTable(lines: readonly string[], i: number): boolean {
  const rule = lines[i + 1] ?? '';
  return (lines[i] ?? '').includes('|') && rule.includes('|') && TABLE_RULE.test(rule);
}

/** Line `i` ends the paragraph before it. */
function startsBlock(lines: readonly string[], i: number): boolean {
  const line = lines[i] ?? '';
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    (ITEM.exec(line)?.[1]?.length ?? 9) < 4 ||
    isTable(lines, i)
  );
}

/** Cells of a table row; `\|` is not a border. */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replaceAll('\\|', '|'));
}

function parseLines(lines: string[], names: readonly string[], depth: number): Block[] {
  const blocks: Block[] = [];
  const paragraph = (text: string) =>
    blocks.push({ kind: 'paragraph', spans: parseSpans(text, names) });
  if (depth > MAX_DEPTH) {
    paragraph(lines.join('\n').trim());
    return blocks;
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = readFence(lines, i);
    if (fence) {
      blocks.push(fence.block);
      i = fence.next;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const title = (heading[2] ?? '').replace(/ #+ *$/, '').trimEnd();
      const level = heading[1]?.length ?? 1;
      blocks.push({ kind: 'heading', level, spans: parseSpans(title, names) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: 'rule' });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i] ?? ''); i++) {
        inner.push((lines[i] ?? '').replace(QUOTE, ''));
      }
      blocks.push({ kind: 'quote', blocks: parseLines(inner, names, depth + 1) });
      continue;
    }
    const item = ITEM.exec(line);
    if (item && (item[1]?.length ?? 0) < 4) {
      const list = readList(lines, i, names, depth);
      blocks.push(list.block);
      i = list.next;
      continue;
    }
    if (isTable(lines, i)) {
      const row = (l: string) => cells(l).map((c) => parseSpans(c, names));
      const head = row(line);
      const rows = [];
      for (i += 2; i < lines.length && (lines[i] ?? '').includes('|'); i++) {
        rows.push(row(lines[i] ?? ''));
      }
      blocks.push({ kind: 'table', head, rows });
      continue;
    }
    const body = [line];
    for (i++; i < lines.length && (lines[i] ?? '').trim() && !startsBlock(lines, i); i++) {
      body.push(lines[i] ?? '');
    }
    paragraph(body.join('\n').trim());
  }
  return blocks;
}

function readList(
  lines: string[],
  start: number,
  names: readonly string[],
  depth: number,
): { block: Block; next: number } {
  const first = ITEM.exec(lines[start] ?? '');
  const base = first?.[1]?.length ?? 0;
  const ordered = /\d/.test(first?.[2] ?? '');
  const items: string[][] = [];
  /** Where the text of the current item starts. */
  let inset = 0;
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const indent = indentOf(line);
    const item = ITEM.exec(line);
    const last = items[items.length - 1];
    if (item && indent <= base + 1 && !RULE.test(line)) {
      if (/\d/.test(item[2] ?? '') !== ordered) break;
      inset = indent + (item[2]?.length ?? 1) + 1;
      items.push([item[3] ?? '']);
    } else if (!line.trim()) {
      // A blank line belongs to the list only when the list goes on after it.
      let j = i + 1;
      while (j < lines.length && !(lines[j] ?? '').trim()) j++;
      const after = lines[j] ?? '';
      const goesOn = indentOf(after) > base || (ITEM.test(after) && !RULE.test(after));
      if (j >= lines.length || !goesOn) break;
      last?.push('');
    } else if (indent > base) {
      last?.push(line.slice(Math.min(indent, inset)));
    } else if (!startsBlock(lines, i) && (lines[i - 1] ?? '').trim()) {
      last?.push(line);
    } else {
      break;
    }
  }
  return {
    block: {
      kind: 'list',
      start: ordered ? Number.parseInt(first?.[2] ?? '1', 10) : null,
      items: items.map((item) => parseLines(item, names, depth + 1)),
    },
    next: i,
  };
}
