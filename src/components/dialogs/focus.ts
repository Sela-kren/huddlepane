import { useEffect, type KeyboardEvent, type RefObject } from 'react';

/** Focus what `selector` finds in a dialog, and give the focus back when it closes. */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, selector: string): void {
  useEffect(() => {
    const prev = document.activeElement;
    ref.current?.querySelector<HTMLElement>(selector)?.focus();
    return () => {
      if (
        prev instanceof HTMLElement &&
        prev.isConnected &&
        document.activeElement === document.body
      ) {
        prev.focus();
      }
    };
  }, [ref, selector]);
}

/** Keep Tab inside a dialog. */
export function trapTab(e: KeyboardEvent, dialog: HTMLElement | null): void {
  if (e.key !== 'Tab' || !dialog) return;
  const focusables = [
    ...dialog.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]',
    ),
  ];
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last?.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first?.focus();
  }
}
