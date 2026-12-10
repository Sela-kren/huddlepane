/**
 * IPC contract types. Mirror of the Rust types in `src-tauri/src/core/`.
 * Keep the two in sync; ARCHITECTURE.md is the normative description.
 * All payloads are camelCase on the wire.
 */

/** Which coding agent a profile launches. */
export type AgentKind =
  | { type: 'claude' }
  | { type: 'codex' }
  | { type: 'gemini' }
  | { type: 'aider' }
  | { type: 'custom'; command: string };

export type AgentType = AgentKind['type'];

/** One agent account. `name` matches `[a-zA-Z0-9_-]{1,32}`. */
export interface Profile {
  name: string;
  agent: AgentKind;
  /** CSS color, e.g. `#d97757`. */
  color: string;
  /** Absolute path of `~/.agentdeck/profiles/<name>/`. */
  configDir: string;
}

export const PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export type SessionStatus = 'working' | 'idle' | 'waiting' | 'stopped';

export type BackendKind = 'tmux' | 'native';

export interface WorktreeInfo {
  path: string;
  branch: string;
  repoRoot: string;
}

export interface Session {
  /** UUID; also the `AGENTDECK_SESSION` env value inside the session. */
  id: string;
  name: string;
  /** Profile name, `null` for a plain shell. */
  profile: string | null;
  cwd: string;
  worktree: WorktreeInfo | null;
  /** Command override, `null` = profile agent or default shell. */
  command: string | null;
  backend: BackendKind;
  /** Name inside the backend (`agentdeck-...` for tmux). */
  backendName: string;
  status: SessionStatus;
  gitBranch: string | null;
  /** RFC 3339 timestamp. */
  createdAt: string;
}

export interface EnvInfo {
  backend: BackendKind;
  tmuxVersion: string | null;
  /** Agent binary name (claude, codex, gemini, aider) -> found on PATH. */
  agents: Record<string, boolean>;
  /** Node-style OS name from Rust: 'windows' | 'macos' | 'linux' | ... */
  platform: string;
  defaultShell: string;
  /** The user's home folder; a new shell opens here when no session is active. */
  homeDir: string;
}

export interface GitInfo {
  isRepo: boolean;
  branch: string | null;
  root: string | null;
}

export type Theme = 'dark' | 'light';
export type BackendPreference = 'auto' | 'tmux' | 'native';

export interface Settings {
  theme: Theme;
  backend: BackendPreference;
  fontSize: number;
  fontFamily: string;
  /** xterm.js scrollback lines. */
  scrollback: number;
}

/** Error codes returned by every command. Treat unknown codes as `internal`. */
export type ErrorCode =
  | 'tmux_not_installed'
  | 'agent_not_on_path'
  | 'session_name_clash'
  | 'not_a_git_repo'
  | 'profile_exists'
  | 'profile_not_found'
  | 'profile_in_use'
  | 'session_not_found'
  | 'invalid_name'
  | 'host_unavailable'
  | 'io'
  | 'internal';

/** Rejection value of every command promise. `message` is user-facing. */
export interface AppError {
  code: ErrorCode;
  message: string;
}

export function isAppError(value: unknown): value is AppError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

/** Arguments of `session_create`. */
export interface CreateSessionArgs {
  name?: string;
  /** Profile name; omit for a plain shell. */
  profile?: string;
  cwd: string;
  /** Command override; omit to run the profile agent or default shell. */
  command?: string;
  /** Create a fresh git worktree for the session. */
  worktree: boolean;
}

/** Event names emitted by the backend. */
export const EVENTS = {
  sessionStatus: 'session-status',
  sessionsChanged: 'sessions-changed',
  ptyExit: 'pty-exit',
} as const;

export interface SessionStatusEvent {
  id: string;
  status: SessionStatus;
}

export interface PtyExitEvent {
  attachId: string;
}
