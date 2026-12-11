import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

import { closeSessionTab, splitActive } from '../app/commands';
import { tabMenuItems } from '../app/menus';
import { ChatView } from '../chat/ChatView';
import { ChatIcon } from '../chat/parts';
import { CHAT_STATE_LABELS, STATUS_LABELS } from '../components/labels';
import { AccountBadge, Codicon, StatusDot } from '../components/primitives';
import type { Session } from '../ipc/types';
import { shortcutFor } from '../palette/keys';
import { useChatsStore } from '../stores/chats';
import { useLayoutStore } from '../stores/layout';
import { useMachine } from '../stores/machines';
import { useProfilesStore } from '../stores/profiles';
import { useSession } from '../stores/sessions';
import { useUiStore } from '../stores/ui';
import { TerminalView } from '../terminal/TerminalView';
import { beginTabDrag, useDndStore } from './dnd';
import { chatIdOfTab, type GroupNode } from './tree';
import { Welcome } from './Welcome';

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function TabGroup({ group, maximized = false }: { group: GroupNode; maximized?: boolean }) {
  const focused = useLayoutStore((s) => s.focusedGroupId === group.id);
  const multi = useLayoutStore((s) => s.root.kind === 'split');
  const focusGroup = useLayoutStore((s) => s.focusGroup);
  const toggleMaximize = useLayoutStore((s) => s.toggleMaximize);
  const closeGroup = useLayoutStore((s) => s.closeGroup);
  const target = useDndStore((s) => (s.target?.groupId === group.id ? s.target : null));
  const active = group.tabs[group.activeIndex]?.sessionId;
  const activeChat = active ? chatIdOfTab(active) : null;
  const tabsRef = useRef<HTMLDivElement>(null);

  // Keep the active tab scrolled into view.
  useEffect(() => {
    const el = tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, group.tabs.length]);

  const empty = group.tabs.length === 0;

  return (
    <section
      className={`group ${focused ? 'focused' : ''}`}
      aria-label="Tab group"
      onPointerDownCapture={() => focusGroup(group.id)}
    >
      {!empty && (
        <div className="tabstrip" data-tabstrip={group.id}>
          <div className="tabs" role="tablist" aria-label="Open tabs" ref={tabsRef}>
            {group.tabs.map((t, i) => (
              <TabItem
                key={t.sessionId}
                sessionId={t.sessionId}
                index={i}
                groupId={group.id}
                active={i === group.activeIndex}
              />
            ))}
          </div>
          {target?.kind === 'tabs' && (
            <div className="tab-insert-marker" style={{ left: target.markerX }} />
          )}
          <div className="tab-actions" role="toolbar" aria-label="Group actions">
            <button
              type="button"
              className="icon-btn"
              title={`Split Right (${shortcutFor('pane.splitRight') ?? ''})`}
              aria-label="Split Right"
              onClick={() => {
                focusGroup(group.id);
                void splitActive('right');
              }}
            >
              <Codicon name="split-horizontal" />
            </button>
            {(multi || maximized) && (
              <button
                type="button"
                className="icon-btn"
                title={`${maximized ? 'Restore' : 'Maximize'} Pane (${shortcutFor('pane.maximize') ?? ''})`}
                aria-label={maximized ? 'Restore Pane' : 'Maximize Pane'}
                onClick={() => toggleMaximize(group.id)}
              >
                <Codicon name={maximized ? 'screen-normal' : 'screen-full'} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title="Close Pane (sessions keep running)"
              aria-label="Close Pane"
              onClick={() => closeGroup(group.id)}
            >
              <Codicon name="close" />
            </button>
          </div>
        </div>
      )}
      <div className="group-body" data-group-body={group.id}>
        {activeChat ? (
          <ChatView key={activeChat} chatId={activeChat} focused={focused} />
        ) : active ? (
          <TerminalView sessionId={active} focused={focused} />
        ) : (
          <Welcome />
        )}
        {target?.kind === 'zone' && <DropOverlay zone={target.zone} />}
      </div>
    </section>
  );
}

function DropOverlay({ zone }: { zone: 'center' | 'left' | 'right' | 'top' | 'bottom' }) {
  const style =
    zone === 'center'
      ? { left: 0, top: 0, width: '100%', height: '100%' }
      : zone === 'left'
        ? { left: 0, top: 0, width: '50%', height: '100%' }
        : zone === 'right'
          ? { left: '50%', top: 0, width: '50%', height: '100%' }
          : zone === 'top'
            ? { left: 0, top: 0, width: '100%', height: '50%' }
            : { left: 0, top: '50%', width: '100%', height: '50%' };
  return <div className="drop-overlay" style={style} />;
}

function tabDescription(s: Session): string {
  const folder = basename(s.worktree?.path ?? s.cwd);
  return folder === s.name ? '' : folder;
}

interface TabItemProps {
  sessionId: string;
  index: number;
  groupId: string;
  active: boolean;
}

function TabItem(props: TabItemProps) {
  const chatId = chatIdOfTab(props.sessionId);
  return chatId ? <ChatTab {...props} chatId={chatId} /> : <SessionTab {...props} />;
}

function ChatTab({ chatId, ...props }: TabItemProps & { chatId: string }) {
  const chat = useChatsStore((s) => s.chats.find((c) => c.id === chatId));
  const name = chat?.name ?? 'Unknown chat';
  const state = CHAT_STATE_LABELS[chat?.state ?? 'idle'];
  return (
    <TabShell
      {...props}
      name={name}
      ariaLabel={`${name}, chat, ${state}`}
      title={`${name}\nChat, ${state}`}
      closeTitle={`Close (${shortcutFor('tab.close') ?? ''})`}
      icon={<ChatIcon kind={chat?.kind ?? 'direct'} state={chat?.state ?? 'idle'} />}
    />
  );
}

function SessionTab(props: TabItemProps) {
  const session = useSession(props.sessionId);
  const profile = useProfilesStore((s) =>
    session?.profile ? s.profiles.find((p) => p.name === session.profile) : undefined,
  );
  const machine = useMachine(session?.machine)?.name;
  const name = session?.name ?? 'Unknown session';
  const status = session?.status ?? 'stopped';
  return (
    <TabShell
      {...props}
      name={name}
      desc={machine ?? (session ? tabDescription(session) : '')}
      ariaLabel={`${name}, ${STATUS_LABELS[status]}${profile ? `, account ${profile.name}` : ''}${machine ? `, on ${machine}` : ''}`}
      title={
        session
          ? `${session.name}\n${machine ? `${machine}: ` : ''}${session.worktree?.path ?? session.cwd}\n${STATUS_LABELS[status]}`
          : name
      }
      closeTitle={`Close (${shortcutFor('tab.close') ?? ''}). The session keeps running.`}
      icon={
        <>
          {session?.profile ? (
            <AccountBadge profile={profile} name={session.profile} />
          ) : (
            <Codicon name={session?.machine ? 'remote' : 'terminal'} />
          )}
          <StatusDot status={status} />
        </>
      }
    />
  );
}

/** A tab: label, drag and drop, keyboard, menu and close button. */
function TabShell({
  sessionId,
  index,
  groupId,
  active,
  name,
  desc = '',
  ariaLabel,
  title,
  closeTitle,
  icon,
}: TabItemProps & {
  name: string;
  desc?: string;
  ariaLabel: string;
  title: string;
  closeTitle: string;
  icon: ReactNode;
}) {
  const dragging = useDndStore((s) => s.drag?.sessionId === sessionId);
  const activate = useLayoutStore((s) => s.activate);
  const toggleMaximize = useLayoutStore((s) => s.toggleMaximize);
  const openMenu = useUiStore((s) => s.openMenu);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const tabs = [
      ...(e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []),
    ];
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = tabs[(index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
      next?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate(groupId, index);
    } else if (e.key === 'Delete') {
      e.preventDefault();
      closeSessionTab(sessionId);
    }
  };

  return (
    <div
      role="tab"
      aria-selected={active}
      aria-label={ariaLabel}
      tabIndex={active ? 0 : -1}
      data-tab-index={index}
      className={`tab ${active ? 'active' : ''} ${dragging ? 'dragging' : ''}`}
      title={title}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest('.tab-close')) return;
        beginTabDrag(e, { sessionId, groupId, label: name }, () => activate(groupId, index));
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeSessionTab(sessionId);
        }
      }}
      onMouseDown={(e) => {
        // Prevent the middle-click autoscroll cursor.
        if (e.button === 1) e.preventDefault();
      }}
      onDoubleClick={() => toggleMaximize(groupId)}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu({
          x: e.clientX,
          y: e.clientY,
          items: tabMenuItems(groupId, sessionId),
          returnFocus: e.currentTarget,
        });
      }}
      onKeyDown={onKeyDown}
    >
      <span className="tab-icon">{icon}</span>
      <span className="tab-label">{name}</span>
      {desc && <span className="tab-desc">{desc}</span>}
      <button
        type="button"
        className="tab-close"
        title={closeTitle}
        aria-label={`Close ${name}`}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          closeSessionTab(sessionId);
        }}
      >
        <Codicon name="close" />
      </button>
    </div>
  );
}
