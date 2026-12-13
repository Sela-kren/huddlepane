import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

import { Codicon } from '../components/primitives';
import type { Bot } from '../ipc/types';
import { BotBadge } from './parts';

/** Badges on the button before the rest is only counted. */
const MAX_BADGES = 3;

/**
 * Who should answer: one button that takes the same room for two bots and for
 * twenty, and opens a list to pick from.
 */
export function BotPicker({
  bots,
  asked,
  everyone,
  main,
  workingBotIds,
  queued,
  onToggle,
  onClose,
}: {
  bots: readonly Bot[];
  /** Names of the bots in the message. */
  asked: readonly string[];
  /** The message is for all of them. */
  everyone: boolean;
  /** The bot that answers when nobody is picked. */
  main: string | undefined;
  workingBotIds: readonly string[];
  queued: readonly string[];
  /** Ask a bot, or `all`, or no longer. */
  onToggle: (name: string) => void;
  /** Closed from the keyboard or with its button: back to writing. */
  onClose: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const rows = list.current;
    (rows?.querySelector<HTMLElement>('[aria-checked="true"]') ?? rows?.querySelector('button'))
      // The first one picked, or the top of the list.
      ?.focus();
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  const close = () => {
    setOpen(false);
    onClose();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    const rows = [...(list.current?.querySelectorAll('button') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    let to = -1;
    if (e.key === 'ArrowDown') to = (at + 1) % rows.length;
    else if (e.key === 'ArrowUp') to = (at <= 0 ? rows.length : at) - 1;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = rows.length - 1;
    if (to < 0) return;
    e.preventDefault();
    rows[to]?.focus();
  };

  const picked = bots.filter((b) => asked.includes(b.name));
  const first = picked.length > 0 ? picked : bots.filter((b) => b.name === main);
  let label = first[0]?.name ?? 'Pick a bot';
  if (everyone) label = 'All bots';
  else if (picked.length > 1) label = `${picked.length} bots`;
  const who = everyone ? 'Every bot' : first.map((b) => b.name).join(', ');

  return (
    <div
      ref={ref}
      className="bot-picker"
      onKeyDown={open ? onKeyDown : undefined}
      onBlur={(e) => {
        // Tab leads out of the list.
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        className={`chat-target bot-picker-button ${everyone || picked.length > 0 ? 'picked' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`Who should answer: ${who || 'nobody yet'}`}
        title={who ? `${who} will answer. Click to pick who does.` : 'Pick who should answer'}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {everyone ? (
          <Codicon name="organization" />
        ) : (
          first.length > 0 && (
            <span className="bot-picker-badges">
              {first.slice(0, MAX_BADGES).map((b) => (
                <BotBadge key={b.id} botId={b.id} name={b.name} />
              ))}
            </span>
          )
        )}
        <span className="bot-picker-label">{label}</span>
        <Codicon name="chevron-down" />
      </button>
      {open && (
        <div
          ref={list}
          id={id}
          className="bot-picker-list scroll"
          role="menu"
          aria-label="Who should answer"
        >
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={everyone}
            className="bot-picker-row"
            onClick={() => onToggle('all')}
          >
            <span className="bot-picker-all">
              <Codicon name="organization" />
            </span>
            <span className="bot-picker-name">All bots</span>
            {everyone && <Codicon name="check" />}
          </button>
          {bots.map((b) => {
            const on = everyone || asked.includes(b.name);
            const busy = workingBotIds.includes(b.id);
            const next = !busy && queued.includes(b.id);
            let about = '';
            if (busy) about = 'working';
            else if (next) about = 'up next';
            else if (b.name === main) about = 'answers when you pick nobody';
            return (
              <button
                key={b.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                className="bot-picker-row"
                title={busy ? `${b.name} is working now and answers after that.` : undefined}
                onClick={() => onToggle(b.name)}
              >
                <BotBadge botId={b.id} name={b.name} />
                <span className="bot-picker-name">{b.name}</span>
                {about && (
                  <span className="bot-picker-about">
                    {(busy || next) && (
                      <span className={`status-dot ${busy ? 'working' : 'waiting'}`} aria-hidden />
                    )}
                    {about}
                  </span>
                )}
                {on && <Codicon name="check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
