import { useEffect, useState } from 'react';

import { bootstrap } from './app/bootstrap';
import { ActivityBar } from './components/ActivityBar';
import { ContextMenu } from './components/ContextMenu';
import { DialogHost } from './components/dialogs/DialogHost';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { Toasts } from './components/Toasts';
import { CommandPalette } from './palette/CommandPalette';
import { registry } from './palette/registry';
import { Workspace } from './panes/Workspace';
import { useLayoutStore } from './stores/layout';
import { useUiStore } from './stores/ui';

/** Global keyboard shortcuts. Terminals let these chords bubble up. */
function useGlobalKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat && !/Tab|Arrow/.test(e.key)) return;
      const ui = useUiStore.getState();
      const action = registry.actionForEvent(e);
      if (!action) return;
      // Modal dialogs own the keyboard; the palette only reacts to its own toggle.
      if (ui.dialog) return;
      if (ui.paletteOpen && action.id !== 'palette.open') return;
      e.preventDefault();
      e.stopPropagation();
      if (ui.menu) ui.closeMenu();
      registry.run(action.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

export default function App() {
  const sidebarVisible = useLayoutStore((s) => s.sidebar.visible);
  const paletteOpen = useUiStore((s) => s.paletteOpen);
  const [ready, setReady] = useState(false);

  useGlobalKeys();

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    let cancelled = false;
    bootstrap()
      .then((c) => {
        if (cancelled) c();
        else cleanup = c;
      })
      .catch((err: unknown) => console.error('startup failed', err))
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, []);

  return (
    <div className="flex h-full flex-col" aria-busy={!ready}>
      <div className="flex min-h-0 flex-1">
        <ActivityBar />
        {sidebarVisible && <Sidebar />}
        {ready ? <Workspace /> : <main className="workspace" aria-label="Workspace" />}
      </div>
      <StatusBar />
      {paletteOpen && <CommandPalette />}
      <ContextMenu />
      <DialogHost />
      <Toasts />
    </div>
  );
}
