import { newSessionDialog, reportError } from '../../app/commands';
import { machineDelete } from '../../ipc/api';
import type { Machine } from '../../ipc/types';
import { useMachinesStore } from '../../stores/machines';
import { useUiStore } from '../../stores/ui';
import { LINK_LABELS } from '../labels';
import { Codicon } from '../primitives';
import { IconButton } from './common';

function confirmDelete(m: Machine): void {
  useUiStore.getState().openDialog({
    kind: 'confirm',
    title: 'Remove Machine',
    message: `Remove "${m.name}"?`,
    detail: 'HuddlePane forgets its address. Nothing on the machine changes.',
    confirmLabel: 'Remove',
    danger: true,
    onConfirm: async () => {
      try {
        await machineDelete(m.id);
        await useMachinesStore.getState().refresh();
      } catch (err) {
        reportError(err, 'Could not remove the machine');
      }
    },
  });
}

/** Settings: the remote machines. */
export function MachinesSection() {
  const machines = useMachinesStore((s) => s.machines);
  const openDialog = useUiStore((s) => s.openDialog);
  return (
    <>
      <div className="pane-header bordered" style={{ paddingLeft: 20, cursor: 'default' }}>
        <span className="title">Remote Machines</span>
      </div>
      <div className="setting">
        <div className="setting-desc">
          Run sessions on another computer over SSH. They keep running there when the connection
          drops.
        </div>
        {machines.map((m) => (
          <div key={m.id} className="machine-row">
            <Codicon name="remote" />
            <div className="machine-text" title={m.message ?? undefined}>
              <div>{m.name}</div>
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>
                {m.destination}
                {m.port ? `, port ${m.port}` : ''}
                {m.link !== 'unknown' ? ` - ${LINK_LABELS[m.link]}` : ''}
              </div>
            </div>
            <IconButton
              icon="add"
              label={`New Session on ${m.name}`}
              onClick={() => newSessionDialog({ machine: m.id })}
            />
            <IconButton
              icon="edit"
              label={`Edit ${m.name}`}
              onClick={() => openDialog({ kind: 'machine', machine: m })}
            />
            <IconButton icon="trash" label={`Remove ${m.name}`} onClick={() => confirmDelete(m)} />
          </div>
        ))}
        <button
          type="button"
          className="btn secondary"
          style={{ marginTop: 6 }}
          onClick={() => openDialog({ kind: 'machine' })}
        >
          Add Machine...
        </button>
      </div>
    </>
  );
}
