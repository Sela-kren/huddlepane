import { afterEach, describe, expect, it } from 'vitest';

import type {
  AppError,
  Bot,
  ChatDetail,
  ChatLiveEvent,
  ChatSummary,
  ModelChoice,
  Profile,
  ToolInfo,
} from '../types';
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
  it('keeps a model and effort for each bot', async () => {
    const t = await setup();
    const models = (await t.b.handle('bot_models', { profile: t.profile })) as ModelChoice[];
    expect(models.map((m) => m.id)).toContain('opus');
    const saved = (await t.b.handle('bot_save', {
      id: null,
      name: 'Deep',
      role: '',
      profile: t.profile,
      model: 'opus',
      effort: 'ultra',
    })) as Bot;
    expect(saved.model).toBe('opus');
    expect(saved.effort, 'Claude has no ultra').toBeUndefined();
    const plain = await t.bot('Plain');
    expect('model' in plain).toBe(false);
  });

  it('remembers when a chat deletes its old files', async () => {
    const t = await setup();
    const c = await t.create('group', [await t.bot('Ann')]);
    expect(c.cleanDays).toBeNull();
    const set = (days: unknown) => t.b.handle('chat_set_cleanup', { id: c.id, days });
    expect(((await set(7)) as ChatDetail).cleanDays).toBe(7);
    expect((await rejects(set(0))).code).toBe('invalid_name');
    expect((await t.get(c.id)).cleanDays).toBe(7);
    expect(((await set(null)) as ChatDetail).cleanDays).toBeNull();
  });

  it('lets two bots take turns in a direct chat', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann'), await t.bot('Ben')]);
    expect(c.name).toBe('Ann & Ben');
    const sent = await t.send(c.id, 'hello');
    expect(sent.state).toBe('working');
    expect(sent.workingBotIds).toEqual([c.botIds[0]]);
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
    expect(again.workingBotIds).toEqual([c.botIds[0]]);
  });

  it('lets the bots of a group work at the same time', async () => {
    const t = await setup(10_000);
    const bots = [await t.bot('Ann'), await t.bot('Ben'), await t.bot('Cat')];
    const [ann, ben, cat] = bots.map((x) => x.id);
    const c = await t.create('group', bots);
    const live: ChatLiveEvent[] = [];
    t.b.listen('chat-live', (p) => live.push(p as ChatLiveEvent));
    expect((await t.send(c.id, '@all hello')).workingBotIds).toEqual([ann, ben, cat]);

    // Each one tells that it started.
    await new Promise((r) => setTimeout(r, 10));
    expect(live.map((e) => e.botId)).toEqual([ann, ben, cat]);
    expect(live[0]).toMatchObject({ id: c.id, text: '', steps: [], images: [] });

    // One bot stops, is asked again meanwhile, and the others go on.
    await t.send(c.id, '@Ben again');
    expect((await t.get(c.id)).queuedBotIds).toEqual([ben]);
    await t.b.handle('chat_stop', { id: c.id, botId: ben });
    const now = await t.get(c.id);
    expect(now.workingBotIds).toEqual([ann, cat]);
    expect(now.queuedBotIds).toEqual([]);

    await t.b.handle('chat_stop', { id: c.id, botId: null });
    const stopped = await t.get(c.id);
    expect(stopped.state).toBe('paused');
    expect(stopped.queuedBotIds).toEqual([ann, cat]);
  });

  it('keeps pictures and how long it took', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann')]);
    await t.send(c.id, 'make a picture');
    const said = (await t.settled(c.id)).messages[1];
    expect(said?.ms).toBeGreaterThanOrEqual(0);
    const [name] = said?.images ?? [];
    expect(name).toMatch(/^[0-9a-f]{16}\.png$/);
    const bytes = (await t.b.handle('chat_image', { id: c.id, name })) as ArrayBuffer;
    expect([...new Uint8Array(bytes).slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    const missing = t.b.handle('chat_image', { id: c.id, name: 'nope.png' });
    expect((await rejects(missing)).code).toBe('io');
  });

  it('clears a chat, or the memory of one bot', async () => {
    const t = await setup();
    const ann = await t.bot('Ann');
    const c = await t.create('direct', [ann]);
    await t.send(c.id, 'hello');
    await t.settled(c.id);
    const one = (await t.b.handle('chat_clear', { id: c.id, botId: ann.id })) as ChatDetail;
    expect(one.messages).toHaveLength(3);
    expect(one.messages[2]?.kind).toBe('notice');
    const all = (await t.b.handle('chat_clear', { id: c.id, botId: null })) as ChatDetail;
    expect(all.messages).toEqual([]);
    expect(all.replyCount).toBe(0);
  });

  it('shortens what the bots remember', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann')]);
    const compact = () => t.b.handle('chat_compact', { id: c.id, botId: null });
    expect((await rejects(compact())).code).toBe('invalid_name');
    await t.send(c.id, 'hello');
    expect((await rejects(compact())).code).toBe('chat_busy');
    await t.settled(c.id);
    expect(((await compact()) as ChatDetail).workingBotIds).toEqual(c.botIds);
    const done = await t.settled(c.id);
    expect(done.messages[done.messages.length - 1]?.kind).toBe('notice');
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
    const other = t.profiles.find((p) => p.agent.type !== 'claude' && p.agent.type !== 'codex');
    if (other) {
      const save = t.b.handle('bot_save', { id: null, name: 'X', role: '', profile: other.name });
      expect((await rejects(save)).code).toBe('invalid_name');
    }
    const c = await t.create('group', [ann]);
    expect((await rejects(t.b.handle('bot_delete', { id: ann.id }))).code).toBe('bot_in_use');
    await t.b.handle('chat_delete', { id: c.id });
    await t.b.handle('bot_delete', { id: ann.id });
    const left = (await t.b.handle('bots_list')) as Bot[];
    expect(left.some((x) => x.id === ann.id)).toBe(false);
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

  /** Wait until `done` gives something. */
  const until = async <T>(done: () => Promise<T | undefined>): Promise<T> => {
    for (let i = 0; i < 500; i++) {
      const value = await done();
      if (value !== undefined) return value;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error('it never happened');
  };

  it('asks before it runs a command', async () => {
    const t = await setup();
    const ann = (await t.b.handle('bot_save', { ...(await t.bot('Ann')), canRun: true })) as Bot;
    expect(ann).toMatchObject({ canRun: true, canSearch: false });
    const c = await t.create('direct', [ann]);
    await t.b.handle('chat_update', { id: c.id, name: 'x', cwd: 'C:\\dev', botIds: [ann.id] });
    const ask = () => until(async () => (await t.get(c.id)).asks[0]);
    const answer = (askId: string, allow: boolean, always: boolean) =>
      t.b.handle('chat_answer', { id: c.id, askId, allow, always });

    await t.send(c.id, 'run it');
    const first = await ask();
    expect(first).toMatchObject({ botId: ann.id, kind: 'command' });
    expect((await t.get(c.id)).state).toBe('working');
    await answer(first.id, false, false);
    let last = (await t.settled(c.id)).messages[1]?.steps?.slice(-1)[0];
    expect(last).toMatchObject({ tool: 'Bash', target: first.text, failed: true });
    expect((await rejects(answer(first.id, true, false))).code).toBe('invalid_name');

    await t.send(c.id, 'run it');
    await answer((await ask()).id, true, true);
    last = (await t.settled(c.id)).messages[3]?.steps?.slice(-1)[0];
    expect(last?.failed).toBe(false);

    // Not again for the same thing.
    await t.send(c.id, 'run it');
    const done = await t.settled(c.id);
    expect(done.asks).toEqual([]);
    expect(done.messages).toHaveLength(6);
  });

  it('forgets what a stopped bot asked', async () => {
    const t = await setup();
    const ann = (await t.b.handle('bot_save', { ...(await t.bot('Ann')), canSearch: true })) as Bot;
    const c = await t.create('direct', [ann]);
    await t.send(c.id, 'search for it');
    expect((await until(async () => (await t.get(c.id)).asks[0])).kind).toBe('site');
    await t.b.handle('chat_stop', { id: c.id, botId: null });
    expect((await t.get(c.id)).asks).toEqual([]);
  });

  it('lets one bot at a time use a program', async () => {
    const t = await setup(50);
    const save = async (name: string) =>
      (await t.b.handle('bot_save', { ...(await t.bot(name)), tools: ['mcp:blender'] })) as Bot;
    const bots = [await save('Ann'), await save('Ben')];
    const c = await t.create('group', bots);
    const live: ChatLiveEvent[] = [];
    t.b.listen('chat-live', (p) => live.push(p as ChatLiveEvent));
    await t.send(c.id, '@all slowly');
    await until(async () => live.find((e) => e.botId === bots[1]?.id));
    const waiting = live.find((e) => e.botId === bots[1]?.id)?.waiting;
    expect(waiting).toEqual({ tool: 'blender', botId: bots[0]?.id });
    expect(live.find((e) => e.botId === bots[0]?.id)?.waiting).toBeNull();
    await t.b.handle('chat_stop', { id: c.id, botId: bots[0]?.id });
    await until(async () => (live[live.length - 1]?.waiting === null ? true : undefined));
  });

  it('splits work into tasks that follow each other', async () => {
    const t = await setup();
    const bots = [await t.bot('Ann'), await t.bot('Ben')];
    const c = await t.create('group', bots);
    await t.send(c.id, '@Ann plan it');
    const done = await t.settled(c.id);
    const [ann, ben] = c.botIds;
    expect(done.tasks.map((x) => [x.id, x.botId, x.after, x.state])).toEqual([
      [1, ann, [], 'done'],
      [2, ben, [1], 'done'],
      [3, ann, [2], 'done'],
    ]);
    expect(done.tasks.every((x) => x.images.length > 0 && !x.approved)).toBe(true);
    expect(t.authors(done)).toEqual(['Ann', 'Ann', 'Ben', 'Ann']);

    const change = async (value: object) =>
      (await t.b.handle('chat_task', { id: c.id, change: value })) as ChatDetail;
    expect((await change({ type: 'approve', taskId: 1 })).tasks[0]?.approved).toBe(true);
    const redo = await change({ type: 'redo', taskId: 2, text: 'More trees' });
    expect(redo.tasks[1]?.state).toBe('doing');
    expect(redo.messages[redo.messages.length - 1]?.text).toBe('@Ben Task 2: More trees');
    expect((await t.settled(c.id)).tasks[1]?.state).toBe('done');
    expect((await change({ type: 'remove', taskId: 2 })).tasks.map((x) => x.id)).toEqual([1, 3]);
    expect((await change({ type: 'set', taskId: 3, state: 'done' })).tasks[1]?.after).toEqual([]);
  });

  it('adds tasks by hand', async () => {
    const t = await setup();
    const c = await t.create('group', [await t.bot('Ann'), await t.bot('Ben')]);
    const add = (title: string, botId: string | null) =>
      t.b.handle('chat_task', { id: c.id, change: { type: 'add', title, botId, after: [] } });
    expect((await rejects(add(' ', null))).code).toBe('invalid_name');
    expect((await rejects(add('x', 'nobody'))).code).toBe('invalid_name');
    expect(((await add('Later', null)) as ChatDetail).tasks[0]?.state).toBe('todo');
    // A task with a bot starts.
    expect(((await add('Now', c.botIds[1] ?? '')) as ChatDetail).tasks[1]?.state).toBe('doing');
    expect((await t.settled(c.id)).tasks.map((x) => x.state)).toEqual(['todo', 'done']);
  });

  it('takes pictures from the user', async () => {
    const t = await setup();
    const c = await t.create('direct', [await t.bot('Ann')]);
    const add = (data: string) => t.b.handle('chat_image_add', { id: c.id, data });
    const gif = btoa('GIF89a and more');
    const name = (await add(gif)) as string;
    expect(name).toMatch(/\.gif$/);
    const bytes = (await t.b.handle('chat_image', { id: c.id, name })) as ArrayBuffer;
    expect(new TextDecoder().decode(bytes)).toBe('GIF89a and more');
    expect((await rejects(add(btoa('hello')))).code).toBe('invalid_name');
    expect((await rejects(add('%%%'))).code).toBe('invalid_name');

    const send = (images: string[]) => t.b.handle('chat_send', { id: c.id, text: '', images });
    expect((await rejects(send([]))).code).toBe('invalid_name');
    expect((await rejects(send(Array<string>(9).fill(name)))).code).toBe('invalid_name');
    const sent = (await send([name])) as ChatDetail;
    expect(sent.messages[0]).toMatchObject({ kind: 'user', text: '', images: [name] });
  });

  it('gives a bot only the tools ticked for it', async () => {
    const t = await setup();
    const all = (await t.b.handle('tools_list')) as ToolInfo[];
    expect(all.map((x) => x.id)).toEqual(['mcp:blender', 'mcp:figma', 'skill:blender-3d']);
    const ann = await t.bot('Ann');
    expect(ann.tools).toEqual([]);
    // A tool that is gone stays until it is unticked.
    await t.b.handle('bot_save', { ...ann, tools: ['mcp:blender', 'mcp:gone'] });
    const saved = (await t.b.handle('bots_list')) as Bot[];
    expect(saved.find((x) => x.id === ann.id)?.tools).toEqual(['mcp:blender', 'mcp:gone']);
  });
});
