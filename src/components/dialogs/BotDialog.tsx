import { useEffect, useState } from 'react';

import { copyName, effortName, effortOption, modelName } from '../../chat/brain';
import { botModels, botSave, toAppError } from '../../ipc/api';
import type { AppError, Bot, ModelChoice } from '../../ipc/types';
import { canEditFiles, isBotAccount, useChatsStore } from '../../stores/chats';
import { useProfilesStore } from '../../stores/profiles';
import { useUiStore, type ChatDialogState } from '../../stores/ui';
import { Codicon } from '../primitives';
import { BotTools } from './BotTools';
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

function Permission({
  id,
  label,
  hint,
  checked,
  disabled = false,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="field">
      <label className={`check chat-check ${disabled ? 'disabled' : ''}`}>
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-describedby={`${id}-hint`}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{label}</span>
      </label>
      <span className="hint" id={`${id}-hint`}>
        {hint}
      </span>
    </div>
  );
}

/** The levels every model in `choices` takes, for when none is picked. */
function sharedEfforts(choices: readonly ModelChoice[]): string[] {
  const [first, ...rest] = choices;
  return (first?.efforts ?? []).filter((e) => rest.every((c) => c.efforts.includes(e)));
}

/** The model and effort pickers. */
function BrainFields({
  choices,
  model,
  effort,
  onModel,
  onEffort,
}: {
  choices: ModelChoice[] | null;
  model: string;
  effort: string;
  onModel: (model: string) => void;
  onEffort: (effort: string) => void;
}) {
  const picked = choices?.find((c) => c.id === model);
  const efforts = picked ? picked.efforts : sharedEfforts(choices ?? []);
  const modelHint =
    choices === null
      ? 'Looking up the models...'
      : (picked?.description ??
        (model
          ? 'This model is not in the list of this account.'
          : "The model this account uses when you don't pick one."));
  const fallback = picked?.defaultEffort;
  return (
    <div className="bot-brain">
      <div className="field">
        <label htmlFor="bot-model">Model</label>
        <select
          id="bot-model"
          className="select"
          value={model}
          aria-describedby="bot-model-hint"
          onChange={(e) => {
            const next = choices?.find((c) => c.id === e.target.value);
            onModel(e.target.value);
            // A level the new model does not take goes back to its default.
            if (effort && next && !next.efforts.includes(effort)) onEffort('');
          }}
        >
          <option value="">Account default</option>
          {model && !picked && <option value={model}>{modelName(model)}</option>}
          {choices?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <span className="hint" id="bot-model-hint">
          {modelHint}
        </span>
      </div>
      <div className="field">
        <label htmlFor="bot-effort">Effort</label>
        <select
          id="bot-effort"
          className="select"
          value={effort}
          aria-describedby="bot-effort-hint"
          onChange={(e) => onEffort(e.target.value)}
        >
          <option value="">
            {fallback ? `Model default (${effortName(fallback)})` : 'Model default'}
          </option>
          {effort && !efforts.includes(effort) && (
            <option value={effort}>{effortOption(effort)}</option>
          )}
          {efforts.map((e) => (
            <option key={e} value={e}>
              {effortOption(e)}
            </option>
          ))}
        </select>
        <span className="hint" id="bot-effort-hint">
          More effort thinks longer and uses more of the limit.
        </span>
      </div>
    </div>
  );
}

/** Create or edit a bot, or make a new one from `copyOf`. */
export function BotDialog({
  bot,
  copyOf,
  returnTo,
}: {
  bot?: Bot;
  copyOf?: Bot;
  returnTo?: ChatDialogState;
}) {
  const closeDialog = useUiStore((s) => s.closeDialog);
  const openDialog = useUiStore((s) => s.openDialog);
  const bots = useChatsStore((s) => s.bots);
  const profiles = useProfilesStore((s) => s.profiles);
  const accounts = profiles.filter((p) => isBotAccount(p.agent.type));
  const from = bot ?? copyOf;
  const [name, setName] = useState(() =>
    copyOf
      ? copyName(
          copyOf.name,
          bots.map((b) => b.name),
        )
      : (bot?.name ?? ''),
  );
  const [role, setRole] = useState(from?.role ?? '');
  // A new bot starts with the account that has the fewest bots.
  const [profile, setProfile] = useState(() => {
    if (from) return from.profile;
    const uses = (account: string) => bots.filter((b) => b.profile === account).length;
    return [...accounts].sort((a, b) => uses(a.name) - uses(b.name))[0]?.name ?? '';
  });
  const [canEdit, setCanEdit] = useState(from?.canEdit ?? false);
  const [canRun, setCanRun] = useState(from?.canRun ?? false);
  const [canSearch, setCanSearch] = useState(from?.canSearch ?? false);
  const [autoRun, setAutoRun] = useState(from?.autoRun ?? false);
  const [tools, setTools] = useState<string[]>(from?.tools ?? []);
  const [model, setModel] = useState(from?.model ?? '');
  const [effort, setEffort] = useState(from?.effort ?? '');
  const [loaded, setLoaded] = useState<{ profile: string; list: ModelChoice[] } | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  const problem = nameProblem(trimmed, bots, bot?.id);
  const agent = accounts.find((p) => p.name === profile)?.agent.type;
  const mayEdit = canEditFiles(agent);
  const mayAuto = agent === 'claude' && ((canRun && mayEdit) || canSearch);
  const accountGone = profile !== '' && !accounts.some((p) => p.name === profile);
  const canSave = trimmed !== '' && !problem && profile !== '' && !accountGone && !busy;

  // The models of the account picked, once they are known.
  const lookup = profile && !accountGone ? profile : '';
  const choices = !lookup ? [] : loaded?.profile === lookup ? loaded.list : null;
  useEffect(() => {
    if (!lookup) return;
    let live = true;
    const done = (list: ModelChoice[]) => {
      if (live) setLoaded({ profile: lookup, list });
    };
    botModels(lookup).then(done, () => done([]));
    return () => {
      live = false;
    };
  }, [lookup]);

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
        canEdit: canEdit && mayEdit,
        canRun: canRun && mayEdit,
        canSearch,
        autoRun: autoRun && mayAuto,
        tools,
        model,
        effort,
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
      title={bot ? 'Edit Bot' : copyOf ? 'Copy Bot' : 'New Bot'}
      onClose={cancel}
      onSubmit={() => void submit()}
      footer={
        <>
          {bot && (
            <button
              type="button"
              className="btn secondary bot-copy"
              title="A new bot with the same settings, to try another model or effort"
              onClick={() => openDialog({ kind: 'bot', copyOf: bot, returnTo })}
            >
              Make a Copy
            </button>
          )}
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

      {!from && (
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
            const next = accounts.find((p) => p.name === e.target.value)?.agent.type;
            // Claude and Codex have other models.
            if (next !== agent) {
              setModel('');
              setEffort('');
            }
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
            : "Every reply uses this account's limit. Several bots can share one account."}
        </span>
      </div>

      <BrainFields
        choices={choices}
        model={model}
        effort={effort}
        onModel={setModel}
        onEffort={setEffort}
      />

      <Permission
        id="bot-edit"
        label="Can change files"
        hint={
          agent === 'codex'
            ? 'Codex bots cannot change files themselves. In a chat with a project folder they can also see other files on this computer.'
            : 'In a chat with a project folder, this bot can create and overwrite files there without asking you.'
        }
        checked={canEdit && mayEdit}
        disabled={!mayEdit}
        onChange={setCanEdit}
      />
      <Permission
        id="bot-run"
        label="Can run commands (asks you first)"
        hint={
          agent === 'codex'
            ? 'Codex bots cannot ask you first, so this is off for them.'
            : 'Only in chats with a project folder. You see every command first and choose Allow or Deny.'
        }
        checked={canRun && mayEdit}
        disabled={!mayEdit}
        onChange={setCanRun}
      />
      <Permission
        id="bot-search"
        label="Can search the web"
        hint={
          agent === 'codex'
            ? 'Codex bots look at saved copies of web pages, and do not ask you.'
            : 'Searching is free to do. Opening a page asks you first.'
        }
        checked={canSearch}
        onChange={setCanSearch}
      />
      <Permission
        id="bot-auto"
        label="Auto command"
        hint={
          agent === 'codex'
            ? 'Codex bots cannot run commands in a chat, so this is off for them.'
            : 'Runs its commands and opens web pages without asking you, so it can keep working while you are away. It could delete or change files or install things on its own: turn this on only for bots and projects you trust, and keep your work in git so you can undo.'
        }
        checked={autoRun && mayAuto}
        disabled={!mayAuto}
        onChange={setAutoRun}
      />

      <BotTools had={bot?.tools ?? []} picked={tools} onChange={setTools} />
    </Modal>
  );
}
