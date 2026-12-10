import { useEffect } from 'react';

import { useUiStore, type Toast } from '../stores/ui';
import { Codicon } from './primitives';

const ICONS = { info: 'info', warning: 'warning', error: 'error' } as const;

function ToastView({ toast }: { toast: Toast }) {
  const dismiss = useUiStore((s) => s.dismissToast);

  useEffect(() => {
    if (!toast.timeout) return;
    const t = setTimeout(() => dismiss(toast.id), toast.timeout);
    return () => clearTimeout(t);
  }, [toast.id, toast.timeout, dismiss]);

  return (
    <div className="toast" role={toast.kind === 'error' ? 'alert' : 'status'}>
      <div className="toast-main">
        <Codicon name={ICONS[toast.kind]} className={`sev-${toast.kind}`} />
        <div className="msg">
          {toast.message}
          {toast.detail && <div style={{ color: 'var(--dim)', marginTop: 2 }}>{toast.detail}</div>}
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label="Dismiss notification"
          title="Dismiss"
          onClick={() => dismiss(toast.id)}
        >
          <Codicon name="close" />
        </button>
      </div>
      {toast.actions && toast.actions.length > 0 && (
        <div className="toast-actions">
          {toast.actions.map((a) => (
            <button
              key={a.label}
              type="button"
              className="btn"
              onClick={() => {
                dismiss(toast.id);
                a.run();
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Notification stack in the bottom-right corner, above the status bar. */
export function Toasts() {
  const toasts = useUiStore((s) => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <ToastView key={t.id} toast={t} />
      ))}
    </div>
  );
}
