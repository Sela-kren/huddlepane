import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import { Codicon } from '../primitives';

/** Title row of a sidebar view: uppercase title plus action buttons. */
export function ViewTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="sidebar-title">
      <h2>{title}</h2>
      <div className="row" style={{ gap: 2 }} role="toolbar" aria-label={`${title} actions`}>
        {children}
      </div>
    </div>
  );
}

export function IconButton({
  icon,
  label,
  onClick,
  disabled,
  className = '',
}: {
  icon: string;
  label: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`icon-btn ${className}`}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick(e);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <Codicon name={icon} />
    </button>
  );
}

/** Inline text editor used for renaming tree rows. */
export function InlineEdit({
  value,
  label,
  onCommit,
  onCancel,
}: {
  value: string;
  label: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(value);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) onCommit(text);
    else onCancel();
  };

  return (
    <input
      ref={ref}
      className="inline-edit"
      aria-label={label}
      value={text}
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onBlur={() => finish(true)}
    />
  );
}
