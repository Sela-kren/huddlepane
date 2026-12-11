import { describe, expect, it } from 'vitest';

import type { Profile, Session } from '../../ipc/types';
import { isFiltering, matchesFilter, type SessionFilter } from './sessionFilter';

const session: Session = {
  id: '1',
  name: 'Tax rounding',
  profile: 'work',
  cwd: 'C:\\dev\\Shop-API',
  worktree: {
    path: 'C:\\dev\\shop-api-tax',
    branch: 'agentdeck/tax',
    repoRoot: 'C:\\dev\\Shop-API',
  },
  command: null,
  backend: 'native',
  backendName: 'agentdeck-tax',
  machine: null,
  status: 'waiting',
  gitBranch: 'agentdeck/tax',
  createdAt: '2026-01-01T00:00:00Z',
};
const profile: Profile = {
  name: 'work',
  agent: { type: 'claude' },
  color: '#fff',
  configDir: '',
  linked: false,
};

const match = (f: Partial<SessionFilter>, s: Partial<Session> = {}) =>
  matchesFilter({ ...session, ...s }, s.profile === null ? undefined : profile, {
    text: '',
    status: null,
    ...f,
  });

describe('matchesFilter', () => {
  it('matches name, account, agent, folder, branch and status, in any case', () => {
    for (const text of ['TAX', 'work', 'claude', 'shop-api', 'agentdeck/tax', 'waiting', 'needs']) {
      expect(match({ text }), text).toBe(true);
    }
    expect(match({ text: 'other' })).toBe(false);
    expect(match({ text: 'shell' })).toBe(false);
    expect(match({ text: 'shell' }, { profile: null })).toBe(true);
  });

  it('takes either slash in folders', () => {
    expect(match({ text: 'dev/shop' })).toBe(true);
    expect(match({ text: 'dev\\shop' })).toBe(true);
    expect(match({ text: 'dev/shop' }, { cwd: '/home/me/dev/shop' })).toBe(true);
  });

  it('needs every word, in any order', () => {
    expect(match({ text: '  shop work ' })).toBe(true);
    expect(match({ text: 'shop personal' })).toBe(false);
  });

  it('filters by status as well', () => {
    expect(match({ status: 'waiting' })).toBe(true);
    expect(match({ status: 'idle' })).toBe(false);
    expect(match({ status: 'waiting', text: 'other' })).toBe(false);
  });

  it('knows when it is on', () => {
    expect(isFiltering({ text: ' ', status: null })).toBe(false);
    expect(isFiltering({ text: 'a', status: null })).toBe(true);
    expect(isFiltering({ text: '', status: 'idle' })).toBe(true);
  });
});
