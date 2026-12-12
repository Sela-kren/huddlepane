import { describe, expect, it } from 'vitest';

import type { ChatTask } from '../ipc/types';
import { doneLine, isStuck, needsReview, splitTasks } from './tasks';

const task = (state: ChatTask['state']): ChatTask => ({
  id: 1,
  title: 'Build',
  botId: 'm',
  after: [],
  state,
  images: [],
  approved: false,
});

describe('tasks', () => {
  it('sees a task whose bot stopped without saying it is done', () => {
    const idle = { workingBotIds: [], queuedBotIds: [] };
    expect(isStuck(task('doing'), idle)).toBe(true);
    expect(isStuck(task('doing'), { ...idle, workingBotIds: ['x'] })).toBe(false);
    expect(isStuck(task('doing'), { ...idle, queuedBotIds: ['m'] })).toBe(false);
    expect(isStuck(task('todo'), idle)).toBe(false);
    expect(isStuck(task('done'), idle)).toBe(false);
  });

  it('asks the user to look at finished work once', () => {
    expect(needsReview(task('done'))).toBe(true);
    expect(needsReview({ ...task('done'), approved: true })).toBe(false);
  });

  it('folds finished tasks away and says which wait for the user', () => {
    const list = [
      { ...task('done'), id: 1, approved: true },
      { ...task('done'), id: 2 },
      { ...task('doing'), id: 3 },
      { ...task('todo'), id: 4 },
    ];
    const { done, open } = splitTasks(list);
    expect(done.map((t) => t.id)).toEqual([1, 2]);
    expect(open.map((t) => t.id)).toEqual([3, 4]);
    expect(doneLine(done)).toEqual({ count: '2 done', waiting: '1 waiting for your OK' });
    expect(doneLine(list.slice(0, 1)).waiting).toBe('');
  });
});
