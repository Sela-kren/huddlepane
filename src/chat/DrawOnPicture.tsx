import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

import { sendChat } from '../app/chatCommands';
import { reportError } from '../app/commands';
import { Codicon } from '../components/primitives';
import { chatImageAdd } from '../ipc/api';
import type { Bot, ChatDetail } from '../ipc/types';
import { base64 } from './attach';
import { BotPicker } from './BotPicker';
import {
  change,
  exportCanvas,
  isWorthIt,
  MARK_COLORS,
  marksOf,
  NO_MARKS,
  paint,
  placeOf,
  requestText,
  step,
  textSize,
  toPicture,
  type History,
  type Mark,
  type MarkTool,
  type Point,
} from './markup';
import { findMentions, toggleMention } from './mentions';
import type { LoadedPicture } from './pictures';

const TOOLS: readonly { id: MarkTool; icon: string; label: string }[] = [
  { id: 'pen', icon: 'edit', label: 'Pen' },
  { id: 'arrow', icon: 'arrow-right', label: 'Arrow' },
  { id: 'box', icon: 'chrome-maximize', label: 'Box' },
  { id: 'circle', icon: 'circle-large', label: 'Circle' },
  { id: 'text', icon: 'text-size', label: 'Text' },
];

interface Draft {
  history: History;
  text: string;
  /** Mentions of the bots that should answer. */
  to: string;
}

/** What was drawn and not sent yet, so that closing the picture does not lose it. */
const drafts = new Map<string, Draft>();

/** The tool and colour last used. */
const last: { tool: MarkTool; color: string } = { tool: 'pen', color: MARK_COLORS[0].value };

const focusIt = (el: HTMLElement | null) => el?.focus();

/** A text being typed on the picture. */
interface Typing {
  at: Point;
  left: number;
  top: number;
  size: number;
}

/** Draw on a picture and send it to a bot with a request. */
export function DrawOnPicture({
  chat,
  name,
  picture,
  bots,
  from,
  onSent,
}: {
  chat: ChatDetail;
  name: string;
  picture: LoadedPicture;
  /** The bots of the chat. */
  bots: readonly Bot[];
  /** The bot that made the picture. It is asked unless another one is picked. */
  from: string | null;
  onSent: () => void;
}) {
  const key = `${chat.id}/${name}`;
  const names = bots.length > 1 ? bots.map((b) => b.name) : [];
  const [draft, setDraft] = useState<Draft>(() => {
    const maker = bots.find((b) => b.id === from)?.name;
    const to = maker && names.length > 0 ? `@${maker} ` : '';
    return drafts.get(key) ?? { history: NO_MARKS, text: '', to };
  });
  const [tool, setTool] = useState(last.tool);
  const [color, setColor] = useState(last.color);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  /** The mark under the pointer. The ref is never behind, the state shows it. */
  const drawing = useRef<Mark | null>(null);
  const [current, setCurrent] = useState<Mark | null>(null);
  const [typing, setTyping] = useState<Typing | null>(null);
  const [busy, setBusy] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const { history, text, to } = draft;
  const marks = marksOf(history);

  const update = (patch: (d: Draft) => Partial<Draft>) =>
    setDraft((d) => {
      const next = { ...d, ...patch(d) };
      drafts.set(key, next);
      return next;
    });
  const add = (mark: Mark) =>
    update((d) => ({ history: change(d.history, [...marksOf(d.history), mark]) }));
  const go = (by: -1 | 1) => update((d) => ({ history: step(d.history, by) }));

  useEffect(() => {
    let gone = false;
    const img = new Image();
    img.src = picture.url;
    img.decode().then(
      () => !gone && setImage(img),
      (err: unknown) => reportError(err, 'Could not open the picture'),
    );
    return () => {
      gone = true;
    };
  }, [picture.url]);

  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (ctx && image) paint(ctx, image, picture, current ? [...marks, current] : marks);
  }, [image, picture, marks, current]);

  const pointOf = (e: PointerEvent): Point => {
    const r = e.currentTarget.getBoundingClientRect();
    return toPicture({ x: e.clientX - r.left, y: e.clientY - r.top }, r, picture);
  };

  /** Put the text that is being typed on the picture. */
  const finishText = () => {
    const value = label.current?.value ?? '';
    if (!typing) return;
    setTyping(null);
    const mark: Mark = { tool: 'text', color, points: [typing.at], text: value };
    if (isWorthIt(mark, picture)) add(mark);
    box.current?.focus();
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || busy) return;
    // The focus stays in the request, so that drawing and writing can take turns.
    e.preventDefault();
    if (typing) {
      finishText();
      return;
    }
    const at = pointOf(e);
    if (tool === 'text') {
      const r = e.currentTarget.getBoundingClientRect();
      const around = stage.current?.getBoundingClientRect();
      const { left, top, scale } = placeOf(r, picture);
      setTyping({
        at,
        left: r.left - (around?.left ?? 0) + left + at.x * scale,
        top: r.top - (around?.top ?? 0) + top + at.y * scale,
        size: textSize(picture) * scale,
      });
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = { tool, color, points: [at] };
    setCurrent(drawing.current);
  };

  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const mark = drawing.current;
    if (!mark) return;
    const start = mark.tool === 'pen' ? mark.points : mark.points.slice(0, 1);
    drawing.current = { ...mark, points: [...start, pointOf(e)] };
    setCurrent(drawing.current);
  };

  const onPointerUp = () => {
    const mark = drawing.current;
    drawing.current = null;
    setCurrent(null);
    if (mark && isWorthIt(mark, picture)) add(mark);
  };

  const canSend = !busy && !typing && !!image && (text.trim() !== '' || marks.length > 0);

  const send = async () => {
    const el = canvas.current;
    if (!canSend || !el) return;
    setBusy(true);
    try {
      // With nothing on it, the picture itself says it.
      const sent =
        marks.length > 0 ? await chatImageAdd(chat.id, await base64(await exportCanvas(el))) : name;
      if (await sendChat(chat.id, requestText(to, text), [sent])) {
        drafts.delete(key);
        onSent();
        return;
      }
    } catch (err) {
      reportError(err, 'Could not send the picture');
    }
    setBusy(false);
  };

  // Wherever the focus is. In a text, the keys undo what was typed.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const el = e.target;
      if ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && el.value) return;
      const k = e.key.toLowerCase();
      if (k !== 'z' && k !== 'y') return;
      e.preventDefault();
      const by = k === 'y' || e.shiftKey ? 1 : -1;
      setDraft((d) => {
        const next = { ...d, history: step(d.history, by) };
        drafts.set(key, next);
        return next;
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [key]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    void send();
  };

  const said = findMentions(to, names);
  return (
    <>
      <div ref={stage} className="lightbox-stage">
        <canvas
          ref={canvas}
          width={picture.width}
          height={picture.height}
          className={tool === 'text' ? 'text' : undefined}
          role="img"
          aria-label="The picture to draw on"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
        {typing && (
          <input
            key={`${typing.left} ${typing.top}`}
            ref={(el) => {
              label.current = el;
              focusIt(el);
            }}
            className="markup-text"
            aria-label="Text on the picture"
            style={{
              left: typing.left,
              top: typing.top,
              maxWidth: `calc(100% - ${typing.left}px)`,
              fontSize: typing.size,
              color,
            }}
            onBlur={finishText}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') finishText();
              else if (e.key === 'Escape') {
                setTyping(null);
                box.current?.focus();
              } else return;
              e.preventDefault();
              e.stopPropagation();
            }}
          />
        )}
      </div>
      <div className="markup">
        <div className="markup-tools" role="toolbar" aria-label="Drawing">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              title={t.label}
              aria-label={t.label}
              aria-pressed={tool === t.id}
              onClick={() => {
                last.tool = t.id;
                setTool(t.id);
              }}
            >
              <Codicon name={t.icon} />
            </button>
          ))}
          <i aria-hidden />
          {MARK_COLORS.map((c) => (
            <button
              key={c.value}
              type="button"
              className="swatch"
              title={c.name}
              aria-label={c.name}
              aria-pressed={color === c.value}
              onClick={() => {
                last.color = c.value;
                setColor(c.value);
              }}
            >
              <span style={{ background: c.value }} />
            </button>
          ))}
          <i aria-hidden />
          <button
            type="button"
            title="Undo (Ctrl+Z)"
            aria-label="Undo"
            aria-disabled={history.at === 0}
            onClick={() => go(-1)}
          >
            <Codicon name="discard" />
          </button>
          <button
            type="button"
            title="Redo (Ctrl+Y)"
            aria-label="Redo"
            aria-disabled={history.at === history.states.length - 1}
            onClick={() => go(1)}
          >
            <Codicon name="redo" />
          </button>
          <button
            type="button"
            title="Clear the drawing"
            aria-label="Clear the drawing"
            aria-disabled={marks.length === 0}
            onClick={() => {
              if (marks.length > 0) update((d) => ({ history: change(d.history, []) }));
            }}
          >
            <Codicon name="trash" />
          </button>
        </div>
        <div className="chat-column">
          <div className="chat-input">
            <textarea
              ref={box}
              className="scroll"
              data-autofocus
              rows={2}
              value={text}
              placeholder="What should change?"
              aria-label="What should change?"
              readOnly={busy}
              onChange={(e) => {
                const { value } = e.target;
                update(() => ({ text: value }));
              }}
              onKeyDown={onKeyDown}
            />
            <div className="chat-input-bar">
              <div className="chat-targets">
                {names.length > 0 && (
                  <BotPicker
                    bots={bots}
                    asked={said.flatMap((m) => m.name ?? [])}
                    everyone={said.some((m) => m.name === null)}
                    main={chat.kind === 'group' ? bots[0]?.name : undefined}
                    workingBotIds={chat.workingBotIds}
                    queued={chat.queuedBotIds}
                    onToggle={(who) => update((d) => ({ to: toggleMention(d.to, who, names) }))}
                    onClose={() => box.current?.focus()}
                  />
                )}
              </div>
              <button
                type="button"
                className="chat-round send"
                disabled={!canSend}
                title="Send the picture with your request (Enter)"
                aria-label="Send"
                onClick={() => void send()}
              >
                <Codicon
                  name={busy ? 'loading' : 'arrow-up'}
                  className={busy ? 'codicon-modifier-spin' : ''}
                />
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
