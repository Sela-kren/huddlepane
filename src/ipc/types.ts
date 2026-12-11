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
  /** Absolute path of `~/.agentdeck/profiles/<name>/`, or the agent's own folder if `linked`. */
  configDir: string;
  /** Uses the login the agent already had on this computer. */
  linked: boolean;
}

/** An agent login found on this computer that is not linked yet. */
export interface DetectedAgent {
  agent: AgentKind;
  configDir: string;
  /** The agent's program is on PATH. */
  installed: boolean;
}

export const PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

/** `disconnected`: a remote session whose machine cannot be reached right now. */
export type SessionStatus = 'working' | 'idle' | 'waiting' | 'stopped' | 'disconnected';

/** `remote`: tmux on another machine, over SSH. */
export type BackendKind = 'tmux' | 'native' | 'remote';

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
  /** Id of the machine a remote session runs on, `null` = this computer. */
  machine: string | null;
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

export type Theme = 'dark' | 'light' | 'midnight' | 'ember' | 'paper' | 'high-contrast';
export type BackendPreference = 'auto' | 'tmux' | 'native';

export interface Settings {
  theme: Theme;
  backend: BackendPreference;
  fontSize: number;
  fontFamily: string;
  /** xterm.js scrollback lines. */
  scrollback: number;
  /** Desktop notification when a session starts waiting for the user. */
  notifyInput: boolean;
  /** Desktop notification when a session finishes work. */
  notifyFinished: boolean;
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
  | 'chat_not_found'
  | 'bot_not_found'
  | 'chat_busy'
  | 'bot_in_use'
  | 'machine_not_found'
  | 'machine_unreachable'
  | 'machine_in_use'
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

// ---- remote machines -------------------------------------------------------

/**
 * Connection to a machine. `unknown`: not tried yet. `retrying`: not
 * reachable, will be tried again by itself. `offline`: waits for the user.
 */
export type LinkState = 'unknown' | 'checking' | 'connected' | 'retrying' | 'offline';

/** A computer that sessions can run on, reached over SSH. */
export interface Machine {
  id: string;
  /** Unique display name. */
  name: string;
  /** `[user@]host` or a name from the user's SSH config. */
  destination: string;
  port: number | null;
  link: LinkState;
  /** Why it cannot be reached. */
  message: string | null;
}

/** Result of `machine_test`. */
export interface MachineCheck {
  reachable: boolean;
  /** Why it is not reachable. */
  message: string | null;
  /** ssh wants to ask something first (a password, a new host key). */
  signIn: boolean;
  /** tmux version, `null` = not found. */
  tmux: string | null;
  /** Agent binary name -> found there. */
  agents: Record<string, boolean>;
}

/** Arguments of `machine_save`. */
export interface SaveMachineArgs {
  /** Omit to add a machine. */
  id?: string;
  name: string;
  destination: string;
  port?: number;
}

/** Arguments of `remote_session_create`. */
export interface CreateRemoteSessionArgs {
  /** Machine id. */
  machine: string;
  name?: string;
  /** Folder on the machine; empty = home. */
  cwd: string;
  /** What to run there; omit for a plain shell. */
  command?: string;
}

// ---- chats -----------------------------------------------------------------

/** A chat bot: a name and a role that runs with one Claude account. */
export interface Bot {
  id: string;
  /** Unique, no spaces, so it can be @mentioned. */
  name: string;
  /** What the bot does. May be empty. */
  role: string;
  /** Account (profile) name. */
  profile: string;
  /** May change files, in chats that have a project folder. */
  canEdit: boolean;
}

/** `direct`: one or two bots, two take turns. `group`: bots answer when mentioned. */
export type ChatKind = 'direct' | 'group';

/** `paused`: bots are due to speak but wait for the user. */
export type ChatState = 'idle' | 'working' | 'paused';

export type ChatMessageKind = 'user' | 'bot' | 'notice' | 'error';

export interface ChatMessage {
  id: string;
  kind: ChatMessageKind;
  /** The bot that wrote it, or that failed. */
  botId: string | null;
  /** Author name when it was written. */
  name: string;
  text: string;
  /** RFC 3339 timestamp. */
  at: string;
  /** What the bot did before it answered. */
  steps?: BotStep[];
}

/** One tool a bot used, e.g. `Read` of `src/app.ts`. */
export interface BotStep {
  tool: string;
  /** The file (relative to the chat's folder) or the search. May be empty. */
  target: string;
  /** It was refused or did not work. */
  failed: boolean;
}

export interface ChatSummary {
  id: string;
  kind: ChatKind;
  name: string;
  /** Folder the bots may read, and change if allowed to. `null` = just talk. */
  cwd: string | null;
  /** In order; the first is the main bot of a group. */
  botIds: string[];
  state: ChatState;
  /** The bot writing right now. */
  workingBotId: string | null;
  /** Bots due to speak next, in order. */
  queuedBotIds: string[];
  lastMessage: ChatMessage | null;
  /** Messages that are not from the user. Only grows. */
  replyCount: number;
  createdAt: string;
}

export interface ChatDetail extends ChatSummary {
  messages: ChatMessage[];
}

/** Arguments of `bot_save`. */
export interface SaveBotArgs {
  /** Omit to create a bot. */
  id?: string;
  name: string;
  role: string;
  profile: string;
  canEdit: boolean;
}

/** Arguments of `chat_create`. */
export interface CreateChatArgs {
  kind: ChatKind;
  name?: string;
  cwd?: string;
  botIds: string[];
}

/** Event names emitted by the backend. */
export const EVENTS = {
  sessionStatus: 'session-status',
  sessionsChanged: 'sessions-changed',
  ptyExit: 'pty-exit',
  chatChanged: 'chat-changed',
  chatLive: 'chat-live',
  notificationClick: 'notification-click',
  machinesChanged: 'machines-changed',
} as const;

export interface SessionStatusEvent {
  id: string;
  status: SessionStatus;
}

/** A chat changed, or (`id: null`) the bots did. */
export interface ChatChangedEvent {
  id: string | null;
}

/** All that a bot has written and done so far in the turn it is working on. */
export interface ChatLiveEvent {
  id: string;
  botId: string;
  text: string;
  steps: BotStep[];
}

/** A desktop notification was clicked. `target` is the tab id given to `notify_show`. */
export interface NotificationClickEvent {
  target: string;
}

export interface PtyExitEvent {
  attachId: string;
}
