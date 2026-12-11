import { useEffect, useLayoutEffect, useRef } from 'react';

import { closeSessionTab, restartSession } from '../app/commands';
import { Codicon } from '../components/primitives';
import { useSession } from '../stores/sessions';
import { useUiStore } from '../stores/ui';
import { FindWidget } from './FindWidget';
import { RemoteStrip } from './RemoteStrip';
import { terminals, useTermUiStore } from './registry';

/**
 * Shows the session's terminal. The xterm instance itself lives in the
 * registry; this component only lends it a DOM parent while visible.
 */
export function TerminalView({ sessionId, focused }: { sessionId: string; focused: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const ui = useTermUiStore((s) => s.terms[sessionId]);
  const session = useSession(sessionId);

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    return terminals.mount(sessionId, el);
  }, [sessionId]);

  useEffect(() => {
    if (!focused) return;
    // Defer so a closing dialog or menu does not steal focus back.
    const t = setTimeout(() => {
      const st = useUiStore.getState();
      if (st.dialog || st.paletteOpen || st.menu || st.renaming) return;
      const activeEl = document.activeElement;
      if (
        activeEl &&
        activeEl !== document.body &&
        activeEl.closest('.sidebar input, .sidebar select')
      ) {
        return;
      }
      terminals.focus(sessionId);
    }, 0);
    return () => clearTimeout(t);
  }, [focused, sessionId]);

  const ended = ui?.phase === 'ended';
  const remote = session?.machine && session.status !== 'stopped' ? session : null;

  return (
    <div className="term-container">
      <div ref={hostRef} style={{ position: 'absolute', inset: 0 }} />
      {ui?.searchOpen && <FindWidget sessionId={sessionId} />}
      {remote && <RemoteStrip session={remote} ended={ended} message={ui?.message} />}
      {ended && !remote && (
        <div className="term-ended" role="status">
          <Codicon name="debug-stop" />
          <span className="msg">
            {session?.status === 'stopped' ? 'Session ended.' : (ui.message ?? 'Disconnected.')}
            {session?.status === 'stopped' && ui.message && ui.message !== 'Session ended.'
              ? ` ${ui.message}`
              : ''}
          </span>
          <button type="button" className="btn" onClick={() => void restartSession(sessionId)}>
            <Codicon name="debug-restart" />
            Restart
          </button>
          <button
            type="button"
            className="btn secondary"
            onClick={() => closeSessionTab(sessionId)}
          >
            Close Tab
          </button>
        </div>
      )}
    </div>
  );
}
