import { useMemo } from 'react';

import { stopChat } from '../app/chatCommands';
import { Codicon } from '../components/primitives';
import type { Bot, ChatDetail } from '../ipc/types';
import { botColor, useChatsStore } from '../stores/chats';
import { contextLabel, contextNow } from './context';
import { spinnerOf, useDoing } from './flavor';
import {
  isBusy,
  nowLabel,
  teamOf,
  waitersOf,
  waitLabel,
  type TeamMember,
  type Waiters,
} from './team';
import { Elapsed } from './Ticker';

/** Names on a line that several bots share. */
const MAX_NAMES = 3;

/**
 * Right above the message box: one line for each bot at work, like the line
 * Claude Code shows there, and what comes next. Folded, they are one row of
 * names.
 */
export function WorkLines({
  chat,
  bots,
  folded,
  onFold,
  onShow,
}: {
  chat: ChatDetail;
  bots: readonly Bot[];
  /** One row of names, instead of a line for each bot. */
  folded: boolean;
  onFold: (folded: boolean) => void;
  /** Show what a bot is writing. */
  onShow: (botId: string) => void;
}) {
  const turns = useChatsStore((s) => s.live[chat.id]);
  const team = useMemo(() => teamOf(chat, bots, turns), [chat, bots, turns]);
  const busy = team.filter((m) => isBusy(m.status));
  // Those at work come first, so that they show without scrolling.
  const active = busy.filter((m) => m.status !== 'held');
  const waiting = waitersOf(team, bots);
  const next = team.filter((m) => m.status === 'waiting' || (m.again && chat.state === 'working'));
  if (busy.length === 0) return null;
  const placeOf = (m: TeamMember) => team.indexOf(m);
  const fold = folded ? 'Show what each bot is doing' : 'Show the bots in one row';
  return (
    <div className="work">
      <div className="chat-column work-box">
        {folded ? (
          <ul className="work-row" aria-label="Bots at work">
            {[...active, ...busy.filter((m) => m.status === 'held')].map((m) => (
              <WorkName key={m.bot.id} member={m} place={placeOf(m)} bots={bots} onShow={onShow} />
            ))}
            {next.length > 0 && (
              <li className="work-more" title={`Next: ${next.map((m) => m.bot.name).join(', ')}`}>
                {next.length} next
              </li>
            )}
          </ul>
        ) : (
          <ul className="work-list scroll" aria-label="Bots at work">
            {active.map((m) => (
              <WorkLine key={m.bot.id} chat={chat} member={m} place={placeOf(m)} onShow={onShow} />
            ))}
            {waiting.map((w) => (
              <WaitLine key={w.why} chatId={chat.id} waiting={w} onShow={onShow} />
            ))}
            {next.length > 0 && (
              <li className="work-next">Next: {next.map((m) => m.bot.name).join(', ')}</li>
            )}
          </ul>
        )}
        <button
          type="button"
          className="work-fold"
          title={fold}
          aria-label={fold}
          aria-expanded={!folded}
          onClick={() => onFold(!folded)}
        >
          <Codicon name={folded ? 'chevron-up' : 'chevron-down'} />
        </button>
      </div>
    </div>
  );
}

/** The moving sign of a bot at work, in its colour. */
function Spinner({ botId, place }: { botId: string; place: number }) {
  const color = useChatsStore((s) => botColor(s.bots, botId));
  return (
    <span
      className={`work-spin ${spinnerOf(place)}`}
      style={{ color: `color-mix(in srgb, ${color ?? 'var(--dim)'} 70%, var(--fg))` }}
      aria-hidden
    />
  );
}

/** A bot in the folded row: its sign and its name. */
function WorkName({
  member: { bot, status, turn },
  place,
  bots,
  onShow,
}: {
  member: TeamMember;
  place: number;
  bots: readonly Bot[];
  onShow: (botId: string) => void;
}) {
  let about = nowLabel(turn, true);
  if (status === 'asking') about = 'Waiting for you to allow something';
  else if (status === 'held') about = waitLabel(turn, bots);
  return (
    <li className={`work-name ${status}`}>
      <button type="button" title={`${bot.name}: ${about}`} onClick={() => onShow(bot.id)}>
        {status === 'working' ? (
          <Spinner botId={bot.id} place={place} />
        ) : (
          <Codicon name={status === 'asking' ? 'bell-dot' : 'clock'} />
        )}
        <b>{bot.name}</b>
      </button>
    </li>
  );
}

/** Everyone who waits for the same thing, in one line. */
function WaitLine({
  chatId,
  waiting: { why, bots },
  onShow,
}: {
  chatId: string;
  waiting: Waiters;
  onShow: (botId: string) => void;
}) {
  const [first] = bots;
  if (!first) return null;
  const names = bots.slice(0, MAX_NAMES).map((b) => b.name);
  const all = bots.map((b) => b.name).join(', ');
  const more = bots.length - names.length;
  return (
    <li className="work-line held">
      <button
        type="button"
        className="work-show"
        title={`${all}: ${why}`}
        onClick={() => onShow(first.id)}
      >
        <Codicon name="clock" />
        <b>
          {names.join(', ')}
          {more > 0 && ` +${more}`}
        </b>
        <span className="doing">{why}</span>
      </button>
      {bots.length === 1 && <StopButton chatId={chatId} bot={first} />}
    </li>
  );
}

function StopButton({ chatId, bot }: { chatId: string; bot: Bot }) {
  return (
    <button
      type="button"
      className="work-stop"
      title={`Stop ${bot.name}`}
      aria-label={`Stop ${bot.name}`}
      onClick={() => void stopChat(chatId, bot.id)}
    >
      <Codicon name="debug-stop" />
    </button>
  );
}

function WorkLine({
  chat,
  member: { bot, status, turn },
  place,
  onShow,
}: {
  chat: ChatDetail;
  member: TeamMember;
  /** Which bot of the chat it is, counted from 0. */
  place: number;
  onShow: (botId: string) => void;
}) {
  const words = useDoing(turn, place);
  const working = status === 'working';
  const context = contextNow(chat.contexts[bot.id], turn?.context);
  const asking = status === 'asking' ? 'Waiting for you to allow something' : '';
  const doing = asking || `${words}…`;
  return (
    <li className={`work-line ${status}`}>
      <button
        type="button"
        className="work-show"
        title={`${bot.name}: ${asking || nowLabel(turn, true)}`}
        onClick={() => onShow(bot.id)}
      >
        {working ? <Spinner botId={bot.id} place={place} /> : <Codicon name="bell-dot" />}
        <b>{bot.name}</b>
        <span className={working ? 'doing chat-shimmer' : 'doing'}>{doing}</span>
        <span className="work-facts">
          {turn && <Elapsed since={turn.startedAt} />}
          {context && <span className="work-context">{contextLabel(context)}</span>}
        </span>
      </button>
      <StopButton chatId={chat.id} bot={bot} />
    </li>
  );
}
