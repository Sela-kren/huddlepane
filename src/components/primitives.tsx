/** Small shared UI pieces: codicons, badges, status dots, key labels. */
import type { CSSProperties, ReactNode } from 'react';

import type { Profile, SessionStatus } from '../ipc/types';
import { chordParts } from '../palette/keys';
import { STATUS_LABELS } from './labels';

export function Codicon({
  name,
  className = '',
  style,
  title,
}: {
  name: string;
  className?: string;
  style?: CSSProperties;
  title?: string;
}) {
  return (
    <span
      className={`codicon codicon-${name} ${className}`}
      style={style}
      title={title}
      aria-hidden={title ? undefined : true}
    />
  );
}

export function StatusDot({
  status,
  className = '',
}: {
  status: SessionStatus;
  className?: string;
}) {
  return (
    <span
      className={`status-dot ${status} ${className}`}
      role="img"
      aria-label={STATUS_LABELS[status]}
      title={STATUS_LABELS[status]}
    />
  );
}

/** Readable text colour on a badge colour. */
function textOn(color: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m?.[1]) return '#1f1f1f';
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.55 ? '#1f1f1f' : '#ffffff';
}

export function AccountBadge({
  profile,
  name,
  color: ownColor,
  size,
  children,
}: {
  profile?: Profile;
  /** Fallback name when the profile no longer exists. */
  name?: string;
  /** Overrides the profile's colour (chat bots). */
  color?: string;
  size?: 'lg';
  children?: ReactNode;
}) {
  const label = profile?.name ?? name ?? '?';
  const color = ownColor ?? profile?.color ?? '#808080';
  return (
    <span
      className={`acct-badge ${size ?? ''}`}
      style={{ background: color, color: textOn(color) }}
      aria-hidden
    >
      {label.charAt(0)}
      {children}
    </span>
  );
}

export function Kbd({ chord }: { chord: string | undefined }) {
  if (!chord) return null;
  return (
    <span className="kbd" aria-label={chord}>
      {chordParts(chord).map((p, i) => (
        <kbd key={i}>{p}</kbd>
      ))}
    </span>
  );
}
