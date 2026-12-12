import type { Settings } from '../../ipc/types';
import { useSettingsStore } from '../../stores/settings';
import { TOOL_KIND_LABELS, TOOL_ICONS } from '../labels';
import { Codicon } from '../primitives';
import { useTools } from '../useTools';

/** Settings: the MCP servers and skills that sessions start with. */
export function ToolsSection({ save }: { save: (patch: Partial<Settings>) => void }) {
  const shareTools = useSettingsStore((s) => s.settings.shareTools);
  const { tools, error } = useTools();
  return (
    <>
      <div className="pane-header bordered" style={{ paddingLeft: 20, cursor: 'default' }}>
        <span className="title">MCP Servers and Skills</span>
      </div>
      <div className="setting">
        <label className="check" style={{ marginBottom: 6 }}>
          <input
            type="checkbox"
            checked={shareTools}
            aria-describedby="share-tools-desc"
            onChange={(e) => save({ shareTools: e.target.checked })}
          />
          <span>Use them in the sessions of every account</span>
        </label>
        <div className="setting-desc" id="share-tools-desc">
          New and restarted sessions get the MCP servers and skills of your own Claude login. Some
          servers may ask you to sign in once for each account.
        </div>
        {error !== null && (
          <div className="inline-error" role="alert" style={{ margin: '8px 0 0' }}>
            <Codicon name="error" />
            <div>Could not load the list. {error}</div>
          </div>
        )}
        {error === null && !tools && <div className="setting-desc">Loading...</div>}
        {tools?.length === 0 && (
          <div className="setting-desc">
            None found. Add one with "claude mcp add" in a terminal, then open Settings again.
          </div>
        )}
        {tools && tools.length > 0 && (
          <div
            className="tool-list scroll"
            role="list"
            aria-label="MCP servers and skills found"
            tabIndex={0}
          >
            {tools.map((t) => (
              <div key={`${t.id} ${t.folder ?? ''}`} className="machine-row" role="listitem">
                <Codicon name={TOOL_ICONS[t.kind]} title={TOOL_KIND_LABELS[t.kind]} />
                <div className="machine-text">
                  <div title={t.name}>{t.name}</div>
                  {t.detail && (
                    <div title={t.detail} style={{ color: 'var(--dim)', fontSize: 12 }}>
                      {t.detail}
                    </div>
                  )}
                  {t.folder !== null && (
                    <div title={t.folder} style={{ color: 'var(--dim)', fontSize: 12 }}>
                      Only in {t.folder}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
