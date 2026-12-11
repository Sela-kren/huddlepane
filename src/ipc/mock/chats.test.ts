import { afterEach, describe, expect, it } from 'vitest';

import type { AppError, Bot, ChatDetail, ChatSummary, Profile } from '../types';
import { MockBackend } from './backend';

let backend: MockBackend | null = null;

afterEach(() => backend?.dispose());

async function setup(chatDelay = 1) {
  const b = new MockBackend({ persist: false, latency: 0, activity: false, chatDelay });
  backend = b;
  const profiles = (await b.handle('profiles_list')) as Profile[];
  const profile = profiles.find((p) => p.agent.type === 'claude')?.name ?? '';
  const bot = async (name: string) =>
    (await b.handle('bot_save', { id: null, name, role: '', profile })) as Bot;
  const create = async (kind: string, bots: Bot[]) =>
    (await b.handle('chat_create', {
      kind,
      name: null,
      cwd: null,
      botIds: bots.map((x) => x.id),
    })) as ChatDetail;
  const get = async (id: string) => (await b.handle('chat_get', { id })) as ChatDetail;
  const send = async (id: string, text: string) =>
    (await b.handle('chat_send', { id, text })) as ChatDetail;
  /** Wait until no bot is writing. */
  const settled = async (id: string) => {
    for (let i = 0; i < 500; i++) {
      const c = await get(id);
      if (c.state !== 'working') return c;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error('the bots never stopped');
  };
  const authors = (c: ChatDetail) => c.messages.filter((m) => m.kind === 'bot').map((m) => m.name);
  return { b, profiles, profile, bot, create, get, send, settled, authors };
}

async function rejects(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (err) {
    return err as AppError;
  }
  throw new Error('expected a rejection');
}

describe('mock chats', () => {
  it('lets two bots take turns in a direct chat', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann'), await t.bot('Ben')]);
    expect(c.name).toBe('Ann & Ben');
    const sent = await t.send(c.id, 'hello');
    expect(sent.state).toBe('working');
    expect(sent.workingBotId).toBe(c.botIds[0]);
    const done = await t.settled(c.id);
    expect(t.authors(done)).toEqual(['Ann', 'Ben', 'Ann', 'Ben']);
    expect(done.state).toBe('idle');
  });

  it('answers once with one bot', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann')]);
    await t.send(c.id, 'hello');
    expect(t.authors(await t.settled(c.id))).toEqual(['Ann']);
  });

  it('picks who answers in a group', async () => {
    const t = await setup();
    const bots = [await t.bot('Ann'), await t.bot('Ben'), await t.bot('Cat')];
    const main = await t.create('group', bots);
    await t.send(main.id, 'hello');
    expect(t.authors(await t.settled(main.id))[0]).toBe('Ann');

    const one = await t.create('group', bots);
    await t.send(one.id, 'hello @cat');
    expect(t.authors(await t.settled(one.id))[0]).toBe('Cat');

    const all = await t.create('group', bots);
    await t.send(all.id, '@all hello');
    expect(t.authors(await t.settled(all.id)).sort()).toEqual(['Ann', 'Ben', 'Cat']);
  });

  it('pauses after 10 replies in a row and continues', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann'), await t.bot('Ben')]);
    await t.send(c.id, 'talk forever');
    let done = await t.settled(c.id);
    expect(done.state).toBe('paused');
    expect(t.authors(done)).toHaveLength(10);
    expect(done.messages[done.messages.length - 1]?.kind).toBe('notice');

    await t.b.handle('chat_continue', { id: c.id });
    done = await t.settled(c.id);
    expect(t.authors(done)).toHaveLength(20);
    expect(t.authors(done)[10]).toBe('Ann');
  });

  it('keeps the speaker when stopped', async () => {
    const t = await setup(10_000);
    const c = await t.create('direct', [await t.bot('Ann'), await t.bot('Ben')]);
    await t.send(c.id, 'hello');
    await t.b.handle('chat_stop', { id: c.id });
    expect((await t.get(c.id)).state).toBe('paused');
    await t.b.handle('chat_continue', { id: c.id });
    const again = await t.get(c.id);
    expect(again.state).toBe('working');
    expect(again.workingBotId).toBe(c.botIds[0]);
  });

  it('shows an error and retries on continue', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann')]);
    await t.send(c.id, 'fail please');
    let done = await t.settled(c.id);
    expect(done.state).toBe('paused');
    expect(done.messages[1]?.kind).toBe('error');
    await t.b.handle('chat_continue', { id: c.id });
    done = await t.settled(c.id);
    expect(done.state).toBe('idle');
    expect(t.authors(done)).toEqual(['Ann']);
  });

  it('resumes a paused chat with a new message', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann')]);
    await t.send(c.id, 'fail please');
    await t.settled(c.id);
    await t.send(c.id, 'hello');
    expect((await t.settled(c.id)).state).toBe('idle');
  });

  it('refuses edits while a bot writes', async () => {
    const t = await setup(10_000);
    const ann = await t.bot('Ann');
    const c = await t.create('direct', [ann]);
    await t.send(c.id, 'hello');
    const edit = t.b.handle('chat_update', {
      id: c.id,
      name: 'New',
      cwd: null,
      botIds: [ann.id],
    });
    expect((await rejects(edit)).code).toBe('chat_busy');
    const save = t.b.handle('bot_save', { ...ann, role: 'x' });
    expect((await rejects(save)).code).toBe('chat_busy');
    const rename = t.b.handle('profile_rename', { name: t.profile, newName: 'other' });
    expect((await rejects(rename)).code).toBe('profile_in_use');
  });

  it('changes the folder of a chat', async () => {
    const t = await setup();
    const ann = await t.bot('Ann');
    const c = await t.create('direct', [ann]);
    const set = (cwd: string | null) =>
      t.b.handle('chat_update', { id: c.id, name: c.name, cwd, botIds: [ann.id] });
    await set('/code/app');
    expect((await t.get(c.id)).cwd).toBe('/code/app');
    await set(null);
    expect((await t.get(c.id)).cwd).toBeNull();
  });

  it('guards bots', async () => {
    const t = await setup();
    const ann = await t.bot('Ann');
    expect((await rejects(t.bot('ann'))).code).toBe('invalid_name');
    expect((await rejects(t.bot('two words'))).code).toBe('invalid_name');
    const other = t.profiles.find((p) => p.agent.type !== 'claude');
    if (other) {
      const save = t.b.handle('bot_save', { id: null, name: 'X', role: '', profile: other.name });
      expect((await rejects(save)).code).toBe('invalid_name');
    }
    const c = await t.create('group', [ann]);
    expect((await rejects(t.b.handle('bot_delete', { id: ann.id }))).code).toBe('bot_in_use');
    await t.b.handle('chat_delete', { id: c.id });
    await t.b.handle('bot_delete', { id: ann.id });
    expect(await t.b.handle('bots_list')).toEqual([]);
    expect((await rejects(t.get(c.id))).code).toBe('chat_not_found');
  });

  it('limits a direct chat to two bots', async () => {
    const t = await setup();
    const bots = [await t.bot('Ann'), await t.bot('Ben'), await t.bot('Cat')];
    expect((await rejects(t.create('direct', bots))).code).toBe('invalid_name');
    expect((await rejects(t.create('group', []))).code).toBe('invalid_name');
  });

  it('emits chat-changed and lists the last message', async () => {
    const t = await setup();
    const events: unknown[] = [];
    t.b.listen('chat-changed', (p) => events.push(p));
    const c = await t.create('direct', [await t.bot('Ann')]);
    await t.send(c.id, 'hello');
    await t.settled(c.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toContainEqual({ id: null });
    expect(events).toContainEqual({ id: c.id });
    const list = (await t.b.handle('chats_list')) as ChatSummary[];
    expect(list[0]?.lastMessage?.name).toBe('Ann');
    // The user's own message is not a reply.
    expect(list[0]?.replyCount).toBe(1);
  });

  it('lets a bot change files only when asked to', async () => {
    const t = await setup();
    const ann = await t.bot('Ann');
    expect(ann.canEdit).toBe(false);
    const saved = (await t.b.handle('bot_save', { ...ann, canEdit: true })) as Bot;
    expect(saved.canEdit).toBe(true);
  });
});
