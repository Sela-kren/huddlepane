import { memo, useState } from 'react';

import { Codicon } from '../components/primitives';
import type { BotStep, ChatLiveEvent, ChatMessage } from '../ipc/types';
import { CopyButton } from './CopyButton';
import { messageTime } from './format';
import { MessageText } from './MessageText';
import { BotBadge } from './parts';
import { stepIcon, stepLabel, stepSummary } from './steps';

/** Messages of one author within this time share a name line. */
const SAME_TURN_MS = 5 * 60_000;

/** What the bot looked at and changed: one line that opens into a list. */
function Steps({ steps, now = false }: { steps: readonly BotStep[]; now?: boolean }) {
  const [open, setOpen] = useState(false);
  const last = steps[steps.length - 1];
  if (!last) return null;
  return (
    <div className="chat-steps-box">
      <button
        type="button"
        className="chat-steps-line"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Codicon name={now ? stepIcon(last) : 'checklist'} />
        <span className={now ? 'chat-shimmer' : undefined}>
          {now ? stepLabel(last, true) : stepSummary(steps)}
        </span>
        <Codicon name={open ? 'chevron-down' : 'chevron-right'} />
      </button>
      {open && (
        <ul className="chat-steps-list">
          {steps.map((s, i) => (
            <li key={i} className={s.failed ? 'failed' : undefined}>
              <Codicon name={stepIcon(s)} />
              <span>{stepLabel(s)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export const Message = memo(function Message({
  message: m,
  previous,
  names,
  fresh,
  onReply,
}: {
  message: ChatMessage;
  previous: ChatMessage | undefined;
  names: readonly string[];
  /** Arrived while the chat is open. */
  fresh: boolean;
  /** Mention the author. Left out when there is nobody else to address. */
  onReply?: (name: string) => void;
}) {
  if (m.kind === 'notice') return <div className="chat-notice">{m.text}</div>;
  if (m.kind === 'error') {
    return (
      <div className="chat-error inline-error">
        <Codicon name="error" />
        <div>
          <b>{m.name} could not answer.</b> {m.text}
        </div>
      </div>
    );
  }
  const time = messageTime(m.at);
  if (m.kind === 'user') {
    return (
      <article className={`chat-msg mine ${fresh ? 'fresh' : ''}`} aria-label={`You, ${time}`}>
        <div className="chat-bubble">
          <MessageText text={m.text} names={names} />
        </div>
        <div className="chat-actions">
          <time dateTime={m.at}>{time}</time>
          <CopyButton text={m.text} label="Copy Message" />
        </div>
      </article>
    );
  }
  const follows =
    previous?.kind === 'bot' &&
    previous.botId === m.botId &&
    Date.parse(m.at) - Date.parse(previous.at) < SAME_TURN_MS;
  return (
    <article
      className={`chat-msg bot ${follows ? 'follows' : ''}`}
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
        <Steps steps={m.steps ?? []} />
        <MessageText text={m.text} names={names} markdown />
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
        </div>
      </div>
    </article>
  );
});

/** The reply a bot is writing right now. */
export function LiveMessage({
  botId,
  name,
  live,
  names,
  next,
}: {
  botId: string;
  name: string;
  live: ChatLiveEvent | undefined;
  names: readonly string[];
  /** Names of the bots that speak after this one. */
  next: readonly string[];
}) {
  const text = live?.text ?? '';
  const steps = live?.steps ?? [];
  return (
    // The whole reply is announced once it is done, not at every word.
    <article className="chat-msg bot live" aria-live="off" aria-label={`${name} is writing`}>
      <span className="chat-avatar">
        <BotBadge botId={botId} name={name} size="lg" />
      </span>
      <div className="chat-meta">
        <span className="chat-author">{name}</span>
        {next.length > 0 && <span className="chat-next">Next: {next.join(', ')}</span>}
      </div>
      <div className="chat-text">
        <Steps steps={steps} now={!text} />
        {text ? (
          <MessageText text={text} names={names} markdown />
        ) : (
          steps.length === 0 && <span className="chat-shimmer">Thinking...</span>
        )}
      </div>
    </article>
  );
}
