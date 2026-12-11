/** Text search in terminal buffers, for "Search All Terminals". Pure logic. */

interface CellLike {
  getChars(): string;
  getWidth(): number;
}

export interface LineLike {
  readonly isWrapped: boolean;
  /** Width in cells. */
  readonly length: number;
  getCell(x: number): CellLike | undefined;
  translateToString(trimRight?: boolean): string;
}

/** The part of xterm.js' `IBuffer` that is needed here. */
export interface BufferLike {
  readonly length: number;
  getLine(y: number): LineLike | undefined;
}

/** A match: one line of output, joined when the terminal wrapped it. */
export interface BufferMatch {
  /** First buffer row of the line. */
  row: number;
  text: string;
  /** Where the (first) match is in `text`. */
  index: number;
  length: number;
}

/** A place in a terminal, in cells, as `Terminal.select()` takes it. */
export interface CellRange {
  col: number;
  row: number;
  length: number;
}

/** Shorter searches would match nearly everything. */
export const MIN_QUERY = 2;

function pattern(query: string): RegExp | null {
  if (query.trim().length < MIN_QUERY) return null;
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
}

/** First row of the wrapped line that `y` is part of. */
function lineStart(buffer: BufferLike, y: number): number {
  let start = y;
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  return start;
}

function lineText(buffer: BufferLike, start: number, end: number): string {
  let text = '';
  for (let y = start; y <= end; y++) text += buffer.getLine(y)?.translateToString(y === end) ?? '';
  return text;
}

/** Lines that contain `query` (any case), newest first, at most `limit`. */
export function searchBuffer(buffer: BufferLike, query: string, limit: number): BufferMatch[] {
  const re = pattern(query);
  const found: BufferMatch[] = [];
  if (!re) return found;
  let end = buffer.length - 1;
  while (end >= 0 && found.length < limit) {
    const row = lineStart(buffer, end);
    const text = lineText(buffer, row, end);
    const m = re.exec(text);
    if (m) found.push({ row, text, index: m.index, length: m[0].length });
    end = row - 1;
  }
  return found;
}

/** The cell of the line starting at `row` that shows character `index`. */
function cellAt(
  buffer: BufferLike,
  row: number,
  index: number,
): { offset: number; width: number } | null {
  let pos = 0;
  let offset = 0;
  for (let y = row; y === row || buffer.getLine(y)?.isWrapped; y++) {
    const line = buffer.getLine(y);
    if (!line) return null;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      const width = cell?.getWidth() ?? 1;
      // The second half of a wide character has width 0 and no text.
      if (width > 0) {
        pos += cell?.getChars().length || 1;
        if (pos > index) return { offset: offset + x, width };
      }
    }
    offset += line.length;
  }
  return null;
}

/**
 * Where a match is now. Output may have moved it since the search, so look
 * for the same line nearest to where it was. `null` when it is gone.
 */
export function locateMatch(buffer: BufferLike, match: BufferMatch): CellRange | null {
  let best: number | null = null;
  let end = buffer.length - 1;
  while (end >= 0) {
    const row = lineStart(buffer, end);
    const nearer = best === null || Math.abs(row - match.row) < Math.abs(best - match.row);
    if (nearer && lineText(buffer, row, end) === match.text) best = row;
    end = row - 1;
  }
  if (best === null) return null;
  const first = cellAt(buffer, best, match.index);
  const last = cellAt(buffer, best, match.index + match.length - 1);
  const cols = buffer.getLine(best)?.length;
  if (!first || !last || !cols) return null;
  return {
    col: first.offset % cols,
    row: best + Math.floor(first.offset / cols),
    length: last.offset + last.width - first.offset,
  };
}

/** A match's line cut to fit a result row, with the match in view. */
export function snippet(match: BufferMatch): { before: string; match: string; after: string } {
  const { text, index, length } = match;
  const indent = text.length - text.trimStart().length;
  const from = index > 48 ? index - 32 : Math.min(indent, index);
  return {
    before: (index > 48 ? '…' : '') + text.slice(from, index),
    match: text.slice(index, index + length),
    after: text.slice(index + length, index + length + 200),
  };
}
