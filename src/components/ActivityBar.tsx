import { useUiStore, type ActivityView } from '../stores/ui';

const ITEMS: { view: ActivityView; label: string; glyph: string }[] = [
  { view: 'sessions', label: 'Sessions', glyph: '▣' },
  { view: 'profiles', label: 'Profiles', glyph: '◎' },
  { view: 'settings', label: 'Settings', glyph: '⚙' },
];

/** Vertical icon bar on the far left, VS Code style. */
export function ActivityBar() {
  const activeView = useUiStore((s) => s.activeView);
  const sidebarVisible = useUiStore((s) => s.sidebarVisible);
  const selectView = useUiStore((s) => s.selectView);

  return (
    <nav
      aria-label="Activity bar"
      className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-deck-border bg-deck-bar py-2"
    >
      {ITEMS.map((item) => {
        const active = sidebarVisible && activeView === item.view;
        return (
          <button
            key={item.view}
            type="button"
            title={item.label}
            aria-label={item.label}
            aria-pressed={active}
            onClick={() => selectView(item.view)}
            className={`flex h-10 w-10 items-center justify-center rounded text-xl ${
              active ? 'text-white' : 'text-deck-muted hover:text-deck-fg'
            }`}
          >
            {item.glyph}
          </button>
        );
      })}
    </nav>
  );
}
