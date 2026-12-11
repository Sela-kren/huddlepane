import { newSessionDialog } from '../../app/commands';
import { useMachinesStore } from '../../stores/machines';
import { useUiStore } from '../../stores/ui';

const LOCAL = '';
const ADD = '\0add';

/** Where a new session runs. Picking a machine switches to its own dialog. */
export function RunOnField({ machineId = LOCAL }: { machineId?: string }) {
  const machines = useMachinesStore((s) => s.machines);
  return (
    <div className="field">
      <label htmlFor="ns-machine">Run on</label>
      <select
        id="ns-machine"
        className="select"
        value={machineId}
        onChange={(e) => {
          const id = e.target.value;
          if (id === ADD) useUiStore.getState().openDialog({ kind: 'machine', newSession: true });
          else newSessionDialog({ machine: id || undefined });
        }}
      >
        <option value={LOCAL}>This computer</option>
        {machines.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name} ({m.destination})
          </option>
        ))}
        <option value={ADD}>Add a remote machine...</option>
      </select>
    </div>
  );
}
