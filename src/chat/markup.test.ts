import { describe, expect, it } from 'vitest';

import {
  change,
  isWorthIt,
  marksOf,
  NO_MARKS,
  requestText,
  step,
  toPicture,
  type Mark,
} from './markup';

const size = { width: 2000, height: 1000 };
const mark = (tool: Mark['tool'], ...points: [number, number][]): Mark => ({
  tool,
  color: '#fff',
  points: points.map(([x, y]) => ({ x, y })),
});

describe('drawing on a picture', () => {
  it('finds the point of the picture, also with empty space around it', () => {
    // Twice as small, with 100 px above and below.
    const box = { width: 1000, height: 700 };
    expect(toPicture({ x: 0, y: 100 }, box, size)).toEqual({ x: 0, y: 0 });
    expect(toPicture({ x: 500, y: 350 }, box, size)).toEqual({ x: 1000, y: 500 });
    expect(toPicture({ x: 1200, y: 10 }, box, size)).toEqual({ x: 2000, y: 0 });
  });

  it('leaves out clicks that draw nothing', () => {
    expect(isWorthIt(mark('box', [10, 10]), size)).toBe(false);
    expect(isWorthIt(mark('arrow', [10, 10], [12, 11]), size)).toBe(false);
    expect(isWorthIt(mark('arrow', [10, 10], [300, 11]), size)).toBe(true);
    expect(isWorthIt(mark('pen', [10, 10]), size)).toBe(true);
    expect(isWorthIt({ ...mark('text', [1, 1]), text: '  ' }, size)).toBe(false);
  });

  it('goes back and forth, also over clearing it', () => {
    const a = mark('pen', [1, 1]);
    const b = mark('pen', [2, 2]);
    let h = change(change(change(NO_MARKS, [a]), [a, b]), []);
    expect(marksOf(h)).toEqual([]);
    h = step(h, -1);
    expect(marksOf(h)).toEqual([a, b]);
    h = step(step(step(h, -1), -1), -1);
    expect(marksOf(h)).toEqual([]);
    expect(marksOf(step(h, 1))).toEqual([a]);
    // Drawing again drops what was undone.
    h = change(h, [b]);
    expect(step(h, 1)).toBe(h);
    expect(marksOf(h)).toEqual([b]);
  });

  it('puts who should answer before the request', () => {
    expect(requestText('@Detail ', ' wider wheels ')).toBe('@Detail wider wheels');
    expect(requestText('@Detail ', '')).toBe('@Detail');
    expect(requestText('', 'wider wheels')).toBe('wider wheels');
  });
});
