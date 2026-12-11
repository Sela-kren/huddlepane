import { useState } from 'react';

import { freeAccountName } from '../../app/importAccounts';
import { toAppError } from '../../ipc/api';
import type { AgentType, DetectedAgent } from '../../ipc/types';
import { agentLabel, PROFILE_COLORS, useProfilesStore } from '../../stores/profiles';
import { useUiStore } from '../../stores/ui';
import { Codicon } from '../primitives';
import { Modal } from './Modal';

/** Asks whether to use the agent logins already on this computer. */
export function ImportAccountsDialog({ found }: { found: DetectedAgent[] }) {
  const close = useUiStore((s) => s.closeDialog);
  const pushToast = useUiStore((s) => s.pushToast);
  const [picked, setPicked] = useState<AgentType[]>(
    found.filter((d) => d.installed).map((d) => d.agent.type),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const toggle = (type: AgentType) =>
    setPicked(picked.includes(type) ? picked.filter((t) => t !== type) : [...picked, type]);

  const submit = async () => {
    if (busy || picked.length === 0) return;
    setBusy(true);
    setError(null);
    const added: string[] = [];
    try {
      for (const d of found.filter((x) => picked.includes(x.agent.type))) {
        const { profiles, link } = useProfilesStore.getState();
        // Already added before an error further down the list.
        if (profiles.some((p) => p.linked && p.agent.type === d.agent.type)) continue;
        const color =
          PROFILE_COLORS.find((c) => !profiles.some((p) => p.color === c)) ?? PROFILE_COLORS[0];
        const p = await link(freeAccountName(d.agent.type, profiles), d.agent, color);
        added.push(p.name);
      }
      close();
      if (added.length > 0)
        pushToast({ kind: 'info', message: `Ready to use: ${added.join(', ')}.` });
    } catch (err) {
      setError(toAppError(err).message);
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Use Your Existing Accounts?"
      width={480}
      onClose={close}
      onSubmit={() => void submit()}
      footer={
        <>
          <button type="button" className="btn secondary" onClick={close}>
            Not Now
          </button>
          <button
            type="submit"
            className="btn"
            data-autofocus
            disabled={busy || picked.length === 0}
          >
            Use {picked.length === 1 ? 'This Account' : 'These Accounts'}
          </button>
        </>
      }
    >
      {error && (
        <div className="inline-error" role="alert">
          <Codicon name="error" />
          <div>{error}</div>
        </div>
      )}
      <p style={{ margin: '0 0 12px', lineHeight: 1.5 }}>
        HuddlePane found agents you already use on this computer. Use them here too? You stay logged
        in and keep your history and settings.
      </p>
      <div className="field">
        {found.map((d) => (
          <label key={d.agent.type} className="check">
            <input
              type="checkbox"
              checked={picked.includes(d.agent.type)}
              onChange={() => toggle(d.agent.type)}
            />
            <span style={{ minWidth: 0 }}>
              <span style={{ fontWeight: 600 }}>{agentLabel(d.agent)}</span>
              <span className="hint" style={{ display: 'block', wordBreak: 'break-all' }}>
                {d.configDir}
                {!d.installed && ' (the program is not installed)'}
              </span>
            </span>
          </label>
        ))}
      </div>
      <div className="note" style={{ fontSize: 12 }}>
        <Codicon name="lock" />
        <div>
          Nothing is copied, and HuddlePane does not read your login. You can also do this later
          from Accounts.
        </div>
      </div>
    </Modal>
  );
}
