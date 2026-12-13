/** What each bot of a chat is doing, for the team panel. */
import type { Bot, BotStep, ChatAsk, ChatDetail, ChatMessage } from '../ipc/types';
import { writersOf, type LiveTurn, type LiveTurns } from '../stores/live';
import { stepLabel } from './steps';

export type BotStatus =
  'asking' | 'held' | 'working' | 'waiting' | 'paused' | 'error' | 'done' | 'new';

export const BOT_STATUS: Record<BotStatus, { label: string; icon: string }> = {
  asking: { label: 'Waiting for you', icon: 'bell-dot' },
  held: { label: 'Waiting', icon: 'clock' },
  working: { label: 'Working', icon: 'loading' },
  waiting: { label: 'Waiting', icon: 'clock' },
  paused: { label: 'Paused', icon: 'debug-pause' },
  error: { label: 'Error', icon: 'error' },
  done: { label: 'Done', icon: 'pass' },
  new: { label: 'Not started', icon: 'circle-outline' },
};

export interface TeamMember {
  bot: Bot;
  status: BotStatus;
  /** The turn it is working on. Not known until its first live event. */
  turn: LiveTurn | undefined;
  /** Its newest message or error. */
  last: ChatMessage | undefined;
  /** It is working and gets another turn after that. */
  again: boolean;
  /** What it asks the user. */
  asks: ChatAsk[];
}

/** Ids of the errors that are the last word of a bot which is not working: it can try again. */
export function failuresOf(team: readonly TeamMember[]): Set<string> {
  return new Set(team.flatMap((m) => (m.status === 'error' && m.last ? [m.last.id] : [])));
}

/** In the middle of a turn, though it may have to wait. */
export function isBusy(status: BotStatus): boolean {
  return status === 'working' || status === 'asking' || status === 'held';
}

type Chat = Pick<
  ChatDetail,
  'botIds' | 'workingBotIds' | 'queuedBotIds' | 'state' | 'messages' | 'asks'
>;

/** The bots of a chat, in its order. */
export function teamOf(chat: Chat, bots: readonly Bot[], turns?: LiveTurns): TeamMember[] {
  const newest = new Map<string, ChatMessage>();
  for (const m of chat.messages) {
    if (m.botId && (m.kind === 'bot' || m.kind === 'error')) newest.set(m.botId, m);
  }
  const working = new Set(writersOf(chat, turns));
  return bots.map((bot) => {
    const last = newest.get(bot.id);
    const queued = chat.queuedBotIds.includes(bot.id);
    const asks = chat.asks.filter((a) => a.botId === bot.id);
    let status: BotStatus = last ? 'done' : 'new';
    if (asks.length > 0) status = 'asking';
    else if (working.has(bot.id)) status = turns?.[bot.id]?.waiting ? 'held' : 'working';
    else if (last?.kind === 'error') status = 'error';
    else if (queued) status = chat.state === 'paused' ? 'paused' : 'waiting';
    return {
      bot,
      status,
      turn: turns?.[bot.id],
      last,
      again: isBusy(status) && queued,
      asks,
    };
  });
}

/** `1 needs you`, `2 of 5 working`, or what else there is to say about the team. */
export function teamLine(team: readonly TeamMember[]): string {
  const count = (status: BotStatus) => team.filter((m) => m.status === status).length;
  const asking = count('asking');
  if (asking)
    return team.length === 1 ? 'Needs you' : `${asking} ${asking === 1 ? 'needs' : 'need'} you`;
  const working = count('working') + count('held');
  if (working) return team.length === 1 ? 'Working' : `${working} of ${team.length} working`;
  if (count('paused')) return 'Paused';
  return '';
}

/** What a bot waits for: `Waiting for Ann to finish in blender`. Empty when it does not. */
export function waitLabel(
  turn: Pick<LiveTurn, 'waiting'> | undefined,
  bots: readonly Pick<Bot, 'id' | 'name'>[],
): string {
  if (!turn?.waiting) return '';
  const { botId, tool } = turn.waiting;
  const name = bots.find((b) => b.id === botId)?.name ?? 'another bot';
  return `Waiting for ${name} to finish in ${tool}`;
}

/** Bots that wait for the same thing, such as Blender. */
export interface Waiters {
  why: string;
  bots: Bot[];
}

/** The bots that have to wait in the middle of a turn, by what they wait for. */
export function waitersOf(team: readonly TeamMember[], bots: readonly Bot[]): Waiters[] {
  const out: Waiters[] = [];
  for (const { bot, status, turn } of team) {
    if (status !== 'held') continue;
    const why = waitLabel(turn, bots);
    const same = out.find((w) => w.why === why);
    if (same) same.bots.push(bot);
    else out.push({ why, bots: [bot] });
  }
  return out;
}

/** What a bot does this moment: `Reading src/a.ts`. `full`: see `stepLabel`. */
export function nowLabel(turn: LiveTurn | undefined, full = false): string {
  if (!turn) return 'Thinking';
  if (turn.writing) return 'Writing';
  const last = turn.steps[turn.steps.length - 1];
  return last ? stepLabel(last, true, full) : 'Thinking';
}

/** The steps before the one that `nowLabel` tells about. */
export function pastSteps(turn: LiveTurn | undefined): readonly BotStep[] {
  if (!turn) return [];
  return turn.writing ? turn.steps : turn.steps.slice(0, -1);
}
