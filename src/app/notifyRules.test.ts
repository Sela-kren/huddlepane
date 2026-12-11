import { beforeEach, describe, expect, it } from 'vitest';

import type { SessionStatus } from '../ipc/types';
import {
  MIN_WORK_MS,
  NotifyTracker,
  SAME_WAIT_MS,
  SETTLE_MS,
  shouldNotify,
  type StatusChange,
} from './notifyRules';

const BOTH = { notifyInput: true, notifyFinished: true };

describe('shouldNotify', () => {
  const base: StatusChange = {
    from: 'working',
    to: 'waiting',
    looking: false,
    settling: false,
    told: new Set(),
    lastedMs: 60_000,
    settings: BOTH,
  };
  const check = (patch: Partial<StatusChange>) => shouldNotify({ ...base, ...patch });

  it('notifies when a session starts waiting', () => {
    expect(check({})).toBe('input');
    expect(check({ from: 'idle' })).toBe('input');
    expect(check({ lastedMs: 0 })).toBe('input');
  });

  it('notifies when work finishes, and only then', () => {
    expect(check({ to: 'idle' })).toBe('finished');
    expect(check({ to: 'idle', lastedMs: MIN_WORK_MS - 1 })).toBeNull();
    expect(check({ from: 'waiting', to: 'idle' })).toBeNull();
    expect(check({ from: 'stopped', to: 'idle' })).toBeNull();
    expect(check({ to: 'stopped' })).toBeNull();
    expect(check({ from: 'idle', to: 'working' })).toBeNull();
    expect(check({ from: 'waiting', to: 'waiting' })).toBeNull();
  });

  it('stays quiet while the user looks, at start and after an attach', () => {
    for (const to of ['waiting', 'idle'] as const) {
      expect(check({ to, looking: true })).toBeNull();
      expect(check({ to, settling: true })).toBeNull();
    }
  });

  it('stays quiet when the user was told', () => {
    expect(check({ told: new Set(['input']) })).toBeNull();
    expect(check({ told: new Set(['finished']) })).toBe('input');
    expect(check({ to: 'idle', told: new Set(['finished']) })).toBeNull();
  });

  it('follows the settings', () => {
    const off = { notifyInput: false, notifyFinished: false };
    expect(check({ settings: off })).toBeNull();
    expect(check({ to: 'idle', settings: off })).toBeNull();
    expect(check({ to: 'idle', settings: { ...off, notifyInput: true } })).toBeNull();
    expect(check({ settings: { ...off, notifyFinished: true } })).toBeNull();
  });
});

describe('NotifyTracker', () => {
  let now: number;
  let tracker: NotifyTracker;

  beforeEach(() => {
    now = 0;
    tracker = new NotifyTracker(now);
    tracker.update('a', 'idle', { now, looking: false, settings: BOTH });
    now = SETTLE_MS;
  });

  /** Move to `status` after `afterMs` in the previous one. */
  const step = (status: SessionStatus, afterMs = 0, looking = false) => {
    now += afterMs;
    return tracker.update('a', status, { now, looking, settings: BOTH });
  };

  it('is quiet while the app starts', () => {
    const t = new NotifyTracker(0);
    const at = (status: SessionStatus, ms: number) =>
      t.update('x', status, { now: ms, looking: false, settings: BOTH });
    // Already waiting when first seen, then a redraw.
    expect(at('waiting', 0)).toBeNull();
    expect(at('working', 1000)).toBeNull();
    expect(at('waiting', 3000)).toBeNull();
    // Still the same wait once the app settled.
    expect(at('working', SETTLE_MS + 1000)).toBeNull();
    expect(at('waiting', SETTLE_MS + 2000)).toBeNull();
  });

  it('is quiet after attaching to a session', () => {
    tracker.attached('a', now);
    expect(step('working')).toBeNull();
    expect(step('waiting', 2000)).toBeNull();
    expect(step('working', SAME_WAIT_MS)).toBeNull();
    expect(step('waiting', SAME_WAIT_MS)).toBe('input');
  });

  it('notifies once per wait', () => {
    expect(step('working')).toBeNull();
    expect(step('waiting', 1000)).toBe('input');
    // The same prompt is redrawn.
    expect(step('working', 30_000)).toBeNull();
    expect(step('waiting', 2000)).toBeNull();
    // Real work in between: a new wait.
    expect(step('working', 30_000)).toBeNull();
    expect(step('waiting', SAME_WAIT_MS)).toBe('input');
  });

  it('notifies again right away once the user has looked', () => {
    step('working');
    expect(step('waiting', 1000)).toBe('input');
    tracker.seen('a');
    expect(step('working', 5000)).toBeNull();
    expect(step('waiting', 500)).toBe('input');
  });

  it('reports finished work once until the user looks', () => {
    step('working');
    expect(step('idle', MIN_WORK_MS)).toBe('finished');
    step('working', 60_000);
    expect(step('idle', 60_000)).toBeNull();
    expect(step('idle', 1000, true)).toBeNull(); // looked
    step('working', 60_000);
    expect(step('idle', 60_000)).toBe('finished');
  });

  it('does not notify about what the user saw happen', () => {
    step('working');
    expect(step('waiting', 1000, true)).toBeNull();
    expect(step('waiting', 1000)).toBeNull();
  });

  it('starts over for a session that was removed', () => {
    tracker.retain(new Set());
    expect(step('waiting', 1000)).toBeNull();
  });
});
