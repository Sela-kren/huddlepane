import { shortcutFor } from '../palette/keys';
import type { SidebarView } from '../panes/tree';
import { useLayoutStore } from '../stores/layout';
import { useSessionsStore } from '../stores/sessions';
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

  const item = (v: SidebarView, label: string, icon: string, badge?: number) => {
    const active = visible && view === v;
    const sc = v === 'sessions' ? shortcutFor('sidebar.toggle') : undefined;
    return (
      <button
        key={v}
        type="button"
        role="tab"
        className={`activity-item ${active ? 'active' : ''}`}
        title={sc ? `${label} (${sc})` : label}
        aria-label={badge ? `${label}, ${badge} waiting for input` : label}
        aria-selected={active}
        onClick={() => selectView(v)}
      >
        <Codicon name={icon} />
        {badge ? <span className="activity-badge">{badge}</span> : null}
      </button>
    );
  };

  return (
    <nav className="activitybar" aria-label="Activity bar">
      <div role="tablist" aria-orientation="vertical" aria-label="Views">
        {TOP.map((t) => item(t.view, t.label, t.icon, t.view === 'sessions' ? waiting : undefined))}
      </div>
      <div role="tablist" aria-orientation="vertical" aria-label="Manage">
        {item('settings', 'Settings', 'settings-gear')}
      </div>
    </nav>
  );
}
