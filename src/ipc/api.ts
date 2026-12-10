/**
 * Typed wrappers over Tauri `invoke` / `listen` / `Channel`.
 * This module is the ONLY place in the frontend that talks to the backend.
 * Every function rejects with an `AppError` (`{ code, message }`).
 */
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import {
  EVENTS,
  isAppError,
  type AgentKind,
  type AppError,
  type CreateSessionArgs,
  type EnvInfo,
  type GitInfo,
  type Profile,
  type PtyExitEvent,
  type Session,
  type SessionStatusEvent,
  type Settings,
} from './types';

/** Invoke a command and normalize any rejection into an `AppError`. */
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw toAppError(err);
  }
}

/** Invoke a command whose Rust return type is `()` (serialized as `null`). */
async function callVoid(cmd: string, args?: Record<string, unknown>): Promise<void> {
  await call<null>(cmd, args);
}

export function toAppError(err: unknown): AppError {
  if (isAppError(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'internal', message };
}

// ---- profiles --------------------------------------------------------------

export const profilesList = () => call<Profile[]>('profiles_list');

export const profileAdd = (name: string, agent: AgentKind, color: string) =>
  call<Profile>('profile_add', { name, agent, color });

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
  const channel = new Channel<ArrayBuffer>();
  channel.onmessage = (buf) => onData(new Uint8Array(buf));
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

/** Native folder picker; `null` when cancelled. */
export const pickFolder = () => call<string | null>('pick_folder');

// ---- events ----------------------------------------------------------------

export const onSessionStatus = (cb: (e: SessionStatusEvent) => void): Promise<UnlistenFn> =>
  listen<SessionStatusEvent>(EVENTS.sessionStatus, (e) => cb(e.payload));

export const onSessionsChanged = (cb: () => void): Promise<UnlistenFn> =>
  listen(EVENTS.sessionsChanged, () => cb());

export const onPtyExit = (cb: (e: PtyExitEvent) => void): Promise<UnlistenFn> =>
  listen<PtyExitEvent>(EVENTS.ptyExit, (e) => cb(e.payload));
