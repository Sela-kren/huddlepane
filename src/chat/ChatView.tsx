import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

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
import type { Bot, ChatDetail, ChatMessage } from '../ipc/types';
import { useChatsStore } from '../stores/chats';
import { useUiStore } from '../stores/ui';
import { editorsIn, folderAccess } from './access';
import { Composer } from './Composer';
import { messageTime } from './format';
import { MessageText } from './MessageText';
import { BotBadge, ChatIcon, EditMark } from './parts';

/** How close to the end (px) still counts as "at the bottom". */
const NEAR_BOTTOM = 40;
/** Messages of one author within this time share a name line. */
const SAME_TURN_MS = 5 * 60_000;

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
  }, [pinned, count, working, chat.workingBotId]);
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
      <ChatHeader chat={chat} bots={bots} />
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
          {count === 0 && <EmptyChat chat={chat} bots={bots} />}
          {chat.messages.map((m, i) => (
            <Message key={m.id} message={m} previous={chat.messages[i - 1]} names={names} />
          ))}
          {writer && (
            <div className="chat-typing">
              <BotBadge botId={writer.id} name={writer.name} size="lg" />
              {writer.name} is writing
              <span className="chat-dots" aria-hidden>
                <i />
                <i />
                <i />
              </span>
            </div>
          )}
        </div>
        {!pinned && count > seen && (
          <button type="button" className="btn chat-jump" onClick={() => setPinned(true)}>
            <Codicon name="arrow-down" />
            New messages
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
        chatId={chat.id}
        inputRef={inputRef}
        label={`Message ${chat.name}`}
        names={bots.length > 1 ? names : []}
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

function ChatHeader({ chat, bots }: { chat: ChatDetail; bots: Bot[] }) {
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
            <li key={b.id} title={b.role ? `${about}\n${b.role}` : about}>
              <BotBadge botId={b.id} name={b.name} />
              <span>{b.name}</span>
              {editors.includes(b) && <EditMark title={`${b.name} can change files here`} />}
              {main && <Codicon name="star-full" title="Main bot" />}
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

function EmptyChat({ chat, bots }: { chat: ChatDetail; bots: Bot[] }) {
  const [first, second] = bots;
  let help;
  if (chat.kind === 'group') {
    help = (
      <p>
        Write <b>@{second?.name ?? first?.name ?? 'name'}</b> to ask one bot, or <b>@all</b> to ask
        everyone. With no @, {first?.name ?? 'the main bot'} answers.
      </p>
    );
  } else if (second) {
    help = (
      <p>
        Give {first?.name} and {second.name} a topic. They take turns, and you can join in any time.
      </p>
    );
  } else {
    help = <p>Say hello to {first?.name ?? 'your bot'}.</p>;
  }
  return (
    <div className="chat-empty">
      <div className="row">
        {bots.map((b) => (
          <BotBadge key={b.id} botId={b.id} name={b.name} size="lg" />
        ))}
      </div>
      {help}
    </div>
  );
}

function Message({
  message: m,
  previous,
  names,
}: {
  message: ChatMessage;
  previous: ChatMessage | undefined;
  names: readonly string[];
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
  const mine = m.kind === 'user';
  const time = messageTime(m.at);
  const follows =
    previous?.kind === m.kind &&
    previous.botId === m.botId &&
    Date.parse(m.at) - Date.parse(previous.at) < SAME_TURN_MS;
  return (
    <article
      className={`chat-msg ${mine ? 'mine' : ''} ${follows ? 'follows' : ''}`}
      aria-label={`${mine ? 'You' : m.name}, ${time}`}
    >
      {!mine && (
        <span className="chat-avatar">
          {!follows && <BotBadge botId={m.botId} name={m.name} size="lg" />}
        </span>
      )}
      <div className="chat-body">
        {!follows && (
          <div className="chat-meta">
            {!mine && <span className="chat-author">{m.name}</span>}
            <time dateTime={m.at}>{time}</time>
          </div>
        )}
        <div className="chat-bubble">
          <MessageText text={m.text} names={names} />
        </div>
      </div>
    </article>
  );
}
