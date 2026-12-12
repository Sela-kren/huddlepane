/** Small pieces shared by the chat view, the sidebar, tabs and dialogs. */
import { chatStateLabel } from '../components/labels';
import { AccountBadge, Codicon } from '../components/primitives';
import type { ChatAsk, ChatKind, ChatState } from '../ipc/types';
import { botColor, useChatsStore } from '../stores/chats';

export function BotBadge({
  botId,
  name,
  size,
  working = false,
}: {
  botId: string | null;
  name: string;
  size?: 'lg';
  /** Put a moving ring around it. */
  working?: boolean;
}) {
  const color = useChatsStore((s) => botColor(s.bots, botId));
  const badge = <AccountBadge name={name} color={color} size={size} />;
  return working ? <span className="chat-ring">{badge}</span> : badge;
}

/** Marks a bot that may change files. */
export function EditMark({ title = 'Can change files' }: { title?: string }) {
  return (
    <span className="chat-edit-mark" role="img" aria-label={title} title={title}>
      <Codicon name="edit" />
    </span>
  );
}

/** Marks a bot that may run commands. */
export function RunMark({ title = 'Can run commands, asks you first' }: { title?: string }) {
  return (
    <span className="chat-edit-mark" role="img" aria-label={title} title={title}>
      <Codicon name="terminal" />
    </span>
  );
}

/** Marks a bot that may search the web. */
export function SearchMark() {
  const title = 'Can search the web';
  return (
    <span className="chat-edit-mark skills" role="img" aria-label={title} title={title}>
      <Codicon name="globe" />
    </span>
  );
}

/** Marks a bot that may use MCP servers or skills. */
export function ToolsMark({ title, servers }: { title: string; servers: boolean }) {
  return (
    <span
      className={`chat-edit-mark ${servers ? '' : 'skills'}`}
      role="img"
      aria-label={title}
      title={title}
    >
      <Codicon name="tools" />
    </span>
  );
}

/** Working, paused or in need of the user; nothing when the chat is idle. */
export function ChatStateDot({ state, asks }: { state: ChatState; asks: readonly ChatAsk[] }) {
  if (state === 'idle' && asks.length === 0) return null;
  const label = chatStateLabel({ state, asks });
  return (
    <span
      className={`status-dot ${state === 'working' && asks.length === 0 ? 'working' : 'waiting'}`}
      role="img"
      aria-label={label}
      title={label}
    />
  );
}

export function ChatIcon({
  kind,
  state = 'idle',
  asks = [],
}: {
  kind: ChatKind;
  state?: ChatState;
  asks?: readonly ChatAsk[];
}) {
  return (
    <>
      <Codicon name={kind === 'group' ? 'organization' : 'comment'} />
      <ChatStateDot state={state} asks={asks} />
    </>
  );
}
