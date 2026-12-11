import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { activeSessionId, openSessionTab, toast } from '../app/commands';
import { chatIdOfTab, sessionIdsInTree } from '../panes/tree';
import { useLayoutStore } from '../stores/layout';
import { getSession } from '../stores/sessions';
import { useUiStore } from '../stores/ui';
import { terminals } from './registry';
import { locateMatch, MIN_QUERY, searchBuffer, snippet, type BufferMatch } from './searchBuffers';

/** Most lines listed per terminal. */
const LIMIT = 50;
const DEBOUNCE_MS = 100;

interface Hit {
  sessionId: string;
  match: BufferMatch;
}

/** Search what open terminals hold right now, the active one first. */
function searchAll(query: string): Hit[] {
  const active = activeSessionId();
  const ids = terminals.ids().sort((a, b) => Number(b === active) - Number(a === active));
  return ids.flatMap((sessionId) => {
    const term = terminals.get(sessionId)?.term;
    if (!term) return [];
    return searchBuffer(term.buffer.active, query, LIMIT).map((match) => ({ sessionId, match }));
  });
}

/** Tabs whose terminal was not shown yet, so there is nothing to search. */
function unloadedTabs(): number {
  const tabs = sessionIdsInTree(useLayoutStore.getState().root);
  return [...tabs].filter((id) => !chatIdOfTab(id) && !terminals.has(id)).length;
}

/** Open the session's tab and select the match in its terminal. */
function jumpTo({ sessionId, match }: Hit): void {
  openSessionTab(sessionId);
  // The terminal is there once the tab has rendered.
  let tries = 10;
  const reveal = () => {
    const entry = terminals.get(sessionId);
    if (!entry?.mounted) {
      if (--tries > 0) requestAnimationFrame(reveal);
      return;
    }
    const { term } = entry;
    term.focus();
    const at = locateMatch(term.buffer.active, match);
    if (!at) {
      toast('That text is no longer in the terminal.');
      return;
    }
    term.select(at.col, at.row, at.length);
    term.scrollToLine(Math.max(0, at.row - Math.floor(term.rows / 2)));
  };
  requestAnimationFrame(reveal);
}

/** "Search All Terminals": find text in every open terminal and jump to it. */
export function SearchTerminals() {
  const close = useUiStore((s) => s.closeDialog);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<Element | null>(document.activeElement);

  const hits = useMemo(() => searchAll(searched), [searched]);
  const unloaded = useMemo(() => unloadedTabs(), []);

  useEffect(() => {
    const t = setTimeout(() => {
      setSearched(query);
      setActive(0);
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    inputRef.current?.focus();
    const prev = returnFocus.current;
    return () => {
      if (prev instanceof HTMLElement && prev.isConnected) prev.focus();
    };
  }, []);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (hit: Hit | undefined) => {
    if (!hit) return;
    close();
    // Let focus return before jumping, so the terminal gets it.
    setTimeout(() => jumpTo(hit), 0);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const page = 10;
    const last = Math.max(0, hits.length - 1);
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActive((a) => (a >= last ? 0 : a + 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActive((a) => (a <= 0 ? last : a - 1));
        break;
      case 'PageDown':
        e.preventDefault();
        setActive((a) => Math.min(last, a + page));
        break;
      case 'PageUp':
        e.preventDefault();
        setActive((a) => Math.max(0, a - page));
        break;
      case 'Enter':
        e.preventDefault();
        // Enter right after typing: search for what is in the box now.
        run(query === searched ? hits[active] : searchAll(query)[0]);
        break;
      case 'Tab':
        e.preventDefault();
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
    }
  };

  const perSession = new Map<string, number>();
  for (const h of hits) perSession.set(h.sessionId, (perSession.get(h.sessionId) ?? 0) + 1);

  const none =
    terminals.ids().length === 0
      ? 'No terminals are open.'
      : searched.trim().length < MIN_QUERY
        ? `Type at least ${MIN_QUERY} characters. Searches the text in your open terminals.`
        : 'No matches in your open terminals.';

  return (
    <>
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 1999 }}
        onPointerDown={close}
        aria-hidden
      />
      <div
        className="quick-input search-all"
        role="dialog"
        aria-label="Search all terminals"
        aria-modal="true"
      >
        <div className="qi-box">
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search all terminals"
            aria-label="Search all terminals"
            role="combobox"
            aria-expanded="true"
            aria-controls="search-all-list"
            aria-activedescendant={hits[active] ? `sa-${active}` : undefined}
            aria-autocomplete="list"
            spellCheck={false}
          />
        </div>
        <div className="qi-list scroll" id="search-all-list" role="listbox" ref={listRef}>
          {hits.length === 0 && <div className="qi-empty">{none}</div>}
          {hits.map((hit, i) => {
            const count = perSession.get(hit.sessionId) ?? 0;
            const parts = snippet(hit.match);
            return (
              <div key={i}>
                {hits[i - 1]?.sessionId !== hit.sessionId && (
                  <div className="search-all-group">
                    <span className="name">{getSession(hit.sessionId)?.name ?? 'Terminal'}</span>
                    <span className="count-badge">{count === LIMIT ? `${LIMIT}+` : count}</span>
                  </div>
                )}
                <div
                  id={`sa-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  className={`qi-row ${i === active ? 'active' : ''}`}
                  onPointerMove={() => setActive(i)}
                  onClick={() => run(hit)}
                >
                  <span className="qi-label">
                    {parts.before}
                    <span className="hl">{parts.match}</span>
                    {parts.after}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
        {unloaded > 0 && (
          <div className="search-all-note">
            {unloaded === 1 ? '1 tab is' : `${unloaded} tabs are`} not searched. Open{' '}
            {unloaded === 1 ? 'it' : 'them'} first.
          </div>
        )}
      </div>
    </>
  );
}
