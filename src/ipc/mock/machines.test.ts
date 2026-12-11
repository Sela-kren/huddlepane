import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { CheckResult } from '../../components/dialogs/MachineDialog';
import { disconnectedText } from '../../components/labels';
import type { Machine, Session } from '../types';
import { MockBackend } from './backend';

let backend: MockBackend | null = null;

afterEach(() => backend?.dispose());

function fresh() {
  backend = new MockBackend({ persist: false, latency: 0, activity: false, chatDelay: 5 });
  return backend;
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code: string }) => e.code,
  );

describe('mock remote machines', () => {
  it('adds, edits and removes machines', async () => {
    const b = fresh();
    const add = (name: string, destination: string) =>
      b.handle('machine_save', { name, destination, port: null });
    const m = (await add('Server', 'me@server')) as Machine;
    expect(await code(add('server', 'me@x'))).toBe('invalid_name');
    expect(await code(add('Other', '-oProxyCommand=calc'))).toBe('invalid_name');
    await b.handle('machine_save', { id: m.id, name: 'Server', destination: 'me@s2', port: 22 });
    const list = (await b.handle('machines_list')) as Machine[];
    expect(list.find((x) => x.id === m.id)).toMatchObject({ destination: 'me@s2', port: 22 });
    await b.handle('machine_delete', { id: m.id });
    expect(await code(b.handle('machine_delete', { id: m.id }))).toBe('machine_not_found');
    expect(await code(b.handle('machine_delete', { id: 'build-box' }))).toBe('machine_in_use');
  });

  it('starts sessions on a machine', async () => {
    const b = fresh();
    const s = (await b.handle('remote_session_create', {
      machine: 'build-box',
      cwd: '~/x',
      command: 'claude',
    })) as Session;
    expect(s).toMatchObject({ machine: 'build-box', backend: 'remote', name: 'Build box 1' });
    expect(
      await code(b.handle('remote_session_create', { machine: 'build-box', cwd: 'C:\\x' })),
    ).toBe('io');
  });

  it('reconnects a disconnected session', async () => {
    const b = fresh();
    const status = async () =>
      ((await b.handle('sessions_list')) as Session[]).find((s) => s.machine === 'mac-mini')
        ?.status;
    expect(await status()).toBe('disconnected');
    await b.handle('machine_reconnect', { id: 'mac-mini' });
    await new Promise((r) => setTimeout(r, 30));
    expect(await status()).toBe('idle');
  });
});

describe('remote texts', () => {
  const machine: Machine = {
    id: 'm',
    name: 'Box',
    destination: 'me@box',
    port: null,
    link: 'offline',
    message: 'Could not reach Box.',
  };

  it('never says that a disconnected session ended', () => {
    for (const link of ['unknown', 'checking', 'connected', 'retrying', 'offline'] as const) {
      const text = disconnectedText({ ...machine, link }, 'Session ended.');
      expect(text).toMatch(/^Disconnected from Box\./);
      expect(text).not.toContain('ended');
    }
    expect(disconnectedText(machine)).toBe('Disconnected from Box. Could not reach Box.');
  });

  it('says what the test found', () => {
    const html = (check: Parameters<typeof CheckResult>[0]['check']) =>
      renderToStaticMarkup(createElement(CheckResult, { check, onTerminal: () => undefined }));
    const ok = { reachable: true, message: null, signIn: false };
    const good = html({ ...ok, tmux: '3.4', agents: { claude: true, codex: false } });
    expect(good).toContain('Connected.');
    expect(good).toContain('tmux 3.4 found.');
    expect(good).toContain('Claude Code found.');
    expect(html({ ...ok, tmux: null, agents: {} })).toContain('tmux was not found.');
    const bad = html({
      ...ok,
      reachable: false,
      message: 'No.',
      signIn: true,
      tmux: null,
      agents: {},
    });
    expect(bad).toContain('No.');
    expect(bad).toContain('Open SSH Terminal');
    expect(bad).not.toContain('Connected');
  });
});
