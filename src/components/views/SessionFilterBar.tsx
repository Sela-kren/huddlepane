import { useEffect, useRef } from 'react';

import type { SessionStatus } from '../../ipc/types';
import { STATUS_LABELS } from '../labels';
import { Codicon, StatusDot } from '../primitives';
import { IconButton } from './common';
import { isFiltering, useSessionFilter } from './sessionFilter';

const STATUSES: readonly SessionStatus[] = ['waiting', 'working', 'idle', 'stopped'];

/** Text box and status buttons that filter the Sessions view. */
export function SessionFilterBar({
  onDown,
  onEnter,
}: {
  /** Arrow down: move into the list. */
  onDown: () => void;
  /** Enter: open the first match. */
  onEnter: () => void;
}) {
  const { text, status, wantsFocus, set, clear, focused } = useSessionFilter();
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!wantsFocus) return;
    ref.current?.focus();
    ref.current?.select();
    focused();
  }, [wantsFocus, focused]);

  return (
    <div className="session-filter" role="search" aria-label="Filter sessions">
      <div className="box">
        <Codicon name="filter" />
        <input
          ref={ref}
          value={text}
          placeholder="Filter"
          aria-label="Filter sessions"
          title="Name, account, folder or status"
          spellCheck={false}
          onChange={(e) => set({ text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              clear();
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              onDown();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              onEnter();
            }
          }}
        />
        {isFiltering({ text, status }) && (
          <IconButton icon="close" label="Clear Filter" onClick={clear} />
        )}
      </div>
      <div className="statuses" role="group" aria-label="Status">
        {STATUSES.map((s) => (
          <button
            key={s}
            type="button"
            className={`icon-btn ${status === s ? 'on' : ''}`}
            aria-pressed={status === s}
            aria-label={STATUS_LABELS[s]}
            title={`Only: ${STATUS_LABELS[s]}`}
            onClick={() => set({ status: status === s ? null : s })}
          >
            <StatusDot status={s} />
          </button>
        ))}
      </div>
    </div>
  );
}
