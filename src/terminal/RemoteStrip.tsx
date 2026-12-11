import { closeSessionTab, reconnectSession } from '../app/commands';
import { disconnectedText } from '../components/labels';
import { Codicon } from '../components/primitives';
import type { Session } from '../ipc/types';
import { useMachine } from '../stores/machines';

/** Bar at the bottom of a remote session's terminal while it is not connected. */
export function RemoteStrip({
  session,
  ended,
  message,
}: {
  session: Session;
  /** The terminal's connection is gone (otherwise it is being made). */
  ended: boolean;
  message?: string;
}) {
  const machine = useMachine(session.machine);
  if (!ended) {
    if (session.status !== 'disconnected') return null;
    return (
      <div className="term-ended remote" role="status">
        <Codicon name="sync" />
        <span className="msg">Connecting to {machine?.name ?? 'the machine'}...</span>
      </div>
    );
  }
  const text = disconnectedText(machine, message);
  return (
    <div className="term-ended remote" role="status">
      <Codicon name="debug-disconnect" />
      <span className="msg" title={text}>
        {text}
      </span>
      <button type="button" className="btn" onClick={() => void reconnectSession(session.id)}>
        <Codicon name="sync" />
        Reconnect
      </button>
      <button type="button" className="btn secondary" onClick={() => closeSessionTab(session.id)}>
        Close Tab
      </button>
    </div>
  );
}
