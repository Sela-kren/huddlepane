import type { BotContext } from '../ipc/types';
import { contextAbout, contextFull, contextLabel, contextShare } from './context';

/** `132k/400k` with a small bar. */
export function ContextMeter({ name, context }: { name: string; context: BotContext }) {
  const share = contextShare(context);
  const about = contextAbout(name, context);
  return (
    <span className={`ctx ${contextFull(context) ? 'full' : ''}`} title={about}>
      {share !== null && (
        <span className="ctx-bar" aria-hidden>
          <i style={{ width: `${Math.max(3, share * 100)}%` }} />
        </span>
      )}
      <span aria-hidden>{contextLabel(context)}</span>
      <span className="sr-only">{about}</span>
    </span>
  );
}
