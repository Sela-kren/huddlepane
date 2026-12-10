import { useEffect, useRef, useState } from 'react';

import { Codicon } from '../components/primitives';
import { useSettingsStore } from '../stores/settings';
import { terminals } from './registry';

/** In-terminal search box (Ctrl/Cmd+F), modelled on VS Code's find widget. */
export function FindWidget({ sessionId }: { sessionId: string }) {
  const [query, setQuery] = useState('');
  const [caseSensitive, setCase] = useState(false);
  const [wholeWord, setWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [result, setResult] = useState<{ index: number; count: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const theme = useSettingsStore((s) => s.settings.theme);
  const entry = terminals.get(sessionId);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    if (!entry) return;
    const sub = entry.search.onDidChangeResults((e) =>
      setResult({ index: e.resultIndex, count: e.resultCount }),
    );
    return () => sub.dispose();
  }, [entry]);

  interface Query {
    text: string;
    caseSensitive: boolean;
    wholeWord: boolean;
    regex: boolean;
  }
  const current: Query = { text: query, caseSensitive, wholeWord, regex };

  const find = (dir: 'next' | 'prev', q: Query = current, incremental = false) => {
    if (!entry) return;
    if (!q.text) {
      entry.search.clearDecorations();
      setResult(null);
      return;
    }
    const options = entry.searchOptions(theme, {
      caseSensitive: q.caseSensitive,
      wholeWord: q.wholeWord,
      regex: q.regex,
      incremental,
    });
    try {
      if (dir === 'next') entry.search.findNext(q.text, options);
      else entry.search.findPrevious(q.text, options);
    } catch {
      setResult({ index: -1, count: 0 });
    }
  };

  /** Update the query or an option and search again at once. */
  const change = (patch: Partial<Query>) => {
    const q = { ...current, ...patch };
    setQuery(q.text);
    setCase(q.caseSensitive);
    setWord(q.wholeWord);
    setRegex(q.regex);
    find('next', q, true);
  };

  const close = () => entry?.closeSearch();

  const countText = !query
    ? 'No results'
    : !result || result.count === 0
      ? 'No results'
      : result.index < 0
        ? `${result.count}+ results`
        : `${result.index + 1} of ${result.count}`;

  const toggle = (
    on: boolean,
    key: 'caseSensitive' | 'wholeWord' | 'regex',
    icon: string,
    label: string,
  ) => (
    <button
      type="button"
      className={`toggle ${on ? 'on' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={on}
      onClick={() => change({ [key]: !on })}
    >
      <Codicon name={icon} />
    </button>
  );

  return (
    <div className="find-widget" role="search" aria-label="Find in terminal">
      <div className="find-input">
        <input
          ref={inputRef}
          value={query}
          placeholder="Find"
          aria-label="Find"
          spellCheck={false}
          onChange={(e) => change({ text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              find(e.shiftKey ? 'prev' : 'next');
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
        />
        {toggle(caseSensitive, 'caseSensitive', 'case-sensitive', 'Match Case')}
        {toggle(wholeWord, 'wholeWord', 'whole-word', 'Match Whole Word')}
        {toggle(regex, 'regex', 'regex', 'Use Regular Expression')}
      </div>
      <span
        className={`count ${query && (!result || result.count === 0) ? 'none' : ''}`}
        aria-live="polite"
      >
        {countText}
      </span>
      <button
        type="button"
        className="icon-btn"
        title="Previous Match (Shift+Enter)"
        aria-label="Previous Match"
        onClick={() => find('prev')}
      >
        <Codicon name="arrow-up" />
      </button>
      <button
        type="button"
        className="icon-btn"
        title="Next Match (Enter)"
        aria-label="Next Match"
        onClick={() => find('next')}
      >
        <Codicon name="arrow-down" />
      </button>
      <button
        type="button"
        className="icon-btn"
        title="Close (Escape)"
        aria-label="Close"
        onClick={close}
      >
        <Codicon name="close" />
      </button>
    </div>
  );
}
