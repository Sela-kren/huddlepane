import { describe, expect, it } from 'vitest';

import { brainAbout, brainLabel, copyName, effortOption, modelName } from './brain';

describe('bot model labels', () => {
  it('names models and efforts in plain words', () => {
    expect(modelName('opus')).toBe('Opus');
    expect(modelName('gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(brainLabel({})).toBeNull();
    expect(brainLabel({ model: 'opus', effort: 'xhigh' })).toBe('Opus · extra high');
    expect(brainLabel({ effort: 'low' })).toBe('Default model · low');
    expect(brainAbout({})).toBe("Runs on the account's default model, its default effort");
    expect(effortOption('max')).toBe('Max (slowest, uses the most)');
  });

  it('finds a free name for a copy', () => {
    expect(copyName('Coder', ['Coder'])).toBe('Coder-2');
    expect(copyName('Coder-2', ['coder', 'CODER-2'])).toBe('Coder-3');
    expect([...copyName('a'.repeat(32), [])].length).toBe(32);
  });
});
