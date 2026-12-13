import { describe, expect, it } from 'vitest';

import type { Bot, ChatMessage, ChatTask } from '../ipc/types';
import type { LiveTurn } from '../stores/live';
import { formatDuration, timeAgo, workedFor } from './format';
import { PANEL_WIDTH, panelWidth, parsePanel } from './panel';
import { picturesOf } from './pictures';
import { blockedBy, needsReview, taskLine } from './tasks';
import { failuresOf, nowLabel, pastSteps, teamLine, teamOf, waitersOf, waitLabel } from './team';

const bot = (id: string): Bot => ({
  id,
  name: id.toUpperCase(),
  role: '',
  profile: 'work',
  canEdit: false,
  canRun: false,
  canSearch: false,
  tools: [],
});
const said = (botId: string | null, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `${botId} ${patch.at ?? ''}`,
  kind: botId ? 'bot' : 'user',
  botId,
  name: botId?.toUpperCase() ?? 'User',
  text: '',
  at: '2026-01-01T10:00:00Z',
  ...patch,
});
const turn = (botId: string, patch: Partial<LiveTurn> = {}): LiveTurn => ({
  id: 'c',
  botId,
  text: '',
  steps: [],
  images: [],
  startedAt: 1,
  waiting: null,
  context: null,
  writing: false,
  seq: 1,
  ...patch,
});
const read = { tool: 'Read', target: 'a.ts', failed: false };

describe('team', () => {
  const ids = ['ann', 'ben', 'cat', 'dan'];
  const bots = ids.map(bot);
  const chat = {
    botIds: ids,
    state: 'working' as const,
    workingBotIds: ['ann'],
    queuedBotIds: ['ann', 'ben'],
    asks: [],
    messages: [said(null), said('cat')],
  };

  it('says what each bot is doing', () => {
    const team = teamOf(chat, bots);
    expect(team.map((m) => m.status)).toEqual(['working', 'waiting', 'done', 'new']);
    expect(team.map((m) => m.again)).toEqual([true, false, false, false]);
    expect(teamLine(team)).toBe('1 of 4 working');
  });

  it('believes a live turn before the chat tells about it', () => {
    const team = teamOf(chat, bots, { dan: turn('dan') });
    expect(team[3]).toMatchObject({ status: 'working', turn: { botId: 'dan' } });
    expect(teamLine(team)).toBe('2 of 4 working');
  });

  it('tells who waits, and for what', () => {
    const ask = { id: '1', botId: 'ann', kind: 'command', text: 'ls', note: '', at: '' } as const;
    const held = turn('ben', { waiting: { tool: 'blender', botId: 'ann' } });
    const now = { ...chat, workingBotIds: ['ann', 'ben'], queuedBotIds: [] };
    const team = teamOf({ ...now, asks: [ask] }, bots, { ben: held });
    expect(team.map((m) => m.status)).toEqual(['asking', 'held', 'done', 'new']);
    expect(team[0]?.asks).toEqual([ask]);
    expect(teamLine(team)).toBe('1 needs you');
    expect(teamLine(teamOf(now, bots, { ben: held }))).toBe('2 of 4 working');
    expect(waitLabel(held, bots)).toBe('Waiting for ANN to finish in blender');
    expect(waitLabel(held, [])).toBe('Waiting for another bot to finish in blender');
    expect(waitLabel(turn('ann'), bots)).toBe('');
  });

  it('lets a bot try again whose last word is an error', () => {
    const error = (id: string, at: string) => said(id, { kind: 'error', at });
    const old = error('ann', '2026-01-01T10:00:00Z');
    const again = error('ben', '2026-01-01T10:01:00Z');
    const messages = [old, error('cat', '2026-01-01T10:00:30Z'), said('ann'), again];
    // Ann answered since, Cat is at it again, Ben is stuck while she works.
    const now = { ...chat, workingBotIds: ['cat'], queuedBotIds: ['ben'], messages };
    expect([...failuresOf(teamOf(now, bots))]).toEqual([again.id]);
  });

  it('puts bots together that wait for the same thing', () => {
    const on = (botId: string, tool = 'blender') => ({ waiting: { botId, tool } });
    const turns = {
      ann: turn('ann', on('dan')),
      ben: turn('ben', on('dan')),
      cat: turn('cat', on('dan', 'figma')),
      dan: turn('dan'),
    };
    const all = {
      ...chat,
      workingBotIds: ['ann', 'ben', 'cat', 'dan'],
      queuedBotIds: [],
      asks: [],
    };
    const waiters = waitersOf(teamOf(all, bots, turns), bots);
    expect(waiters.map((w) => [w.why, w.bots.map((b) => b.id)])).toEqual([
      ['Waiting for DAN to finish in blender', ['ann', 'ben']],
      ['Waiting for DAN to finish in figma', ['cat']],
    ]);
  });

  it('tells paused bots from those that failed', () => {
    const paused = { ...chat, state: 'paused' as const, workingBotIds: [] };
    const failed = { ...paused, messages: [said('ann', { kind: 'error' }), said('cat')] };
    const team = teamOf(failed, bots);
    expect(team.map((m) => m.status)).toEqual(['error', 'paused', 'done', 'new']);
    expect(teamLine(team)).toBe('Paused');
    // It works again.
    expect(teamOf({ ...failed, workingBotIds: ['ann'] }, bots)[0]?.status).toBe('working');
    // Only the last thing counts.
    const later = { ...failed, messages: [said('ann', { kind: 'error' }), said('ann')] };
    expect(teamOf({ ...later, queuedBotIds: [] }, bots)[0]?.status).toBe('done');
    expect(teamLine(teamOf({ ...later, queuedBotIds: [] }, bots))).toBe('');
  });

  it('names what happens right now', () => {
    expect(nowLabel(undefined)).toBe('Thinking');
    expect(nowLabel(turn('ann'))).toBe('Thinking');
    const using = turn('ann', { steps: [read, { ...read, target: 'b.ts' }] });
    expect(nowLabel(using)).toBe('Reading b.ts');
    expect(pastSteps(using)).toEqual([read]);
    const writing = { ...using, writing: true };
    expect(nowLabel(writing)).toBe('Writing');
    expect(pastSteps(writing)).toHaveLength(2);
    const compact = turn('ann', { steps: [{ tool: 'Compact', target: '', failed: false }] });
    expect(nowLabel(compact)).toBe('Shortening its memory');
  });
});

describe('pictures of a chat', () => {
  it('lists each one once, the oldest first', () => {
    const messages = [said('ann', { images: ['1.png', '2.png'] }), said('ben')];
    const turns = { ben: turn('ben', { images: ['2.png', '3.png'] }) };
    const list = picturesOf(messages, turns, [bot('ben')]);
    expect(list.map((p) => [p.name, p.author])).toEqual([
      ['1.png', 'ANN'],
      ['2.png', 'ANN'],
      ['3.png', 'BEN'],
    ]);
    expect(list[2]?.at).toBeNull();
    expect(picturesOf([])).toEqual([]);
    expect(picturesOf([said(null, { images: ['4.png'] })])[0]?.author).toBe('You');
  });
});

describe('tasks', () => {
  const task = (id: number, patch: Partial<ChatTask> = {}): ChatTask => ({
    id,
    title: '',
    botId: 'ann',
    after: [],
    state: 'todo',
    images: [],
    approved: false,
    ...patch,
  });

  it('knows what holds a task up', () => {
    const tasks = [task(1, { state: 'done' }), task(2, { state: 'doing' })];
    expect(blockedBy(task(3, { after: [1, 2, 9] }), tasks)).toEqual([2]);
    expect(blockedBy(task(3, { after: [2], state: 'done' }), tasks)).toEqual([]);
    expect(taskLine(tasks)).toBe('1 of 2 done');
    expect(taskLine([])).toBe('');
  });

  it('asks about what a bot has done', () => {
    expect(needsReview(task(1))).toBe(false);
    expect(needsReview(task(1, { state: 'done' }))).toBe(true);
    expect(needsReview(task(1, { state: 'done', approved: true }))).toBe(false);
    expect(needsReview(task(1, { state: 'done', botId: null }))).toBe(false);
  });
});

describe('times', () => {
  it('formats how long something took', () => {
    expect([0, 8_400, 60_000, 80_000, 3_900_000].map(formatDuration)).toEqual([
      '0s',
      '8s',
      '1m 0s',
      '1m 20s',
      '1h 5m',
    ]);
    expect(formatDuration(-50)).toBe('0s');
    expect(workedFor(80_000)).toBe('Worked for 1m 20s');
    expect(workedFor(200)).toBe('Worked for 1s');
    expect(workedFor(undefined)).toBe('');
  });

  it('formats how long ago something was', () => {
    const now = new Date('2026-01-02T12:00:00Z');
    const ago = (s: number) => timeAgo(new Date(now.getTime() - s * 1000).toISOString(), now);
    expect(ago(20)).toBe('just now');
    expect(ago(125)).toBe('2 min ago');
    expect(ago(2 * 3600)).toBe('2 h ago');
    expect(ago(50 * 3600)).not.toContain('ago');
    expect(timeAgo('nope', now)).toBe('');
  });
});

describe('team panel', () => {
  it('is open unless it was closed', () => {
    expect(parsePanel(null)).toEqual({ open: true, width: PANEL_WIDTH });
    expect(parsePanel('{"open":false,"width":400}')).toEqual({ open: false, width: 400 });
    expect(parsePanel('nope')).toEqual({ open: true, width: PANEL_WIDTH });
    expect(parsePanel('null')).toEqual({ open: true, width: PANEL_WIDTH });
    expect(parsePanel('{"width":9000}').width).toBeLessThan(600);
  });

  it('leaves room for the conversation', () => {
    expect(panelWidth(500, 1600)).toBe(500);
    expect(panelWidth(500, 1000)).toBe(400);
    expect(panelWidth(100, 1600)).toBe(280);
  });
});
