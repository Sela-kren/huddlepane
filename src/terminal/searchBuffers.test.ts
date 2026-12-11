import { describe, expect, it } from 'vitest';

import {
  locateMatch,
  searchBuffer,
  snippet,
  type BufferLike,
  type BufferMatch,
  type LineLike,
} from './searchBuffers';

const COLS = 10;

function line(text: string, isWrapped: boolean): LineLike {
  const cells: { chars: string; width: number }[] = [];
  for (const ch of text) {
    const wide = ch >= '　' && ch <= '鿿';
    cells.push({ chars: ch, width: wide ? 2 : 1 });
    if (wide) cells.push({ chars: '', width: 0 });
  }
  while (cells.length < COLS) cells.push({ chars: '', width: 1 });
  return {
    isWrapped,
    length: COLS,
    getCell: (x) => {
      const c = cells[x];
      return c && { getChars: () => c.chars, getWidth: () => c.width };
    },
    translateToString: (trim) => {
      const s = cells.map((c) => (c.width === 0 ? '' : c.chars || ' ')).join('');
      return trim ? s.trimEnd() : s;
    },
  };
}

/** A buffer of COLS columns; rows starting with `+` continue the row above. */
function buffer(...rows: string[]): BufferLike {
  const lines = rows.map((r) => line(r.replace(/^\+/, ''), r.startsWith('+')));
  return { length: lines.length, getLine: (y) => lines[y] };
}

const first = (b: BufferLike, q: string): BufferMatch => {
  const m = searchBuffer(b, q, 10)[0];
  if (!m) throw new Error(`"${q}" not found`);
  return m;
};

describe('searchBuffer', () => {
  it('finds lines in any case, newest first', () => {
    const b = buffer('Error one', 'fine', 'an error', '');
    expect(searchBuffer(b, 'ERROR', 10)).toEqual([
      { row: 2, text: 'an error', index: 3, length: 5 },
      { row: 0, text: 'Error one', index: 0, length: 5 },
    ]);
    expect(searchBuffer(b, 'error', 1)).toHaveLength(1);
  });

  it('takes the query literally and ignores very short ones', () => {
    const b = buffer('a.*(b)[c]', 'axxb');
    expect(searchBuffer(b, '.*(b)[', 10).map((m) => m.row)).toEqual([0]);
    expect(searchBuffer(b, 'a', 10)).toEqual([]);
    expect(searchBuffer(b, '   ', 10)).toEqual([]);
    expect(searchBuffer(buffer(), 'ab', 10)).toEqual([]);
  });

  it('joins wrapped lines', () => {
    const b = buffer('0123456789', '+abcdefghij', '+xyz', 'next');
    expect(searchBuffer(b, '89ab', 10)).toEqual([
      { row: 0, text: '0123456789abcdefghijxyz', index: 8, length: 4 },
    ]);
  });
});

describe('locateMatch', () => {
  it('gives the cells to select', () => {
    const b = buffer('abc', 'say hello');
    expect(locateMatch(b, first(b, 'hello'))).toEqual({ row: 1, col: 4, length: 5 });
  });

  it('follows wrapped lines', () => {
    const b = buffer('0123456789', '+abcdefghij');
    expect(locateMatch(b, first(b, '89ab'))).toEqual({ row: 0, col: 8, length: 4 });
    expect(locateMatch(b, first(b, 'cde'))).toEqual({ row: 1, col: 2, length: 3 });
  });

  it('counts wide characters as two cells', () => {
    const b = buffer('日本 ok');
    expect(locateMatch(b, first(b, 'ok'))).toEqual({ row: 0, col: 5, length: 2 });
    expect(locateMatch(b, first(b, '日本'))).toEqual({ row: 0, col: 0, length: 4 });
  });

  it('finds the line again after it moved', () => {
    const m = first(buffer('x', 'same', 'y', 'same', 'z'), 'same');
    expect(m.row).toBe(3);
    expect(locateMatch(buffer('x', 'same', 'y', 'new', 'same'), m)?.row).toBe(4);
    expect(locateMatch(buffer('y', 'same'), m)?.row).toBe(1);
    expect(locateMatch(buffer('gone'), m)).toBeNull();
  });
});

describe('snippet', () => {
  const at = (text: string, word: string) =>
    snippet({ row: 0, text, index: text.indexOf(word), length: word.length });

  it('drops the indent and keeps the match in view', () => {
    expect(at('    say hello there', 'hello')).toEqual({
      before: 'say ',
      match: 'hello',
      after: ' there',
    });
    expect(at('   hello', 'hello').before).toBe('');
    const long = at(`${'x'.repeat(300)}hello`, 'hello');
    expect(long.before).toBe(`…${'x'.repeat(32)}`);
  });
});
