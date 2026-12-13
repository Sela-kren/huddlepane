import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { parseMarkdown } from './markdown';
import { toggleMention } from './mentions';
import { MessageText } from './MessageText';
import { shortCommand, stepIcon, stepLabel, stepSummary } from './steps';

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
    expect(stepSummary([step('Shell', 'ls'), step('Shell', 'cat a')])).toBe('Ran 2 commands');
    expect(stepSummary([])).toBe('');
  });

  it('names one', () => {
    expect(stepLabel(step('Read', 'a.ts'), true)).toBe('Reading a.ts');
    expect(stepLabel(step('Edit', 'a.ts'))).toBe('Changed a.ts');
    expect(stepLabel(step('Edit', 'a.ts', true))).toBe('Could not change a.ts');
  });

  it('is calm about a file that is not there', () => {
    const missing = { ...step('Read', 'src/a.ts'), missing: true };
    expect(stepLabel(missing)).toBe('Did not find src/a.ts');
    expect(stepLabel({ ...step('Grep', 'concrete'), missing: true }, true)).toBe(
      'Did not find concrete',
    );
    expect(stepIcon(missing)).toBe('search');
    expect(stepSummary([missing, step('Read', 'b.ts')])).toBe('Read 1 file');
    expect(stepSummary([missing, step('Edit', 'b.ts', true)])).toBe('1 did not work');
    expect(stepSummary([missing])).toBe('Did not find what it looked for');
  });

  it('names commands and web pages', () => {
    expect(stepLabel(step('Bash', 'npm test\n  --all'), true)).toBe('Running npm test --all');
    expect(stepLabel(step('PowerShell', 'dir'))).toBe('Ran dir');
    expect(stepLabel(step('WebSearch', 'tiles'), true)).toBe('Searching the web for tiles');
    expect(stepLabel(step('WebFetch', 'https://a.b/c'))).toBe('Opened https://a.b/c');
    expect(stepLabel(step('WebFetch', 'https://a.b/c', true))).toBe('Could not open https://a.b/c');
    expect(stepIcon(step('WebSearch', 'tiles'))).toBe('globe');
    expect(
      stepSummary([
        step('Bash', 'a'),
        step('WebSearch', 'b'),
        step('WebSearch', 'c'),
        step('WebFetch', 'd'),
        step('WebFetch', 'e'),
      ]),
    ).toBe('Ran a command, searched the web, opened 2 pages');
  });

  it('leaves out where a command runs and shortens long paths', () => {
    const room = 'C:/Users/me/.agentdeck/chats/rooms/bf0b58a2-87cd-475a-9dce-c9cddaa169de';
    const bot = `${room}/d94b8df1-446a-4ada-8085-62344ae48910`;
    const short = (command: string) => shortCommand(command);
    expect(short('npm test')).toBe('npm test');
    expect(short(`cd "${bot}/work"; ls -la work`)).toBe('ls -la work');
    expect(short(`cd "D:/game dev/town" && python - <<'E'\nimport json\nE`)).toBe(
      'a Python script',
    );
    expect(short(`W=${bot}/work; cat a.py; python - <<'E'\nprint(1)\nE`)).toBe(
      'cat a.py; python script',
    );
    expect(short(`PYTHONIOENCODING=utf-8 python -c "\nimport json`)).toBe('a Python script');
    expect(short(`grep -E "^(STEP|DONE)" C:/Users/me/.agentdeck/jobs/ea535179/output.log`)).toBe(
      'grep -E "^(STEP|DONE)" …/ea535179/output.log',
    );
    expect(short(`ls "D:/game dev/game_making/PrivateAccount/art/town/tex"`)).toBe('ls …/town/tex');
    // Nothing is left out that does something.
    expect(short('cd src')).toBe('cd src');
    expect(short('A=$(git rev-parse HEAD); echo $A')).toBe('A=$(git rev-parse HEAD); echo $A');
    expect(short('curl https://example.com/a/very/long/path/to/some/file.json')).toBe(
      'curl https://example.com/a/very/long/path/to/some/file.json',
    );
    expect(short(`rm -rf ${bot}`)).toBe('rm -rf …/d94b8df1');

    const read = step('Read', `${bot}\\work\\r76.png`);
    expect(stepLabel(read)).toBe('Read …/work/r76.png');
    expect(stepLabel(read, false, true)).toBe(`Read ${bot}\\work\\r76.png`);
    expect(stepLabel(step('Read', `${bot}/q2.png`))).toBe('Read …/q2.png');
  });

  it('names MCP servers and skills', () => {
    const mcp = (failed = false) => step('mcp__blender__get_objects_summary', '', failed);
    expect(stepLabel(mcp(), true)).toBe('Using blender: get objects summary');
    expect(stepLabel(mcp())).toBe('Used blender: get objects summary');
    expect(stepLabel(mcp(true))).toBe('Could not use blender: get objects summary');
    expect(stepLabel(step('mcp__my_server__list-all', 'Cube'))).toBe(
      'Used my_server: list all Cube',
    );
    expect(stepLabel(step('mcp__blender', ''))).toBe('Used blender');
    const job = step('mcp__huddle__start_background_blender', '');
    expect(stepLabel(job, true)).toBe('Starting a background Blender');
    expect(stepLabel(job)).toBe('Started a background Blender');
    expect(stepLabel({ ...job, failed: true })).toBe('Could not start a background Blender');
    expect(stepLabel(step('mcp__huddle__wait_for_job', ''))).toBe(
      'Waited for the background Blender',
    );
    expect(stepLabel(step('mcp__huddle__wait_for_job', ''), true)).toBe(
      'Waiting for the background Blender',
    );

    const skill = step('Skill', 'blender-3d:blender-3d');
    expect(stepLabel(skill, true)).toBe('Reading the skill blender-3d');
    expect(stepLabel(step('Skill', 'pdf'))).toBe('Read the skill pdf');
    expect(stepLabel({ ...skill, failed: true })).toBe('Could not read the skill blender-3d');
    expect(stepLabel(step('Skill', ''))).toBe('Read a skill');
    expect(stepIcon(skill)).toBe('book');
    expect(stepIcon(mcp())).toBe('tools');
    expect(stepSummary([mcp(), skill, step('Read', 'a.ts')])).toBe('Read 1 file, used 2 tools');
  });
});
