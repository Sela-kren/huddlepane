import { useUiStore } from '../stores/ui';

const TITLES = { sessions: 'Sessions', profiles: 'Profiles', settings: 'Settings' } as const;

/** Side panel for the active activity-bar view. Placeholder content. */
export function Sidebar() {
  const activeView = useUiStore((s) => s.activeView);

  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-deck-border bg-deck-panel">
      <header className="px-4 py-2 text-[11px] font-semibold tracking-wider text-deck-muted uppercase">
        {TITLES[activeView]}
      </header>
      <p className="px-4 text-deck-muted">Nothing here yet.</p>
    </aside>
  );
}
