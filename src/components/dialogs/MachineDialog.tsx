import { useState } from 'react';

import { newSessionDialog, openSshTerminal } from '../../app/commands';
import { machineSave, machineTest, toAppError } from '../../ipc/api';
import type { AgentType, AppError, Machine, MachineCheck } from '../../ipc/types';
import { useMachinesStore } from '../../stores/machines';
import { AGENT_LABELS } from '../../stores/profiles';
import { useUiStore } from '../../stores/ui';
import { Codicon } from '../primitives';
import { Modal } from './Modal';

/** The port as a number, `undefined` when empty, `null` when it is not one. */
function parsePort(text: string): number | undefined | null {
  const t = text.trim();
  if (!t) return undefined;
  const n = Number(t);
  return /^\d+$/.test(t) && n >= 1 && n <= 65535 ? n : null;
}

/** Add or edit a remote machine. */
export function MachineDialog({
  machine,
  newSession = false,
}: {
  machine?: Machine;
  newSession?: boolean;
}) {
  const close = useUiStore((s) => s.closeDialog);
  const [name, setName] = useState(machine?.name ?? '');
  const [destination, setDestination] = useState(machine?.destination ?? '');
  const [port, setPort] = useState(machine?.port ? String(machine.port) : '');
  const [check, setCheck] = useState<MachineCheck | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);

  const portNumber = parsePort(port);
  const ready = destination.trim() !== '' && portNumber !== null && !busy;
  const canSave = ready && name.trim() !== '';

  const changed = (set: (v: string) => void) => (v: string) => {
    set(v);
    setCheck(null);
    setError(null);
  };

  const test = async () => {
    if (!ready) return;
    setBusy('test');
    setCheck(null);
    setError(null);
    try {
      setCheck(await machineTest(destination.trim(), portNumber));
    } catch (err) {
      setError(toAppError(err));
    } finally {
      setBusy(null);
    }
  };

  const submit = async () => {
    if (!canSave) return;
    setBusy('save');
    setError(null);
    try {
      const saved = await machineSave({
        id: machine?.id,
        name: name.trim(),
        destination: destination.trim(),
        port: portNumber,
      });
      await useMachinesStore.getState().refresh();
      if (newSession) newSessionDialog({ machine: saved.id });
      else close();
    } catch (err) {
      setError(toAppError(err));
      setBusy(null);
    }
  };

  return (
    <Modal
      title={machine ? 'Edit Remote Machine' : 'Add Remote Machine'}
      onClose={close}
      onSubmit={() => void submit()}
      footer={
        <>
          <button
            type="button"
            className="btn secondary"
            style={{ marginRight: 'auto' }}
            disabled={!ready}
            onClick={() => void test()}
          >
            {busy === 'test' ? 'Testing...' : 'Test'}
          </button>
          <button type="button" className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={!canSave}>
            {machine ? 'Save' : 'Add Machine'}
          </button>
        </>
      }
    >
      {error && (
        <div className="inline-error" role="alert">
          <Codicon name="error" />
          <div>{error.message}</div>
        </div>
      )}

      <div className="field">
        <label htmlFor="machine-name">Name</label>
        <input
          id="machine-name"
          className="input"
          value={name}
          placeholder="Build box"
          spellCheck={false}
          data-autofocus
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="machine-dest">SSH address</label>
        <input
          id="machine-dest"
          className="input"
          value={destination}
          placeholder="user@host"
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => changed(setDestination)(e.target.value)}
        />
        <span className="hint">
          Or a name from your SSH config. A Tailscale name or address works too.
        </span>
      </div>

      <div className="field">
        <label htmlFor="machine-port">
          Port <span style={{ fontWeight: 400, color: 'var(--dim)' }}>(optional)</span>
        </label>
        <input
          id="machine-port"
          className={`input ${portNumber === null ? 'invalid' : ''}`}
          style={{ width: 90 }}
          value={port}
          placeholder="22"
          inputMode="numeric"
          aria-invalid={portNumber === null}
          onChange={(e) => changed(setPort)(e.target.value)}
        />
        {portNumber === null && (
          <span className="hint" style={{ color: 'var(--error)' }}>
            Use a number from 1 to 65535.
          </span>
        )}
      </div>

      {check && (
        <CheckResult
          check={check}
          onTerminal={() => {
            close();
            void openSshTerminal({ destination: destination.trim(), port: portNumber ?? null });
          }}
        />
      )}

      <p className="hint" style={{ margin: 0, color: 'var(--dim)', lineHeight: 1.45 }}>
        HuddlePane connects with your own SSH setup, so you need to be able to sign in with a key or
        Tailscale SSH. It never asks for or stores a password. Agents use the login already on that
        machine; your accounts on this computer are not sent to it.
      </p>
    </Modal>
  );
}

/** What the Test button found, in plain words. */
export function CheckResult({
  check,
  onTerminal,
}: {
  check: MachineCheck;
  onTerminal: () => void;
}) {
  if (!check.reachable) {
    return (
      <div className="machine-check" role="status">
        <div>
          <Codicon name="error" style={{ color: 'var(--error)' }} />
          {check.message ?? 'Could not connect.'}
        </div>
        {check.signIn && (
          <button
            type="button"
            className="btn secondary"
            style={{ marginTop: 6 }}
            onClick={onTerminal}
          >
            Open SSH Terminal
          </button>
        )}
      </div>
    );
  }
  const label = (a: string) => AGENT_LABELS[a as AgentType] ?? a;
  const names = Object.keys(check.agents);
  const found = names.filter((a) => check.agents[a]).map(label);
  return (
    <div className="machine-check" role="status">
      <div>
        <Codicon name="check" style={{ color: 'var(--working)' }} />
        Connected.
      </div>
      <div>
        <Codicon
          name={check.tmux ? 'check' : 'error'}
          style={{ color: check.tmux ? 'var(--working)' : 'var(--error)' }}
        />
        {check.tmux
          ? `tmux ${check.tmux} found.`
          : 'tmux was not found. Install it on that machine to start sessions there.'}
      </div>
      <div>
        <Codicon
          name={found.length ? 'check' : 'warning'}
          style={{ color: found.length ? 'var(--working)' : 'var(--warning)' }}
        />
        {found.length ? `${found.join(', ')} found.` : 'No agent was found. Shells will work.'}
      </div>
    </div>
  );
}
