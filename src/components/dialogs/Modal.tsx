import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

import { Codicon } from '../primitives';
import { trapTab, useDialogFocus } from './focus';

/**
 * Modal dialog shell: backdrop, focus trap, Escape to close, and focus
 * restored to the previously focused element when it closes.
 */
export function Modal({
  title,
  onClose,
  children,
  footer,
  width,
  onSubmit,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** Makes the body a form; Enter in a text field submits. */
  onSubmit?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useDialogFocus(ref, '[data-autofocus], input, select, button.btn');

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    trapTab(e, ref.current);
  };

  const body = (
    <>
      <div className="dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon-btn"
          aria-label="Close dialog"
          title="Close"
          onClick={onClose}
        >
          <Codicon name="close" />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
      {footer && <div className="dialog-footer">{footer}</div>}
    </>
  );

  return (
    <div
      className="modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={width ? { width } : undefined}
        onKeyDown={onKeyDown}
      >
        {onSubmit ? (
          <form
            style={{ display: 'contents' }}
            onSubmit={(e) => {
              e.preventDefault();
              onSubmit();
            }}
          >
            {body}
          </form>
        ) : (
          body
        )}
      </div>
    </div>
  );
}
