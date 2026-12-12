import { useState } from 'react';

import { reportError } from '../../app/commands';
import { useUiStore, type DialogState } from '../../stores/ui';
import { ChatHelp } from '../../chat/ChatHelp';
import { Lightbox } from '../../chat/Lightbox';
import { SearchTerminals } from '../../terminal/SearchTerminals';
import { AccountAddedDialog, AddAccountDialog } from './AccountDialogs';
import { BotDialog } from './BotDialog';
import { ChatDialog } from './ChatDialog';
import { ImportAccountsDialog } from './ImportAccountsDialog';
import { MachineDialog } from './MachineDialog';
import { Modal } from './Modal';
import { NewSessionDialog } from './NewSessionDialog';
import { RemoteSessionDialog } from './RemoteSessionDialog';

function ConfirmDialog({ d }: { d: Extract<DialogState, { kind: 'confirm' }> }) {
  const close = useUiStore((s) => s.closeDialog);
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={d.title}
      onClose={close}
      width={440}
      footer={
        <>
          <button type="button" className="btn secondary" onClick={close} data-autofocus>
            Cancel
          </button>
          <button
            type="button"
            className={`btn ${d.danger ? 'danger' : ''}`}
            disabled={busy}
            onClick={() => {
              setBusy(true);
              Promise.resolve(d.onConfirm())
                .catch((err: unknown) => reportError(err))
                .finally(close);
            }}
          >
            {d.confirmLabel}
          </button>
        </>
      }
    >
      <p style={{ margin: '0 0 6px', fontWeight: 600 }}>{d.message}</p>
      {d.detail && (
        <p style={{ margin: 0, color: 'var(--dim)', lineHeight: 1.5, wordBreak: 'break-word' }}>
          {d.detail}
        </p>
      )}
    </Modal>
  );
}

/** Renders whichever dialog the UI store asks for. */
export function DialogHost() {
  const dialog = useUiStore((s) => s.dialog);
  if (!dialog) return null;
  switch (dialog.kind) {
    case 'newSession':
      return dialog.preset?.machine ? (
        <RemoteSessionDialog machineId={dialog.preset.machine} />
      ) : (
        <NewSessionDialog preset={dialog.preset} />
      );
    case 'machine':
      return <MachineDialog machine={dialog.machine} newSession={dialog.newSession} />;
    case 'addAccount':
      return <AddAccountDialog />;
    case 'importAccounts':
      return <ImportAccountsDialog found={dialog.found} />;
    case 'accountAdded':
      return <AccountAddedDialog profile={dialog.profile} />;
    case 'bot':
      // A copy is a new form, not the one of the bot it came from.
      return (
        <BotDialog
          key={dialog.copyOf ? `copy-${dialog.copyOf.id}` : (dialog.bot?.id ?? 'new')}
          bot={dialog.bot}
          copyOf={dialog.copyOf}
          returnTo={dialog.returnTo}
        />
      );
    case 'chat':
      return <ChatDialog chat={dialog.chat} draft={dialog.draft} />;
    case 'searchTerminals':
      return <SearchTerminals />;
    case 'chatHelp':
      return <ChatHelp />;
    case 'pictures':
      return <Lightbox chatId={dialog.chatId} name={dialog.name} />;
    case 'confirm':
      return <ConfirmDialog d={dialog} />;
  }
}
