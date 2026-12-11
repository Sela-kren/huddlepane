import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';

import {
  confirmRemoveSession,
  newSessionDialog,
  newShell,
  renameSession,
  reportError,
  restartSession,
  startOrOpen,
  stopSession,
} from '../../app/commands';
import { openSessionMenu } from '../../app/menus';
import type { Machine, Profile, Session } from '../../ipc/types';
import { registry } from '../../palette/registry';
import { beginSessionDrag } from '../../panes/dnd';
import { activeSessionOf, findGroup } from '../../panes/tree';
import { useLayoutStore } from '../../stores/layout';
import { useMachinesStore } from '../../stores/machines';
import { agentLabel, useProfilesStore } from '../../stores/profiles';
import { useSessionsStore } from '../../stores/sessions';
import { useUiStore } from '../../stores/ui';
import { LINK_LABELS, STATUS_LABELS } from '../labels';
import { AccountBadge, Codicon, StatusDot } from '../primitives';
import { IconButton, InlineEdit, ViewTitle } from './common';
import { isFiltering, matchesFilter, useSessionFilter } from './sessionFilter';
import { SessionFilterBar } from './SessionFilterBar';

const COLLAPSED_KEY = 'agentdeck.sessions.collapsed';

function loadCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

interface GroupDef {
  key: string;
  label: string;
  description: string;
  profile?: Profile;
  /** Name of a profile that no longer exists. */
  orphan?: string;
  shells?: boolean;
  /** Id of a remote machine. */
  machine?: string;
  sessions: Session[];
}

type Row =
  | { type: 'group'; key: string; group: GroupDef }
  | { type: 'session'; key: string; session: Session };

function buildGroups(profiles: Profile[], machines: Machine[], all: Session[]): GroupDef[] {
  const sessions = all.filter((s) => !s.machine);
  const byProfile = new Map<string, Session[]>();
  const shells: Session[] = [];
  for (const s of sessions) {
    if (s.profile === null) shells.push(s);
    else byProfile.set(s.profile, [...(byProfile.get(s.profile) ?? []), s]);
  }
  const groups: GroupDef[] = profiles.map((p) => ({
    key: `acct:${p.name}`,
    label: p.name,
    description: agentLabel(p.agent),
    profile: p,
    sessions: byProfile.get(p.name) ?? [],
  }));
  for (const [name, list] of byProfile) {
    if (!profiles.some((p) => p.name === name)) {
      groups.push({
        key: `orphan:${name}`,
        label: name,
        description: 'account removed',
        orphan: name,
        sessions: list,
      });
    }
  }
  groups.push({ key: 'shells', label: 'Shells', description: '', shells: true, sessions: shells });
  const remote = new Set(machines.map((m) => m.id));
  for (const s of all) if (s.machine) remote.add(s.machine);
  for (const id of remote) {
    const m = machines.find((x) => x.id === id);
    groups.push({
      key: `machine:${id}`,
      label: m?.name ?? 'Unknown machine',
      description: m && m.link !== 'unknown' ? LINK_LABELS[m.link] : '',
      machine: id,
      sessions: all.filter((s) => s.machine === id),
    });
  }
  return groups;
}

export function SessionsView() {
  const profiles = useProfilesStore((s) => s.profiles);
  const machines = useMachinesStore((s) => s.machines);
  const sessions = useSessionsStore((s) => s.sessions);
  const loaded = useSessionsStore((s) => s.loaded);
  const renaming = useUiStore((s) => s.renaming);
  const setRenaming = useUiStore((s) => s.setRenaming);
  const activeId = useLayoutStore((s) =>
    activeSessionOf(s.focusedGroupId ? findGroup(s.root, s.focusedGroupId) : undefined),
  );
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  const text = useSessionFilter((s) => s.text);
  const status = useSessionFilter((s) => s.status);
  const filtering = isFiltering({ text, status });
  const renamingId = renaming?.kind === 'session' ? renaming.id : null;
  const groups = useMemo(() => {
    if (!filtering) return buildGroups(profiles, machines, sessions);
    const matches = sessions.filter(
      (s) =>
        s.id === renamingId ||
        matchesFilter(
          s,
          profiles.find((p) => p.name === s.profile),
          { text, status },
        ),
    );
    return buildGroups(profiles, machines, matches).filter((g) => g.sessions.length > 0);
  }, [profiles, machines, sessions, filtering, text, status, renamingId]);
  const rows = useMemo(() => {
    const out: Row[] = [];
    for (const g of groups) {
      out.push({ type: 'group', key: g.key, group: g });
      if (filtering || !collapsed.has(g.key)) {
        for (const s of g.sessions) out.push({ type: 'session', key: `s:${s.id}`, session: s });
      }
    }
    return out;
  }, [groups, collapsed, filtering]);

  const toggle = (key: string, force?: boolean) => {
    if (filtering) return; // every match is shown
    const next = new Set(collapsed);
    const isCollapsed = next.has(key);
    const collapse = force === undefined ? !isCollapsed : !force;
    if (collapse) next.add(key);
    else next.delete(key);
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
      // ignore
    }
  };

  const focusRow = (key: string) => {
    setFocusKey(key);
    const el = treeRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
    el?.focus();
  };

  const selectedKey = activeId ? `s:${activeId}` : null;
  // The active tab may be a chat, and rows come and go: fall back to the first row.
  const tabStopKey =
    [focusKey, selectedKey].find((k) => k && rows.some((r) => r.key === k)) ?? rows[0]?.key;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, row: Row, index: number) => {
    const move = (delta: number) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, index + delta))];
      if (next) focusRow(next.key);
    };
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        move(1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        move(-1);
        break;
      case 'Home':
        e.preventDefault();
        if (rows[0]) focusRow(rows[0].key);
        break;
      case 'End':
        e.preventDefault();
        {
          const last = rows[rows.length - 1];
          if (last) focusRow(last.key);
        }
        break;
      case 'ArrowRight':
        if (row.type === 'group') {
          e.preventDefault();
          if (!filtering && collapsed.has(row.key)) toggle(row.key, true);
          else move(1);
        }
        break;
      case 'ArrowLeft':
        e.preventDefault();
        if (row.type === 'group') toggle(row.key, false);
        else {
          const parent = groups.find((g) => g.sessions.some((s) => s.id === row.session.id));
          if (parent) focusRow(parent.key);
        }
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (row.type === 'group') toggle(row.key);
        else void startOrOpen(row.session.id);
        break;
      case 'F2':
        if (row.type === 'session') {
          e.preventDefault();
          setRenaming({ kind: 'session', id: row.session.id });
        }
        break;
      case 'Delete':
        if (row.type === 'session') {
          e.preventDefault();
          confirmRemoveSession(row.session.id);
        }
        break;
      case 'ContextMenu':
      case 'F10':
        if (row.type === 'session' && (e.key === 'ContextMenu' || e.shiftKey)) {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          openSessionMenu(row.session.id, r.left + 24, r.bottom, e.currentTarget);
        }
        break;
    }
  };

  const empty = loaded && sessions.length === 0;

  return (
    <>
      <ViewTitle title="Sessions">
        <IconButton
          icon="add"
          label={`New Session (${registry.shortcut('session.new') ?? ''})`}
          onClick={() => newSessionDialog()}
        />
        <IconButton
          icon="terminal"
          label={`New Shell (${registry.shortcut('shell.new') ?? ''})`}
          onClick={() => void newShell()}
        />
        <IconButton
          icon="search"
          label={`Search All Terminals (${registry.shortcut('terminal.searchAll') ?? ''})`}
          onClick={() => registry.run('terminal.searchAll')}
        />
        <IconButton
          icon="refresh"
          label="Refresh"
          onClick={() => {
            useSessionsStore
              .getState()
              .refresh()
              .catch((err: unknown) => reportError(err, 'Could not refresh sessions'));
          }}
        />
        <IconButton
          icon="collapse-all"
          label="Collapse All"
          onClick={() => {
            const all = new Set(groups.map((g) => g.key));
            setCollapsed(all);
            localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...all]));
          }}
        />
      </ViewTitle>
      <SessionFilterBar
        onDown={() => {
          const first = rows.find((r) => r.type === 'session');
          if (first) focusRow(first.key);
        }}
        onEnter={() => {
          const first = rows.find((r) => r.type === 'session');
          if (first?.type === 'session') void startOrOpen(first.session.id);
        }}
      />
      <div className="sidebar-body scroll">
        <div className="tree" role="tree" aria-label="Sessions" ref={treeRef}>
          {rows.map((row, index) => {
            const common = {
              'data-key': row.key,
              tabIndex: row.key === tabStopKey ? 0 : -1,
              onFocus: () => setFocusKey(row.key),
              onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => onKeyDown(e, row, index),
            };
            if (row.type === 'group') {
              return (
                <GroupRow
                  key={row.key}
                  group={row.group}
                  expanded={filtering || !collapsed.has(row.key)}
                  onToggle={() => toggle(row.key)}
                  {...common}
                />
              );
            }
            const s = row.session;
            return (
              <SessionRow
                key={row.key}
                session={s}
                selected={row.key === selectedKey}
                renaming={renaming?.kind === 'session' && renaming.id === s.id}
                onRenameDone={() => setRenaming(null)}
                {...common}
              />
            );
          })}
        </div>
        {filtering && groups.length === 0 && sessions.length > 0 && (
          <div className="tree-empty">
            No sessions match.{' '}
            <a onClick={() => useSessionFilter.getState().clear()}>Clear the filter</a>.
          </div>
        )}
        {empty && (
          <div className="tree-empty">
            No sessions yet. <a onClick={() => newSessionDialog()}>Start a session</a> or{' '}
            <a onClick={() => void newShell()}>open a shell</a>.
            {profiles.length === 0 && (
              <>
                {' '}
                To run an agent with its own login,{' '}
                <a onClick={() => useUiStore.getState().openDialog({ kind: 'addAccount' })}>
                  add an account
                </a>{' '}
                first.
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

interface RowCommon {
  'data-key': string;
  tabIndex: number;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
}

function GroupRow({
  group,
  expanded,
  onToggle,
  ...common
}: { group: GroupDef; expanded: boolean; onToggle: () => void } & RowCommon) {
  const waiting = group.sessions.filter((s) => s.status === 'waiting').length;
  const running = group.sessions.filter((s) => s.status !== 'stopped').length;
  return (
    <div
      {...common}
      className="tree-row"
      role="treeitem"
      aria-expanded={expanded}
      aria-level={1}
      aria-label={`${group.label}, ${group.sessions.length} sessions`}
      style={{ paddingLeft: 8 }}
      onClick={onToggle}
      title={
        group.profile
          ? `${group.profile.name} (${group.description})\n${group.profile.configDir}`
          : group.label
      }
    >
      <span className="twistie">
        <Codicon name={expanded ? 'chevron-down' : 'chevron-right'} />
      </span>
      {group.shells ? (
        <Codicon name="terminal" style={{ marginRight: 6, fontSize: 16 }} />
      ) : group.machine ? (
        <Codicon name="remote" style={{ marginRight: 6, fontSize: 16 }} />
      ) : (
        <span style={{ marginRight: 6, display: 'inline-flex' }}>
          <AccountBadge profile={group.profile} name={group.orphan} />
        </span>
      )}
      <span className="label">{group.label}</span>
      <span className="description">{group.description}</span>
      <span className="row-actions">
        {group.shells ? (
          <IconButton icon="add" label="New Shell" onClick={() => void newShell()} />
        ) : group.machine ? (
          <IconButton
            icon="add"
            label={`New Session on ${group.label}`}
            onClick={() => newSessionDialog({ machine: group.machine })}
          />
        ) : group.profile ? (
          <IconButton
            icon="add"
            label={`New Session with ${group.label}`}
            onClick={() => newSessionDialog({ profile: group.profile?.name })}
          />
        ) : null}
      </span>
      <span className="row-trailing">
        {waiting > 0 && (
          <span className="count-badge warn" title={`${waiting} waiting for input`}>
            {waiting}
          </span>
        )}
        {group.sessions.length > 0 && (
          <span className="count-badge" title={`${running} running of ${group.sessions.length}`}>
            {group.sessions.length}
          </span>
        )}
      </span>
    </div>
  );
}

function SessionRow({
  session: s,
  selected,
  renaming,
  onRenameDone,
  ...common
}: {
  session: Session;
  selected: boolean;
  renaming: boolean;
  onRenameDone: () => void;
} & RowCommon) {
  const stopped = s.status === 'stopped';
  const description = s.gitBranch ?? basename(s.cwd);
  const onContext = (e: MouseEvent) => {
    e.preventDefault();
    openSessionMenu(s.id, e.clientX, e.clientY, e.currentTarget as HTMLElement);
  };
  return (
    <div
      {...common}
      className={`tree-row ${selected ? 'selected' : ''}`}
      role="treeitem"
      aria-level={2}
      aria-selected={selected}
      aria-label={`${s.name}, ${STATUS_LABELS[s.status]}`}
      style={{ paddingLeft: 30 }}
      onClick={() => {
        if (!renaming) void startOrOpen(s.id);
      }}
      onPointerDown={(e) => {
        // Drag onto a tab strip, into a pane or onto a pane edge. A plain
        // click is handled by onClick.
        if (renaming || (e.target as HTMLElement).closest('button, input, .row-actions')) return;
        beginSessionDrag(e, { sessionId: s.id, label: s.name }, () => {
          const now = useSessionsStore.getState().sessions.find((x) => x.id === s.id);
          if (now?.status === 'stopped') void restartSession(s.id);
        });
      }}
      onContextMenu={onContext}
      title={`${s.name}\n${STATUS_LABELS[s.status]}\n${s.worktree?.path ?? s.cwd}${s.command ? `\n$ ${s.command}` : ''}`}
    >
      <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', marginRight: 6 }}>
        <StatusDot status={s.status} />
      </span>
      {renaming ? (
        <InlineEdit
          value={s.name}
          label="Session name"
          onCommit={(v) => {
            onRenameDone();
            void renameSession(s.id, v);
          }}
          onCancel={onRenameDone}
        />
      ) : (
        <>
          <span className="label">{s.name}</span>
          <span className="description">
            {s.worktree && (
              <Codicon
                name="git-branch"
                style={{ fontSize: 12, verticalAlign: -2, marginRight: 2 }}
              />
            )}
            {description}
          </span>
          <span className="row-actions">
            {stopped ? (
              <IconButton icon="play" label="Start" onClick={() => void startOrOpen(s.id)} />
            ) : (
              <IconButton icon="debug-stop" label="Stop" onClick={() => void stopSession(s.id)} />
            )}
            {!stopped && (
              <IconButton
                icon="debug-restart"
                label="Restart"
                onClick={() => void restartSession(s.id)}
              />
            )}
            <IconButton
              icon="ellipsis"
              label="More Actions..."
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                openSessionMenu(s.id, r.left, r.bottom + 2, e.currentTarget);
              }}
            />
          </span>
          <span className="row-trailing">
            {s.status === 'waiting' && (
              <span style={{ color: 'var(--waiting)', fontSize: 11 }}>needs input</span>
            )}
          </span>
        </>
      )}
    </div>
  );
}
