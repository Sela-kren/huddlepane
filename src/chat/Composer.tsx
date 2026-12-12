import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
  type RefObject,
} from 'react';

import { Codicon } from '../components/primitives';
import {
  addPictures,
  attachmentsOf,
  PICTURE_TYPES,
  removePicture,
  returnPictures,
  takePictures,
  useAttachStore,
} from './attach';
import type { Bot } from '../ipc/types';
import { findMentions, mentionOptions, mentionQuery, toggleMention } from './mentions';
import { parseSlash, slashOptions, slashQuery, type SlashCommand } from './slash';
import { BotBadge } from './parts';

/** Unsent text per chat, so switching tabs does not lose it. */
const drafts = new Map<string, string>();

const MAX_HEIGHT = 220;

/** A line of the list that opens at @ or /. */
interface Option {
  name: string;
  label: string;
  icon: string;
  hint: string;
  /** What picking it puts in the box. */
  insert: string;
}

function mentions(query: string, names: readonly string[]): Option[] {
  return mentionOptions(query, names).map((name) => ({
    name,
    label: `@${name}`,
    icon: name === 'all' ? 'organization' : 'hubot',
    hint: name === 'all' ? 'every bot' : '',
    insert: `@${name} `,
  }));
}

function slashOption({ name, icon, hint, forBot }: SlashCommand): Option {
  // With a space a name can follow at once.
  return { name, label: `/${name}`, icon, hint, insert: `/${name}${forBot ? ' ' : ''}` };
}

export interface ComposerHandle {
  /** Put text in the box, for the user to finish and send. */
  insert: (text: string) => void;
  /** Address a bot. */
  mention: (name: string) => void;
  /** Put text before what is there. */
  prepend: (text: string) => void;
}

/** The message box: Enter sends, Shift+Enter starts a new line, @ completes bot names. */
export function Composer({
  ref,
  chatId,
  inputRef,
  label,
  bots,
  main,
  working,
  workingBotIds,
  queued,
  onSend,
  onStop,
}: {
  ref?: Ref<ComposerHandle>;
  chatId: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Placeholder and accessible name. */
  label: string;
  bots: readonly Bot[];
  /** The bot that answers when nobody is mentioned. */
  main: string | undefined;
  working: boolean;
  /** The bots writing right now. */
  workingBotIds: readonly string[];
  /** Ids of the bots that speak next. */
  queued: readonly string[];
  /**
   * Resolves to false when the message was not sent. `images`: names of pictures. The text may
   * be empty when there are some.
   */
  onSend: (text: string, images: string[]) => Promise<boolean>;
  onStop: () => void;
}) {
  const [text, setText] = useState(() => drafts.get(chatId) ?? '');
  const [caret, setCaret] = useState(text.length);
  const [picked, setPicked] = useState(0);
  /** Start of the mention whose list was closed with Escape. */
  const [dismissed, setDismissed] = useState(-1);
  const moveCaret = useRef<number | null>(null);
  const listId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const pictures = useAttachStore((s) => attachmentsOf(s, chatId));
  const uploading = pictures.some((p) => !p.name);
  // With one bot there is nobody to choose between.
  const names = bots.length > 1 ? bots.map((b) => b.name) : [];

  const slash = slashQuery(text, caret);
  let typing = slash === null ? null : { start: 0, query: slash };
  if (!typing && names.length > 0) typing = mentionQuery(text, caret);
  let found: Option[] = [];
  if (typing && typing.start !== dismissed) {
    found =
      slash !== null
        ? slashOptions(slash, main !== undefined).map(slashOption)
        : mentions(typing.query, names);
  }
  // A name typed in full needs no list, so Enter sends.
  const complete =
    found.length === 1 && found[0]?.name.toLowerCase() === typing?.query.toLowerCase();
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
    if (!/^\/|@/.test(value)) setDismissed(-1);
  };

  const pick = (option: Option) => {
    if (!typing) return;
    const head = text.slice(0, typing.start) + option.insert;
    moveCaret.current = head.length;
    change(head + text.slice(caret).replace(/^ /, ''), head.length);
    inputRef.current?.focus();
  };

  const put = (value: string) => {
    moveCaret.current = value.length;
    change(value, value.length);
    inputRef.current?.focus();
  };

  const toggle = (name: string) => put(toggleMention(text, name, names));

  useImperativeHandle(ref, () => ({
    insert: put,
    mention: (name) => {
      if (findMentions(text, names).some((m) => m.name === name)) inputRef.current?.focus();
      else toggle(name);
    },
    prepend: (value) => put(text.startsWith(value) ? text : value + text),
  }));

  const said = findMentions(text, names);
  const everyone = said.some((m) => m.name === null);

  const canSend = !uploading && (text.trim() !== '' || pictures.length > 0);

  const send = async () => {
    const body = text.trim();
    if (!canSend) return;
    // A command takes no pictures: they stay for the next message.
    const command = parseSlash(
      body,
      bots.map((b) => b.name),
    );
    const taken = command ? [] : takePictures(chatId);
    change('', 0);
    const sent = await onSend(
      body,
      taken.flatMap((p) => p.name ?? []),
    );
    if (sent) return;
    returnPictures(chatId, taken);
    // Give the text back, unless something new was typed meanwhile.
    if (!drafts.get(chatId)) change(body, body.length);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const option = options[choice];
    if (option) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setPicked((choice + step + options.length) % options.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault();
        pick(option);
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
      <div className="chat-column">
        {open && (
          <div
            className="chat-mentions"
            role="listbox"
            id={listId}
            aria-label={slash === null ? 'Bots' : 'Commands'}
          >
            {options.map((o, i) => (
              <div
                key={o.name}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === choice}
                className={`chat-mention-option ${i === choice ? 'selected' : ''}`}
                onPointerDown={(e) => {
                  // Keep the focus in the text box.
                  e.preventDefault();
                  pick(o);
                }}
              >
                <Codicon name={o.icon} />
                <span>{o.label}</span>
                {o.hint && <span className="dim">{o.hint}</span>}
              </div>
            ))}
          </div>
        )}
        <div
          className="chat-input"
          onPointerDown={(e) => {
            // The whole box takes a click, like one big text field.
            if ((e.target as Element).closest('button, textarea')) return;
            e.preventDefault();
            inputRef.current?.focus();
          }}
        >
          {pictures.length > 0 && (
            <ul className="chat-attached" aria-label="Pictures to send">
              {pictures.map((p) => (
                <li key={p.key} className={p.name ? '' : 'loading'} title={p.label}>
                  <img src={p.url} alt={p.label} draggable={false} />
                  {!p.name && <Codicon name="loading" className="codicon-modifier-spin" />}
                  <button
                    type="button"
                    title="Remove"
                    aria-label={`Remove ${p.label}`}
                    onClick={() => {
                      removePicture(chatId, p.key);
                      inputRef.current?.focus();
                    }}
                  >
                    <Codicon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <input
            ref={fileInput}
            type="file"
            hidden
            multiple
            accept={PICTURE_TYPES.join(',')}
            onChange={(e) => {
              addPictures(chatId, [...(e.target.files ?? [])]);
              // The same file can be picked again.
              e.target.value = '';
              inputRef.current?.focus();
            }}
          />
          <textarea
            ref={inputRef}
            className="scroll"
            rows={1}
            value={text}
            placeholder={label}
            aria-label={label}
            aria-autocomplete="list"
            aria-controls={open ? listId : undefined}
            aria-activedescendant={open ? `${listId}-${choice}` : undefined}
            onChange={(e) => change(e.target.value, e.target.selectionStart)}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
          />
          <div className="chat-input-bar">
            <div className="chat-targets scroll" role="group" aria-label="Who should answer">
              <button
                type="button"
                className="chat-target chat-slash"
                title="Add pictures. You can also paste them, or drop them here."
                aria-label="Add pictures"
                onClick={() => fileInput.current?.click()}
              >
                <Codicon name="attach" />
              </button>
              <button
                type="button"
                className="chat-target chat-slash"
                title="Commands. You can also type / in an empty box."
                aria-label="Commands"
                disabled={text !== '' && text !== '/'}
                onClick={() => {
                  setDismissed(-1);
                  put('/');
                }}
              >
                /
              </button>
              {names.length > 0 && (
                <button
                  type="button"
                  className="chat-target"
                  aria-pressed={everyone}
                  title="Ask every bot"
                  onClick={() => toggle('all')}
                >
                  <Codicon name="organization" />
                  All
                </button>
              )}
              {names.length > 0 &&
                bots.map((b) => {
                  const asked = everyone || said.some((m) => m.name === b.name);
                  const byDefault = said.length === 0 && b.name === main;
                  const busy = workingBotIds.includes(b.id);
                  const next = queued.includes(b.id);
                  let title = byDefault
                    ? `${b.name} answers when you pick nobody`
                    : `Ask ${b.name}`;
                  if (busy) title += `. ${b.name} is working now and answers after that.`;
                  else if (next) title += `. ${b.name} is waiting for a turn.`;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`chat-target ${byDefault ? 'default' : ''}`}
                      aria-pressed={asked}
                      title={title}
                      onClick={() => toggle(b.name)}
                    >
                      <BotBadge botId={b.id} name={b.name} />
                      {b.name}
                      {(busy || next) && (
                        <span
                          className={`status-dot ${busy ? 'working' : 'waiting'}`}
                          role="img"
                          aria-label={busy ? 'Working' : 'Waiting'}
                        />
                      )}
                    </button>
                  );
                })}
            </div>
            {working && (
              <button
                type="button"
                className="chat-round stop"
                title={workingBotIds.length > 1 ? 'Stop all bots' : 'Stop'}
                aria-label={workingBotIds.length > 1 ? 'Stop all bots' : 'Stop'}
                onClick={onStop}
              >
                <i aria-hidden />
              </button>
            )}
            {(!working || text.trim() || pictures.length > 0) && (
              <button
                type="button"
                className="chat-round send"
                disabled={!canSend}
                title={
                  uploading
                    ? 'Wait until the pictures are there'
                    : 'Send (Enter). Shift+Enter starts a new line.'
                }
                aria-label="Send"
                onClick={() => {
                  void send();
                  inputRef.current?.focus();
                }}
              >
                <Codicon name="arrow-up" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
