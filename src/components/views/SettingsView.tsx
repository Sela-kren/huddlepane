import { useState, type ReactNode } from 'react';

import { reportError } from '../../app/commands';
import type { BackendPreference, Settings, Theme } from '../../ipc/types';
import { DEFAULT_FONT_FAMILY, useSettingsStore } from '../../stores/settings';
import { useUiStore } from '../../stores/ui';
import { THEMES } from '../../themes/themes';
import { Codicon } from '../primitives';
import { ViewTitle } from './common';
import { MachinesSection } from './MachinesSection';
import { ToolsSection } from './ToolsSection';

/** Text/number input that commits on blur or Enter. */
function CommitInput({
  value,
  type = 'text',
  onCommit,
  label,
  min,
  max,
}: {
  value: string | number;
  type?: 'text' | 'number';
  onCommit: (v: string) => void;
  label: string;
  min?: number;
  max?: number;
}) {
  const [text, setText] = useState(String(value));
  return (
    <input
      className="input"
      type={type}
      aria-label={label}
      value={text}
      min={min}
      max={max}
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (text !== String(value)) onCommit(text);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') setText(String(value));
      }}
    />
  );
}

function Setting({
  category,
  title,
  description,
  children,
}: {
  category: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="setting">
      <div className="setting-title">
        <span className="cat">{category}: </span>
        {title}
      </div>
      {description && <div className="setting-desc">{description}</div>}
      {children}
    </div>
  );
}

export function SettingsView() {
  const settings = useSettingsStore((s) => s.settings);
  const update = useSettingsStore((s) => s.update);
  const env = useUiStore((s) => s.env);

  const save = (patch: Partial<Settings>) => {
    update(patch).catch((err: unknown) => reportError(err, 'Could not save settings'));
  };

  const agents = env ? Object.entries(env.agents) : [];

  return (
    <>
      <ViewTitle title="Settings" />
      <div className="sidebar-body scroll">
        <div className="pane-header" style={{ paddingLeft: 20, cursor: 'default' }}>
          <span className="title">Appearance</span>
        </div>
        <Setting
          category="Workbench"
          title="Color Theme"
          description="Colour theme of the window and terminals."
        >
          <select
            className="select"
            aria-label="Color theme"
            value={settings.theme}
            onChange={(e) => save({ theme: e.target.value as Theme })}
          >
            {THEMES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </Setting>

        <div className="pane-header bordered" style={{ paddingLeft: 20, cursor: 'default' }}>
          <span className="title">Terminal</span>
        </div>
        <Setting category="Terminal" title="Font Size" description="Font size in pixels.">
          <CommitInput
            key={String(settings.fontSize)}
            type="number"
            label="Terminal font size"
            min={6}
            max={40}
            value={settings.fontSize}
            onCommit={(v) => save({ fontSize: Number(v) })}
          />
        </Setting>
        <Setting
          category="Terminal"
          title="Font Family"
          description="A CSS font-family list. Only fonts installed on this computer are used."
        >
          <CommitInput
            key={settings.fontFamily}
            label="Terminal font family"
            value={settings.fontFamily}
            onCommit={(v) => save({ fontFamily: v || DEFAULT_FONT_FAMILY })}
          />
        </Setting>
        <Setting
          category="Terminal"
          title="Scrollback"
          description="Lines kept in each terminal's scrollback."
        >
          <CommitInput
            key={String(settings.scrollback)}
            type="number"
            label="Scrollback lines"
            min={0}
            value={settings.scrollback}
            onCommit={(v) => save({ scrollback: Number(v) })}
          />
        </Setting>

        <div className="pane-header bordered" style={{ paddingLeft: 20, cursor: 'default' }}>
          <span className="title">Sessions</span>
        </div>
        <Setting
          category="Sessions"
          title="Backend"
          description={
            <>
              Keeps sessions alive when the window closes. <code>auto</code> uses tmux on macOS and
              Linux when it is installed, otherwise the built-in host. Applies to new sessions.
            </>
          }
        >
          <select
            className="select"
            aria-label="Session backend"
            value={settings.backend}
            onChange={(e) => save({ backend: e.target.value as BackendPreference })}
          >
            <option value="auto">auto</option>
            <option value="tmux">tmux</option>
            <option value="native">native (built-in host)</option>
          </select>
        </Setting>

        <ToolsSection save={save} />

        <MachinesSection />

        <div className="pane-header bordered" style={{ paddingLeft: 20, cursor: 'default' }}>
          <span className="title">Notifications</span>
        </div>
        <Setting
          category="Notifications"
          title="Desktop"
          description="Show a desktop notification for a session or chat you are not looking at when it:"
        >
          <label className="check" style={{ marginBottom: 6 }}>
            <input
              type="checkbox"
              checked={settings.notifyInput}
              onChange={(e) => save({ notifyInput: e.target.checked })}
            />
            <span>Needs your input</span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={settings.notifyFinished}
              onChange={(e) => save({ notifyFinished: e.target.checked })}
            />
            <span>Finishes work</span>
          </label>
        </Setting>

        <div className="pane-header bordered" style={{ paddingLeft: 20, cursor: 'default' }}>
          <span className="title">Environment</span>
        </div>
        <div className="setting">
          {env ? (
            <table className="env-table">
              <tbody>
                <tr>
                  <td>Platform</td>
                  <td>{env.platform}</td>
                </tr>
                <tr>
                  <td>Backend in use</td>
                  <td>{env.backend}</td>
                </tr>
                <tr>
                  <td>tmux</td>
                  <td>{env.tmuxVersion ?? 'not found'}</td>
                </tr>
                <tr>
                  <td>Default shell</td>
                  <td style={{ wordBreak: 'break-all' }}>{env.defaultShell}</td>
                </tr>
                {agents.map(([name, found]) => (
                  <tr key={name}>
                    <td>{name}</td>
                    <td>
                      <Codicon
                        name={found ? 'check' : 'close'}
                        style={{
                          fontSize: 14,
                          verticalAlign: -3,
                          marginRight: 4,
                          color: found ? 'var(--working)' : 'var(--dim)',
                        }}
                      />
                      {found ? 'on PATH' : 'not found'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <span style={{ color: 'var(--dim)' }}>Checking the environment...</span>
          )}
        </div>
      </div>
    </>
  );
}
