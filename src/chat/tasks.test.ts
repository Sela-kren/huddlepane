import { describe, expect, it } from 'vitest';

import type { ChatTask } from '../ipc/types';
import { isStuck, needsReview } from './tasks';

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
});
