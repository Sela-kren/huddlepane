/** The filter of the Sessions view. */
import { create } from 'zustand';

import type { Profile, Session, SessionStatus } from '../../ipc/types';
import { agentLabel } from '../../stores/profiles';
import { STATUS_LABELS } from '../labels';

export interface SessionFilter {
  text: string;
  /** Only sessions with this status, `null` = any. */
  status: SessionStatus | null;
}

export function isFiltering(f: SessionFilter): boolean {
  return f.status !== null || f.text.trim() !== '';
}

const words = (text: string) => text.toLowerCase().replaceAll('\\', '/');

/**
 * Whether a session passes the filter: every word must be in its name,
 * account, agent, folder, branch or status.
 */
export function matchesFilter(s: Session, profile: Profile | undefined, f: SessionFilter): boolean {
  if (f.status && s.status !== f.status) return false;
  const fields = words(
    [
      s.name,
      s.profile ?? (s.machine ? 'remote' : 'shell'),
      profile ? agentLabel(profile.agent) : '',
      s.cwd,
      s.worktree?.path ?? '',
      s.gitBranch ?? '',
      STATUS_LABELS[s.status],
      s.status === 'waiting' ? 'needs input' : '',
    ].join('\n'),
  );
  return words(f.text)
    .split(/\s+/)
    .every((w) => fields.includes(w));
}

interface FilterState extends SessionFilter {
  /** Set to move focus into the filter box. */
  wantsFocus: boolean;
  set: (patch: Partial<SessionFilter>) => void;
  clear: () => void;
  focus: () => void;
  focused: () => void;
}

export const useSessionFilter = create<FilterState>()((set) => ({
  text: '',
  status: null,
  wantsFocus: false,
  set: (patch) => set(patch),
  clear: () => set({ text: '', status: null }),
  focus: () => set({ wantsFocus: true }),
  focused: () => set({ wantsFocus: false }),
}));
