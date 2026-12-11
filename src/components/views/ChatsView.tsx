import {
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import {
  botMenuItems,
  chatMenuItems,
  confirmDeleteBot,
  confirmDeleteChat,
  editBotDialog,
  editChatDialog,
  newBotDialog,
  newChatDialog,
  openChatTab,
} from '../../app/chatCommands';
import { reportError } from '../../app/commands';
import { editorsIn } from '../../chat/access';
import { snippet } from '../../chat/format';
import { BotBadge, ChatStateDot, EditMark } from '../../chat/parts';
import type { Bot, ChatSummary } from '../../ipc/types';
import { beginSessionDrag } from '../../panes/dnd';
import { activeSessionOf, chatIdOfTab, chatTabId, findGroup } from '../../panes/tree';
import { isBotAccount, useChatsStore } from '../../stores/chats';
import { useLayoutStore } from '../../stores/layout';
import { useProfilesStore } from '../../stores/profiles';
import { useUiStore, type MenuEntry } from '../../stores/ui';
import { badgeText, useUnread } from '../../stores/unread';
import { CHAT_STATE_LABELS } from '../labels';
import { Codicon } from '../primitives';
import { IconButton, ViewTitle } from './common';

const COLLAPSED_KEY = 'agentdeck.chats.collapsed';

type SectionId = 'direct' | 'group' | 'bots';

type Row =
  | { type: 'section'; key: SectionId; label: string; count: number }
  | { type: 'chat'; key: string; chat: ChatSummary }
  | { type: 'bot'; key: string; bot: Bot };

function loadCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function buildRows(chats: ChatSummary[], bots: Bot[], collapsed: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  const section = (key: SectionId, label: string, items: Row[]) => {
    rows.push({ type: 'section', key, label, count: items.length });
    if (!collapsed.has(key)) rows.push(...items);
  };
  const chatRows = (kind: ChatSummary['kind']): Row[] =>
    chats
      .filter((c) => c.kind === kind)
      .map((chat) => ({ type: 'chat', key: `c:${chat.id}`, chat }));
  section('direct', 'Direct', chatRows('direct'));
  section('group', 'Groups', chatRows('group'));
  section(
    'bots',
    'Bots',
    bots.map((bot) => ({ type: 'bot', key: `b:${bot.id}`, bot })),
  );
  return rows;
}

/** Sidebar view: direct chats, groups and bots. */
export function ChatsView() {
  const chats = useChatsStore((s) => s.chats);
  const bots = useChatsStore((s) => s.bots);
  const loaded = useChatsStore((s) => s.loaded);
  const hasAccount = useProfilesStore((s) => s.profiles.some((p) => isBotAccount(p.agent.type)));
  const activeTab = useLayoutStore((s) =>
    activeSessionOf(s.focusedGroupId ? findGroup(s.root, s.focusedGroupId) : undefined),
  );
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => buildRows(chats, bots, collapsed), [chats, bots, collapsed]);
  const activeChat = activeTab ? chatIdOfTab(activeTab) : null;
  const selectedKey = activeChat ? `c:${activeChat}` : null;
  const tabStop =
    [focusKey, selectedKey].find((k) => k && rows.some((r) => r.key === k)) ?? rows[0]?.key;

  const toggle = (key: string) => {
    const next = new Set(collapsed);
    if (!next.delete(key)) next.add(key);
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
      // ignore
    }
  };

  const activate = (row: Row) => {
    if (row.type === 'section') toggle(row.key);
    else if (row.type === 'chat') openChatTab(row.chat.id);
    else editBotDialog(row.bot);
  };
  const edit = (row: Row) => {
    if (row.type === 'chat') editChatDialog(row.chat.id);
    else if (row.type === 'bot') editBotDialog(row.bot);
  };
  const remove = (row: Row) => {
    if (row.type === 'chat') confirmDeleteChat(row.chat.id);
    else if (row.type === 'bot') confirmDeleteBot(row.bot.id);
  };
  const menu = (row: Row, x: number, y: number, returnFocus: HTMLElement) => {
    let items: MenuEntry[] = [];
    if (row.type === 'chat') items = chatMenuItems(row.chat.id);
    else if (row.type === 'bot') items = botMenuItems(row.bot);
    if (items.length) useUiStore.getState().openMenu({ x, y, items, returnFocus });
  };

  const focusRow = (row: Row | undefined) => {
    if (!row) return;
    setFocusKey(row.key);
    treeRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(row.key)}"]`)?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, row: Row, index: number) => {
    // Keys pressed on a row's buttons belong to the buttons.
    if (e.target !== e.currentTarget) return;
    const expanded = row.type === 'section' && !collapsed.has(row.key);
    switch (e.key) {
      case 'ArrowDown':
        focusRow(rows[index + 1]);
        break;
      case 'ArrowUp':
        focusRow(rows[index - 1]);
        break;
      case 'Home':
        focusRow(rows[0]);
        break;
      case 'End':
        focusRow(rows[rows.length - 1]);
        break;
      case 'ArrowRight':
        if (row.type !== 'section') return;
        if (expanded) focusRow(rows[index + 1]);
        else toggle(row.key);
        break;
      case 'ArrowLeft':
        if (expanded) toggle(row.key);
        else if (row.type !== 'section') {
          focusRow(
            rows
              .slice(0, index)
              .reverse()
              .find((r) => r.type === 'section'),
          );
        }
        break;
      case 'Enter':
      case ' ':
        activate(row);
        break;
      case 'F2':
        edit(row);
        break;
      case 'Delete':
        remove(row);
        break;
      case 'ContextMenu':
      case 'F10': {
        if (e.key === 'F10' && !e.shiftKey) return;
        const r = e.currentTarget.getBoundingClientRect();
        menu(row, r.left + 24, r.bottom, e.currentTarget);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  };

  const common = (row: Row, index: number): RowProps => ({
    'data-key': row.key,
    tabIndex: row.key === tabStop ? 0 : -1,
    onFocus: () => setFocusKey(row.key),
    onClick: () => activate(row),
    onKeyDown: (e) => onKeyDown(e, row, index),
    onContextMenu: (e) => {
      e.preventDefault();
      menu(row, e.clientX, e.clientY, e.currentTarget);
    },
  });

  const row = (r: Row, i: number) => {
    switch (r.type) {
      case 'section':
        return (
          <SectionRow key={r.key} row={r} expanded={!collapsed.has(r.key)} {...common(r, i)} />
        );
      case 'chat':
        return (
          <ChatRow key={r.key} chat={r.chat} selected={r.key === selectedKey} {...common(r, i)} />
        );
      case 'bot':
        return <BotRow key={r.key} bot={r.bot} {...common(r, i)} />;
    }
  };

  return (
    <>
      <ViewTitle title="Chats">
        <IconButton icon="add" label="New Chat..." onClick={() => newChatDialog()} />
        <IconButton icon="hubot" label="New Bot..." onClick={() => newBotDialog()} />
        <IconButton
          icon="refresh"
          label="Refresh"
          onClick={() => {
            useChatsStore
              .getState()
              .refresh()
              .catch((err: unknown) => reportError(err, 'Could not refresh chats'));
          }}
        />
      </ViewTitle>
      <div className="sidebar-body scroll">
        {(bots.length > 0 || chats.length > 0) && (
          <div className="tree" role="tree" aria-label="Chats" ref={treeRef}>
            {rows.map(row)}
          </div>
        )}
        {loaded && chats.length === 0 && (
          <FirstSteps hasAccount={hasAccount} hasBot={bots.length > 0} />
        )}
      </div>
    </>
  );
}

/** What to do next, until there is a first chat. */
function FirstSteps({ hasAccount, hasBot }: { hasAccount: boolean; hasBot: boolean }) {
  let text =
    'Let your AI agents talk to each other. A bot is one of your Claude accounts with a name and a job, like Coder or Reviewer.';
  let button = 'Create a Bot';
  let run = () => newBotDialog();
  if (hasBot) {
    text = 'Start a direct chat between two bots, or a group where they work as a team.';
    button = 'New Chat';
    run = () => newChatDialog();
  } else if (!hasAccount) {
    text =
      'Let your AI agents talk to each other. Bots answer with a Claude Code account, so add one first.';
    button = 'Add Account';
    run = () => useUiStore.getState().openDialog({ kind: 'addAccount' });
  }
  return (
    <div className="chat-steps">
      <p>{text}</p>
      <button type="button" className="btn" onClick={run}>
        {button}
      </button>
    </div>
  );
}

interface RowProps {
  'data-key': string;
  tabIndex: number;
  onFocus: () => void;
  onClick: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  onContextMenu: (e: MouseEvent<HTMLDivElement>) => void;
}

const SECTION_ADD: Record<SectionId, { label: string; run: () => void }> = {
  direct: { label: 'New Direct Chat...', run: () => newChatDialog('direct') },
  group: { label: 'New Group...', run: () => newChatDialog('group') },
  bots: { label: 'New Bot...', run: () => newBotDialog() },
};

function SectionRow({
  row,
  expanded,
  ...common
}: { row: Extract<Row, { type: 'section' }>; expanded: boolean } & RowProps) {
  const add = SECTION_ADD[row.key];
  return (
    <div
      {...common}
      className="tree-row"
      role="treeitem"
      aria-expanded={expanded}
      aria-level={1}
      aria-label={`${row.label}, ${row.count}`}
      style={{ paddingLeft: 8 }}
    >
      <span className="twistie">
        <Codicon name={expanded ? 'chevron-down' : 'chevron-right'} />
      </span>
      <span className="label">{row.label}</span>
      <span className="description" />
      <span className="row-actions">
        <IconButton icon="add" label={add.label} onClick={add.run} />
      </span>
      <span className="row-trailing">
        {row.count > 0 && <span className="count-badge">{row.count}</span>}
      </span>
    </div>
  );
}

function ItemRow({
  icon,
  label,
  description,
  trailing,
  onEdit,
  onDelete,
  selected = false,
  unread = false,
  ...rest
}: {
  icon: ReactNode;
  label: string;
  description: string;
  trailing?: ReactNode;
  onEdit: () => void;
  onDelete: () => void;
  selected?: boolean;
  unread?: boolean;
  title: string;
  'aria-label': string;
  onPointerDown?: (e: PointerEvent<HTMLDivElement>) => void;
} & RowProps) {
  return (
    <div
      {...rest}
      className={`tree-row ${selected ? 'selected' : ''} ${unread ? 'chat-unread' : ''}`}
      role="treeitem"
      aria-level={2}
      aria-selected={selected}
      style={{ paddingLeft: 30 }}
    >
      <span className="chat-row-icon">{icon}</span>
      <span className="label">{label}</span>
      <span className="description">{description}</span>
      <span className="row-actions">
        <IconButton icon="edit" label={`Edit ${label}...`} onClick={onEdit} />
        <IconButton icon="trash" label={`Delete ${label}`} onClick={onDelete} />
      </span>
      <span className="row-trailing">{trailing}</span>
    </div>
  );
}

function ChatRow({
  chat,
  selected,
  ...common
}: { chat: ChatSummary; selected: boolean } & RowProps) {
  const last = chat.lastMessage;
  const text = last ? snippet(`${last.kind === 'user' ? 'You' : last.name}: ${last.text}`) : '';
  const state = chat.state === 'idle' ? '' : `, ${CHAT_STATE_LABELS[chat.state]}`;
  const unread = useUnread(chat);
  const allBots = useChatsStore((s) => s.bots);
  const editors = editorsIn(
    chat.cwd,
    allBots.filter((b) => chat.botIds.includes(b.id)),
  );
  const edits = editors.length
    ? `${editors.map((b) => b.name).join(', ')} can change files here`
    : '';
  return (
    <ItemRow
      {...common}
      icon={<Codicon name={chat.kind === 'group' ? 'organization' : 'comment'} />}
      label={chat.name}
      description={text}
      title={[chat.name, text, edits].filter(Boolean).join('\n')}
      aria-label={[chat.name + state, unread > 0 && `${unread} unread`, edits]
        .filter(Boolean)
        .join(', ')}
      selected={selected}
      unread={unread > 0}
      trailing={
        <>
          {edits && <EditMark title={edits} />}
          <ChatStateDot state={chat.state} />
          {unread > 0 && <span className="count-badge chat-count">{badgeText(unread)}</span>}
        </>
      }
      onEdit={() => editChatDialog(chat.id)}
      onDelete={() => confirmDeleteChat(chat.id)}
      onPointerDown={(e) => {
        // Drag onto a tab strip, into a pane or onto a pane edge.
        if ((e.target as HTMLElement).closest('button')) return;
        beginSessionDrag(e, { sessionId: chatTabId(chat.id), label: chat.name }, () => undefined);
      }}
    />
  );
}

function BotRow({ bot, ...common }: { bot: Bot } & RowProps) {
  const edits = bot.canEdit ? '\nCan change files' : '';
  const about = `${bot.name}\nAccount ${bot.profile}${edits}`;
  return (
    <ItemRow
      {...common}
      icon={<BotBadge botId={bot.id} name={bot.name} />}
      label={bot.name}
      description={bot.profile}
      title={bot.role ? `${about}\n${bot.role}` : about}
      aria-label={`${bot.name}, account ${bot.profile}${bot.canEdit ? ', can change files' : ''}`}
      trailing={bot.canEdit && <EditMark />}
      onEdit={() => editBotDialog(bot)}
      onDelete={() => confirmDeleteBot(bot.id)}
    />
  );
}
