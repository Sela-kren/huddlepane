import { useMemo } from 'react';

import { stopChat } from '../app/chatCommands';
import { Codicon } from '../components/primitives';
import type { Bot, ChatDetail } from '../ipc/types';
import { botColor, useChatsStore } from '../stores/chats';
import { contextLabel, contextNow } from './context';
import { isBusy, nowLabel, teamOf, waitLabel, type TeamMember } from './team';
import { Elapsed } from './Ticker';

/**
 * Right above the message box: one line for each bot at work, like the line
 * Claude Code shows there, and what comes next.
 */
export function WorkLines({
  chat,
  bots,
  onShow,
}: {
  chat: ChatDetail;
  bots: readonly Bot[];
  /** Show what a bot is writing. */
  onShow: (botId: string) => void;
}) {
  const turns = useChatsStore((s) => s.live[chat.id]);
  const team = useMemo(() => teamOf(chat, bots, turns), [chat, bots, turns]);
  const busy = team.filter((m) => isBusy(m.status));
  const next = team.filter((m) => m.status === 'waiting' || (m.again && chat.state === 'working'));
  if (busy.length === 0) return null;
  return (
    <div className="work">
      <ul className="chat-column scroll" aria-label="Bots at work">
        {busy.map((m) => (
          <WorkLine key={m.bot.id} chat={chat} bots={bots} member={m} onShow={onShow} />
        ))}
        {next.length > 0 && (
          <li className="work-next">Next: {next.map((m) => m.bot.name).join(', ')}</li>
        )}
      </ul>
    </div>
  );
}

function WorkLine({
  chat,
  bots,
  member: { bot, status, turn },
  onShow,
}: {
  chat: ChatDetail;
  bots: readonly Bot[];
  member: TeamMember;
  onShow: (botId: string) => void;
}) {
  const color = useChatsStore((s) => botColor(s.bots, bot.id));
  const working = status === 'working';
  const context = contextNow(chat.contexts[bot.id], turn?.context);
  let doing = `${nowLabel(turn)}…`;
  if (status === 'asking') doing = 'Waiting for you to allow something';
  else if (status === 'held') doing = waitLabel(turn, bots);
  return (
    <li className={`work-line ${status}`}>
      <button
        type="button"
        className="work-show"
        title={`${bot.name}: ${doing}`}
        onClick={() => onShow(bot.id)}
      >
        {working ? (
          <span
            className="work-star"
            style={{ color: `color-mix(in srgb, ${color ?? 'var(--dim)'} 70%, var(--fg))` }}
            aria-hidden
          />
        ) : (
          <Codicon name={status === 'asking' ? 'bell-dot' : 'clock'} />
        )}
        <b>{bot.name}</b>
        <span className={working ? 'doing chat-shimmer' : 'doing'}>{doing}</span>
        <span className="work-facts">
          {turn && <Elapsed since={turn.startedAt} />}
          {context && <span className="work-context">{contextLabel(context)}</span>}
        </span>
      </button>
      <button
        type="button"
        className="work-stop"
        title={`Stop ${bot.name}`}
        aria-label={`Stop ${bot.name}`}
        onClick={() => void stopChat(chat.id, bot.id)}
      >
        <Codicon name="debug-stop" />
      </button>
    </li>
  );
}
