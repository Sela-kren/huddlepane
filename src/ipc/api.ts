/**
 * Typed wrappers over Tauri `invoke` / `listen` / `Channel`.
 * This module is the ONLY place in the frontend that talks to the backend.
 * Every function rejects with an `AppError` (`{ code, message }`).
 *
 * The wire calls go through a `Transport`. Inside Tauri it is the real IPC.
 * In a plain browser during development (`npm run dev`, no
 * `window.__TAURI_INTERNALS__`) an in-memory mock is loaded lazily instead;
 * the `import.meta.env.DEV` guard keeps it out of production bundles.
 */
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import {
  EVENTS,
  isAppError,
  type AgentKind,
  type AppError,
  type Bot,
  type ChatChangedEvent,
  type ChatDetail,
  type ChatLiveEvent,
  type ChatSummary,
  type ChatTaskChange,
  type CreateChatArgs,
  type CreateRemoteSessionArgs,
  type CreateSessionArgs,
  type DetectedAgent,
  type EnvInfo,
  type GitInfo,
  type Machine,
  type MachineCheck,
  type ModelChoice,
  type NotificationClickEvent,
  type Profile,
  type PtyExitEvent,
  type SaveBotArgs,
  type SaveMachineArgs,
  type Session,
  type SessionStatusEvent,
  type Settings,
  type ToolInfo,
} from './types';

export type { UnlistenFn };

/** The three IPC primitives, so a mock can stand in for Tauri. */
export interface Transport {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, cb: (payload: T) => void): Promise<UnlistenFn>;
  /** Create a channel object to pass as a command argument. */
  channel(onmessage: (msg: ArrayBuffer) => void): unknown;
}

const tauriTransport: Transport = {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args),
  listen: <T>(event: string, cb: (payload: T) => void) => listen<T>(event, (e) => cb(e.payload)),
  channel: (onmessage) => {
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = onmessage;
    return channel;
  },
};

/** True inside the Tauri webview. */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** True when the in-browser development mock is in use. */
export function isMockBackend(): boolean {
  return import.meta.env.DEV && !isTauri();
}

let transportPromise: Promise<Transport> | null = null;

function transport(): Promise<Transport> {
  if (!transportPromise) {
    transportPromise =
      import.meta.env.DEV && !isTauri()
        ? import('./mock/transport').then((m) => m.createMockTransport())
        : Promise.resolve(tauriTransport);
  }
  return transportPromise;
}

/** Replace the transport (tests). */
export function setTransport(t: Transport): void {
  transportPromise = Promise.resolve(t);
}

/** Invoke a command and normalize any rejection into an `AppError`. */
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    const t = await transport();
    return await t.invoke<T>(cmd, args);
  } catch (err) {
    throw toAppError(err);
  }
}

/** Invoke a command whose Rust return type is `()` (serialized as `null`). */
async function callVoid(cmd: string, args?: Record<string, unknown>): Promise<void> {
  await call<null>(cmd, args);
}

const KNOWN_CODES = new Set<string>([
  'tmux_not_installed',
  'agent_not_on_path',
  'session_name_clash',
  'not_a_git_repo',
  'profile_exists',
  'profile_not_found',
  'profile_in_use',
  'session_not_found',
  'invalid_name',
  'host_unavailable',
  'chat_not_found',
  'bot_not_found',
  'chat_busy',
  'bot_in_use',
  'machine_not_found',
  'machine_unreachable',
  'machine_in_use',
  'io',
  'internal',
]);

/** Normalize anything thrown into an `AppError`; unknown codes become `internal`. */
export function toAppError(err: unknown): AppError {
  if (isAppError(err)) {
    return KNOWN_CODES.has(err.code) ? err : { code: 'internal', message: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'internal', message };
}

// ---- profiles --------------------------------------------------------------

export const profilesList = () => call<Profile[]>('profiles_list');

export const profileAdd = (name: string, agent: AgentKind, color: string) =>
  call<Profile>('profile_add', { name, agent, color });

export const agentsDetect = () => call<DetectedAgent[]>('agents_detect');

/** Add an account that uses a login already on this computer. */
export const profileLink = (name: string, agent: AgentKind, color: string) =>
  call<Profile>('profile_link', { name, agent, color });

export const profileRename = (name: string, newName: string) =>
  call<Profile>('profile_rename', { name, newName });

export const profileDelete = (name: string) => callVoid('profile_delete', { name });

// ---- sessions --------------------------------------------------------------

/** Also discovers and re-adopts sessions already running in the backend. */
export const sessionsList = () => call<Session[]>('sessions_list');

export const sessionCreate = (args: CreateSessionArgs) =>
  call<Session>('session_create', {
    name: args.name ?? null,
    profile: args.profile ?? null,
    cwd: args.cwd,
    command: args.command ?? null,
    worktree: args.worktree,
  });

export const sessionStop = (id: string) => callVoid('session_stop', { id });

export const sessionRestart = (id: string) => call<Session>('session_restart', { id });

export const sessionRename = (id: string, name: string) =>
  call<Session>('session_rename', { id, name });

export const sessionRemove = (id: string) => callVoid('session_remove', { id });

// ---- remote machines -------------------------------------------------------

export const machinesList = () => call<Machine[]>('machines_list');

/** Add a machine, or change the one with `id`. */
export const machineSave = (args: SaveMachineArgs) =>
  call<Omit<Machine, 'link' | 'message'>>('machine_save', {
    id: args.id ?? null,
    name: args.name,
    destination: args.destination,
    port: args.port ?? null,
  });

export const machineDelete = (id: string) => callVoid('machine_delete', { id });

/** Try to connect. An unreachable machine is a result, not a rejection. */
export const machineTest = (destination: string, port?: number) =>
  call<MachineCheck>('machine_test', { destination, port: port ?? null });

/** Try to reach a machine again now. */
export const machineReconnect = (id: string) => callVoid('machine_reconnect', { id });

export const remoteSessionCreate = (args: CreateRemoteSessionArgs) =>
  call<Session>('remote_session_create', {
    machine: args.machine,
    name: args.name ?? null,
    cwd: args.cwd,
    command: args.command ?? null,
  });

// ---- pty -------------------------------------------------------------------

export interface PtyAttachment {
  attachId: string;
  write: (data: string) => Promise<void>;
  resize: (cols: number, rows: number) => Promise<void>;
  detach: () => Promise<void>;
}

/**
 * Attach to a session's terminal. `onData` receives raw output bytes
 * (the backend sends `InvokeResponseBody::Raw`, delivered as `ArrayBuffer`).
 * For the native backend the first chunks are the scrollback replay.
 */
export async function ptyAttach(
  sessionId: string,
  cols: number,
  rows: number,
  onData: (bytes: Uint8Array) => void,
): Promise<PtyAttachment> {
  const t = await transport();
  const channel = t.channel((buf) => onData(new Uint8Array(buf)));
  const attachId = await call<string>('pty_attach', { sessionId, cols, rows, onData: channel });
  return {
    attachId,
    write: (data) => ptyWrite(attachId, data),
    resize: (c, r) => ptyResize(attachId, c, r),
    detach: () => ptyDetach(attachId),
  };
}

export const ptyWrite = (attachId: string, data: string) =>
  callVoid('pty_write', { attachId, data });

export const ptyResize = (attachId: string, cols: number, rows: number) =>
  callVoid('pty_resize', { attachId, cols, rows });

export const ptyDetach = (attachId: string) => callVoid('pty_detach', { attachId });

// ---- chats -----------------------------------------------------------------

export const botsList = () => call<Bot[]>('bots_list');

export const botSave = (args: SaveBotArgs) =>
  call<Bot>('bot_save', {
    id: args.id ?? null,
    name: args.name,
    role: args.role,
    profile: args.profile,
    canEdit: args.canEdit,
    canRun: args.canRun,
    canSearch: args.canSearch,
    autoRun: args.autoRun ?? false,
    tools: args.tools,
    model: args.model || null,
    effort: args.effort || null,
  });

/** A terminal to talk to a bot directly, from a copy of its conversation. */
export const chatTerminal = (id: string, botId: string) =>
  call<Session>('chat_terminal', { id, botId });

/** The models a bot with this account can pick. Empty when they are unknown. */
export const botModels = (profile: string) => call<ModelChoice[]>('bot_models', { profile });

/** Delete the chat's pictures and bot files after `days`; null keeps them. */
export const chatSetCleanup = (id: string, days: number | null) =>
  call<ChatDetail>('chat_set_cleanup', { id, days });

export const botDelete = (id: string) => callVoid('bot_delete', { id });

export const chatsList = () => call<ChatSummary[]>('chats_list');

export const chatGet = (id: string) => call<ChatDetail>('chat_get', { id });

export const chatCreate = (args: CreateChatArgs) =>
  call<ChatDetail>('chat_create', {
    kind: args.kind,
    name: args.name ?? null,
    cwd: args.cwd ?? null,
    botIds: args.botIds,
  });

/** `cwd` null takes the project folder off. */
export const chatUpdate = (id: string, name: string, cwd: string | null, botIds: string[]) =>
  call<ChatDetail>('chat_update', { id, name, cwd, botIds });

export const chatDelete = (id: string) => callVoid('chat_delete', { id });

/**
 * Post a message; the bots answer in the background. `images`: names from
 * `chatImageAdd`. The text may be empty when there are some.
 */
export const chatSend = (id: string, text: string, images: string[] = []) =>
  call<ChatDetail>('chat_send', { id, text, images });

/** Keep a picture (base64) for the next message. Resolves with its name. */
export const chatImageAdd = (id: string, data: string) =>
  call<string>('chat_image_add', { id, data });

/** `always`: do not ask this bot again for the same thing in this chat. */
export const chatAnswer = (id: string, askId: string, allow: boolean, always: boolean) =>
  callVoid('chat_answer', { id, askId, allow, always });

export const chatTask = (id: string, change: ChatTaskChange) =>
  call<ChatDetail>('chat_task', { id, change });

/**
 * Stop the bots that are writing and pause the chat. With `botId`, stop that
 * bot only and take it out of the queue; the others go on.
 */
export const chatStop = (id: string, botId?: string) =>
  callVoid('chat_stop', { id, botId: botId ?? null });

/** Empty the chat. With `botId`, only that bot forgets and the messages stay. */
export const chatClear = (id: string, botId?: string) =>
  call<ChatDetail>('chat_clear', { id, botId: botId ?? null });

/** Let the bots (or one) go on from a short summary, which saves the account's limit. */
export const chatCompact = (id: string, botId?: string) =>
  call<ChatDetail>('chat_compact', { id, botId: botId ?? null });

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** A picture of a chat. */
export const chatImage = async (id: string, name: string): Promise<Blob> => {
  const bytes = await call<ArrayBuffer>('chat_image', { id, name });
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return new Blob([new Uint8Array(bytes)], { type: IMAGE_TYPES[ext] ?? '' });
};

/** Let a paused chat go on. With `botId` that bot, which failed, answers again. */
export const chatContinue = (id: string, botId?: string) =>
  callVoid('chat_continue', { id, botId: botId ?? null });

// ---- MCP servers and skills -------------------------------------------------

/** The MCP servers and skills of the user's own Claude login. */
export const toolsList = () => call<ToolInfo[]>('tools_list');

// ---- layout & settings -----------------------------------------------------

/** Opaque layout blob previously saved, or `null`. */
export const layoutLoad = () => call<unknown>('layout_load');

export const layoutSave = (layout: unknown) => callVoid('layout_save', { layout });

export const settingsGet = () => call<Settings>('settings_get');

export const settingsSet = (settings: Settings) => callVoid('settings_set', { settings });

// ---- system ----------------------------------------------------------------

export const envCheck = () => call<EnvInfo>('env_check');

export const gitInfo = (path: string) => call<GitInfo>('git_info', { path });

export const openFolder = (path: string) => callVoid('open_folder', { path });

/** Open an http(s) link in the default browser. */
export const openUrl = (url: string) => callVoid('open_url', { url });

/** Native folder picker; `null` when cancelled. */
export const pickFolder = () => call<string | null>('pick_folder');

/** Show a desktop notification; a click reports `target` (a tab id). */
export const notifyShow = (title: string, body: string, target?: string) =>
  callVoid('notify_show', { title, body, target: target ?? null });

/**
 * Whether the app window is in front. `document.hasFocus()` does not know: it
 * stays true in a minimized WebView2 window.
 */
export const windowFocused = () => call<boolean>('window_focused');

// ---- events ----------------------------------------------------------------

async function on<T>(event: string, cb: (payload: T) => void): Promise<UnlistenFn> {
  const t = await transport();
  return t.listen<T>(event, cb);
}

export const onSessionStatus = (cb: (e: SessionStatusEvent) => void): Promise<UnlistenFn> =>
  on<SessionStatusEvent>(EVENTS.sessionStatus, cb);

export const onSessionsChanged = (cb: () => void): Promise<UnlistenFn> =>
  on<null>(EVENTS.sessionsChanged, () => cb());

export const onChatChanged = (cb: (e: ChatChangedEvent) => void): Promise<UnlistenFn> =>
  on<ChatChangedEvent>(EVENTS.chatChanged, cb);

export const onChatLive = (cb: (e: ChatLiveEvent) => void): Promise<UnlistenFn> =>
  on<ChatLiveEvent>(EVENTS.chatLive, cb);

export const onNotificationClick = (cb: (e: NotificationClickEvent) => void): Promise<UnlistenFn> =>
  on<NotificationClickEvent>(EVENTS.notificationClick, cb);

export const onMachinesChanged = (cb: () => void): Promise<UnlistenFn> =>
  on<null>(EVENTS.machinesChanged, () => cb());

export const onPtyExit = (cb: (e: PtyExitEvent) => void): Promise<UnlistenFn> =>
  on<PtyExitEvent>(EVENTS.ptyExit, cb);
