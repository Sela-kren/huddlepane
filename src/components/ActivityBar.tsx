import { shortcutFor } from '../palette/keys';
import type { SidebarView } from '../panes/tree';
import { useLayoutStore } from '../stores/layout';
import { useSessionsStore } from '../stores/sessions';
import { badgeText, useUnreadTotal } from '../stores/unread';
import { Codicon } from './primitives';

const TOP: { view: SidebarView; label: string; icon: string }[] = [
  { view: 'sessions', label: 'Sessions', icon: 'layers' },
  { view: 'chat', label: 'Chat', icon: 'comment-discussion' },
  { view: 'accounts', label: 'Accounts', icon: 'account' },
  { view: 'explorer', label: 'Explorer', icon: 'files' },
  { view: 'tasks', label: 'Tasks', icon: 'checklist' },
];

/** Vertical icon bar on the far left, VS Code style. */
export function ActivityBar() {
  const view = useLayoutStore((s) => s.sidebar.view);
  const visible = useLayoutStore((s) => s.sidebar.visible);
  const selectView = useLayoutStore((s) => s.selectView);
  const waiting = useSessionsStore((s) => s.sessions.filter((x) => x.status === 'waiting').length);

  const unread = useUnreadTotal();
  const badges: Partial<Record<SidebarView, { count: number; label: string }>> = {
    sessions: { count: waiting, label: 'waiting for input' },
    chat: { count: unread, label: unread === 1 ? 'unread message' : 'unread messages' },
  };

  const item = (v: SidebarView, label: string, icon: string) => {
    const badge = badges[v];
    const count = badge?.count ?? 0;
    const active = visible && view === v;
    const sc = v === 'sessions' ? shortcutFor('sidebar.toggle') : undefined;
    return (
      <button
        key={v}
        type="button"
        role="tab"
        className={`activity-item ${active ? 'active' : ''}`}
        title={sc ? `${label} (${sc})` : label}
        aria-label={badge && count > 0 ? `${label}, ${count} ${badge.label}` : label}
        aria-selected={active}
        onClick={() => selectView(v)}
      >
        <Codicon name={icon} />
        {count > 0 && <span className="activity-badge">{badgeText(count)}</span>}
      </button>
    );
  };

  return (
    <nav className="activitybar" aria-label="Activity bar">
      <div role="tablist" aria-orientation="vertical" aria-label="Views">
        {TOP.map((t) => item(t.view, t.label, t.icon))}
      </div>
      <div role="tablist" aria-orientation="vertical" aria-label="Manage">
        {item('settings', 'Settings', 'settings-gear')}
      </div>
    </nav>
  );
}
