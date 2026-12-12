import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { trapTab, useDialogFocus } from '../components/dialogs/focus';
import { Codicon } from '../components/primitives';
import { useChatsStore } from '../stores/chats';
import { useUiStore } from '../stores/ui';
import { messageTime } from './format';
import { BotBadge } from './parts';
import { picturesOf, usePicture } from './pictures';

/** A picture of a chat as large as the window, with the others one key away. */
export function Lightbox({ chatId, name: startName }: { chatId: string; name: string }) {
  const close = useUiStore((s) => s.closeDialog);
  const detail = useChatsStore((s) => s.details[chatId]);
  const turns = useChatsStore((s) => s.live[chatId]);
  const bots = useChatsStore((s) => s.bots);
  const pictures = useMemo(() => {
    const found = picturesOf(detail?.messages ?? [], turns, bots);
    // A picture of a task may be in no message any more.
    if (!found.some((p) => p.name === startName)) {
      const task = detail?.tasks.find((t) => t.images.includes(startName));
      const bot = bots.find((b) => b.id === task?.botId);
      if (task) found.push({ name: startName, botId: task.botId, author: bot?.name ?? '', at: '' });
    }
    return found;
  }, [detail, turns, bots, startName]);
  const [name, setName] = useState(startName);
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, '[data-autofocus]');

  const index = pictures.findIndex((p) => p.name === name);
  const shown = pictures[index];
  useEffect(() => {
    if (!shown) close();
  }, [shown, close]);
  if (!shown) return null;

  const go = (step: number) => {
    const next = pictures[index + step];
    if (next) setName(next.name);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'Home') go(-index);
    else if (e.key === 'End') go(pictures.length - 1 - index);
    else {
      trapTab(e, ref.current);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const arrow = (step: number, icon: string, label: string) => (
    <button
      type="button"
      className="lightbox-arrow"
      title={label}
      aria-label={label}
      // Not `disabled`: that would take the focus away at the last picture.
      aria-disabled={!pictures[index + step]}
      onClick={() => go(step)}
    >
      <Codicon name={icon} />
    </button>
  );

  return (
    <div
      ref={ref}
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`Picture from ${shown.author}`}
      onKeyDown={onKeyDown}
      onClick={(e) => {
        if (!(e.target as Element).closest('button, img')) close();
      }}
    >
      <div className="lightbox-bar">
        <BotBadge botId={shown.botId} name={shown.author} size="lg" />
        <b>{shown.author}</b>
        <span className="dim">{shown.at === null ? 'Just now' : messageTime(shown.at)}</span>
        <span className="count" role="status">
          {index + 1} of {pictures.length}
        </span>
        <button
          type="button"
          className="lightbox-close"
          title="Close (Esc)"
          aria-label="Close"
          data-autofocus
          onClick={close}
        >
          <Codicon name="close" />
        </button>
      </div>
      {arrow(-1, 'chevron-left', 'Previous picture')}
      <div className="lightbox-stage">
        <BigPicture key={shown.name} chatId={chatId} name={shown.name} author={shown.author} />
      </div>
      {arrow(1, 'chevron-right', 'Next picture')}
    </div>
  );
}

function BigPicture({ chatId, name, author }: { chatId: string; name: string; author: string }) {
  const { picture, failed } = usePicture(chatId, name);
  if (picture) return <img src={picture.url} alt={`Picture from ${author}`} draggable={false} />;
  return (
    <span className="dim">
      {failed ? 'This picture was deleted, or could not be loaded.' : 'Loading...'}
    </span>
  );
}
