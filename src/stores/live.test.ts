import { describe, expect, it, vi } from 'vitest';

import type { ChatDetail, ChatLiveEvent } from '../ipc/types';
import { useChatsStore } from './chats';
import { addLive, dropOver, writersOf } from './live';

const event = (id: string, botId: string, patch: Partial<ChatLiveEvent> = {}): ChatLiveEvent => ({
  id,
  botId,
  text: '',
  steps: [],
  images: [],
  startedAt: 100,
  waiting: null,
  context: null,
  ...patch,
});
const step = { tool: 'Read', target: 'a.ts', failed: false };

describe('live turns', () => {
  it('keeps one turn for each bot of each chat', () => {
    let live = addLive({}, event('c', 'ann'), 1);
    live = addLive(live, event('c', 'ben'), 2);
    live = addLive(live, event('d', 'ann'), 3);
    live = addLive(live, event('c', 'ann', { text: 'Hi' }), 4);
    expect(Object.keys(live.c ?? {}).sort()).toEqual(['ann', 'ben']);
    expect(live.c?.ann).toMatchObject({ text: 'Hi', seq: 4 });
    expect(live.d?.ann?.text).toBe('');
  });

  it('ignores an older turn and starts over for a newer one', () => {
    const live = addLive({}, event('c', 'ann', { startedAt: 200, text: 'new' }), 1);
    expect(addLive(live, event('c', 'ann', { text: 'old' }), 2)).toBe(live);
    const next = addLive(live, event('c', 'ann', { startedAt: 300 }), 3);
    expect(next.c?.ann).toMatchObject({ text: '', writing: false });
  });

  it('knows whether the bot writes or uses a tool', () => {
    let live = addLive({}, event('c', 'ann'), 1);
    expect(live.c?.ann?.writing).toBe(false);
    live = addLive(live, event('c', 'ann', { text: 'Let me look.' }), 2);
    expect(live.c?.ann?.writing).toBe(true);
    live = addLive(live, event('c', 'ann', { text: 'Let me look.', steps: [step] }), 3);
    expect(live.c?.ann?.writing).toBe(false);
    live = addLive(live, event('c', 'ann', { text: 'Let me look. I see', steps: [step] }), 4);
    expect(live.c?.ann?.writing).toBe(true);
  });

  it('drops what is over, but not what is newer than the answer', () => {
    let live = addLive({}, event('c', 'ann'), 1);
    live = addLive(live, event('c', 'ben'), 5);
    expect(dropOver(live, 'c', ['ann', 'ben'], 9)).toBe(live);
    expect(Object.keys(dropOver(live, 'c', [], 4).c ?? {})).toEqual(['ben']);
    expect(dropOver(live, 'c', [], 5)).toEqual({});
  });

  it('lists the bots at work in the order they started', () => {
    const chat = { botIds: ['ann', 'ben', 'cat'], workingBotIds: ['ann', 'cat'] };
    let live = addLive({}, event('c', 'ann', { startedAt: 300 }), 1);
    live = addLive(live, event('c', 'ben', { startedAt: 200 }), 2);
    // Nothing is known of Cat yet, so it has been at it for longest.
    expect(writersOf(chat, live.c)).toEqual(['cat', 'ben', 'ann']);
    expect(writersOf(chat)).toEqual(['ann', 'cat']);
  });
});

describe('live turns in the store', () => {
  const detail = (workingBotIds: string[]): ChatDetail => ({
    id: 'c',
    kind: 'group',
    name: 'c',
    cwd: null,
    botIds: ['ann', 'ben'],
    state: workingBotIds.length ? 'working' : 'idle',
    workingBotIds,
    queuedBotIds: [],
    asks: [],
    tasks: [],
    contexts: {},
    lastMessage: null,
    replyCount: 0,
    createdAt: '',
    cleanDays: null,
    messages: [],
  });

  it('goes away when its last event came late', async () => {
    const { setTransport } = await import('../ipc/api');
    const store = useChatsStore.getState;
    const { messages: _, ...chat } = detail([]);
    let late = true;
    setTransport({
      invoke: ((cmd: string) => {
        if (cmd === 'chats_list' && late) {
          late = false;
          store().applyLive(event('late', 'ann', { text: 'Done' }));
        }
        return Promise.resolve(cmd === 'chats_list' ? [{ ...chat, id: 'late' }] : []);
      }) as never,
      listen: () => Promise.resolve(() => undefined),
      channel: () => undefined,
    });
    useChatsStore.setState({ live: {} });
    await store().refresh();
    expect(store().live.late?.ann).toBeDefined();
    await vi.waitFor(() => expect(store().live.late).toBeUndefined(), 2000);
  });

  it('survives a chat that was read before the turn started', async () => {
    let answer: (d: ChatDetail) => void = () => undefined;
    const invoke = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { setTransport } = await import('../ipc/api');
    setTransport({
      invoke: invoke as never,
      listen: () => Promise.resolve(() => undefined),
      channel: () => undefined,
    });
    const store = useChatsStore.getState;
    const bots = () => Object.keys(store().live.c ?? {}).sort();
    const reload = async (meanwhile: () => void, d: ChatDetail) => {
      const before = invoke.mock.calls.length;
      const done = store().loadDetail('c');
      await vi.waitFor(() => expect(invoke.mock.calls.length).toBe(before + 1));
      meanwhile();
      answer(d);
      await done;
    };

    await reload(() => store().applyLive(event('c', 'ann')), detail([]));
    expect(bots()).toEqual(['ann']);

    // Ben is done, Ann goes on.
    store().applyLive(event('c', 'ben'));
    await reload(() => undefined, detail(['ann']));
    expect(bots()).toEqual(['ann']);

    // An event of a turn that is over comes too late.
    store().applyLive(event('c', 'ben', { text: 'late' }));
    expect(bots()).toEqual(['ann']);
    store().applyLive(event('c', 'ben', { startedAt: 101 }));
    expect(bots()).toEqual(['ann', 'ben']);

    // What a command returns may be older than the events, so it drops nothing.
    store().applyDetail(detail([]));
    expect(bots()).toEqual(['ann', 'ben']);
  });
});
