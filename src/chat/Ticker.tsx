/** Times that change by themselves. Only these small pieces render on every tick. */
import { useEffect, useState } from 'react';

import { formatDuration, timeAgo } from './format';

function useNow(every: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

/** Time since `since` (ms): `1m 20s`. */
export function Elapsed({ since }: { since: number }) {
  const now = useNow(1000);
  return <span className="chat-elapsed">{formatDuration(now - since)}</span>;
}

/** `2 min ago`. */
export function Ago({ at }: { at: string }) {
  const now = useNow(20_000);
  return <>{timeAgo(at, new Date(now))}</>;
}
