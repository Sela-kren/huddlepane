import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { openBotMenu } from '../app/botMenu';
import { compactChat, openBotTerminal, stopChat } from '../app/chatCommands';
import { Codicon } from '../components/primitives';
import { IconButton } from '../components/views/common';
import type { Bot, BotContext, BotStep, ChatDetail } from '../ipc/types';
import { useChatsStore } from '../stores/chats';
import { AskCard } from './AskCard';
import { contextNow } from './context';
import { TryAgain } from './Message';
import { ContextMeter } from './ContextMeter';
import { formatDuration } from './format';
import { BotBadge } from './parts';
import { picturesOf } from './pictures';
import { PictureButton } from './PictureTiles';
import { stepIcon, stepLabel, stepSummary } from './steps';
import { TaskList } from './TaskList';
import {
  BOT_STATUS,
  isBusy,
  nowLabel,
  pastSteps,
  teamLine,
  teamOf,
  waitLabel,
  type TeamMember,
} from './team';
import { Ago, Elapsed } from './Ticker';
import { brainAbout, brainLabel } from './brain';

/** Steps of a working bot shown without being asked, the current one included. */
const FEW_STEPS = 3;
const MAX_PICTURES = 8;

/** Who is working on what, next to the conversation. */
export function TeamPanel({
  chat,
  bots,
  onShow,
  onPlan,
  onClose,
  showTasks,
}: {
  chat: ChatDetail;
  bots: readonly Bot[];
  /** Show the newest message of a bot. */
  onShow: (botId: string) => void;
  /** Ask the main bot of a group to plan the work. */
  onPlan: () => void;
  /** Every new number shows the tasks. */
  showTasks: number;
  /** Set when the panel lies over the conversation. */
  onClose?: () => void;
}) {
  const turns = useChatsStore((s) => s.live[chat.id]);
  const team = useMemo(() => teamOf(chat, bots, turns), [chat, bots, turns]);
  const pictures = useMemo(
    () => picturesOf(chat.messages, turns, bots).reverse(),
    [chat.messages, turns, bots],
  );
  const ref = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showTasks === 0) return;
    bodyRef.current?.scrollTo({ top: 0 });
    ref.current?.focus();
  }, [showTasks]);
  const over = onClose !== undefined;
  useEffect(() => {
    if (over) ref.current?.focus();
  }, [over]);

  const shown = pictures.slice(0, MAX_PICTURES);
  return (
    <aside ref={ref} className="team" aria-label="Team" tabIndex={-1}>
      <header className="team-head">
        <h3>Team</h3>
        <span className="team-line">{teamLine(team)}</span>
        {bots.length > 1 && Object.keys(chat.contexts).length > 0 && (
          <button
            type="button"
            className="link"
            title="Every bot shortens what it remembers, to use less of your limit"
            disabled={chat.state === 'working'}
            onClick={() => void compactChat(chat.id)}
          >
            Compact All
          </button>
        )}
        {onClose && <IconButton icon="close" label="Close" onClick={onClose} />}
      </header>
      <div ref={bodyRef} className="team-body scroll">
        {chat.kind === 'group' && <TaskList chat={chat} bots={bots} onPlan={onPlan} />}
        <ul className="team-cards">
          {team.map((m) => (
            <Card
              key={m.bot.id}
              chatId={chat.id}
              member={m}
              bots={bots}
              context={contextNow(chat.contexts[m.bot.id], m.turn?.context)}
              onShow={onShow}
            />
          ))}
        </ul>
        {shown.length > 0 && (
          <section className="team-pictures" aria-label="Pictures">
            <h4>
              Pictures <span className="count-badge">{pictures.length}</span>
            </h4>
            <div className="team-strip">
              {shown.map((p, i) => (
                <PictureButton
                  key={p.name}
                  chatId={chat.id}
                  name={p.name}
                  label={`Open a picture from ${p.author}`}
                  more={i === shown.length - 1 ? pictures.length - shown.length : 0}
                />
              ))}
            </div>
          </section>
        )}
      </div>
    </aside>
  );
}

function Card({
  chatId,
  member: { bot, status, turn, last, again, asks },
  bots,
  context,
  onShow,
}: {
  chatId: string;
  member: TeamMember;
  bots: readonly Bot[];
  context: BotContext | undefined;
  onShow: (botId: string) => void;
}) {
  const busy = isBusy(status);
  const working = status === 'working';
  const { label, icon } = BOT_STATUS[status];
  const waiting = status === 'held' ? waitLabel(turn, bots) : '';
  const steps = busy ? [] : (last?.steps ?? []);
  const picture = turn?.images[turn.images.length - 1];
  return (
    <li className={`team-card ${status}`}>
      <div className="team-top">
        <BotBadge botId={bot.id} name={bot.name} size="lg" working={working} />
        <div className="team-who">
          <button
            type="button"
            className="team-name"
            title={`Show the last message of ${bot.name}`}
            disabled={!last && !busy}
            onClick={() => onShow(bot.id)}
          >
            {bot.name}
          </button>
          <span className="team-account" title={`Account ${bot.profile}\n${brainAbout(bot)}`}>
            {bot.profile}
            {brainLabel(bot) && <span className="bot-brain-tag"> · {brainLabel(bot)}</span>}
          </span>
        </div>
        <div className="team-actions">
          <IconButton
            icon="terminal"
            label={`Talk to ${bot.name} in a terminal`}
            onClick={() => void openBotTerminal(chatId, bot.id)}
          />
          <IconButton
            icon="settings-gear"
            label={`${bot.name}: memory, model, effort and settings`}
            onClick={(e) => openBotMenu(e.currentTarget, chatId, bot, context, busy)}
          />
          {(busy || status === 'waiting') && (
            <IconButton
              icon="debug-stop"
              label={busy ? `Stop ${bot.name}` : `Do not let ${bot.name} answer`}
              onClick={() => void stopChat(chatId, bot.id)}
            />
          )}
        </div>
      </div>
      <div className="team-status">
        <Codicon name={icon} className={working ? 'codicon-modifier-spin' : ''} />
        <span className="word" title={waiting || undefined}>
          {waiting || label}
        </span>
        <span className="dim">
          {busy && turn && <Elapsed since={turn.startedAt} />}
          {status === 'done' && last && (
            <>
              <Ago at={last.at} />
              {last.ms !== undefined && `, took ${formatDuration(Math.max(1000, last.ms))}`}
            </>
          )}
          {status === 'error' && last && <Ago at={last.at} />}
        </span>
        {again && <span className="again">answers again after this</span>}
        {context && <ContextMeter name={bot.name} context={context} />}
      </div>
      {asks.map((a) => (
        <AskCard key={a.id} chatId={chatId} ask={a} name={bot.name} />
      ))}
      {status === 'held' ? null : busy ? (
        <WorkingSteps
          past={working ? pastSteps(turn) : (turn?.steps ?? [])}
          now={working ? nowLabel(turn) : ''}
          nowFull={working ? nowLabel(turn, true) : ''}
          step={working && turn && !turn.writing ? turn.steps[turn.steps.length - 1] : undefined}
          writing={turn?.writing ?? false}
        >
          {picture && (
            <div className="team-picture">
              <PictureButton
                chatId={chatId}
                name={picture}
                label={`Open the newest picture from ${bot.name}`}
              />
            </div>
          )}
        </WorkingSteps>
      ) : (
        <>
          {status === 'error' && last && (
            <div className="team-failed">
              <p className="team-error" title={last.text}>
                {last.text}
              </p>
              <TryAgain chatId={chatId} botId={bot.id} name={bot.name} />
            </div>
          )}
          <DoneSteps steps={steps} />
        </>
      )}
    </li>
  );
}

function StepRow({ step }: { step: BotStep }) {
  return (
    <li className={step.failed ? 'failed' : undefined} title={stepLabel(step, false, true)}>
      <Codicon name={stepIcon(step)} />
      <span>{stepLabel(step)}</span>
    </li>
  );
}

/** The steps so far and, at the bottom, what happens right now. */
function WorkingSteps({
  past,
  now,
  nowFull,
  step,
  writing,
  children,
}: {
  past: readonly BotStep[];
  /** May be empty. */
  now: string;
  /** `now` with the whole path or command. */
  nowFull: string;
  /** The step that `now` tells about. */
  step: BotStep | undefined;
  writing: boolean;
  /** Its newest picture, next to the steps. */
  children?: ReactNode;
}) {
  const [all, setAll] = useState(false);
  const hidden = all ? 0 : Math.max(0, past.length - (FEW_STEPS - 1));
  let icon = 'lightbulb';
  if (step) icon = stepIcon(step);
  else if (writing) icon = 'edit';
  return (
    <div className="team-steps team-now">
      <div>
        {past.length > FEW_STEPS - 1 && (
          <button type="button" className="link" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? 'Show fewer steps' : `Show all ${past.length + 1} steps`}
          </button>
        )}
        <ul className="team-list">
          {past.slice(hidden).map((s, i) => (
            <StepRow key={hidden + i} step={s} />
          ))}
          {now && (
            <li key={`now ${now}`} className="now" title={nowFull}>
              <Codicon name={icon} />
              <span className="chat-shimmer">{now}</span>
            </li>
          )}
        </ul>
      </div>
      {children}
    </div>
  );
}

/** What a bot did for its last answer: one line that opens into a list. */
function DoneSteps({ steps }: { steps: readonly BotStep[] }) {
  const [open, setOpen] = useState(false);
  if (steps.length === 0) return null;
  return (
    <div className="team-steps">
      <button
        type="button"
        className="team-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Codicon name={open ? 'chevron-down' : 'chevron-right'} />
        <span>{stepSummary(steps)}</span>
      </button>
      {open && (
        <ul className="team-list old scroll">
          {steps.map((s, i) => (
            <StepRow key={i} step={s} />
          ))}
        </ul>
      )}
    </div>
  );
}
