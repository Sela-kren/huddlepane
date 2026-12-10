import { useEffect, useState } from 'react';

import { createSession } from '../../app/commands';
import { gitInfo, pickFolder, toAppError } from '../../ipc/api';
import type { AppError, GitInfo } from '../../ipc/types';
import { generateName, slugify } from '../../app/naming';
import { agentLabel, useProfilesStore } from '../../stores/profiles';
import { useSessionsStore } from '../../stores/sessions';
import { useUiStore, type NewSessionPreset } from '../../stores/ui';
import { Codicon } from '../primitives';
import { Modal } from './Modal';

const SHELL = '\0shell';

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function parentDir(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  return idx > 0 ? trimmed.slice(0, idx) : trimmed;
}

function sep(path: string): string {
  return path.includes('\\') ? '\\' : '/';
}

/** Help text for error codes that have an obvious fix. */
function errorHelp(e: AppError, agent: string | null): string | null {
  switch (e.code) {
    case 'agent_not_on_path':
      return `Install ${agent ?? 'the agent'} and make sure it is on your PATH, then try again. You can also enter a full path in "Command override".`;
    case 'not_a_git_repo':
      return 'Worktrees need a git repository. Pick a folder inside a repository, or turn off "Create a git worktree".';
    case 'session_name_clash':
      return 'Choose a different session name, or leave it empty to get a generated one.';
    case 'tmux_not_installed':
      return 'Install tmux, or switch the backend to "native" or "auto" in Settings.';
    case 'host_unavailable':
      return 'The background session host could not start. Check the logs in ~/.agentdeck/logs.';
    default:
      return null;
  }
}

export function NewSessionDialog({ preset }: { preset?: NewSessionPreset }) {
  const close = useUiStore((s) => s.closeDialog);
  const env = useUiStore((s) => s.env);
  const profiles = useProfilesStore((s) => s.profiles);
  const [profile, setProfile] = useState<string>(
    preset?.profile && profiles.some((p) => p.name === preset.profile) ? preset.profile : SHELL,
  );
  const [cwd, setCwd] = useState(preset?.cwd ?? '');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [worktree, setWorktree] = useState(false);
  const [git, setGit] = useState<GitInfo | null>(null);
  const [gitFor, setGitFor] = useState('');
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);

  const selected = profiles.find((p) => p.name === profile);
  const agentBinary = selected
    ? selected.agent.type === 'custom'
      ? selected.agent.command
      : selected.agent.type
    : null;
  const missingAgent =
    selected &&
    selected.agent.type !== 'custom' &&
    env &&
    env.agents[selected.agent.type] === false;

  // Look up git info for the folder, debounced.
  useEffect(() => {
    const path = cwd.trim();
    if (!path) return;
    let cancelled = false;
    const t = setTimeout(() => {
      gitInfo(path)
        .then((info) => {
          if (cancelled) return;
          setGit(info);
          setGitFor(path);
          if (!info.isRepo) setWorktree(false);
        })
        .catch(() => {
          if (cancelled) return;
          setGit({ isRepo: false, branch: null, root: null });
          setGitFor(path);
          setWorktree(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [cwd]);

  const gitKnown = git !== null && gitFor === cwd.trim() && cwd.trim() !== '';
  const isRepo = gitKnown && git.isRepo;
  const sessions = useSessionsStore((s) => s.sessions);
  // What the backend will name the session when the name is left empty.
  const generatedName = generateName(
    selected?.name ?? 'shell',
    sessions.map((s) => s.name),
  );
  const slug = slugify(name.trim() || generatedName);
  const worktreePath =
    isRepo && git.root
      ? `${parentDir(git.root)}${sep(git.root)}${basename(git.root)}-${slug}`
      : null;

  const submit = async () => {
    if (!cwd.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await createSession({
        cwd: cwd.trim(),
        profile: selected?.name,
        name: name.trim() || undefined,
        command: command.trim() || undefined,
        worktree: worktree && isRepo,
      });
      close();
    } catch (err) {
      setError(toAppError(err));
      setBusy(false);
    }
  };

  const browse = async () => {
    try {
      const folder = await pickFolder();
      if (folder) setCwd(folder);
    } catch (err) {
      setError(toAppError(err));
    }
  };

  const help = error ? errorHelp(error, agentBinary) : null;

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
          <button type="submit" className="btn" disabled={!cwd.trim() || busy}>
            {busy ? 'Starting...' : 'Create Session'}
          </button>
        </>
      }
    >
      {error && (
        <div className="inline-error" role="alert">
          <Codicon name="error" />
          <div>
            <div>{error.message}</div>
            {help && <div className="help">{help}</div>}
          </div>
        </div>
      )}

      <div className="field">
        <label htmlFor="ns-profile">Account</label>
        <select
          id="ns-profile"
          className="select"
          value={profile}
          onChange={(e) => {
            setProfile(e.target.value);
            setError(null);
          }}
          data-autofocus={preset?.cwd ? true : undefined}
        >
          {profiles.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name} ({agentLabel(p.agent)})
            </option>
          ))}
          <option value={SHELL}>Plain shell{env ? ` (${env.defaultShell})` : ''}</option>
        </select>
        {missingAgent && (
          <span className="hint" style={{ color: 'var(--warning)' }}>
            <Codicon name="warning" style={{ fontSize: 13, verticalAlign: -2, marginRight: 4 }} />
            <code>{agentBinary}</code> was not found on your PATH. Set a command override or install
            it.
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="ns-cwd">Project folder</label>
        <div className="row">
          <input
            id="ns-cwd"
            className="input"
            style={{ flex: 1 }}
            value={cwd}
            placeholder="C:\path\to\project"
            spellCheck={false}
            onChange={(e) => {
              setCwd(e.target.value);
              setError(null);
            }}
            data-autofocus={preset?.cwd ? undefined : true}
          />
          <button type="button" className="btn secondary" onClick={() => void browse()}>
            Browse...
          </button>
        </div>
        <span className="hint">
          {!cwd.trim()
            ? 'The folder the session starts in.'
            : !gitKnown
              ? 'Checking folder...'
              : git.isRepo
                ? `Git repository${git.branch ? ` on branch ${git.branch}` : ''}.`
                : 'Not a git repository.'}
        </span>
      </div>

      <div className="field">
        <label htmlFor="ns-name">
          Name <span style={{ fontWeight: 400, color: 'var(--dim)' }}>(optional)</span>
        </label>
        <input
          id="ns-name"
          className="input"
          value={name}
          placeholder={generatedName}
          spellCheck={false}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="ns-cmd">
          Command override <span style={{ fontWeight: 400, color: 'var(--dim)' }}>(optional)</span>
        </label>
        <input
          id="ns-cmd"
          className="input"
          value={command}
          placeholder={agentBinary ?? env?.defaultShell ?? 'default shell'}
          spellCheck={false}
          onChange={(e) => setCommand(e.target.value)}
        />
        <span className="hint">
          Runs this program instead of the account's agent or the default shell.
        </span>
      </div>

      <div className="field" style={{ marginBottom: 4 }}>
        <label className={`check ${isRepo ? '' : 'disabled'}`}>
          <input
            type="checkbox"
            checked={worktree && isRepo}
            disabled={!isRepo}
            onChange={(e) => setWorktree(e.target.checked)}
          />
          <span>
            Create a git worktree for this session
            <span className="hint" style={{ display: 'block' }}>
              {isRepo && worktreePath ? (
                <>
                  Creates <code>{worktreePath}</code> on branch <code>agentdeck/{slug}</code>, so
                  parallel sessions do not edit the same checkout.
                </>
              ) : (
                'Available when the project folder is inside a git repository.'
              )}
            </span>
          </span>
        </label>
      </div>
    </Modal>
  );
}
