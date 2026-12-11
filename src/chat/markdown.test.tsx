import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { parseMarkdown } from './markdown';
import { toggleMention } from './mentions';
import { MessageText } from './MessageText';
import { stepLabel, stepSummary } from './steps';

const names = ['Ann', 'Ben'];
const html = (text: string) =>
  renderToStaticMarkup(<MessageText text={text} names={names} markdown />);
const kinds = (text: string) => parseMarkdown(text, names).map((b) => b.kind);

describe('markdown', () => {
  it('finds every kind of block', () => {
    const text = [
      '# Title #',
      'Some text',
      'on two lines.',
      '- one',
      '- two',
      '',
      '> quoted',
      '',
      '---',
      '| a | b |',
      '|---|---|',
      '| 1 | `x\\|y` |',
      '```ts',
      '# not a title',
      '```',
    ].join('\n');
    expect(kinds(text)).toEqual(['heading', 'paragraph', 'list', 'quote', 'rule', 'table', 'code']);
    expect(html(text)).toContain('<td><code>x|y</code></td>');
  });

  it('nests lists, with code and text in items', () => {
    const [list, after] = parseMarkdown(
      '3. first\n   - inner\n   - more\n\n   ```js\n   a\n   ```\n4. second\n\nAfter',
      names,
    );
    expect(list).toMatchObject({ kind: 'list', start: 3 });
    if (list?.kind !== 'list') throw new Error('not a list');
    expect(list.items).toHaveLength(2);
    expect(list.items[0]?.map((b) => b.kind)).toEqual(['paragraph', 'list', 'code']);
    expect(list.items[0]?.[2]).toMatchObject({ text: 'a' });
    expect(after?.kind).toBe('paragraph');
  });

  it('is fine with half-written text', () => {
    for (const text of ['', '#', '- ', '1.', '| a |', '| a |\n|', '```', '> ', '**bo', '[x](htt']) {
      expect(() => html(text)).not.toThrow();
    }
    expect(kinds('a * b - c\n2 > 1 | 3')).toEqual(['paragraph']);
  });

  it('stays quick on hostile text', () => {
    const start = performance.now();
    html(`${'> '.repeat(5000)}x`);
    html('- '.repeat(5000));
    html('*a '.repeat(5000));
    html('|'.repeat(5000) + '\n' + '|-'.repeat(5000));
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('links only to the web', () => {
    expect(html('[site](https://a.b/c) and https://x.y.')).toMatch(
      /href="https:\/\/a\.b\/c".*href="https:\/\/x\.y"[^>]*>https:\/\/x\.y<\/a>\./,
    );
    expect(html('[x](javascript:alert(1)) [f](src/a.ts)')).not.toContain('href');
  });

  it('never renders HTML from a message', () => {
    const out = html('# <img src=x>\n- <script>1</script>\n\n| <b>x</b> |\n|---|\n| <i>y</i> |');
    expect(out).not.toMatch(/<(img|script|b|i)[ >]/);
  });
});

describe('toggleMention', () => {
  it('adds and removes a bot', () => {
    expect(toggleMention('fix it', 'Ann', names)).toBe('@Ann fix it');
    expect(toggleMention('@Ann fix it', 'Ben', names)).toBe('@Ann @Ben fix it');
    expect(toggleMention('@Ann @Ben fix it', 'Ann', names)).toBe('@Ben fix it');
    expect(toggleMention('', 'Ann', names)).toBe('@Ann ');
  });

  it('swaps everyone for one bot', () => {
    expect(toggleMention('@Ann go', 'all', names)).toBe('@all go');
    expect(toggleMention('@all go', 'Ben', names)).toBe('@Ben go');
    expect(toggleMention('@all go', 'all', names)).toBe('go');
  });
});

describe('steps', () => {
  const step = (tool: string, target: string, failed = false) => ({ tool, target, failed });

  it('sums them up', () => {
    expect(
      stepSummary([
        step('Grep', 'login'),
        step('Read', 'a.ts'),
        step('Read', 'a.ts'),
        step('Read', 'b.ts'),
        step('Edit', 'a.ts'),
        step('Write', '.git/config', true),
      ]),
    ).toBe('Read 2 files, searched once, changed 1 file, 1 did not work');
    expect(stepSummary([])).toBe('');
  });

  it('names one', () => {
    expect(stepLabel(step('Read', 'a.ts'), true)).toBe('Reading a.ts');
    expect(stepLabel(step('Edit', 'a.ts'))).toBe('Changed a.ts');
    expect(stepLabel(step('Edit', 'a.ts', true))).toBe('Could not change a.ts');
  });
});
