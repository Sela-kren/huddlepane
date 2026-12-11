import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { editorsIn, folderAccess } from './access';
import { messageTime, parseMessage, parseSpans, snippet } from './format';
import { findMentions, mentionedNames, mentionOptions, mentionQuery } from './mentions';
import { MessageText } from './MessageText';

const names = ['Ann', 'Ann-Marie', 'Ben'];

describe('mentions', () => {
  it('matches whole words, any case, longest name first', () => {
    expect(mentionedNames('@ben and @ANN', names)).toEqual(['Ben', 'Ann']);
    expect(mentionedNames('hi @Ann-Marie!', names)).toEqual(['Ann-Marie']);
    expect(mentionedNames('@Anna, me@ben.com', names)).toEqual([]);
    expect(mentionedNames('(@Ben) @Ben', names)).toEqual(['Ben']);
  });

  it('treats @all and @everyone as every bot', () => {
    expect(mentionedNames('@all', names)).toEqual(names);
    expect(mentionedNames('@Everyone go', names)).toEqual(names);
    expect(findMentions('@allow', names)).toEqual([]);
  });

  it('finds the mention being typed', () => {
    expect(mentionQuery('hi @Be', 6)).toEqual({ start: 3, query: 'Be' });
    expect(mentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionQuery('hi @Be there', 12)).toBeNull();
    expect(mentionQuery('me@be', 5)).toBeNull();
  });

  it('offers matching names', () => {
    expect(mentionOptions('a', names)).toEqual(['Ann', 'Ann-Marie', 'all']);
    expect(mentionOptions('', ['Ann'])).toEqual(['Ann']);
  });
});

describe('parseMessage', () => {
  it('splits code fences from text', () => {
    expect(parseMessage('Try:\n\n```ts\nlet a = "@Ben";\n```\nDone', names)).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'Try:' }] },
      { kind: 'code', lang: 'ts', text: 'let a = "@Ben";' },
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'Done' }] },
    ]);
  });

  it('runs an unclosed fence to the end', () => {
    expect(parseMessage('```\na\nb', names)).toEqual([{ kind: 'code', lang: '', text: 'a\nb' }]);
  });

  it('handles inline code, bold and mentions', () => {
    expect(parseSpans('`@Ben **x**` **hi @Ben** @Ann', names)).toEqual([
      { kind: 'code', text: '@Ben **x**' },
      { kind: 'text', text: ' ' },
      {
        kind: 'bold',
        spans: [
          { kind: 'text', text: 'hi ' },
          { kind: 'mention', text: '@Ben' },
        ],
      },
      { kind: 'text', text: ' ' },
      { kind: 'mention', text: '@Ann' },
    ]);
  });

  it('leaves stray markers alone', () => {
    expect(parseSpans('2 ** 3 ** 4 and `', names)).toEqual([
      { kind: 'text', text: '2 ** 3 ** 4 and `' },
    ]);
  });
});

describe('MessageText', () => {
  it('never renders HTML from a message', () => {
    const html = renderToStaticMarkup(
      <MessageText
        text={'<img src=x onerror=alert(1)> **<b>x</b>**\n```\n<script>1</script>\n```'}
        names={names}
      />,
    );
    expect(html).not.toMatch(/<(img|script|b)[ >]/);
    expect(html).toContain('&lt;img src=x');
    expect(html).toContain('&lt;script&gt;');
  });

  it('highlights mentions', () => {
    const html = renderToStaticMarkup(<MessageText text="hi @Ben" names={names} />);
    expect(html).toContain('<span class="chat-mention">@Ben</span>');
  });
});

describe('folder access', () => {
  const bot = (name: string, canEdit: boolean) => ({ name, canEdit });
  const ann = bot('Ann', true);
  const ben = bot('Ben', false);
  const cat = bot('Cat', true);

  it('says who may change files', () => {
    const readOnly = 'Bots can read the files here. They cannot change them.';
    expect(folderAccess([])).toBe(readOnly);
    expect(folderAccess([ben])).toBe(readOnly);
    expect(folderAccess([ann])).toBe('Ann can read and change the files here.');
    expect(folderAccess([ann, ben, cat])).toBe(
      'Ann and Cat can change the files here. The other bot can only read them.',
    );
  });

  it('lets nobody edit without a folder', () => {
    expect(editorsIn('C:\\dev', [ann, ben])).toEqual([ann]);
    expect(editorsIn(null, [ann, ben])).toEqual([]);
  });
});

describe('labels', () => {
  it('makes a one-line snippet', () => {
    expect(snippet('**Hi**\n\n`x`  y')).toBe('Hi x y');
  });

  it('shows the date only for other days', () => {
    const now = new Date(2026, 0, 2, 15, 0);
    const today = messageTime(new Date(2026, 0, 2, 9, 5).toISOString(), now);
    const before = messageTime(new Date(2026, 0, 1, 9, 5).toISOString(), now);
    expect(before.endsWith(today)).toBe(true);
    expect(before.length).toBeGreaterThan(today.length);
    expect(messageTime('nope', now)).toBe('');
  });
});
