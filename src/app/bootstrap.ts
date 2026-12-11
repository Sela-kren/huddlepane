/**
 * Startup: load settings, environment, accounts, sessions and the saved
 * layout; subscribe to backend events; wire stores to the terminal registry.
 */
import {
  envCheck,
  layoutLoad,
  onChatChanged,
  onSessionStatus,
  onSessionsChanged,
  type UnlistenFn,
} from '../ipc/api';
import type { SessionStatusEvent } from '../ipc/types';
import { chatTabId, sessionIdsInTree } from '../panes/tree';
import { useChatsStore } from '../stores/chats';
import { flushLayoutSave, startLayoutAutosave, useLayoutStore } from '../stores/layout';
import { useProfilesStore } from '../stores/profiles';
import { getSession, useSessionsStore } from '../stores/sessions';
import { useSettingsStore } from '../stores/settings';
import { useUiStore } from '../stores/ui';
import { terminals } from '../terminal/registry';
import { registerActions } from './actions';
import { isSessionVisible, openSessionTab, reportError, sessionLabel } from './commands';
import { terminalContextMenu } from './menus';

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
    platform: () => useUiStore.getState().env?.platform ?? null,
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
    .then((env) => useUiStore.getState().setEnv(env))
    .catch((err: unknown) => console.warn('env_check failed', err));

  // Events before the first list, so no change is missed.
  unlisteners.push(
    onSessionStatus((e) => {
      const before = getSession(e.id)?.status;
      useSessionsStore.getState().applyStatus(e);
      if (before && before !== e.status && (before === 'stopped' || e.status === 'stopped')) {
        terminals.statusChanged(e.id, e.status === 'stopped');
      }
      notifyWaiting(e);
    }),
    onSessionsChanged(() => {
      useSessionsStore
        .getState()
        .refresh()
        .catch((err: unknown) => console.warn('sessions_list failed', err));
    }),
    onChatChanged((e) => {
      const chats = useChatsStore.getState();
      const failed = (err: unknown) => console.warn('reloading chats failed', err);
      chats.refresh().catch(failed);
      // Messages are only loaded for chats that have been opened.
      if (e.id && chats.details[e.id]) chats.loadDetail(e.id).catch(failed);
    }),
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
        const old = prev.sessions.find((p) => p.id === s.id);
        if (
          old &&
          old.status !== s.status &&
          (old.status === 'stopped' || s.status === 'stopped')
        ) {
          terminals.statusChanged(s.id, s.status === 'stopped');
        }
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
