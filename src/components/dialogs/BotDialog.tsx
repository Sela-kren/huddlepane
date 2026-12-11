import { useState } from 'react';

import { botSave, toAppError } from '../../ipc/api';
import type { AppError, Bot } from '../../ipc/types';
import { isBotAccount, useChatsStore } from '../../stores/chats';
import { useProfilesStore } from '../../stores/profiles';
import { useUiStore, type ChatDialogState } from '../../stores/ui';
import { Codicon } from '../primitives';
import { Modal } from './Modal';

const PRESETS = [
  { name: 'Coder', role: 'Write the code. Show the exact change and explain it in a few words.' },
  {
    name: 'Reviewer',
    role: "Check the other bots' work. Point out bugs, risks and missing cases, and suggest fixes.",
  },
  {
    name: 'Planner',
    role: 'Split the goal into small steps, give each step to the right bot and track what is done.',
  },
  {
    name: 'Tester',
    role: 'Find ways things can break. List test cases and the result to expect from each.',
  },
];

const RESERVED = new Set(['user', 'you', 'all', 'everyone']);

/** Why a name cannot be used, or null. Mirrors the backend. */
function nameProblem(name: string, bots: readonly Bot[], ownId: string | undefined) {
  if (!name) return null;
  if ([...name].length > 32 || /[\s@<>"'`]/.test(name)) {
    return 'Use up to 32 characters, without spaces, @, quotes or < >.';
  }
  const lower = name.toLowerCase();
  if (RESERVED.has(lower)) return `"${name}" is reserved. Pick another name.`;
  if (bots.some((b) => b.id !== ownId && b.name.toLowerCase() === lower)) {
    return 'A bot with this name already exists.';
  }
  return null;
}

/** Create or edit a bot. */
export function BotDialog({ bot, returnTo }: { bot?: Bot; returnTo?: ChatDialogState }) {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const openDialog = useUiStore((s) => s.openDialog);
  const bots = useChatsStore((s) => s.bots);
  const profiles = useProfilesStore((s) => s.profiles);
  const accounts = profiles.filter((p) => isBotAccount(p.agent.type));
  const [name, setName] = useState(bot?.name ?? '');
  const [role, setRole] = useState(bot?.role ?? '');
  // A new bot starts with the account that has the fewest bots.
  const [profile, setProfile] = useState(() => {
    if (bot) return bot.profile;
    const uses = (account: string) => bots.filter((b) => b.profile === account).length;
    return [...accounts].sort((a, b) => uses(a.name) - uses(b.name))[0]?.name ?? '';
  });
  const [canEdit, setCanEdit] = useState(bot?.canEdit ?? false);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  const problem = nameProblem(trimmed, bots, bot?.id);
  const accountGone = profile !== '' && !accounts.some((p) => p.name === profile);
  const canSave = trimmed !== '' && !problem && profile !== '' && !accountGone && !busy;

  const cancel = () => {
    // With no bots there is nothing to pick in the chat dialog yet.
    if (returnTo && bots.length > 0) openDialog(returnTo);
    else closeDialog();
  };

  const submit = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await botSave({
        id: bot?.id,
        name: trimmed,
        role: role.trim(),
        profile,
        canEdit,
      });
      await useChatsStore.getState().refresh();
      if (!returnTo) {
        closeDialog();
        return;
      }
      const draft = returnTo.draft ?? { kind: 'direct', name: '', cwd: '', botIds: [] };
      const full = draft.kind === 'direct' && draft.botIds.length >= 2;
      openDialog({
        ...returnTo,
        draft: full ? draft : { ...draft, botIds: [...draft.botIds, saved.id] },
      });
    } catch (err) {
      setError(toAppError(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={bot ? 'Edit Bot' : 'New Bot'}
      onClose={cancel}
      onSubmit={() => void submit()}
      footer={
        <>
          <button type="button" className="btn secondary" onClick={cancel}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={!canSave}>
            {bot ? 'Save' : 'Create Bot'}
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

      {!bot && (
        <div className="field">
          <span className="field-label" id="bot-presets">
            Start from
          </span>
          <div className="row chat-presets" role="group" aria-labelledby="bot-presets">
            {PRESETS.map((p) => (
              <button
                key={p.name}
                type="button"
                className="btn secondary"
                onClick={() => {
                  // Keep a name the user typed, replace one from another preset.
                  if (!trimmed || PRESETS.some((x) => x.name === trimmed)) setName(p.name);
                  setRole(p.role);
                }}
              >
                {p.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="field">
        <label htmlFor="bot-name">Name</label>
        <input
          id="bot-name"
          className={`input ${problem ? 'invalid' : ''}`}
          value={name}
          placeholder="Coder"
          spellCheck={false}
          data-autofocus
          aria-invalid={Boolean(problem)}
          aria-describedby="bot-name-hint"
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        <span
          className="hint"
          id="bot-name-hint"
          style={problem ? { color: 'var(--error)' } : undefined}
        >
          {problem ?? `Write @${trimmed || 'Coder'} in a group to ask this bot.`}
        </span>
      </div>

      <div className="field">
        <label htmlFor="bot-role">
          Role <span style={{ fontWeight: 400, color: 'var(--dim)' }}>(optional)</span>
        </label>
        <textarea
          id="bot-role"
          className="input chat-role"
          rows={3}
          maxLength={4000}
          value={role}
          placeholder="What this bot does, in your own words."
          onChange={(e) => setRole(e.target.value)}
        />
      </div>

      <div className="field">
        <label htmlFor="bot-account">Account</label>
        <select
          id="bot-account"
          className="select"
          value={profile}
          onChange={(e) => {
            setProfile(e.target.value);
            setError(null);
          }}
        >
          {accountGone && <option value={profile}>{profile} (no longer available)</option>}
          {accounts.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="hint">
          {accountGone
            ? 'Pick another account.'
            : "Every reply uses this account's Claude limit. Several bots can share one account."}
        </span>
      </div>

      <div className="field">
        <label className="check chat-check">
          <input
            type="checkbox"
            checked={canEdit}
            aria-describedby="bot-edit-hint"
            onChange={(e) => setCanEdit(e.target.checked)}
          />
          <span>Can change files</span>
        </label>
        <span className="hint" id="bot-edit-hint">
          In a chat with a project folder, this bot can create and overwrite files there without
          asking you.
        </span>
      </div>
    </Modal>
  );
}
