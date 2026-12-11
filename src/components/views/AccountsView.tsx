import { useState } from 'react';

import {
  confirmDeleteAccount,
  newSessionDialog,
  renameAccount,
  reportError,
} from '../../app/commands';
import { importAccounts } from '../../app/importAccounts';
import type { Profile } from '../../ipc/types';
import { agentLabel, useProfilesStore } from '../../stores/profiles';
import { useSessionsStore } from '../../stores/sessions';
import { useUiStore } from '../../stores/ui';
import { AccountBadge, Codicon } from '../primitives';
import { shortcutFor } from '../../palette/keys';
import { IconButton, InlineEdit, ViewTitle } from './common';

export function AccountsView() {
  const profiles = useProfilesStore((s) => s.profiles);
  const loaded = useProfilesStore((s) => s.loaded);
  const sessions = useSessionsStore((s) => s.sessions);
  const renaming = useUiStore((s) => s.renaming);
  const setRenaming = useUiStore((s) => s.setRenaming);
  const openDialog = useUiStore((s) => s.openDialog);
  const [selected, setSelected] = useState<string | null>(null);

  const addAccount = () => openDialog({ kind: 'addAccount' });

  return (
    <>
      <ViewTitle title="Accounts">
        <IconButton
          icon="add"
          label={`Add Account... (${shortcutFor('account.add') ?? ''})`}
          onClick={addAccount}
        />
        <IconButton
          icon="desktop-download"
          label="Use Existing Accounts..."
          onClick={() => void importAccounts()}
        />
        <IconButton
          icon="refresh"
          label="Refresh"
          onClick={() => {
            useProfilesStore
              .getState()
              .refresh()
              .catch((err: unknown) => reportError(err, 'Could not load accounts'));
          }}
        />
      </ViewTitle>
      <div className="sidebar-body scroll">
        <div className="tree" role="tree" aria-label="Accounts">
          {profiles.map((p, i) => (
            <AccountRow
              key={p.name}
              profile={p}
              count={sessions.filter((s) => s.profile === p.name).length}
              selected={selected === p.name}
              tabIndex={(selected ?? profiles[0]?.name) === p.name ? 0 : -1}
              renaming={renaming?.kind === 'account' && renaming.id === p.name}
              onSelect={() => setSelected(p.name)}
              onRename={() => setRenaming({ kind: 'account', id: p.name })}
              onRenameDone={() => setRenaming(null)}
              onMove={(delta) => {
                const next = profiles[Math.max(0, Math.min(profiles.length - 1, i + delta))];
                if (next) {
                  setSelected(next.name);
                  document
                    .querySelector<HTMLElement>(`[data-account="${CSS.escape(next.name)}"]`)
                    ?.focus();
                }
              }}
            />
          ))}
        </div>
        {loaded && profiles.length === 0 && (
          <div className="tree-empty">
            No accounts yet. An account is a separate agent login (for example a work and a personal
            Claude Code subscription). <a onClick={addAccount}>Add an account</a> or{' '}
            <a onClick={() => void importAccounts()}>use one you already have</a>.
          </div>
        )}
        <div style={{ padding: '12px 20px' }}>
          <div className="note" style={{ fontSize: 12 }}>
            <Codicon name="lock" />
            <div>
              Each account has its own folder, and an existing account keeps the one it had. The
              agent stores its login there; HuddlePane never reads, copies or uploads it.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function AccountRow({
  profile: p,
  count,
  selected,
  tabIndex,
  renaming,
  onSelect,
  onRename,
  onRenameDone,
  onMove,
}: {
  profile: Profile;
  count: number;
  selected: boolean;
  tabIndex: number;
  renaming: boolean;
  onSelect: () => void;
  onRename: () => void;
  onRenameDone: () => void;
  onMove: (delta: number) => void;
}) {
  return (
    <div
      className={`tree-row ${selected ? 'selected' : ''}`}
      role="treeitem"
      aria-level={1}
      aria-selected={selected}
      aria-label={`${p.name}, ${agentLabel(p.agent)}, ${count} sessions`}
      data-account={p.name}
      tabIndex={tabIndex}
      style={{ paddingLeft: 20, height: 40, lineHeight: '18px' }}
      title={p.configDir}
      onClick={onSelect}
      onDoubleClick={() => newSessionDialog({ profile: p.name })}
      onFocus={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          onMove(1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          onMove(-1);
        } else if (e.key === 'F2') {
          e.preventDefault();
          onRename();
        } else if (e.key === 'Delete') {
          e.preventDefault();
          confirmDeleteAccount(p.name);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          newSessionDialog({ profile: p.name });
        }
      }}
    >
      <span style={{ marginRight: 10, display: 'inline-flex' }}>
        <AccountBadge profile={p} size="lg" />
      </span>
      <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
        {renaming ? (
          <InlineEdit
            value={p.name}
            label="Account name"
            onCommit={(v) => {
              onRenameDone();
              void renameAccount(p.name, v);
            }}
            onCancel={onRenameDone}
          />
        ) : (
          <span className="label">{p.name}</span>
        )}
        <span className="sub-description">
          {agentLabel(p.agent)}
          {p.linked && ' (existing login)'}
          {count > 0 ? `, ${count} session${count === 1 ? '' : 's'}` : ''}
        </span>
      </span>
      <span className="row-actions">
        <IconButton
          icon="add"
          label="New Session"
          onClick={() => newSessionDialog({ profile: p.name })}
        />
        <IconButton icon="edit" label="Rename" onClick={onRename} />
        <IconButton
          icon="trash"
          label={p.linked ? 'Remove' : 'Delete'}
          onClick={() => confirmDeleteAccount(p.name)}
        />
      </span>
    </div>
  );
}
