/**
 * Startup: load settings, environment, accounts, sessions and the saved
 * layout; subscribe to backend events; wire stores to the terminal registry.
 */
import { ignoreFileDrops } from '../chat/drop';
import {
  envCheck,
  layoutLoad,
  onChatChanged,
  onChatLive,
  onMachinesChanged,
  onSessionStatus,
  onSessionsChanged,
  type UnlistenFn,
} from '../ipc/api';
import type { SessionStatus, SessionStatusEvent } from '../ipc/types';
import { chatTabId, sessionIdsInTree } from '../panes/tree';
import { useChatsStore } from '../stores/chats';
import { flushLayoutSave, startLayoutAutosave, useLayoutStore } from '../stores/layout';
import { useMachinesStore } from '../stores/machines';
import { useProfilesStore } from '../stores/profiles';
import { getSession, useSessionsStore } from '../stores/sessions';
import { useSettingsStore } from '../stores/settings';
import { useUiStore } from '../stores/ui';
import { startUnread } from '../stores/unread';
import { terminals } from '../terminal/registry';
import { registerActions } from './actions';
import { isSessionVisible, openSessionTab, reportError, sessionLabel } from './commands';
import { offerImportOnce } from './importAccounts';
import { terminalContextMenu } from './menus';
import { startNotifications } from './notifications';

function notifyWaiting(e: SessionStatusEvent): void {
  if (e.status !== 'waiting') return;
  const s = getSession(e.id);
  if (!s) return;
  if (isSessionVisible(e.id) && typeof document !== 'undefined' && !document.hidden) return;
  useUiStore.getState().pushToast({
    kind: 'warning',
    key: `waiting:${e.id}`,
    message: `${sessionLabel(s)} needs your input.`,
    actions: [{ label: 'Show', run: () => openSessionTab(e.id) }],
    timeout: 12000,
  });
}

/** Tell the terminal that its session ended, runs again or can be reached again. */
function followStatus(id: string, before: SessionStatus | undefined, now: SessionStatus): void {
  const down = (s: SessionStatus) => s === 'stopped' || s === 'disconnected';
  // While disconnected, the terminal's own stream says when it ends.
  if (!before || before === now || now === 'disconnected') return;
  if (!down(before) && !down(now)) return;
  terminals.statusChanged(id, now === 'stopped', before === 'disconnected');
}

/** Ids that may have a tab: every session and every chat. */
function liveTabIds(): Set<string> {
  return new Set([
    ...useSessionsStore.getState().sessions.map((s) => s.id),
    ...useChatsStore.getState().chats.map((c) => chatTabId(c.id)),
  ]);
}

export async function bootstrap(): Promise<() => void> {
  const cleanups: (() => void)[] = [];
  const unlisteners: Promise<UnlistenFn>[] = [];

  terminals.init({
    isStopped: (id) => getSession(id)?.status === 'stopped',
    settings: () => useSettingsStore.getState().settings,
    env: () => useUiStore.getState().env,
    onError: (message) => useUiStore.getState().pushToast({ kind: 'error', message }),
    onContextMenu: (id, x, y) => terminalContextMenu(id, x, y),
    // Learn right away whether the process is gone (instead of on the next tick).
    onStreamEnded: () => {
      useSessionsStore
        .getState()
        .refresh()
        .catch(() => undefined);
    },
  });

  cleanups.push(registerActions());

  // Settings first: they decide the theme and terminal fonts.
  await useSettingsStore
    .getState()
    .load()
    .catch((err: unknown) => reportError(err, 'Could not load settings'));

  envCheck()
    .then((env) => {
      useUiStore.getState().setEnv(env);
      terminals.applyEnv();
    })
    .catch((err: unknown) => console.warn('env_check failed', err));

  // Events before the first list, so no change is missed.
  unlisteners.push(
    onSessionStatus((e) => {
      const before = getSession(e.id)?.status;
      useSessionsStore.getState().applyStatus(e);
      followStatus(e.id, before, e.status);
      notifyWaiting(e);
    }),
    onSessionsChanged(() => {
      useSessionsStore
        .getState()
        .refresh()
        .catch((err: unknown) => console.warn('sessions_list failed', err));
    }),
    onMachinesChanged(() => {
      useMachinesStore
        .getState()
        .refresh()
        .catch((err: unknown) => console.warn('machines_list failed', err));
    }),
    onChatChanged((e) => {
      const chats = useChatsStore.getState();
      const failed = (err: unknown) => console.warn('reloading chats failed', err);
      chats.refresh().catch(failed);
      // Messages are only loaded for chats that have been opened.
      if (e.id && chats.details[e.id]) chats.loadDetail(e.id).catch(failed);
    }),
    onChatLive((e) => useChatsStore.getState().applyLive(e)),
  );

  await Promise.all([
    useChatsStore
      .getState()
      .refresh()
      .catch((err: unknown) => {
        reportError(err, 'Could not load chats');
      }),
    useProfilesStore
      .getState()
      .refresh()
      .catch((err: unknown) => {
        reportError(err, 'Could not load accounts');
      }),
    useMachinesStore
      .getState()
      .refresh()
      .catch((err: unknown) => {
        reportError(err, 'Could not load remote machines');
      }),
    useSessionsStore
      .getState()
      .refresh()
      .catch((err: unknown) => {
        reportError(err, 'Could not load sessions');
      }),
  ]);

  let blob: unknown = null;
  try {
    blob = await layoutLoad();
  } catch (err) {
    console.warn('layout_load failed', err);
  }
  useLayoutStore.getState().restore(blob, liveTabIds());

  // Keep the layout consistent with the chat and session lists.
  cleanups.push(
    useChatsStore.subscribe((st, prev) => {
      if (st.chats !== prev.chats && st.loaded) useLayoutStore.getState().prune(liveTabIds());
    }),
  );
  cleanups.push(
    useSessionsStore.subscribe((st, prev) => {
      if (st.sessions === prev.sessions || !st.loaded) return;
      useLayoutStore.getState().prune(liveTabIds());
      for (const s of st.sessions) {
        followStatus(s.id, prev.sessions.find((p) => p.id === s.id)?.status, s.status);
      }
    }),
  );

  // Terminals live exactly as long as their session has a tab.
  cleanups.push(
    useLayoutStore.subscribe((st, prev) => {
      if (st.root !== prev.root) terminals.retain(sessionIdsInTree(st.root));
    }),
  );

  cleanups.push(
    useSettingsStore.subscribe((st, prev) => {
      if (st.settings !== prev.settings) terminals.applySettings(st.settings);
    }),
  );

  cleanups.push(startLayoutAutosave());
  cleanups.push(startNotifications());
  cleanups.push(startUnread());
  cleanups.push(ignoreFileDrops());

  offerImportOnce().catch((err: unknown) => console.warn('agents_detect failed', err));

  const onUnload = () => {
    void flushLayoutSave();
  };
  window.addEventListener('beforeunload', onUnload);
  cleanups.push(() => window.removeEventListener('beforeunload', onUnload));

  return () => {
    cleanups.forEach((c) => c());
    unlisteners.forEach((u) => void u.then((fn) => fn()));
  };
}
