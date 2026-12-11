import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import {
  chatFolderMenuItems,
  continueChat,
  editChatDialog,
  pickChatFolder,
  sendChat,
  stopChat,
} from '../app/chatCommands';
import { newShell } from '../app/commands';
import { Codicon } from '../components/primitives';
import { IconButton } from '../components/views/common';
import { toAppError } from '../ipc/api';
import type { Bot, ChatDetail } from '../ipc/types';
import { useChatsStore } from '../stores/chats';
import { useUiStore } from '../stores/ui';
import { editorsIn, folderAccess } from './access';
import { Composer, type ComposerHandle } from './Composer';
import { LiveMessage, Message } from './Message';
import { BotBadge, ChatIcon, EditMark } from './parts';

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
  const live = useChatsStore((s) => s.live[chat.id]);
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
  }, [pinned, count, working, chat.workingBotId, live]);
  useEffect(() => {
    const el = logRef.current;
    if (!el || !pinned) return;
    const observer = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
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

  const writer = working ? bots.find((b) => b.id === chat.workingBotId) : undefined;
  const failed = chat.messages[count - 1]?.kind === 'error';

  return (
    <div
      className="chat"
      onPointerDownCapture={() => {
        lastPress.current = performance.now();
      }}
    >
      <ChatHeader chat={chat} bots={bots} onMention={bots.length > 1 ? mention : undefined} />
      <FolderBar chat={chat} bots={bots} />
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
                message={m}
                previous={chat.messages[i - 1]}
                names={names}
                fresh={Date.parse(m.at) > openedAt}
                onReply={bots.length > 1 ? mention : undefined}
              />
            ))}
            {writer && (
              <LiveMessage
                botId={writer.id}
                name={writer.name}
                live={live?.botId === writer.id ? live : undefined}
                names={names}
                next={chat.queuedBotIds.flatMap((id) => bots.find((b) => b.id === id)?.name ?? [])}
              />
            )}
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
          <span className="msg">{failed ? 'A bot could not answer.' : 'The bots are paused.'}</span>
          <button type="button" className="btn" onClick={() => void continueChat(chat.id)}>
            Continue
          </button>
        </div>
      )}
      <Composer
        ref={composer}
        chatId={chat.id}
        inputRef={inputRef}
        bots={bots}
        main={chat.kind === 'group' ? bots[0]?.name : undefined}
        workingBotId={working ? chat.workingBotId : null}
        queued={chat.queuedBotIds}
        label={`Message ${chat.name}`}
        working={working}
        onSend={(text) => {
          setPinned(true);
          return sendChat(chat.id, text);
        }}
        onStop={() => void stopChat(chat.id)}
      />
    </div>
  );
}

function ChatHeader({
  chat,
  bots,
  onMention,
}: {
  chat: ChatDetail;
  bots: Bot[];
  onMention?: (name: string) => void;
}) {
  const editors = editorsIn(chat.cwd, bots);
  return (
    <header className="chat-header">
      <span className="chat-header-icon">
        <ChatIcon kind={chat.kind} state="idle" />
      </span>
      <h2 title={chat.name}>{chat.name}</h2>
      <ul className="chat-bots" aria-label="Bots">
        {bots.map((b, i) => {
          const main = chat.kind === 'group' && bots.length > 1 && i === 0;
          const about = `${b.name}${main ? ' (main bot)' : ''}\nAccount ${b.profile}`;
          return (
            <li key={b.id}>
              <button
                type="button"
                title={b.role ? `${about}\n${b.role}` : about}
                aria-label={onMention ? `Mention ${b.name}` : b.name}
                disabled={!onMention}
                onClick={() => onMention?.(b.name)}
              >
                <BotBadge botId={b.id} name={b.name} />
                <span>{b.name}</span>
                {editors.includes(b) && <EditMark title={`${b.name} can change files here`} />}
                {main && <Codicon name="star-full" title="Main bot" />}
                {chat.state === 'working' && chat.workingBotId === b.id && (
                  <span className="status-dot working" role="img" aria-label="Writing" />
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <IconButton icon="edit" label="Edit Chat..." onClick={() => editChatDialog(chat.id)} />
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
