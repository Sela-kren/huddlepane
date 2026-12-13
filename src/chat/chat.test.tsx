import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { abilities, editorsIn, folderAccess, runnersIn, toolNames, usesServers } from './access';
import { fileProblem, MAX_BYTES } from './attach';
import { messageTime, parseMessage, parseSpans, snippet } from './format';
import { findMentions, mentionedNames, mentionOptions, mentionQuery } from './mentions';
import { MessageText } from './MessageText';
import { visibleParts } from './odd';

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
  const bot = (name: string, canEdit: boolean, tools: string[] = []) => ({
    name,
    canEdit,
    canRun: false,
    tools,
  });
  const ann = bot('Ann', true);
  const ben = bot('Ben', false);
  const cat = bot('Cat', true);

  it('says who may change files', () => {
    const readOnly = 'Bots can read the files here. They cannot change them.';
    expect(folderAccess([])).toBe(readOnly);
    expect(folderAccess([ben])).toBe(readOnly);
    expect(folderAccess([ann])).toBe('Ann can read and change the files here.');
    expect(folderAccess([ann, ben, cat])).toBe(
      'Ann and Cat can change the files here. The other bot can only read.',
    );
  });

  it('never calls a bot with an MCP server read-only', () => {
    const dan = bot('Dan', false, ['mcp:blender', 'skill:blender-3d']);
    const eve = bot('Eve', true, ['mcp:figma']);
    const may = 'MCP servers, which may change any file on this computer.';
    expect(folderAccess([dan])).toBe(`Bots can read the files here. Dan has ${may}`);
    expect(folderAccess([dan, ben])).toBe(
      `Bots can read the files here. Dan has ${may} The other bot can only read.`,
    );
    expect(folderAccess([ann, dan])).toBe(`Ann can change the files here. Dan has ${may}`);
    expect(folderAccess([eve, dan])).toBe(`Eve can change the files here. Eve and Dan have ${may}`);
    // A skill is only text.
    expect(folderAccess([bot('Fay', false, ['skill:pdf'])])).toBe(folderAccess([ben]));
  });

  it('says who may run commands', () => {
    const gus = { ...ben, name: 'Gus', canRun: true };
    expect(folderAccess([gus])).toBe(
      'Bots can read the files here. Gus can run commands here if you allow them.',
    );
    expect(folderAccess([ann, gus, ben])).toBe(
      'Ann can change the files here. Gus can run commands here if you allow them. The other bot can only read.',
    );
    expect(runnersIn('C:\\dev', [gus, ben])).toEqual([gus]);
    expect(runnersIn(null, [gus, ben])).toEqual([]);
  });

  it('lists what a bot may do', () => {
    const none = { canEdit: false, canRun: false, canSearch: false, tools: [] };
    expect(abilities(none)).toEqual([]);
    expect(abilities({ ...none, canRun: true, canSearch: true, tools: ['mcp:x'] })).toEqual([
      'Can run commands, asks you first',
      'Can search the web',
      'Can use x',
    ]);
    expect(abilities({ ...none, canRun: true, autoRun: true })).toEqual([
      'Auto command: runs commands without asking',
    ]);
  });

  it('names the tools of a bot', () => {
    expect(toolNames({ tools: ['mcp:blender', 'skill:figma:use'] })).toBe('blender, figma:use');
    expect(toolNames({ tools: [] })).toBe('');
    expect(usesServers({ tools: ['skill:mcp:x'] })).toBe(false);
  });

  it('lets nobody edit without a folder', () => {
    expect(editorsIn('C:\\dev', [ann, ben])).toEqual([ann]);
    expect(editorsIn(null, [ann, ben])).toEqual([]);
  });
});

describe('what a bot asks for', () => {
  const shown = (text: string) =>
    visibleParts(text)
      .map((p) => (p.odd ? `[${p.text}]` : p.text))
      .join('');

  it('shows normal text as it is', () => {
    const text = 'npm test && echo "kafé 日本"\n\tdir';
    expect(visibleParts(text)).toEqual([{ text, odd: false }]);
    expect(visibleParts('')).toEqual([]);
    expect(shown('a\r\nb')).toBe('a\nb');
  });

  it('shows what hides or turns text around', () => {
    expect(shown('rm\u202e x')).toBe('rm[U+202E] x');
    expect(shown('a\u200bb\ufeff')).toBe('a[U+200B]b[U+FEFF]');
    expect(shown('a\u00a0b\u3000c')).toBe('a[U+00A0]b[U+3000]c');
    expect(shown('a\rb\u001b[2K\u2028\u3164')).toBe('a[U+000D]b[U+001B][2K[U+2028][U+3164]');
    expect(shown('x\u{e0041}\ufe0f')).toBe('x[U+E0041][U+FE0F]');
    expect(shown('\ud800')).toBe('[U+D800]');
  });
});

describe('pictures to send', () => {
  const file = (type: string, size = 10) => fileProblem({ name: 'a.x', type, size });

  it('takes only pictures that are not too big', () => {
    expect(file('image/png')).toBeNull();
    expect(file('image/webp', MAX_BYTES)).toBeNull();
    expect(file('image/jpeg', MAX_BYTES + 1)).toContain('too big');
    expect(file('image/gif', 0)).toContain('empty');
    expect(file('image/svg+xml')).toContain('PNG');
    expect(file('application/pdf')).toContain('project folder');
    expect(file('')).toContain('project folder');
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
