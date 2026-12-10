import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { Kbd } from '../components/primitives';
import { useUiStore } from '../stores/ui';
import { highlightSegments } from './fuzzy';
import { loadMru, pushMru, rankActions, type PaletteItem } from './rank';
import { registry } from './registry';

export function CommandPalette() {
  const close = useUiStore((s) => s.closePalette);
  const initial = useUiStore((s) => s.paletteInitial);
  const [query, setQuery] = useState(initial);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<Element | null>(document.activeElement);

  const actions = useMemo(() => registry.all(), []);
  const mru = useMemo(() => loadMru(), []);
  const items = useMemo(() => rankActions(actions, query, mru), [actions, query, mru]);
  const firstOther = query.trim() ? -1 : items.findIndex((i) => !i.recent);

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

  const run = (item: PaletteItem | undefined) => {
    if (!item) return;
    pushMru(item.action.id);
    close();
    // Let focus return before running, so the action can move it.
    setTimeout(() => registry.run(item.action.id), 0);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const page = 10;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActive((a) => (items.length ? (a + 1) % items.length : 0));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActive((a) => (items.length ? (a - 1 + items.length) % items.length : 0));
        break;
      case 'PageDown':
        e.preventDefault();
        setActive((a) => Math.min(items.length - 1, a + page));
        break;
      case 'PageUp':
        e.preventDefault();
        setActive((a) => Math.max(0, a - page));
        break;
      case 'Enter':
        e.preventDefault();
        run(items[active]);
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
    }
  };

  const activeId = items[active] ? `qi-${active}` : undefined;

  return (
    <>
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 1999 }}
        onPointerDown={close}
        aria-hidden
      />
      <div className="quick-input" role="dialog" aria-label="Command palette" aria-modal="true">
        <div className="qi-box">
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Type the name of a command to run."
            aria-label="Command"
            role="combobox"
            aria-expanded="true"
            aria-controls="qi-list"
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            spellCheck={false}
          />
        </div>
        <div className="qi-list scroll" id="qi-list" role="listbox" ref={listRef}>
          {items.length === 0 && <div className="qi-empty">No matching commands</div>}
          {items.map((item, i) => {
            const shortcut = registry.shortcut(item.action.id);
            return (
              <div
                key={item.action.id}
                id={`qi-${i}`}
                data-index={i}
                role="option"
                aria-selected={i === active}
                className={`qi-row ${i === active ? 'active' : ''} ${i === firstOther && i > 0 ? 'border-top' : ''}`}
                onPointerMove={() => setActive(i)}
                onClick={() => run(item)}
              >
                <span className="qi-label">
                  {highlightSegments(item.label, item.indices).map((seg, k) =>
                    seg.match ? (
                      <span key={k} className="hl">
                        {seg.text}
                      </span>
                    ) : (
                      <span key={k}>{seg.text}</span>
                    ),
                  )}
                </span>
                {i === 0 && item.recent && !query.trim() && (
                  <span className="qi-meta">recently used</span>
                )}
                {i === firstOther && i > 0 && <span className="qi-meta">other commands</span>}
                {shortcut && <Kbd chord={shortcut} />}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
