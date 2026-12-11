import { afterEach, describe, expect, it } from 'vitest';

import {
  setTransport,
  sessionCreate,
  sessionsList,
  profileAdd,
  gitInfo,
  ptyAttach,
  onSessionStatus,
} from '../api';
import type { AppError, DetectedAgent, Profile, Session } from '../types';
import { freeAccountName } from '../../app/importAccounts';
import { MockBackend } from './backend';
import { createMockTransport } from './transport';

let backend: MockBackend | null = null;

afterEach(() => backend?.dispose());

function fresh() {
  backend = new MockBackend({ persist: false, latency: 0, activity: false });
  return backend;
}

async function rejects(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (err) {
    return err as AppError;
  }
  throw new Error('expected a rejection');
}

describe('mock backend', () => {
  it('seeds accounts and sessions', async () => {
    const b = fresh();
    const profiles = (await b.handle('profiles_list')) as { name: string }[];
    const sessions = (await b.handle('sessions_list')) as Session[];
    expect(profiles.map((p) => p.name)).toContain('work');
    expect(sessions.some((s) => s.profile === null)).toBe(true);
    expect(new Set(sessions.map((s) => s.status)).size).toBeGreaterThan(2);
  });

  it('refuses to rename or delete an account with running sessions', async () => {
    const b = fresh();
    expect((await rejects(b.handle('profile_delete', { name: 'work' }))).code).toBe(
      'profile_in_use',
    );
    expect((await rejects(b.handle('profile_rename', { name: 'work', newName: 'job' }))).code).toBe(
      'profile_in_use',
    );
    // codex-lab only has a stopped session, so it can go.
    await b.handle('profile_delete', { name: 'codex-lab' });
  });

  it('validates profile names and duplicates', async () => {
    const b = fresh();
    expect(
      (
        await rejects(
          b.handle('profile_add', { name: 'bad name', agent: { type: 'claude' }, color: '#fff' }),
        )
      ).code,
    ).toBe('invalid_name');
    expect(
      (
        await rejects(
          b.handle('profile_add', { name: 'work', agent: { type: 'claude' }, color: '#fff' }),
        )
      ).code,
    ).toBe('profile_exists');
  });

  it('links a login that is already on the computer', async () => {
    const b = fresh();
    const types = async () =>
      ((await b.handle('agents_detect')) as DetectedAgent[]).map((d) => d.agent.type);
    expect(await types()).toEqual(['claude', 'codex']);
    const link = (name: string, type: 'claude' | 'gemini') =>
      b.handle('profile_link', { name, agent: { type }, color: '#fff' }) as Promise<Profile>;
    expect((await link('mine', 'claude')).linked).toBe(true);
    expect(await types()).toEqual(['codex']);
    expect((await rejects(link('gem', 'gemini'))).code).toBe('profile_not_found');
    const profiles = (await b.handle('profiles_list')) as Profile[];
    expect(freeAccountName('claude', profiles)).toBe('claude');
    expect(freeAccountName('mine', profiles)).toBe('mine-2');
  });

  it('reports agent_not_on_path and not_a_git_repo', async () => {
    const b = fresh();
    await b.handle('profile_add', { name: 'gem', agent: { type: 'gemini' }, color: '#fff' });
    expect(
      (
        await rejects(
          b.handle('session_create', { profile: 'gem', cwd: 'C:\\dev\\x', worktree: false }),
        )
      ).code,
    ).toBe('agent_not_on_path');
    expect(
      (await rejects(b.handle('session_create', { cwd: 'C:\\tmp\\x', worktree: true }))).code,
    ).toBe('not_a_git_repo');
  });

  it('creates a worktree session next to the repo', async () => {
    const b = fresh();
    const s = (await b.handle('session_create', {
      profile: 'work',
      cwd: 'C:\\dev\\shop',
      name: 'fix',
      worktree: true,
    })) as Session;
    expect(s.worktree?.path).toBe('C:\\dev\\shop-fix');
    expect(s.cwd).toBe('C:\\dev\\shop-fix');
    expect(
      (
        await rejects(
          b.handle('session_create', { cwd: 'C:\\dev\\shop', name: 'fix', worktree: false }),
        )
      ).code,
    ).toBe('session_name_clash');
  });
});

describe('api.ts over the mock transport', () => {
  it('maps arguments and streams PTY bytes', async () => {
    setTransport(createMockTransport({ persist: false, latency: 0, activity: false }));
    await profileAdd('extra', { type: 'claude' }, '#d97757');
    const before = (await sessionsList()).length;
    const s = await sessionCreate({ cwd: 'C:\\dev\\demo', worktree: false });
    expect(s.profile).toBeNull();
    expect((await sessionsList()).length).toBe(before + 1);
    expect((await gitInfo('C:\\dev\\demo')).isRepo).toBe(true);

    const chunks: string[] = [];
    const decoder = new TextDecoder();
    const att = await ptyAttach(s.id, 80, 24, (bytes) => chunks.push(decoder.decode(bytes)));
    await new Promise((r) => setTimeout(r, 5));
    expect(chunks.join('')).toContain('C:\\dev\\demo> ');
    await att.write('echo hi\r');
    expect(chunks.join('')).toContain('hi');
    await att.detach();
  });

  it('emits session-status events', async () => {
    setTransport(createMockTransport({ persist: false, latency: 0, activity: false }));
    const seen: string[] = [];
    const off = await onSessionStatus((e) => seen.push(e.status));
    const s = await sessionCreate({ cwd: 'C:\\dev\\demo2', worktree: false });
    const att = await ptyAttach(s.id, 80, 24, () => undefined);
    await att.write('exit\r');
    await new Promise((r) => setTimeout(r, 5));
    expect(seen).toContain('stopped');
    off();
  });
});
