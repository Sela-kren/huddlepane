import { describe, expect, it } from 'vitest';

import { generateName, slugify } from './naming';

describe('naming (mirror of core::session)', () => {
  it('slugifies like the backend', () => {
    expect(slugify('Fix Login')).toBe('fix-login');
    expect(slugify('  --A__b  c-- ')).toBe('a-b-c');
    expect(slugify('***')).toBe('session');
    expect(slugify('x'.repeat(60))).toHaveLength(40);
  });

  it('generates the first free numbered name', () => {
    expect(generateName('shell', [])).toBe('shell 1');
    expect(generateName('work', ['WORK 1', 'work 2'])).toBe('work 3');
  });
});
