import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { trapTab, useDialogFocus } from '../components/dialogs/focus';
import { Codicon } from '../components/primitives';
import { useChatsStore } from '../stores/chats';
import { useUiStore } from '../stores/ui';
import { DrawOnPicture } from './DrawOnPicture';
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
  const [drawing, setDrawing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const drawButton = useRef<HTMLButtonElement>(null);
  useDialogFocus(ref, '[data-autofocus]');

  const index = pictures.findIndex((p) => p.name === name);
  // When a bot finishes, its picture is in no list until its message is there. Keep showing it.
  const found = pictures[index];
  const [known, setKnown] = useState(found);
  if (found && found !== known) setKnown(found);
  const shown = found ?? known;
  const { picture, failed } = usePicture(chatId, name);
  useEffect(() => {
    if (!shown) close();
  }, [shown, close]);
  if (!shown) return null;
  const canDraw = !!picture && !!detail;

  const go = (step: number) => {
    const next = pictures[index + step];
    if (next) setName(next.name);
  };

  const draw = (on: boolean) => {
    setDrawing(on);
    // Writing the request starts at once.
    if (on) setTimeout(() => ref.current?.querySelector('textarea')?.focus());
    else drawButton.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (drawing && e.key !== 'Escape') {
      trapTab(e, ref.current);
      return;
    }
    if (drawing) draw(false);
    else if (e.key === 'Escape') close();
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
      className={`lightbox ${drawing ? 'drawing' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={`Picture from ${shown.author}`}
      onKeyDown={onKeyDown}
      onClick={(e) => {
        // A drawing is not closed by a click next to it.
        if (!drawing && !(e.target as Element).closest('button, img')) close();
      }}
    >
      <div className="lightbox-bar">
        <BotBadge botId={shown.botId} name={shown.author} size="lg" />
        <b>{shown.author}</b>
        <span className="dim">{shown.at === null ? 'Just now' : messageTime(shown.at)}</span>
        <span className="count" role="status">
          {index >= 0 && `${index + 1} of ${pictures.length}`}
        </span>
        <button
          ref={drawButton}
          type="button"
          className="lightbox-draw"
          title={drawing ? 'Back to the pictures (Esc)' : 'Draw on the picture and ask for changes'}
          disabled={!canDraw}
          onClick={() => draw(!drawing)}
        >
          <Codicon name={drawing ? 'arrow-left' : 'edit'} />
          {drawing ? 'Back' : 'Draw'}
        </button>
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
      {drawing && picture && detail ? (
        <DrawOnPicture
          chat={detail}
          name={name}
          picture={picture}
          bots={detail.botIds.flatMap((id) => bots.find((b) => b.id === id) ?? [])}
          from={shown.botId}
          onSent={close}
        />
      ) : (
        <>
          {arrow(-1, 'chevron-left', 'Previous picture')}
          <div className="lightbox-stage">
            {picture ? (
              <img
                key={name}
                src={picture.url}
                alt={`Picture from ${shown.author}`}
                draggable={false}
              />
            ) : (
              <span className="dim">
                {failed ? 'This picture was deleted, or could not be loaded.' : 'Loading...'}
              </span>
            )}
          </div>
          {arrow(1, 'chevron-right', 'Next picture')}
        </>
      )}
    </div>
  );
}
