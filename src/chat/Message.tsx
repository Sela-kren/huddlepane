import { memo, useState } from 'react';

import { continueChat } from '../app/chatCommands';
import { Codicon } from '../components/primitives';
import type { BotStep, ChatMessage } from '../ipc/types';
import type { LiveTurn } from '../stores/live';
import { CopyButton } from './CopyButton';
import { formatDuration, messageTime, workedFor } from './format';
import { MessageText } from './MessageText';
import { BotBadge } from './parts';
import { MessagePictures } from './PictureTiles';
import { stepIcon, stepLabel, stepSummary } from './steps';
import { Elapsed } from './Ticker';

/** Messages of one author within this time share a name line. */
const SAME_TURN_MS = 5 * 60_000;

/** What the bot looked at and changed: one line that opens into a list. */
function Steps({
  steps,
  now = false,
  ms,
}: {
  steps: readonly BotStep[];
  /** The last one is still going on. */
  now?: boolean;
  /** How long it all took. */
  ms?: number;
}) {
  const [open, setOpen] = useState(false);
  const last = steps[steps.length - 1];
  if (!last) return null;
  const done = [workedFor(ms), stepSummary(steps)].filter(Boolean).join('. ');
  return (
    <div className="chat-steps-box">
      <button
        type="button"
        className="chat-steps-line"
        aria-expanded={open}
        title={now ? stepLabel(last, true, true) : undefined}
        onClick={() => setOpen(!open)}
      >
        <Codicon name={now ? stepIcon(last) : 'checklist'} />
        <span className={now ? 'chat-shimmer' : undefined}>
          {now ? stepLabel(last, true) : done}
        </span>
        <Codicon name={open ? 'chevron-down' : 'chevron-right'} />
      </button>
      {open && (
        <ul className="chat-steps-list">
          {steps.map((s, i) => (
            <li
              key={i}
              className={s.failed ? 'failed' : undefined}
              title={stepLabel(s, false, true)}
            >
              <Codicon name={stepIcon(s)} />
              <span>{stepLabel(s)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Lets a bot that failed answer again, also while others are working. */
export function TryAgain({ chatId, botId, name }: { chatId: string; botId: string; name: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn secondary try-again"
      title={`Let ${name} answer again`}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void continueChat(chatId, botId).finally(() => setBusy(false));
      }}
    >
      Try Again
    </button>
  );
}

export const Message = memo(function Message({
  chatId,
  message: m,
  previous,
  names,
  fresh,
  retry = false,
  onReply,
}: {
  chatId: string;
  message: ChatMessage;
  previous: ChatMessage | undefined;
  names: readonly string[];
  /** Arrived while the chat is open. */
  fresh: boolean;
  /** An error that its bot has not got over yet. */
  retry?: boolean;
  /** Mention the author. Left out when there is nobody else to address. */
  onReply?: (name: string) => void;
}) {
  if (m.kind === 'notice') return <div className="chat-notice">{m.text}</div>;
  if (m.kind === 'error') {
    return (
      <div className="chat-error inline-error" data-bot={m.botId ?? undefined}>
        <Codicon name="error" />
        <div>
          <b>{m.name} could not answer.</b> {m.text}
        </div>
        {retry && m.botId && <TryAgain chatId={chatId} botId={m.botId} name={m.name} />}
      </div>
    );
  }
  const time = messageTime(m.at);
  if (m.kind === 'user') {
    return (
      <article className={`chat-msg mine ${fresh ? 'fresh' : ''}`} aria-label={`You, ${time}`}>
        <MessagePictures chatId={chatId} names={m.images ?? []} author="you" />
        {m.text && (
          <div className="chat-bubble">
            <MessageText text={m.text} names={names} />
          </div>
        )}
        <div className="chat-actions">
          <time dateTime={m.at}>{time}</time>
          {m.text && <CopyButton text={m.text} label="Copy Message" />}
        </div>
      </article>
    );
  }
  const follows =
    previous?.kind === 'bot' &&
    previous.botId === m.botId &&
    Date.parse(m.at) - Date.parse(previous.at) < SAME_TURN_MS;
  const steps = m.steps ?? [];
  return (
    <article
      className={`chat-msg bot ${follows ? 'follows' : ''}`}
      data-bot={m.botId ?? undefined}
      aria-label={`${m.name}, ${time}`}
    >
      {!follows && (
        <>
          <span className="chat-avatar">
            <BotBadge botId={m.botId} name={m.name} size="lg" />
          </span>
          <div className="chat-meta">
            <span className="chat-author">{m.name}</span>
            <time dateTime={m.at}>{time}</time>
          </div>
        </>
      )}
      <div className="chat-text">
        <Steps steps={steps} ms={m.ms} />
        <MessageText text={m.text} names={names} markdown />
        <MessagePictures chatId={chatId} names={m.images ?? []} author={m.name} />
        <div className="chat-actions">
          <CopyButton text={m.text} label="Copy Message" />
          {onReply && (
            <button
              type="button"
              className="chat-action"
              title={`Reply to ${m.name}`}
              aria-label={`Reply to ${m.name}`}
              onClick={() => onReply(m.name)}
            >
              <Codicon name="reply" />
            </button>
          )}
          {m.ms !== undefined && steps.length === 0 && (
            <span className="chat-took">{formatDuration(Math.max(1000, m.ms))}</span>
          )}
        </div>
      </div>
    </article>
  );
});

/** The reply a bot is working on right now. */
export const LiveMessage = memo(function LiveMessage({
  chatId,
  botId,
  name,
  turn,
  names,
  waiting,
}: {
  chatId: string;
  botId: string;
  name: string;
  turn: LiveTurn | undefined;
  names: readonly string[];
  /** What it has to wait for, if anything. */
  waiting: string;
}) {
  const text = turn?.text ?? '';
  const steps = turn?.steps ?? [];
  const using = !turn?.writing && !waiting && steps.length > 0;
  return (
    // The whole reply is announced once it is done, not at every word.
    <article
      className="chat-msg bot live"
      data-bot={botId}
      aria-live="off"
      aria-label={`${name} is working`}
    >
      <span className="chat-avatar">
        <BotBadge botId={botId} name={name} size="lg" working />
      </span>
      <div className="chat-meta">
        <span className="chat-author">{name}</span>
        {turn && <Elapsed since={turn.startedAt} />}
      </div>
      <div className={`chat-text ${turn?.writing ? 'writing' : ''}`}>
        <Steps steps={steps} now={using} />
        {text && <MessageText text={text} names={names} markdown />}
        {waiting && (
          <div className="chat-waiting">
            <Codicon name="clock" />
            {waiting}
          </div>
        )}
        <MessagePictures chatId={chatId} names={turn?.images ?? []} author={name} />
      </div>
    </article>
  );
});
