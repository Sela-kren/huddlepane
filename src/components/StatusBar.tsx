import { useUiStore } from '../stores/ui';

/** Bottom status bar: backend and platform info from `env_check`. */
export function StatusBar() {
  const env = useUiStore((s) => s.env);

  return (
    <footer className="flex h-6 shrink-0 items-center gap-4 bg-deck-accent px-3 text-xs text-white">
      <span>AgentDeck</span>
      {env && (
        <>
          <span>backend: {env.backend}</span>
          <span>{env.platform}</span>
        </>
      )}
    </footer>
  );
}
