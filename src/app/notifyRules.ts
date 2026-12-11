/**
 * When a session's status change deserves a desktop notification. Pure
 * logic; `notifications.ts` feeds it and shows the result.
 */
import type { SessionStatus, Settings } from '../ipc/types';

export type NotifyKind = 'input' | 'finished';

export type NotifySettings = Pick<Settings, 'notifyInput' | 'notifyFinished'>;

/** Status changes this soon after app start or an attach are old news. */
export const SETTLE_MS = 5000;

/**
 * Shorter work is not worth a notification. Without hooks, any output counts
 * as two seconds of work.
 */
export const MIN_WORK_MS = 5000;

/** A session that waits again this soon is still in the same wait. */
export const SAME_WAIT_MS = 5000;

export interface StatusChange {
  from: SessionStatus;
  to: SessionStatus;
  /** The window is focused and the session's tab is visible. */
  looking: boolean;
  /** The app just started, or just attached to the session. */
  settling: boolean;
  /** Told already, and the user has not looked since. */
  told: ReadonlySet<NotifyKind>;
  /** How long the session was in `from`. */
  lastedMs: number;
  settings: NotifySettings;
}

/** The notification for a status change, or `null` for none. */
export function shouldNotify(c: StatusChange): NotifyKind | null {
  if (c.from === c.to || c.looking || c.settling) return null;
  if (c.to === 'waiting') {
    return c.settings.notifyInput && !c.told.has('input') ? 'input' : null;
  }
  if (c.from === 'working' && c.to === 'idle') {
    const worked = c.lastedMs >= MIN_WORK_MS;
    return c.settings.notifyFinished && worked && !c.told.has('finished') ? 'finished' : null;
  }
  return null;
}

interface Tracked {
  status: SessionStatus;
  /** When it entered `status`. */
  since: number;
  told: Set<NotifyKind>;
  settledAt: number;
  leftWaitingAt: number;
}

/** Remembers each session's last status and what the user was told about it. */
export class NotifyTracker {
  private sessions = new Map<string, Tracked>();
  private readonly settledAt: number;

  constructor(startedAt: number) {
    this.settledAt = startedAt + SETTLE_MS;
  }

  /** A terminal attached to the session: its redraw can look like work. */
  attached(id: string, now: number): void {
    const t = this.sessions.get(id);
    if (t) t.settledAt = now + SETTLE_MS;
  }

  /** The user is looking at the session. */
  seen(id: string): void {
    this.sessions.get(id)?.told.clear();
  }

  /** Forget sessions that no longer exist. */
  retain(ids: ReadonlySet<string>): void {
    for (const id of [...this.sessions.keys()]) if (!ids.has(id)) this.sessions.delete(id);
  }

  /** Report a session's status. Returns the notification to show, if any. */
  update(
    id: string,
    status: SessionStatus,
    ctx: { now: number; looking: boolean; settings: NotifySettings },
  ): NotifyKind | null {
    const { now, looking, settings } = ctx;
    const t = this.sessions.get(id);
    if (!t) {
      // First sight of the session: whatever it is doing is not news.
      this.sessions.set(id, {
        status,
        since: now,
        told: new Set(status === 'waiting' ? ['input'] : []),
        settledAt: this.settledAt,
        leftWaitingAt: 0,
      });
      return null;
    }
    if (looking) t.told.clear();
    if (status === t.status) return null;

    if (status === 'stopped') t.told.clear();
    if (status === 'waiting' && now - t.leftWaitingAt >= SAME_WAIT_MS) t.told.delete('input');
    const settling = now < t.settledAt;
    const kind = shouldNotify({
      from: t.status,
      to: status,
      looking,
      settling,
      told: t.told,
      lastedMs: now - t.since,
      settings,
    });
    if (kind) t.told.add(kind);
    else if (settling && status === 'waiting') t.told.add('input');
    if (t.status === 'waiting') t.leftWaitingAt = now;
    t.status = status;
    t.since = now;
    return kind;
  }
}
