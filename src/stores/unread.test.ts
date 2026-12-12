import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatSummary } from '../ipc/types';
import { useChatsStore } from './chats';
import { useLayoutStore } from './layout';
import { badgeText, parseRead, startUnread, unreadCount, updateRead } from './unread';

const chat = (id: string, replyCount: number) => ({ id, replyCount });
const none = new Set<string>();

describe('unread chat messages', () => {
  it('counts replies since the chat was last on screen', () => {
    let read = updateRead({}, [chat('a', 2), chat('b', 0)], none);
    // Chats from before this feature start as read.
    expect(unreadCount(chat('a', 2), read)).toBe(0);

    const later = [chat('a', 5), chat('b', 1)];
    read = updateRead(read, later, new Set(['b']));
    expect(later.map((c) => unreadCount(c, read))).toEqual([3, 0]);

    read = updateRead(read, later, new Set(['a']));
    expect(later.map((c) => unreadCount(c, read))).toEqual([0, 0]);
  });

  it('keeps the marks over a restart', () => {
    const saved = JSON.stringify(updateRead({}, [chat('a', 2)], none));
    const read = updateRead(parseRead(saved), [chat('a', 4)], none);
    expect(unreadCount(chat('a', 4), read)).toBe(2);
  });

  it('is not confused by an answer that arrives late', () => {
    const seen = new Set(['a']);
    let read = updateRead({}, [chat('a', 4)], seen);
    read = updateRead(read, [chat('a', 3)], seen);
    expect(unreadCount(chat('a', 3), read)).toBe(0);
    expect(unreadCount(chat('a', 4), read)).toBe(0);
  });

  it('starts over when a chat is cleared', () => {
    let read = updateRead({}, [chat('a', 9)], new Set(['a']));
    read = updateRead(read, [chat('a', 0)], none);
    expect(unreadCount(chat('a', 2), read)).toBe(2);
  });

  it('forgets deleted chats and reports no change as the same object', () => {
    const read = updateRead({}, [chat('a', 1), chat('b', 1)], none);
    expect(updateRead(read, [chat('a', 1), chat('b', 1)], none)).toBe(read);
    expect(updateRead(read, [chat('b', 1)], none)).toEqual({ b: 1 });
  });

  it('drops unusable saved marks', () => {
    expect(parseRead(null)).toEqual({});
    expect(parseRead('nope')).toEqual({});
    expect(parseRead('null')).toEqual({});
    expect(parseRead('{"a":1,"b":"x","c":null}')).toEqual({ a: 1 });
  });

  it('keeps the badge short', () => {
    expect([1, 99, 100].map(badgeText)).toEqual(['1', '99', '99+']);
  });
});

describe('marking chats as read', () => {
  afterEach(() => vi.unstubAllGlobals());

  const summary = (id: string, replyCount: number): ChatSummary => ({
    id,
    kind: 'direct',
    name: id,
    cwd: null,
    botIds: [],
    state: 'idle',
    workingBotIds: [],
    queuedBotIds: [],
    asks: [],
    lastMessage: null,
    replyCount,
    createdAt: '',
    cleanDays: null,
  });

  it('follows the tabs on screen and the window', () => {
    const doc = Object.assign(new EventTarget(), { hidden: false });
    const saved = new Map<string, string>();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => saved.get(k) ?? null,
      setItem: (k: string, v: string) => saved.set(k, v),
    });
    const replies = (a: number, b: number) =>
      useChatsStore.setState({ chats: [summary('a', a), summary('b', b)], loaded: true });
    const unread = () => {
      const read = parseRead(saved.get('agentdeck.chats.read') ?? null);
      return useChatsStore.getState().chats.map((c) => unreadCount(c, read));
    };

    replies(0, 0);
    useLayoutStore.getState().restore(null, new Set());
    const stop = startUnread();

    // Two tabs in one pane: only the one in front is read.
    useLayoutStore.getState().open('chat:a');
    useLayoutStore.getState().open('chat:b');
    replies(2, 1);
    expect(unread()).toEqual([2, 0]);

    // A hidden window reads nothing until it is back.
    doc.hidden = true;
    replies(2, 4);
    expect(unread()).toEqual([2, 3]);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(unread()).toEqual([2, 0]);

    useLayoutStore.getState().open('chat:a');
    expect(unread()).toEqual([0, 0]);

    stop();
    replies(3, 4);
    expect(unread()).toEqual([1, 0]);
  });
});
