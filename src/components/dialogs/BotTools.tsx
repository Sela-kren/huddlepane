import { isServer, toolName } from '../../chat/access';
import type { ToolInfo } from '../../ipc/types';
import { TOOL_ICONS, TOOL_KIND_LABELS } from '../labels';
import { Codicon } from '../primitives';
import { useTools } from '../useTools';

/** Bot dialog: which MCP servers and skills the bot may use. */
export function BotTools({
  had,
  picked,
  onChange,
}: {
  /** What the bot had when the dialog opened. */
  had: readonly string[];
  picked: readonly string[];
  onChange: (picked: string[]) => void;
}) {
  const { tools, error } = useTools();
  // Keep showing what the bot has, so that it can be unticked.
  const missing = had
    .filter((id) => !tools?.some((t) => t.id === id))
    .map((id): ToolInfo => ({
      id,
      kind: isServer(id) ? 'mcp' : 'skill',
      name: toolName(id),
      detail: tools ? 'no longer available' : '',
      folder: null,
    }));
  const rows = [...(tools ?? []), ...missing];
  if (rows.length === 0 && error === null) return null;

  const servers = picked.filter(isServer);
  const toggle = (id: string) =>
    onChange(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);

  return (
    <div className="field" role="group" aria-labelledby="bot-tools">
      <span className="field-label" id="bot-tools">
        MCP servers and skills
      </span>
      {rows.length > 0 && (
        <div className="chat-picks scroll">
          {rows.map((t, i) => {
            const hint = [t.folder !== null && `Set up for ${t.folder}.`, t.detail]
              .filter(Boolean)
              .join(' ');
            return (
              <div key={`${t.id} ${t.folder ?? ''}`} className="chat-pick">
                <label className="check" title={hint || undefined}>
                  <input
                    type="checkbox"
                    checked={picked.includes(t.id)}
                    aria-labelledby={`bot-tool-${i}`}
                    aria-describedby={
                      t.kind === 'mcp' && servers.length > 0
                        ? `bot-tool-hint-${i} bot-tools-warning`
                        : `bot-tool-hint-${i}`
                    }
                    onChange={() => toggle(t.id)}
                  />
                  <Codicon name={TOOL_ICONS[t.kind]} className="chat-pick-icon" />
                  <span className="chat-pick-tool" id={`bot-tool-${i}`}>
                    {t.name}
                    <span className="sr-only">, {TOOL_KIND_LABELS[t.kind]}</span>
                  </span>
                  <span className="hint" id={`bot-tool-hint-${i}`}>
                    {hint}
                  </span>
                </label>
              </div>
            );
          })}
        </div>
      )}
      {error !== null && (
        <span className="hint" role="alert" style={{ color: 'var(--error)' }}>
          Could not load the list. {error}
        </span>
      )}
      <div role="status">
        {servers.length > 0 && (
          <div className="note chat-warning" id="bot-tools-warning">
            <Codicon name="warning" />
            <div>
              This bot uses {servers.map(toolName).join(', ')} <b>without asking you</b>. A server
              like Blender can run code and change files on this computer, even when "Can change
              files" is off. Tick only servers you trust.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
