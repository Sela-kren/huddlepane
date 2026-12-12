import { activeSessionOf, findGroup } from '../panes/tree';
import { registry } from '../palette/registry';
import { useAskingChats } from '../stores/chats';
import { useLayoutStore } from '../stores/layout';
import { useMachine } from '../stores/machines';
import { agentLabel, useProfilesStore } from '../stores/profiles';
import { useSessionsStore } from '../stores/sessions';
import { useSettingsStore } from '../stores/settings';
import { useUiStore } from '../stores/ui';
import { openChatTab } from '../app/chatCommands';
import { toggleTheme } from '../app/commands';
import { isMockBackend } from '../ipc/api';
import { themeKind } from '../themes/themes';
import { AccountBadge, Codicon } from './primitives';

/** Bottom status bar, VS Code style. */
export function StatusBar() {
  const env = useUiStore((s) => s.env);
  const theme = useSettingsStore((s) => s.settings.theme);
  const sessions = useSessionsStore((s) => s.sessions);
  const profiles = useProfilesStore((s) => s.profiles);
  const asking = useAskingChats();
  const [firstAsking] = asking;
  const activeId = useLayoutStore((s) =>
    activeSessionOf(s.focusedGroupId ? findGroup(s.root, s.focusedGroupId) : undefined),
  );
  const selectView = useLayoutStore((s) => s.selectView);
  const dark = themeKind(theme) === 'dark';
  const mock = import.meta.env.DEV && isMockBackend();

  const active = sessions.find((s) => s.id === activeId);
  const machine = useMachine(active?.machine);
  const profile = active?.profile ? profiles.find((p) => p.name === active.profile) : undefined;
  const running = sessions.filter((s) => s.status !== 'stopped').length;
  const waiting = sessions.filter((s) => s.status === 'waiting').length;
  const working = sessions.filter((s) => s.status === 'working').length;

  const counts =
    `${running} session${running === 1 ? '' : 's'}` +
    (working ? `, ${working} working` : '') +
    (waiting ? `, ${waiting} waiting` : '');

  return (
    <footer className="statusbar" aria-label="Status bar">
      <div className="side left">
        <button
          type="button"
          className="status-item remote"
          title={
            machine
              ? `${machine.name} (${machine.destination})`
              : mock
                ? 'Local (development mock backend)'
                : 'Local machine'
          }
          onClick={() => registry.run('palette.open')}
        >
          <Codicon name="remote" />
          <span>{machine?.name ?? (mock ? 'Local (mock)' : 'Local')}</span>
        </button>
        {active?.gitBranch && (
          <span className="status-item" title={`Git branch of ${active.name}`}>
            <Codicon name="git-branch" />
            {active.gitBranch}
          </span>
        )}
        {active?.worktree && (
          <span className="status-item" title={`Worktree: ${active.worktree.path}`}>
            <Codicon name="repo-forked" />
            worktree
          </span>
        )}
      </div>
      <div className="side right">
        {active && !active.machine && (
          <button
            type="button"
            className="status-item"
            title={
              profile ? `Account ${profile.name} (${agentLabel(profile.agent)})` : 'Plain shell'
            }
            onClick={() => selectView('accounts', { forceShow: true })}
          >
            {profile ? (
              <>
                <AccountBadge profile={profile} />
                {profile.name}
              </>
            ) : (
              <>
                <Codicon name="terminal" />
                shell
              </>
            )}
          </button>
        )}
        {firstAsking && (
          <button
            type="button"
            className="status-item"
            title={`Open ${firstAsking.name}`}
            onClick={() => openChatTab(firstAsking.id)}
          >
            <span className="chat-needs">
              {asking.length === 1 ? 'A chat needs you' : `${asking.length} chats need you`}
            </span>
          </button>
        )}
        <button
          type="button"
          className="status-item"
          title="Show sessions"
          onClick={() => selectView('sessions', { forceShow: true })}
        >
          {waiting > 0 ? (
            <Codicon name="bell-dot" style={{ color: 'var(--waiting)' }} />
          ) : (
            <Codicon name="layers" />
          )}
          {counts}
        </button>
        {env && (
          <span
            className="status-item"
            title={`Session backend: ${env.backend}${env.tmuxVersion ? ` (tmux ${env.tmuxVersion})` : ''}`}
          >
            <Codicon name="server-process" />
            {env.backend}
          </span>
        )}
        <button
          type="button"
          className="status-item"
          title={`Switch to ${dark ? 'light' : 'dark'} theme`}
          aria-label={`Switch to ${dark ? 'light' : 'dark'} theme`}
          onClick={toggleTheme}
        >
          <Codicon name="color-mode" />
        </button>
        <button
          type="button"
          className="status-item"
          title="Notifications"
          aria-label="Notifications"
          onClick={() => registry.run('palette.open')}
        >
          <Codicon name="bell" />
        </button>
      </div>
    </footer>
  );
}
