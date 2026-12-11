/** Small pieces shared by the chat view, the sidebar, tabs and dialogs. */
import { CHAT_STATE_LABELS } from '../components/labels';
import { AccountBadge, Codicon } from '../components/primitives';
import type { ChatKind, ChatState } from '../ipc/types';
import { botColor, useChatsStore } from '../stores/chats';

export function BotBadge({
  botId,
  name,
  size,
}: {
  botId: string | null;
  name: string;
  size?: 'lg';
}) {
  const color = useChatsStore((s) => botColor(s.bots, botId));
  return <AccountBadge name={name} color={color} size={size} />;
}

/** Marks a bot that may change files. */
export function EditMark({ title = 'Can change files' }: { title?: string }) {
  return (
    <span className="chat-edit-mark" role="img" aria-label={title} title={title}>
      <Codicon name="edit" />
    </span>
  );
}

/** Working or paused; nothing when the chat is idle. */
export function ChatStateDot({ state }: { state: ChatState }) {
  if (state === 'idle') return null;
  return (
    <span
      className={`status-dot ${state === 'working' ? 'working' : 'waiting'}`}
      role="img"
      aria-label={CHAT_STATE_LABELS[state]}
      title={CHAT_STATE_LABELS[state]}
    />
  );
}

export function ChatIcon({ kind, state }: { kind: ChatKind; state: ChatState }) {
  return (
    <>
      <Codicon name={kind === 'group' ? 'organization' : 'comment'} />
      <ChatStateDot state={state} />
    </>
  );
}
