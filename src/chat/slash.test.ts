import { describe, expect, it } from 'vitest';

import { parseSlash, slashOptions, slashQuery } from './slash';

const names = ['Ann', 'Ben'];

describe('slash commands', () => {
  it('lists them while the first word is typed', () => {
    expect(slashQuery('/', 1)).toBe('');
    expect(slashQuery('/cl', 3)).toBe('cl');
    expect(slashQuery('/clear @A', 9)).toBeNull();
    expect(slashQuery('/usr/bin', 8)).toBeNull();
    expect(slashQuery('hi /cl', 6)).toBeNull();
    expect(slashOptions('')).toHaveLength(8);
    expect(slashOptions('', false)).toHaveLength(7);
    expect(slashOptions('ta', false)).toEqual([]);
    expect(slashOptions('C').map((c) => c.name)).toEqual(['compact', 'clear', 'continue']);
    expect(slashOptions('x')).toEqual([]);
  });

  it('finds a command in a message', () => {
    expect(parseSlash('/clear', names)).toEqual({ command: 'clear' });
    expect(parseSlash(' /stop \n', names)).toEqual({ command: 'stop' });
    expect(parseSlash('/compact @ann', names)).toEqual({ command: 'compact', bot: 'Ann' });
    expect(parseSlash('/compact @all', names)).toEqual({ command: 'compact' });
  });

  it('leaves normal messages alone', () => {
    for (const text of ['/usr/bin is a path', '/clearly', '/', '/ clear', 'see /clear', '']) {
      expect(parseSlash(text, names)).toBeNull();
    }
  });

  it('does not run a command with something else after it', () => {
    expect(parseSlash('/clear the table', names)?.problem).toContain('/clear @Name');
    expect(parseSlash('/clear @Nobody', names)?.problem).toBeTruthy();
    expect(parseSlash('/clear @Ann @Ben', names)?.problem).toBeTruthy();
    expect(parseSlash('/stop @Ann', names)?.problem).toBe('Write /stop alone.');
  });
});
