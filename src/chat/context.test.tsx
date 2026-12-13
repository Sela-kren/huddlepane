import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { Bot, ChatDetail } from '../ipc/types';
import { useChatsStore } from '../stores/chats';
import { contextAbout, contextFull, contextLabel, contextNow, tokens } from './context';
import { inOtherWords, SPINNERS, spinnerOf } from './flavor';
import { WorkLines } from './WorkLines';

describe('how full the memory is', () => {
  it('writes tokens short', () => {
    const all = [0, 950, 14_200, 311_283, 999_700, 1_000_000, 1_240_000];
    expect(all.map(tokens)).toEqual(['0', '950', '14k', '311k', '1M', '1M', '1.2M']);
  });

  it('takes the count of the turn, and what fits from the last one', () => {
    const saved = { used: 100_000, window: 400_000 };
    const now = contextNow(saved, { used: 132_000, window: null });
    expect(now).toEqual({ used: 132_000, window: 400_000 });
    expect(contextNow(saved, null)).toBe(saved);
    expect(contextNow(undefined, undefined)).toBeUndefined();
    expect(now && contextLabel(now)).toBe('132k/400k');
    expect(contextLabel({ used: 96_000, window: null })).toBe('96k');
  });

  it('warns when it is nearly full', () => {
    expect(contextFull({ used: 330, window: 400 })).toBe(true);
    expect(contextFull({ used: 300, window: 400 })).toBe(false);
    expect(contextFull({ used: 300, window: null })).toBe(false);
    expect(contextAbout('Ann', { used: 100_000, window: 400_000 })).toContain('25% of the 400k');
    expect(contextAbout('Ann', undefined)).toContain('nothing');
  });
});

describe('lines above the message box', () => {
  const bots = ['Ann', 'Ben', 'Cat'].map((name): Bot => ({
    id: name.toLowerCase(),
    name,
    role: '',
    profile: 'work',
    canEdit: false,
    canRun: false,
    canSearch: false,
    tools: [],
  }));
  const chat = (patch: Partial<ChatDetail>): ChatDetail => ({
    id: 'c',
    kind: 'group',
    name: 'c',
    cwd: null,
    botIds: bots.map((b) => b.id),
    state: 'working',
    workingBotIds: [],
    queuedBotIds: [],
    asks: [],
    tasks: [],
    contexts: {},
    lastMessage: null,
    replyCount: 0,
    createdAt: '',
    cleanDays: null,
    messages: [],
    ...patch,
  });
  const show = (patch: Partial<ChatDetail>, folded = false) =>
    renderToStaticMarkup(
      <WorkLines
        chat={chat(patch)}
        bots={bots}
        folded={folded}
        onFold={() => undefined}
        onShow={() => undefined}
      />,
    );

  it('has one for each bot at work, and who is next', () => {
    useChatsStore.setState({ live: {} });
    const html = show({
      workingBotIds: ['ann', 'ben'],
      queuedBotIds: ['cat'],
      contexts: { ann: { used: 132_000, window: 400_000 } },
    });
    expect(html.match(/work-line /g)).toHaveLength(2);
    expect(html).toContain('Thinking…');
    expect(html).toContain('132k/400k');
    expect(html).toContain('Stop Ben');
    expect(html).toContain('Next: Cat');
  });

  it('gives each bot its own sign and words', () => {
    const html = show({ workingBotIds: ['ann', 'ben', 'cat'] });
    for (const sign of ['spin-0', 'spin-1', 'spin-2']) expect(html).toContain(sign);
    expect(html).toContain('Working it out…');
    expect(new Set(Array.from({ length: SPINNERS }, (_, i) => spinnerOf(i))).size).toBe(SPINNERS);
  });

  it('keeps what a line is about when it changes the words', () => {
    expect(inOtherWords('Reading src/a.ts', 0)).toBe('Reading src/a.ts');
    expect(inOtherWords('Reading src/a.ts', 1)).toBe('Going through src/a.ts');
    expect(inOtherWords('Searching the web for x', 1)).toBe('Looking on the web for x');
    expect(inOtherWords('Waiting for the background Blender', 1)).toBe(
      'Waiting for the background Blender',
    );
  });

  it('folds into one row of names', () => {
    const html = show({ workingBotIds: ['ann', 'ben'], queuedBotIds: ['cat'] }, true);
    expect(html.match(/work-name /g)).toHaveLength(2);
    expect(html).not.toContain('work-line');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('1 next');
  });

  it('is gone when nobody works', () => {
    expect(show({ state: 'paused', queuedBotIds: ['ann'] })).toBe('');
  });
});
