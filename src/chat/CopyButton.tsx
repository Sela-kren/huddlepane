import { useEffect, useState } from 'react';

import { toast } from '../app/commands';
import { Codicon } from '../components/primitives';

/** Copies `text` and shows a tick for a moment. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      className="chat-action"
      title={done ? 'Copied' : label}
      aria-label={done ? 'Copied' : label}
      onClick={() => {
        navigator.clipboard
          .writeText(text)
          .then(() => setDone(true))
          .catch(() => toast('Could not copy to the clipboard.', 'warning'));
      }}
    >
      <Codicon name={done ? 'check' : 'copy'} />
    </button>
  );
}
