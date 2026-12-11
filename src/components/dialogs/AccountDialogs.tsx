import { useState } from 'react';

import { openLoginTerminal } from '../../app/commands';
import { toAppError } from '../../ipc/api';
import {
  PROFILE_NAME_RE,
  type AgentKind,
  type AgentType,
  type AppError,
  type Profile,
} from '../../ipc/types';
import { AGENT_LABELS, PROFILE_COLORS, useProfilesStore } from '../../stores/profiles';
import { useUiStore } from '../../stores/ui';
import { AccountBadge, Codicon } from '../primitives';
import { Modal } from './Modal';

const AGENT_ORDER: AgentType[] = ['claude', 'codex', 'gemini', 'aider', 'custom'];

/** Login hints for agents that keep credentials in the account folder. */
const LOGIN: Partial<Record<AgentType, { env: string; command: string }>> = {
  claude: { env: 'CLAUDE_CONFIG_DIR', command: '/login' },
  codex: { env: 'CODEX_HOME', command: 'codex login' },
};

export function AddAccountDialog() {
  const close = useUiStore((s) => s.closeDialog);
  const openDialog = useUiStore((s) => s.openDialog);
  const pushToast = useUiStore((s) => s.pushToast);
  const profiles = useProfilesStore((s) => s.profiles);
  const [name, setName] = useState('');
  const [type, setType] = useState<AgentType>('claude');
  const [command, setCommand] = useState('');
  const [color, setColor] = useState<string>(
    PROFILE_COLORS.find((c) => !profiles.some((p) => p.color === c)) ?? PROFILE_COLORS[0],
  );
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);

  const nameValid = PROFILE_NAME_RE.test(name);
  const taken = profiles.some((p) => p.name === name);
  const canSubmit = nameValid && !taken && (type !== 'custom' || command.trim() !== '') && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const agent: AgentKind = type === 'custom' ? { type, command: command.trim() } : { type };
    try {
      const p = await useProfilesStore.getState().add(name, agent, color);
      if (LOGIN[p.agent.type]) {
        openDialog({ kind: 'accountAdded', profile: p });
      } else {
        close();
        pushToast({ kind: 'info', message: `Account "${p.name}" added.` });
      }
    } catch (err) {
      setError(toAppError(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Add Account"
      onClose={close}
      onSubmit={() => void submit()}
      footer={
        <>
          <button type="button" className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={!canSubmit}>
            Add Account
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
        <label htmlFor="acct-name">Name</label>
        <div className="row">
          <AccountBadge
            profile={{
              name: name || '?',
              color,
              agent: { type: 'claude' },
              configDir: '',
              linked: false,
            }}
            size="lg"
          />
          <input
            id="acct-name"
            className={`input ${name && (!nameValid || taken) ? 'invalid' : ''}`}
            style={{ flex: 1 }}
            value={name}
            placeholder="work"
            spellCheck={false}
            maxLength={32}
            aria-invalid={Boolean(name) && (!nameValid || taken)}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
        </div>
        <span
          className="hint"
          style={name && (!nameValid || taken) ? { color: 'var(--error)' } : undefined}
        >
          {taken
            ? 'An account with this name already exists.'
            : name && !nameValid
              ? 'Use letters, digits, "-" and "_" only (up to 32 characters).'
              : 'Letters, digits, "-" and "_". Also the name of the account folder.'}
        </span>
      </div>
      <div className="field">
        <label htmlFor="acct-agent">Agent</label>
        <select
          id="acct-agent"
          className="select"
          value={type}
          onChange={(e) => setType(e.target.value as AgentType)}
        >
          {AGENT_ORDER.map((t) => (
            <option key={t} value={t}>
              {AGENT_LABELS[t]}
            </option>
          ))}
        </select>
      </div>
      {type === 'custom' && (
        <div className="field">
          <label htmlFor="acct-cmd">Command</label>
          <input
            id="acct-cmd"
            className="input"
            value={command}
            placeholder="my-agent --flag"
            spellCheck={false}
            onChange={(e) => setCommand(e.target.value)}
          />
        </div>
      )}
      <div className="field">
        <span className="field-label" id="acct-color-label">
          Colour
        </span>
        <div className="color-swatches" role="radiogroup" aria-labelledby="acct-color-label">
          {PROFILE_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === color}
              aria-label={c}
              className={`swatch ${c === color ? 'selected' : ''}`}
              style={{ background: c }}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
      </div>
      <div className="note" style={{ fontSize: 12 }}>
        <Codicon name="lock" />
        <div>
          HuddlePane creates a folder for this account and points the agent at it. The agent stores
          its login there; HuddlePane never reads, copies or uploads it.
        </div>
      </div>
    </Modal>
  );
}

export function AccountAddedDialog({ profile }: { profile: Profile }) {
  const close = useUiStore((s) => s.closeDialog);
  const login = LOGIN[profile.agent.type];
  return (
    <Modal
      title="Account Added"
      onClose={close}
      footer={
        <>
          <button type="button" className="btn secondary" onClick={close}>
            Later
          </button>
          <button
            type="button"
            className="btn"
            data-autofocus
            onClick={() => {
              close();
              void openLoginTerminal(profile.name);
            }}
          >
            <Codicon name="terminal" />
            Open a Terminal to Log In
          </button>
        </>
      }
    >
      <div className="row" style={{ gap: 10, marginBottom: 12 }}>
        <AccountBadge profile={profile} size="lg" />
        <div>
          <div style={{ fontWeight: 600 }}>{profile.name}</div>
          <div style={{ color: 'var(--dim)', fontSize: 12, wordBreak: 'break-all' }}>
            {profile.configDir}
          </div>
        </div>
      </div>
      <p style={{ margin: '0 0 10px', lineHeight: 1.5 }}>
        Log in once in a terminal for this account
        {login ? (
          <>
            {' '}
            by running <code style={{ fontFamily: 'var(--font-mono)' }}>{login.command}</code>
          </>
        ) : null}
        . Every later session with this account reuses that login.
      </p>
      <div className="note" style={{ fontSize: 12 }}>
        <Codicon name="lock" />
        <div>
          The credentials stay in this account's folder
          {login ? (
            <>
              {' '}
              (HuddlePane sets <code>{login.env}</code> to it)
            </>
          ) : null}
          . HuddlePane never reads them.
        </div>
      </div>
    </Modal>
  );
}
