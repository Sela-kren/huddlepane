import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';

import { Codicon } from '../components/primitives';
import { mentionOptions, mentionQuery } from './mentions';

/** Unsent text per chat, so switching tabs does not lose it. */
const drafts = new Map<string, string>();

const MAX_HEIGHT = 180;

/** The message box: Enter sends, Shift+Enter starts a new line, @ completes bot names. */
export function Composer({
  chatId,
  inputRef,
  label,
  names,
  working,
  onSend,
  onStop,
}: {
  chatId: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Placeholder and accessible name. */
  label: string;
  /** Bots to offer after "@". Empty turns completion off. */
  names: readonly string[];
  working: boolean;
  /** Resolves to false when the message was not sent. */
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
}) {
  const [text, setText] = useState(() => drafts.get(chatId) ?? '');
  const [caret, setCaret] = useState(text.length);
  const [picked, setPicked] = useState(0);
  /** Start of the mention whose list was closed with Escape. */
  const [dismissed, setDismissed] = useState(-1);
  const moveCaret = useRef<number | null>(null);
  const listId = useId();

  const typing = names.length > 0 ? mentionQuery(text, caret) : null;
  const found = typing && typing.start !== dismissed ? mentionOptions(typing.query, names) : [];
  // A name typed in full needs no list, so Enter sends.
  const complete = found.length === 1 && found[0]?.toLowerCase() === typing?.query.toLowerCase();
  const options = complete ? [] : found;
  const open = options.length > 0;
  const choice = Math.min(picked, options.length - 1);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(MAX_HEIGHT, el.scrollHeight)}px`;
    if (moveCaret.current !== null) {
      el.setSelectionRange(moveCaret.current, moveCaret.current);
      moveCaret.current = null;
    }
  }, [text, inputRef]);

  const change = (value: string, at: number) => {
    drafts.set(chatId, value);
    setText(value);
    setCaret(at);
    setPicked(0);
    if (!value.includes('@')) setDismissed(-1);
  };

  const pick = (name: string) => {
    if (!typing) return;
    const head = `${text.slice(0, typing.start)}@${name} `;
    moveCaret.current = head.length;
    change(head + text.slice(caret).replace(/^ /, ''), head.length);
    inputRef.current?.focus();
  };

  const send = async () => {
    const body = text.trim();
    if (!body) return;
    change('', 0);
    const sent = await onSend(body);
    // Give the text back, unless something new was typed meanwhile.
    if (!sent && !drafts.get(chatId)) change(body, body.length);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const name = options[choice];
    if (name) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setPicked((choice + step + options.length) % options.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault();
        pick(name);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(typing?.start ?? -1);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="chat-composer">
      {open && (
        <div className="chat-mentions" role="listbox" id={listId} aria-label="Bots">
          {options.map((name, i) => (
            <div
              key={name}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === choice}
              className={`chat-mention-option ${i === choice ? 'selected' : ''}`}
              onPointerDown={(e) => {
                // Keep the focus in the text box.
                e.preventDefault();
                pick(name);
              }}
            >
              <Codicon name={name === 'all' ? 'organization' : 'hubot'} />
              <span>@{name}</span>
              {name === 'all' && <span className="dim">every bot</span>}
            </div>
          ))}
        </div>
      )}
      <div className="chat-input">
        <textarea
          ref={inputRef}
          className="scroll"
          rows={1}
          value={text}
          placeholder={label}
          aria-label={label}
          aria-autocomplete={names.length > 0 ? 'list' : undefined}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? `${listId}-${choice}` : undefined}
          onChange={(e) => change(e.target.value, e.target.selectionStart)}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
        />
        {working && (
          <button type="button" className="btn secondary" onClick={onStop} title="Stop the bots">
            <Codicon name="debug-stop" />
            Stop
          </button>
        )}
        <button
          type="button"
          className="btn chat-send"
          disabled={!text.trim()}
          title="Send (Enter). Shift+Enter starts a new line."
          aria-label="Send"
          onClick={() => {
            void send();
            inputRef.current?.focus();
          }}
        >
          <Codicon name="send" />
        </button>
      </div>
    </div>
  );
}
