import { Modal } from '../components/dialogs/Modal';
import { useUiStore } from '../stores/ui';
import { SLASH } from './slash';

const KEYS = [
  ['@Name', 'Ask one bot'],
  ['@all', 'Ask every bot'],
  ['Shift+Enter', 'Start a new line'],
];

/** What can be typed in a chat. */
export function ChatHelp() {
  const close = useUiStore((s) => s.closeDialog);
  return (
    <Modal
      title="Chat Help"
      onClose={close}
      width={480}
      footer={
        <button type="button" className="btn" data-autofocus onClick={close}>
          Close
        </button>
      }
    >
      <table className="chat-help">
        <tbody>
          {SLASH.map((c) => (
            <tr key={c.name}>
              <td>/{c.name}</td>
              <td>{c.hint}</td>
            </tr>
          ))}
          {KEYS.map(([key, text]) => (
            <tr key={key}>
              <td>{key}</td>
              <td>{text}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint" style={{ margin: '8px 0 0', color: 'var(--dim)' }}>
        Write /compact @Name or /clear @Name to do it for one bot only.
      </p>
    </Modal>
  );
}
