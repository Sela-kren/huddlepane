import { DeckMark } from '../components/Logo';
import { Kbd } from '../components/primitives';
import { registry } from '../palette/registry';

const ENTRIES: { id: string; label: string }[] = [
  { id: 'session.new', label: 'New Session' },
  { id: 'shell.new', label: 'New Shell' },
  { id: 'palette.open', label: 'Show All Commands' },
  { id: 'account.add', label: 'Add Account' },
  { id: 'sidebar.toggle', label: 'Toggle Sidebar' },
];

/** Empty workspace: a letterpress mark and the main actions with shortcuts. */
export function Welcome() {
  return (
    <div className="welcome" style={{ ['--deck-mark-cut' as string]: 'var(--bg)' }}>
      <DeckMark className="letterpress" />
      <div className="shortcuts" role="list" aria-label="Get started">
        {ENTRIES.map((e) => {
          const sc = registry.shortcut(e.id);
          return (
            <div key={e.id} role="listitem" style={{ display: 'contents' }}>
              <button type="button" className="name" onClick={() => registry.run(e.id)}>
                {e.label}
              </button>
              <span>{sc ? <Kbd chord={sc} /> : null}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
