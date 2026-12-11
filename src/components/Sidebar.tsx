import { useLayoutStore } from '../stores/layout';
import { Sash } from '../panes/Sash';
import { AccountsView } from './views/AccountsView';
import { ChatsView } from './views/ChatsView';
import { PlaceholderView } from './views/PlaceholderView';
import { SessionsView } from './views/SessionsView';
import { SettingsView } from './views/SettingsView';

/** Side panel for the active activity-bar view, with a resize sash. */
export function Sidebar() {
  const view = useLayoutStore((s) => s.sidebar.view);
  const width = useLayoutStore((s) => s.sidebar.width);
  const setWidth = useLayoutStore((s) => s.setSidebarWidth);

  let body;
  switch (view) {
    case 'sessions':
      body = <SessionsView />;
      break;
    case 'chat':
      body = <ChatsView />;
      break;
    case 'accounts':
      body = <AccountsView />;
      break;
    case 'settings':
      body = <SettingsView />;
      break;
    case 'explorer':
      body = (
        <PlaceholderView
          title="Explorer"
          icon="files"
          text="Browse the files of the active session's project folder."
        />
      );
      break;
    case 'tasks':
      body = (
        <PlaceholderView
          title="Tasks"
          icon="checklist"
          text="Queue prompts and hand them to idle sessions."
        />
      );
      break;
  }

  return (
    <aside className="sidebar" style={{ width }} aria-label="Side bar">
      {body}
      <Sash
        orientation="vertical"
        style={{ left: width }}
        onStart={() => width}
        onMove={(start, delta) => setWidth(start + delta)}
        onReset={() => setWidth(280)}
        label="Resize side bar"
      />
    </aside>
  );
}
