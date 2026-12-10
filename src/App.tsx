import { useEffect } from 'react';

import { ActivityBar } from './components/ActivityBar';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { envCheck } from './ipc/api';
import { Workspace } from './panes/Workspace';
import { useUiStore } from './stores/ui';

export default function App() {
  const sidebarVisible = useUiStore((s) => s.sidebarVisible);
  const setEnv = useUiStore((s) => s.setEnv);

  useEffect(() => {
    envCheck()
      .then(setEnv)
      .catch((err: unknown) => console.warn('env_check failed', err));
  }, [setEnv]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1">
        <ActivityBar />
        {sidebarVisible && <Sidebar />}
        <Workspace />
      </div>
      <StatusBar />
    </div>
  );
}
