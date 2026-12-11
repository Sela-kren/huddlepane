import { useState } from 'react';

import { createRemoteSession, openSshTerminal } from '../../app/commands';
import { generateName } from '../../app/naming';
import { toAppError } from '../../ipc/api';
import type { AppError } from '../../ipc/types';
import { useMachine } from '../../stores/machines';
import { AGENT_LABELS } from '../../stores/profiles';
import { useSessionsStore } from '../../stores/sessions';
import { useUiStore } from '../../stores/ui';
import { Codicon } from '../primitives';
import { Modal } from './Modal';
import { RunOnField } from './RunOnField';

const AGENTS = ['claude', 'codex', 'gemini', 'aider'] as const;
const SHELL = '\0shell';
const OTHER = '\0other';

const lastKey = (machineId: string) => `agentdeck.remote.${machineId}`;

interface Last {
  run?: string;
  cwd?: string;
}

/** What was started on a machine last time. */
function loadLast(machineId: string): Last {
  try {
    return JSON.parse(localStorage.getItem(lastKey(machineId)) ?? '{}') as Last;
  } catch {
    return {};
  }
}

/** New Session on a remote machine. */
export function RemoteSessionDialog({ machineId }: { machineId: string }) {
  const close = useUiStore((s) => s.closeDialog);
  const machine = useMachine(machineId);
  const sessions = useSessionsStore((s) => s.sessions);
  const [last] = useState(() => loadLast(machineId));
  const [run, setRun] = useState(last.run ?? 'claude');
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState(last.cwd ?? '~');
  const [name, setName] = useState('');
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);

  const canSave = machine !== undefined && (run !== OTHER || command.trim() !== '') && !busy;

  const submit = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      await createRemoteSession({
        machine: machineId,
        cwd: cwd.trim(),
        name: name.trim() || undefined,
        command: run === SHELL ? undefined : run === OTHER ? command.trim() : run,
      });
      try {
        const next: Last = { cwd: cwd.trim(), run: run === OTHER ? undefined : run };
        localStorage.setItem(lastKey(machineId), JSON.stringify(next));
      } catch {
        // ignore
      }
      close();
    } catch (err) {
      setError(toAppError(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="New Session"
      onClose={close}
      onSubmit={() => void submit()}
      footer={
        <>
          <button type="button" className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={!canSave}>
            {busy ? 'Connecting...' : 'Create Session'}
          </button>
        </>
      }
    >
      {error && (
        <div className="inline-error" role="alert">
          <Codicon name="error" />
          <div>
            <div>{error.message}</div>
            {error.code === 'machine_unreachable' && machine && (
              <div className="help">
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    close();
                    void openSshTerminal(machine);
                  }}
                >
                  Open SSH Terminal
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <RunOnField machineId={machineId} />

      <div className="field">
        <label htmlFor="rs-run">Run</label>
        <select
          id="rs-run"
          className="select"
          value={run}
          data-autofocus
          onChange={(e) => {
            setRun(e.target.value);
            setError(null);
          }}
        >
          {AGENTS.map((a) => (
            <option key={a} value={a}>
              {AGENT_LABELS[a]}
            </option>
          ))}
          <option value={SHELL}>Plain shell</option>
          <option value={OTHER}>Other command...</option>
        </select>
        {run === OTHER && (
          <input
            className="input"
            aria-label="Command"
            value={command}
            placeholder="claude --model opus"
            spellCheck={false}
            onChange={(e) => setCommand(e.target.value)}
          />
        )}
        <span className="hint">
          {run === SHELL
            ? 'Your accounts on this computer are not sent to the machine.'
            : 'Agents use the login already on that machine. Your accounts on this computer are not sent to it.'}
        </span>
      </div>

      <div className="field">
        <label htmlFor="rs-cwd">Folder on the machine</label>
        <input
          id="rs-cwd"
          className="input"
          value={cwd}
          placeholder="~/project"
          spellCheck={false}
          onChange={(e) => {
            setCwd(e.target.value);
            setError(null);
          }}
        />
        <span className="hint">
          A full path, or one that starts with <code>~</code> for your home folder there.
        </span>
      </div>

      <div className="field">
        <label htmlFor="rs-name">
          Name <span style={{ fontWeight: 400, color: 'var(--dim)' }}>(optional)</span>
        </label>
        <input
          id="rs-name"
          className="input"
          value={name}
          placeholder={generateName(
            machine?.name ?? 'session',
            sessions.map((s) => s.name),
          )}
          spellCheck={false}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
      </div>
    </Modal>
  );
}
