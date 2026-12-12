import { useEffect, useState } from 'react';

import { toAppError, toolsList } from '../ipc/api';
import type { ToolInfo } from '../ipc/types';

/** The MCP servers and skills on this computer, read once. `null` while loading. */
export function useTools(): { tools: ToolInfo[] | null; error: string | null } {
  const [tools, setTools] = useState<ToolInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    toolsList().then(
      (list) => {
        if (!gone) setTools(list);
      },
      (err: unknown) => {
        if (!gone) setError(toAppError(err).message);
      },
    );
    return () => {
      gone = true;
    };
  }, []);

  return { tools, error };
}
