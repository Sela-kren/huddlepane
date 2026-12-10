import { KEYBINDINGS } from '../palette/keybindings';

/**
 * The tabbed / split terminal area. Placeholder: shows an empty state with
 * the main shortcuts until the pane tree is implemented.
 */
export function Workspace() {
  const hints = KEYBINDINGS.filter((k) =>
    ['session.new', 'shell.new', 'palette.open'].includes(k.id),
  );
  const isMac = navigator.userAgent.includes('Mac');

  return (
    <main className="flex min-w-0 flex-1 flex-col items-center justify-center gap-4 bg-deck-bg">
      <h1 className="text-2xl font-light text-deck-fg">AgentDeck</h1>
      <ul className="space-y-1 text-deck-muted">
        {hints.map((k) => (
          <li key={k.id} className="flex justify-between gap-8">
            <span>{k.title}</span>
            <kbd className="font-mono text-deck-fg">{isMac ? k.mac : k.other}</kbd>
          </li>
        ))}
      </ul>
    </main>
  );
}
