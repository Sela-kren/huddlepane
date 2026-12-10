import { useRef, useState, type CSSProperties } from 'react';

interface SashProps {
  orientation: 'vertical' | 'horizontal';
  style?: CSSProperties;
  /** Called on drag start; its return value is passed back to `onMove`. */
  onStart: () => number;
  onMove: (start: number, delta: number) => void;
  onEnd?: () => void;
  /** Double click. */
  onReset?: () => void;
  label: string;
}

/**
 * A draggable divider. `vertical` sashes resize horizontally (ew-resize).
 * The accent highlight appears on hover after a short delay (CSS).
 */
export function Sash({ orientation, style, onStart, onMove, onEnd, onReset, label }: SashProps) {
  const [active, setActive] = useState(false);
  const drag = useRef<{ origin: number; start: number; pointer: number } | null>(null);

  return (
    <div
      className={`sash ${orientation} ${active ? 'active' : ''}`}
      style={style}
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        drag.current = {
          origin: orientation === 'vertical' ? e.clientX : e.clientY,
          start: onStart(),
          pointer: e.pointerId,
        };
        setActive(true);
        document.body.style.cursor = orientation === 'vertical' ? 'ew-resize' : 'ns-resize';
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.pointer !== e.pointerId) return;
        const pos = orientation === 'vertical' ? e.clientX : e.clientY;
        onMove(d.start, pos - d.origin);
      }}
      onPointerUp={(e) => {
        if (!drag.current || drag.current.pointer !== e.pointerId) return;
        drag.current = null;
        setActive(false);
        document.body.style.cursor = '';
        onEnd?.();
      }}
      onPointerCancel={() => {
        drag.current = null;
        setActive(false);
        document.body.style.cursor = '';
      }}
      onDoubleClick={onReset}
    />
  );
}
