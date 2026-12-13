import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';

import {
  chatFolderMenuItems,
  continueChat,
  editChatDialog,
  pickChatFolder,
  runSlash,
  sendChat,
  stopChat,
} from '../app/chatCommands';
import { newShell } from '../app/commands';
import { Codicon } from '../components/primitives';
import { IconButton } from '../components/views/common';
import { toAppError } from '../ipc/api';
import type { Bot, ChatAsk, ChatDetail } from '../ipc/types';
import { Sash } from '../panes/Sash';
import { useChatsStore } from '../stores/chats';
import { writersOf, type LiveTurn } from '../stores/live';
import { useUiStore } from '../stores/ui';
import { editorsIn, folderAccess, runnersIn, toolNames, usesServers } from './access';
import { AskCard } from './AskCard';
import { addPictures } from './attach';
import { Composer, type ComposerHandle } from './Composer';
import { useFileDrop } from './drop';
import { LiveMessage, Message } from './Message';
import { BotBadge, ChatIcon, EditMark, RunMark, ToolsMark } from './parts';
import {
  PANEL_FITS,
  PANEL_WIDTH,
  panelWidth,
  saveFolded,
  savePanel,
  useFoldStore,
  usePanelStore,
} from './panel';
import { parseSlash } from './slash';
import { failuresOf, teamOf, waitLabel } from './team';
import { TeamPanel } from './TeamPanel';
import { WorkLines } from './WorkLines';
import { brainAbout } from './brain';

/** How close to the end (px) still counts as "at the bottom". */
const NEAR_BOTTOM = 40;

/** A chat in a workspace tab: messages and the box to write one. */
export function ChatView({ chatId, focused }: { chatId: string; focused: boolean }) {
  const detail = useChatsStore((s) => s.details[chatId]);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    useChatsStore
      .getState()
      .loadDetail(chatId)
      .then(() => setError(null))
      .catch((err: unknown) => setError(toAppError(err).message));
  }, [chatId, attempt]);

  if (detail) return <ChatPane chat={detail} focused={focused} />;
  return (
    <div className="chat">
      {error && (
        <div className="chat-empty" role="alert">
          <p>Could not load this chat. {error}</p>
          <button type="button" className="btn secondary" onClick={() => setAttempt((n) => n + 1)}>
            Try Again
          </button>
        </div>
      )}
    </div>
  );
}

function ChatPane({ chat, focused }: { chat: ChatDetail; focused: boolean }) {
  const allBots = useChatsStore((s) => s.bots);
  const bots = useMemo(
    () =>
      chat.botIds.flatMap((id) => {
        const bot = allBots.find((b) => b.id === id);
        return bot ? [bot] : [];
      }),
    [chat.botIds, allBots],
  );
  const names = useMemo(() => bots.map((b) => b.name), [bots]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composer = useRef<ComposerHandle>(null);
  const mention = useCallback((name: string) => composer.current?.mention(name), []);
  const [openedAt] = useState(() => Date.now());
  const lastPress = useRef(0);

  useEffect(() => {
    if (!focused) return;
    // Deferred, like terminals, so a closing dialog does not steal focus back.
    const t = setTimeout(() => {
      const ui = useUiStore.getState();
      if (ui.dialog || ui.paletteOpen || ui.menu || ui.renaming) return;
      // A press inside the chat chose its own focus (or starts a text selection).
      if (performance.now() - lastPress.current < 300) return;
      if (document.activeElement?.closest('.sidebar input, .sidebar select')) return;
      inputRef.current?.focus();
    }, 0);
    return () => clearTimeout(t);
  }, [focused]);

  // Stay at the newest message unless the user scrolled up to read.
  const logRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const [seen, setSeen] = useState(0);
  const working = chat.state === 'working';
  const count = chat.messages.length;
  useLayoutEffect(() => {
    const el = logRef.current;
    if (el && pinned) el.scrollTop = el.scrollHeight;
  }, [pinned, count]);
  useEffect(() => {
    const el = logRef.current;
    if (!el || !pinned) return;
    // Text that grows and pictures that arrive move the end too.
    const observer = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [pinned]);
  const onScroll = () => {
    const el = logRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
    if (bottom !== pinned) {
      setPinned(bottom);
      setSeen(count);
    }
  };

  // The team panel lies next to the conversation, or over it when there is no room.
  const rootRef = useRef<HTMLDivElement>(null);
  const teamButton = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(0);
  const panel = usePanelStore();
  const folded = useFoldStore((s) => s.folded);
  const [drawer, setDrawer] = useState(false);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const fits = width >= PANEL_FITS;
  const panelOpen = width > 0 && (fits ? panel.open : drawer);
  const closeDrawer = () => {
    setDrawer(false);
    teamButton.current?.focus();
  };
  const toggleTeam = () => {
    if (fits) savePanel({ open: !panel.open });
    else setDrawer(!drawer);
  };

  const [tasksShown, setTasksShown] = useState(0);
  const showTasks = () => {
    if (fits) savePanel({ open: true });
    else setDrawer(true);
    setTasksShown((n) => n + 1);
  };
  const plan = () => {
    if (!fits) setDrawer(false);
    const main = bots[0]?.name;
    if (main) composer.current?.prepend(`@${main} plan this and split it into tasks: `);
  };

  const drop = useFileDrop((files) => addPictures(chat.id, files));

  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  /** Scroll to the newest message of a bot and point it out. */
  const showBot = (botId: string) => {
    if (!fits && drawer) closeDrawer();
    const log = logRef.current;
    const found = log?.querySelectorAll(`[data-bot="${CSS.escape(botId)}"]`);
    const el = found?.[found.length - 1];
    if (!log || !el) return;
    // Not `scrollIntoView`: that moves the whole window too.
    log.scrollTop += el.getBoundingClientRect().top - log.getBoundingClientRect().top - 16;
    clearTimeout(flashTimer.current);
    log.querySelector('.flash')?.classList.remove('flash');
    el.classList.add('flash');
    flashTimer.current = setTimeout(() => el.classList.remove('flash'), 1600);
  };

  const failed = chat.messages[count - 1]?.kind === 'error';
  const failedNow = useMemo(() => failuresOf(teamOf(chat, bots)), [chat, bots]);

  return (
    <div
      ref={rootRef}
      className="chat"
      onPointerDownCapture={() => {
        lastPress.current = performance.now();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || fits || !drawer) return;
        e.preventDefault();
        closeDrawer();
      }}
      onPaste={(e) => {
        if ((e.target as Element).closest('.task-form')) return;
        const { files, types } = e.clipboardData;
        // Office programs add a picture of the text that was copied.
        if (files.length === 0 || types.includes('text/plain')) return;
        e.preventDefault();
        addPictures(chat.id, [...files]);
        inputRef.current?.focus();
      }}
      {...drop.handlers}
    >
      {drop.over && (
        <div className="chat-drop">
          <Codicon name="file-media" />
          Drop pictures here
        </div>
      )}
      <ChatHeader chat={chat} bots={bots} onMention={bots.length > 1 ? mention : undefined}>
        <TeamButton
          ref={teamButton}
          working={chat.workingBotIds.length}
          asking={chat.asks.length > 0}
          total={bots.length}
          open={panelOpen}
          onClick={toggleTeam}
        />
      </ChatHeader>
      <FolderBar chat={chat} bots={bots} />
      <div className="chat-body">
        <div className="chat-main">
          <div className="chat-log-wrap">
            <div
              ref={logRef}
              className="chat-log scroll"
              role="log"
              aria-label={`Messages of ${chat.name}`}
              tabIndex={0}
              onScroll={onScroll}
            >
              <div className="chat-column">
                {count === 0 && (
                  <EmptyChat
                    chat={chat}
                    bots={bots}
                    onPick={(text) => composer.current?.insert(text)}
                  />
                )}
                {chat.messages.map((m, i) => (
                  <Message
                    key={m.id}
                    chatId={chat.id}
                    message={m}
                    previous={chat.messages[i - 1]}
                    names={names}
                    fresh={Date.parse(m.at) > openedAt}
                    retry={failedNow.has(m.id)}
                    onReply={bots.length > 1 ? mention : undefined}
                  />
                ))}
                <LiveMessages chat={chat} bots={bots} names={names} />
              </div>
            </div>
            {!pinned && (
              <button
                type="button"
                className={`chat-jump ${count > seen ? 'new' : ''}`}
                title="Go to the newest message"
                onClick={() => setPinned(true)}
              >
                <Codicon name="arrow-down" />
                {count > seen ? (
                  'New messages'
                ) : (
                  <span className="sr-only">Go to the newest message</span>
                )}
              </button>
            )}
          </div>
          {chat.state === 'paused' && (
            <div className="chat-paused" role="status">
              <Codicon name="debug-pause" />
              <span className="msg">
                {failed ? 'A bot could not answer.' : 'The bots are paused.'}
              </span>
              <button type="button" className="btn" onClick={() => void continueChat(chat.id)}>
                Continue
              </button>
            </div>
          )}
          <WorkLines chat={chat} bots={bots} folded={folded} onFold={saveFolded} onShow={showBot} />
          <Composer
            ref={composer}
            chatId={chat.id}
            inputRef={inputRef}
            bots={bots}
            main={chat.kind === 'group' ? bots[0]?.name : undefined}
            workingBotIds={chat.workingBotIds}
            queued={chat.queuedBotIds}
            label={`Message ${chat.name}`}
            working={working}
            onSend={(text, images) => {
              const command = parseSlash(
                text,
                bots.map((b) => b.name),
              );
              if (command) return runSlash(chat.id, command, showTasks);
              setPinned(true);
              return sendChat(chat.id, text, images);
            }}
            onStop={() => void stopChat(chat.id)}
          />
        </div>
        {panelOpen && fits && (
          <div className="team-dock" style={{ width: panelWidth(panel.width, width) }}>
            <Sash
              orientation="vertical"
              style={{ left: 0 }}
              label="Resize the team panel"
              onStart={() => panelWidth(panel.width, width)}
              onMove={(start, delta) =>
                usePanelStore.setState({ width: panelWidth(start - delta, width) })
              }
              onEnd={() => savePanel({})}
              onReset={() => savePanel({ width: PANEL_WIDTH })}
            />
            <TeamPanel
              chat={chat}
              bots={bots}
              onShow={showBot}
              onPlan={plan}
              showTasks={tasksShown}
            />
          </div>
        )}
        {panelOpen && !fits && (
          <>
            <div className="team-scrim" aria-hidden onPointerDown={closeDrawer} />
            <div className="team-drawer">
              <TeamPanel
                chat={chat}
                bots={bots}
                onShow={showBot}
                onPlan={plan}
                showTasks={tasksShown}
                onClose={closeDrawer}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function hasNews(turn: LiveTurn | undefined): boolean {
  return !!turn && (turn.text !== '' || turn.steps.length > 0 || turn.images.length > 0);
}

/** What the bots are writing. Apart, so that only this renders at every word. */
function LiveMessages({
  chat,
  bots,
  names,
}: {
  chat: ChatDetail;
  bots: Bot[];
  names: readonly string[];
}) {
  const turns = useChatsStore((s) => s.live[chat.id]);
  const find = (id: string) => bots.find((b) => b.id === id) ?? [];
  const writers = writersOf(chat, turns).flatMap(find);
  const asks = (botId: string) => chat.asks.filter((a) => a.botId === botId);
  const card = (a: ChatAsk) => (
    <AskCard
      key={a.id}
      chatId={chat.id}
      ask={a}
      name={bots.find((b) => b.id === a.botId)?.name ?? 'A bot'}
    />
  );
  return (
    <>
      {writers.map((b) => (
        <Fragment key={b.id}>
          {/* Until there is something to see, its line above the message box says enough. */}
          {hasNews(turns?.[b.id]) && (
            <LiveMessage
              chatId={chat.id}
              botId={b.id}
              name={b.name}
              turn={turns?.[b.id]}
              names={names}
              waiting={waitLabel(turns?.[b.id], bots)}
            />
          )}
          {asks(b.id).map(card)}
        </Fragment>
      ))}
      {chat.asks.filter((a) => !writers.some((b) => b.id === a.botId)).map(card)}
    </>
  );
}

/** Shows and hides the team panel; tells how many bots are working. */
function TeamButton({
  ref,
  working,
  asking,
  total,
  open,
  onClick,
}: {
  ref: Ref<HTMLButtonElement>;
  working: number;
  /** A bot waits for the user. */
  asking: boolean;
  total: number;
  open: boolean;
  onClick: () => void;
}) {
  const label = open ? 'Hide the team' : 'Show the team';
  let busy = working ? `${working} of ${total} working` : '';
  if (asking) busy += ', needs you';
  return (
    <button
      ref={ref}
      type="button"
      className="icon-btn team-button"
      title={busy ? `${label} (${busy})` : label}
      aria-label={busy ? `Team, ${busy}` : 'Team'}
      aria-expanded={open}
      onClick={onClick}
    >
      {working > 0 && (
        <>
          <span className={`status-dot ${asking ? 'waiting' : 'working'}`} aria-hidden />
          <span>{working}</span>
        </>
      )}
      <Codicon name={open ? 'layout-sidebar-right' : 'layout-sidebar-right-off'} />
    </button>
  );
}

/** More bots than this show as badges only, so that all of them fit. */
const MANY_BOTS = 4;

function ChatHeader({
  chat,
  bots,
  onMention,
  children,
}: {
  chat: ChatDetail;
  bots: Bot[];
  onMention?: (name: string) => void;
  /** More buttons. */
  children?: ReactNode;
}) {
  const editors = editorsIn(chat.cwd, bots);
  const runners = runnersIn(chat.cwd, bots);
  return (
    <header className="chat-header">
      <span className="chat-header-icon">
        <ChatIcon kind={chat.kind} />
      </span>
      <h2 title={chat.name}>{chat.name}</h2>
      <ul className={bots.length > MANY_BOTS ? 'chat-bots many' : 'chat-bots'} aria-label="Bots">
        {bots.map((b, i) => {
          const main = chat.kind === 'group' && bots.length > 1 && i === 0;
          const tools = toolNames(b);
          const asking = chat.asks.some((a) => a.botId === b.id);
          const label = onMention ? `Mention ${b.name}` : b.name;
          let about = `${b.name}${main ? ' (main bot)' : ''}\nAccount ${b.profile}\n${brainAbout(b)}`;
          if (b.canSearch) about += '\nCan search the web';
          return (
            <li key={b.id}>
              <button
                type="button"
                title={b.role ? `${about}\n${b.role}` : about}
                aria-label={tools ? `${label}, can use ${tools}` : label}
                disabled={!onMention}
                onClick={() => onMention?.(b.name)}
              >
                <BotBadge botId={b.id} name={b.name} />
                <span>{b.name}</span>
                {editors.includes(b) && <EditMark title={`${b.name} can change files here`} />}
                {runners.includes(b) && (
                  <RunMark title={`${b.name} can run commands here, asks you first`} />
                )}
                {tools && (
                  <ToolsMark title={`${b.name} can use ${tools}`} servers={usesServers(b)} />
                )}
                {main && <Codicon name="star-full" title="Main bot" />}
                {chat.workingBotIds.includes(b.id) && (
                  <span
                    className={`status-dot ${asking ? 'waiting' : 'working'}`}
                    role="img"
                    aria-label={asking ? 'Waiting for you' : 'Working'}
                  />
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <IconButton icon="edit" label="Edit Chat..." onClick={() => editChatDialog(chat.id)} />
      {children}
    </header>
  );
}

/** Where the bots work, like the path of a terminal. */
function FolderBar({ chat, bots }: { chat: ChatDetail; bots: Bot[] }) {
  const { cwd } = chat;
  const busy = chat.state === 'working';
  if (!cwd) {
    return (
      <div className="chat-folder-bar">
        <Codicon name="folder" />
        <span className="none">No folder</span>
        <button
          type="button"
          className="link"
          disabled={busy}
          onClick={() => void pickChatFolder(chat.id)}
        >
          Open Folder...
        </button>
      </div>
    );
  }
  // The end of a path says most, so a long one is cut before its last folder.
  const cut = Math.max(cwd.replace(/[\\/]+$/, '').search(/[\\/][^\\/]*$/), 0);
  return (
    <div className="chat-folder-bar">
      <button
        type="button"
        className="chat-folder"
        title={`${cwd}\n${folderAccess(bots)}`}
        aria-label={`Folder ${cwd}`}
        aria-haspopup="menu"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          useUiStore.getState().openMenu({
            x: r.left,
            y: r.bottom + 2,
            items: chatFolderMenuItems(chat.id),
            returnFocus: e.currentTarget,
          });
        }}
      >
        <Codicon name="folder" />
        <span className="start">{cwd.slice(0, cut)}</span>
        <span className="end">{cwd.slice(cut)}</span>
        <Codicon name="chevron-down" />
      </button>
      <IconButton
        icon="terminal"
        label="Open Terminal Here"
        onClick={() => void newShell(undefined, cwd)}
      />
    </div>
  );
}

const IDEAS_IN_FOLDER = [
  { icon: 'book', text: 'Explain what this project does' },
  { icon: 'bug', text: 'Look for bugs in this project' },
  { icon: 'lightbulb', text: 'Suggest what to improve next' },
];
const IDEAS = [
  { icon: 'lightbulb', text: 'Help me think through an idea' },
  { icon: 'checklist', text: 'Make a step by step plan for ' },
  { icon: 'comment-discussion', text: 'Give me the pros and cons of ' },
];

function EmptyChat({
  chat,
  bots,
  onPick,
}: {
  chat: ChatDetail;
  bots: Bot[];
  onPick: (text: string) => void;
}) {
  const [first, second] = bots;
  const ideas = chat.cwd ? IDEAS_IN_FOLDER : IDEAS;
  let help;
  if (chat.kind === 'group' && second) {
    help = (
      <>
        Write <b>@{second.name}</b> to ask one bot, or <b>@all</b> to ask everyone. With no @,{' '}
        {first?.name} answers.
      </>
    );
  } else if (second) {
    help = `Give ${first?.name} and ${second.name} a topic. They take turns, and you can join in any time.`;
  } else {
    help = first?.role || `Say hello to ${first?.name ?? 'your bot'}.`;
  }
  return (
    <div className="chat-empty">
      <div className="chat-faces">
        {bots.map((b) => (
          <BotBadge key={b.id} botId={b.id} name={b.name} size="lg" />
        ))}
      </div>
      <h3>What should we work on?</h3>
      <p>{help}</p>
      <div className="chat-ideas">
        {ideas.map((idea) => (
          <button key={idea.text} type="button" onClick={() => onPick(idea.text)}>
            <Codicon name={idea.icon} />
            {idea.text.trim()}
          </button>
        ))}
      </div>
    </div>
  );
}
