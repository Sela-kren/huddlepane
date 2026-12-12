import { useState } from 'react';

import { openChatTab } from '../../app/chatCommands';
import { folderAccess, toolNames, usesServers } from '../../chat/access';
import { brainLabel } from '../../chat/brain';
import { BotBadge, EditMark, RunMark, SearchMark, ToolsMark } from '../../chat/parts';
import { chatCreate, chatSetCleanup, chatUpdate, pickFolder, toAppError } from '../../ipc/api';
import type { AppError, ChatKind, ChatSummary } from '../../ipc/types';
import { useChatsStore } from '../../stores/chats';
import { useUiStore, type ChatDraft } from '../../stores/ui';
import { Codicon } from '../primitives';
import { Modal } from './Modal';

const MAX_DIRECT = 2;
const MAX_CLEAN_DAYS = 365;

const KINDS: { kind: ChatKind; label: string; text: string }[] = [
  { kind: 'direct', label: 'Direct', text: 'One bot, or two that talk to each other.' },
  { kind: 'group', label: 'Group', text: 'A team. You and the bots @mention who answers.' },
];

/** Create or edit a chat. */
export function ChatDialog({ chat, draft }: { chat?: ChatSummary; draft?: ChatDraft }) {
  const close = useUiStore((s) => s.closeDialog);
  const openDialog = useUiStore((s) => s.openDialog);
  const bots = useChatsStore((s) => s.bots);
  const [kind, setKind] = useState<ChatKind>(chat?.kind ?? draft?.kind ?? 'direct');
  const [botIds, setBotIds] = useState<string[]>(draft?.botIds ?? chat?.botIds ?? []);
  const [name, setName] = useState(draft?.name ?? chat?.name ?? '');
  const [cwd, setCwd] = useState(draft?.cwd ?? chat?.cwd ?? '');
  const hadDays = draft ? (draft.cleanDays ?? null) : (chat?.cleanDays ?? null);
  const [clean, setClean] = useState(hadDays !== null);
  const [days, setDays] = useState(String(hadDays ?? 7));
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);

  const dayCount = Number(days);
  const daysOk = Number.isInteger(dayCount) && dayCount >= 1 && dayCount <= MAX_CLEAN_DAYS;
  const cleanDays = clean && daysOk ? dayCount : null;
  const full = kind === 'direct' && botIds.length >= MAX_DIRECT;
  const canSubmit = botIds.length > 0 && !(chat && !name.trim()) && !(clean && !daysOk) && !busy;
  const generatedName = botIds
    .flatMap((id) => bots.find((b) => b.id === id)?.name ?? [])
    .join(kind === 'direct' ? ' & ' : ', ');

  const members = bots.filter((b) => botIds.includes(b.id));
  const access = folderAccess(members);

  const toggle = (id: string) => {
    setError(null);
    setBotIds(botIds.includes(id) ? botIds.filter((x) => x !== id) : [...botIds, id]);
  };

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const store = useChatsStore.getState();
      if (chat) {
        store.applyDetail(await chatUpdate(chat.id, name.trim(), cwd.trim() || null, botIds));
        if (cleanDays !== (chat.cleanDays ?? null)) {
          store.applyDetail(await chatSetCleanup(chat.id, cleanDays));
        }
      } else {
        const created = await chatCreate({
          kind,
          name: name.trim() || undefined,
          cwd: cwd.trim() || undefined,
          botIds,
        });
        if (cleanDays !== null) await chatSetCleanup(created.id, cleanDays);
        // The list must know the chat before its tab opens.
        await store.refresh();
        openChatTab(created.id);
      }
      close();
    } catch (err) {
      setError(toAppError(err));
      setBusy(false);
    }
  };

  const browse = async () => {
    try {
      const folder = await pickFolder();
      if (folder) setCwd(folder);
    } catch (err) {
      setError(toAppError(err));
    }
  };

  return (
    <Modal
      title={chat ? 'Edit Chat' : 'New Chat'}
      onClose={close}
      onSubmit={() => void submit()}
      footer={
        <>
          <button type="button" className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={!canSubmit}>
            {chat ? 'Save' : 'Create Chat'}
          </button>
        </>
      }
    >
      {error && (
        <div className="inline-error" role="alert">
          <Codicon name="error" />
          <div>{error.message}</div>
        </div>
      )}

      {!chat && (
        <div className="field" role="radiogroup" aria-labelledby="chat-kind">
          <span className="field-label" id="chat-kind">
            Type
          </span>
          {KINDS.map((k) => (
            <label key={k.kind} className="check chat-kind">
              <input
                type="radio"
                name="chat-kind"
                checked={kind === k.kind}
                onChange={() => {
                  setKind(k.kind);
                  if (k.kind === 'direct') setBotIds(botIds.slice(0, MAX_DIRECT));
                }}
              />
              <span>
                {k.label} <span className="hint">{k.text}</span>
              </span>
            </label>
          ))}
        </div>
      )}

      <div className="field" role="group" aria-labelledby="chat-bots">
        <span className="field-label" id="chat-bots">
          Bots
        </span>
        <div className="chat-picks scroll">
          {bots.map((b) => {
            const picked = botIds.includes(b.id);
            const off = full && !picked;
            const main = kind === 'group' && botIds[0] === b.id;
            return (
              <div key={b.id} className="chat-pick">
                <label className={`check ${off ? 'disabled' : ''}`}>
                  <input
                    type="checkbox"
                    checked={picked}
                    disabled={off}
                    onChange={() => toggle(b.id)}
                  />
                  <BotBadge botId={b.id} name={b.name} />
                  <span className="chat-pick-name">{b.name}</span>
                  {b.canEdit && <EditMark />}
                  {b.canRun && <RunMark />}
                  {b.canSearch && <SearchMark />}
                  {b.tools.length > 0 && (
                    <ToolsMark title={`Can use ${toolNames(b)}`} servers={usesServers(b)} />
                  )}
                  <span className="hint">
                    {b.role || [b.profile, brainLabel(b)].filter(Boolean).join(' · ')}
                  </span>
                </label>
                {main && <span className="count-badge">Main bot</span>}
                {kind === 'group' && picked && !main && (
                  <button
                    type="button"
                    className="link"
                    aria-label={`Make ${b.name} the main bot`}
                    onClick={() => setBotIds([b.id, ...botIds.filter((x) => x !== b.id)])}
                  >
                    Make main
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <div>
          <button
            type="button"
            className="link"
            onClick={() =>
              openDialog({
                kind: 'bot',
                returnTo: {
                  kind: 'chat',
                  chat,
                  draft: { kind, name, cwd, botIds, cleanDays: clean ? dayCount : null },
                },
              })
            }
          >
            New bot...
          </button>
        </div>
        <span className="hint">
          {kind === 'group'
            ? 'The main bot answers when you mention nobody.'
            : 'Pick two to let them talk to each other.'}
        </span>
      </div>

      <div className="field">
        <label htmlFor="chat-name">
          Name
          {!chat && <span style={{ fontWeight: 400, color: 'var(--dim)' }}> (optional)</span>}
        </label>
        <input
          id="chat-name"
          className="input"
          value={name}
          placeholder={generatedName || 'Website team'}
          maxLength={64}
          spellCheck={false}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="chat-cwd">
          Project folder <span style={{ fontWeight: 400, color: 'var(--dim)' }}>(optional)</span>
        </label>
        <div className="row">
          <input
            id="chat-cwd"
            className="input"
            style={{ flex: 1 }}
            value={cwd}
            placeholder={
              members.some(usesServers) ? 'Leave empty for no folder' : 'Leave empty to just talk'
            }
            spellCheck={false}
            onChange={(e) => {
              setCwd(e.target.value);
              setError(null);
            }}
          />
          <button type="button" className="btn secondary" onClick={() => void browse()}>
            Browse...
          </button>
        </div>
        <span className="hint">{access}</span>
      </div>

      <div className="field">
        <div className="chat-cleanup">
          <label className="check chat-check">
            <input
              type="checkbox"
              checked={clean}
              aria-describedby="chat-clean-hint"
              onChange={(e) => setClean(e.target.checked)}
            />
            <span>Delete pictures and bot files after</span>
          </label>
          <input
            type="number"
            className={`input ${clean && !daysOk ? 'invalid' : ''}`}
            min={1}
            max={MAX_CLEAN_DAYS}
            value={days}
            disabled={!clean}
            aria-label="Days"
            aria-invalid={clean && !daysOk}
            onChange={(e) => setDays(e.target.value)}
          />
          <span>days</span>
        </div>
        <span
          className="hint"
          id="chat-clean-hint"
          style={clean && !daysOk ? { color: 'var(--error)' } : undefined}
        >
          {clean && !daysOk
            ? `Pick between 1 and ${MAX_CLEAN_DAYS} days.`
            : 'For chats you use for a while only. Messages stay, and your project folder is never touched.'}
        </span>
      </div>
    </Modal>
  );
}
