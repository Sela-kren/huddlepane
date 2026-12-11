/**
 * User-level operations that combine the IPC layer, the stores and the
 * terminal registry. Actions, menus and components call these; errors are
 * reported as toasts unless the caller wants to handle them.
 */
import {
  openFolder,
  sessionCreate,
  sessionRemove,
  sessionRename,
  sessionRestart,
  sessionStop,
  toAppError,
} from '../ipc/api';
import type { AppError, CreateSessionArgs, Session } from '../ipc/types';
import { activeSessionOf, findGroup, visibleSessionIds, type Edge } from '../panes/tree';
import { useLayoutStore } from '../stores/layout';
import { getProfile, useProfilesStore } from '../stores/profiles';
import { getSession, useSessionsStore } from '../stores/sessions';
import { useSettingsStore } from '../stores/settings';
import { useUiStore, type NewSessionPreset } from '../stores/ui';
import { terminals } from '../terminal/registry';

const LAST_CWD_KEY = 'agentdeck.lastCwd';

export function toast(message: string, kind: 'info' | 'warning' | 'error' = 'info'): void {
  useUiStore.getState().pushToast({ kind, message });
}

export function reportError(err: unknown, context?: string): AppError {
  const e = toAppError(err);
  useUiStore.getState().pushToast({
    kind: 'error',
    message: context ? `${context}: ${e.message}` : e.message,
  });
  return e;
}

export function lastCwd(): string | null {
  try {
    return localStorage.getItem(LAST_CWD_KEY);
  } catch {
    return null;
  }
}

export function rememberCwd(cwd: string): void {
  try {
    localStorage.setItem(LAST_CWD_KEY, cwd);
  } catch {
    // ignore
  }
}

// ---- queries ---------------------------------------------------------------

export function focusedGroup() {
  const { root, focusedGroupId } = useLayoutStore.getState();
  return focusedGroupId ? findGroup(root, focusedGroupId) : undefined;
}

export function activeSessionId(): string | undefined {
  return activeSessionOf(focusedGroup());
}

export function activeSession(): Session | undefined {
  const id = activeSessionId();
  return id ? getSession(id) : undefined;
}

export function isSessionVisible(id: string): boolean {
  const { root, maximizedGroupId } = useLayoutStore.getState();
  return visibleSessionIds(root, maximizedGroupId).has(id);
}

export function sessionLabel(s: Session): string {
  return s.name;
}

// ---- sessions --------------------------------------------------------------

export function openSessionTab(id: string, groupId?: string | null): void {
  useLayoutStore.getState().open(id, groupId);
  // Focus is applied by the TerminalView once it mounts.
}

/** Create a session (errors are thrown, for dialogs to show inline). */
export async function createSession(
  args: CreateSessionArgs,
  opts: { open?: boolean; split?: Edge } = {},
): Promise<Session> {
  const session = await sessionCreate(args);
  rememberCwd(args.cwd);
  useSessionsStore.getState().upsert(session);
  void useSessionsStore
    .getState()
    .refresh()
    .catch(() => undefined);
  if (opts.split) {
    const { focusedGroupId } = useLayoutStore.getState();
    if (focusedGroupId) {
      useLayoutStore.getState().split(focusedGroupId, opts.split, session.id);
      return session;
    }
  }
  if (opts.open !== false) openSessionTab(session.id);
  return session;
}

export function newSessionDialog(preset?: NewSessionPreset): void {
  const active = activeSession();
  useUiStore.getState().openDialog({
    kind: 'newSession',
    preset: {
      cwd: preset?.cwd ?? active?.cwd ?? lastCwd() ?? '',
      profile:
        preset?.profile !== undefined
          ? preset.profile
          : (active?.profile ?? useProfilesStore.getState().profiles[0]?.name ?? null),
    },
  });
}

/**
 * Folder for a new plain shell: the active session's folder, else the home
 * folder (else the last used folder while the environment is still loading).
 */
function shellCwd(): string | null {
  return activeSession()?.cwd ?? useUiStore.getState().env?.homeDir ?? lastCwd();
}

/** New plain shell next to the active session, or in the home folder. No dialog. */
export async function newShell(split?: Edge): Promise<void> {
  const cwd = shellCwd();
  if (!cwd) {
    newSessionDialog({ profile: null });
    return;
  }
  try {
    await createSession({ cwd, worktree: false }, { split });
  } catch (err) {
    reportError(err, 'Could not start a shell');
  }
}

export async function startOrOpen(id: string): Promise<void> {
  const s = getSession(id);
  if (!s) return;
  if (s.status === 'stopped') await restartSession(id);
  openSessionTab(id);
}

export async function stopSession(id: string): Promise<void> {
  try {
    await sessionStop(id);
    useSessionsStore.getState().applyStatus({ id, status: 'stopped' });
    terminals.statusChanged(id, true);
  } catch (err) {
    reportError(err, 'Could not stop the session');
  }
}

export async function restartSession(id: string): Promise<void> {
  try {
    const s = await sessionRestart(id);
    // Reattach first, so the status change below does not attach a second time.
    terminals.restarted(id);
    useSessionsStore.getState().upsert(s);
  } catch (err) {
    reportError(err, 'Could not restart the session');
  }
}

export async function renameSession(id: string, name: string): Promise<boolean> {
  const trimmed = name.trim();
  const s = getSession(id);
  if (!s || !trimmed || trimmed === s.name) return true;
  try {
    useSessionsStore.getState().upsert(await sessionRename(id, trimmed));
    return true;
  } catch (err) {
    reportError(err, 'Could not rename the session');
    return false;
  }
}

export function confirmRemoveSession(id: string): void {
  const s = getSession(id);
  if (!s) return;
  const running = s.status !== 'stopped';
  useUiStore.getState().openDialog({
    kind: 'confirm',
    title: 'Remove Session',
    message: `Remove session "${s.name}"?`,
    detail: running
      ? 'The session is still running. Removing it stops the process and deletes it from the list.' +
        (s.worktree ? ' Its git worktree stays on disk.' : '')
      : 'It will be deleted from the list.' +
        (s.worktree ? ' Its git worktree stays on disk.' : ''),
    confirmLabel: running ? 'Stop and Remove' : 'Remove',
    danger: true,
    onConfirm: () => removeSession(id),
  });
}

export async function removeSession(id: string): Promise<void> {
  try {
    await sessionRemove(id);
    useLayoutStore.getState().closeSession(id);
    terminals.dispose(id);
    useSessionsStore.getState().removeLocal(id);
  } catch (err) {
    reportError(err, 'Could not remove the session');
  }
}

export async function openSessionFolder(id: string): Promise<void> {
  const s = getSession(id);
  if (!s) return;
  try {
    await openFolder(s.worktree?.path ?? s.cwd);
  } catch (err) {
    reportError(err, 'Could not open the folder');
  }
}

/** Close a tab: the session keeps running and stays in the sidebar. */
export function closeSessionTab(id: string): void {
  useLayoutStore.getState().closeSession(id);
}

export function closeActiveTab(): void {
  const g = focusedGroup();
  if (g && g.tabs.length) useLayoutStore.getState().closeTabAt(g.id, g.activeIndex);
}

/**
 * Split the focused group. With several tabs the active one moves into the
 * new pane; with a single tab a new plain shell opens there (in the same folder).
 */
export async function splitActive(edge: Edge): Promise<void> {
  const g = focusedGroup();
  if (!g || g.tabs.length === 0) {
    await newShell();
    return;
  }
  const active = activeSessionOf(g);
  if (g.tabs.length > 1 && active) {
    useLayoutStore.getState().split(g.id, edge, active);
    return;
  }
  await newShell(edge);
}

/** Split a specific session's tab out to an edge of its group. */
export async function splitSession(sessionId: string, edge: Edge): Promise<void> {
  const { root } = useLayoutStore.getState();
  const g = findGroup(root, useLayoutStore.getState().focusedGroupId ?? '');
  const owner = g?.tabs.some((t) => t.sessionId === sessionId) ? g : undefined;
  if (owner && owner.tabs.length > 1) {
    useLayoutStore.getState().split(owner.id, edge, sessionId);
  } else {
    await splitActive(edge);
  }
}

// ---- accounts ----------------------------------------------------------------

export function confirmDeleteAccount(name: string): void {
  const p = getProfile(name);
  if (!p) return;
  const running = useSessionsStore
    .getState()
    .sessions.filter((s) => s.profile === name && s.status !== 'stopped').length;
  if (running > 0) {
    toast(
      `Stop the ${running} running session${running === 1 ? '' : 's'} of "${name}" before deleting it.`,
      'warning',
    );
    return;
  }
  useUiStore.getState().openDialog({
    kind: 'confirm',
    title: 'Delete Account',
    message: `Delete account "${name}"?`,
    detail: `Its folder (${p.configDir}) is moved to the HuddlePane trash, so the login and history can be recovered. Stopped sessions of this account stay listed but cannot be restarted.`,
    confirmLabel: 'Delete',
    danger: true,
    onConfirm: async () => {
      try {
        await useProfilesStore.getState().remove(name);
      } catch (err) {
        reportError(err, 'Could not delete the account');
      }
    },
  });
}

export async function renameAccount(name: string, newName: string): Promise<boolean> {
  const trimmed = newName.trim();
  if (!trimmed || trimmed === name) return true;
  try {
    await useProfilesStore.getState().rename(name, trimmed);
    await useSessionsStore.getState().refresh();
    return true;
  } catch (err) {
    reportError(err, 'Could not rename the account');
    return false;
  }
}

/** Open a terminal for a freshly added account so the user can log in once. */
export async function openLoginTerminal(profileName: string): Promise<void> {
  const cwd = lastCwd() ?? activeSession()?.cwd ?? useUiStore.getState().env?.homeDir;
  if (!cwd) {
    newSessionDialog({ profile: profileName });
    return;
  }
  try {
    await createSession({
      profile: profileName,
      cwd,
      worktree: false,
      name: `${profileName}-login`,
    });
  } catch (err) {
    const e = toAppError(err);
    if (e.code === 'session_name_clash') {
      await createSession({ profile: profileName, cwd, worktree: false }).catch((e2: unknown) =>
        reportError(e2, 'Could not open a login terminal'),
      );
    } else {
      reportError(err, 'Could not open a login terminal');
    }
  }
}

// ---- view --------------------------------------------------------------------

export function toggleTheme(): void {
  const { settings, update } = useSettingsStore.getState();
  update({ theme: settings.theme === 'dark' ? 'light' : 'dark' }).catch((err: unknown) =>
    reportError(err, 'Could not save settings'),
  );
}

export function setTheme(theme: 'dark' | 'light'): void {
  useSettingsStore
    .getState()
    .update({ theme })
    .catch((err: unknown) => reportError(err, 'Could not save settings'));
}

export function changeFontSize(delta: number): void {
  const { settings, update } = useSettingsStore.getState();
  update({ fontSize: settings.fontSize + delta }).catch((err: unknown) =>
    reportError(err, 'Could not save settings'),
  );
}
