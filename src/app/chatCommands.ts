/** User-level chat operations, like `commands.ts` for sessions. */
import { folderAccess } from '../chat/access';
import {
  botDelete,
  chatContinue,
  chatDelete,
  chatSend,
  chatStop,
  chatUpdate,
  openFolder,
  pickFolder,
} from '../ipc/api';
import type { Bot, ChatKind } from '../ipc/types';
import { chatTabId } from '../panes/tree';
import { getBot, getChat, isBotAccount, useChatsStore } from '../stores/chats';
import { useLayoutStore } from '../stores/layout';
import { useProfilesStore } from '../stores/profiles';
import { useUiStore, type ChatDialogState, type MenuEntry } from '../stores/ui';
import { newShell, reportError, toast } from './commands';

export function openChatTab(id: string, groupId?: string | null): void {
  useLayoutStore.getState().open(chatTabId(id), groupId);
  // Focus is applied by the ChatView once it mounts.
}

export function hasBotAccount(): boolean {
  return useProfilesStore.getState().profiles.some((p) => isBotAccount(p.agent.type));
}

/** Ask for an account first when there is none to run a bot with. */
function needsAccount(): boolean {
  if (hasBotAccount()) return false;
  toast('Add a Claude Code account first. Bots use it to answer.');
  useUiStore.getState().openDialog({ kind: 'addAccount' });
  return true;
}

export function newBotDialog(returnTo?: ChatDialogState): void {
  if (needsAccount()) return;
  useUiStore.getState().openDialog({ kind: 'bot', returnTo });
}

/** New chat; starts with making a bot when there is none yet. */
export function newChatDialog(kind: ChatKind = 'direct'): void {
  const chat: ChatDialogState = {
    kind: 'chat',
    draft: { kind, name: '', cwd: '', botIds: [] },
  };
  if (useChatsStore.getState().bots.length === 0) newBotDialog(chat);
  else useUiStore.getState().openDialog(chat);
}

export function editBotDialog(bot: Bot): void {
  useUiStore.getState().openDialog({ kind: 'bot', bot });
}

export function editChatDialog(id: string): void {
  const chat = getChat(id);
  if (chat) useUiStore.getState().openDialog({ kind: 'chat', chat });
}

/** Move a chat to another project folder; `null` takes the folder off. */
async function setChatFolder(id: string, cwd: string | null): Promise<void> {
  const chat = getChat(id);
  if (!chat) return;
  try {
    const store = useChatsStore.getState();
    store.applyDetail(await chatUpdate(id, chat.name, cwd, chat.botIds));
    await store.refresh();
    const bots = store.bots.filter((b) => chat.botIds.includes(b.id));
    toast(
      cwd
        ? `${chat.name} now works in ${cwd}. ${folderAccess(bots)}`
        : `${chat.name} has no project folder now. The bots just talk.`,
    );
  } catch (err) {
    reportError(err, 'Could not change the folder');
  }
}

/** Ask for the project folder of a chat. */
export async function pickChatFolder(id: string): Promise<void> {
  try {
    const folder = await pickFolder();
    if (folder && folder !== getChat(id)?.cwd) await setChatFolder(id, folder);
  } catch (err) {
    reportError(err, 'Could not pick a folder');
  }
}

/** Post a message. False when it could not be sent (the draft is kept). */
export async function sendChat(id: string, text: string): Promise<boolean> {
  try {
    useChatsStore.getState().applyDetail(await chatSend(id, text));
    return true;
  } catch (err) {
    reportError(err, 'Could not send the message');
    return false;
  }
}

export async function stopChat(id: string): Promise<void> {
  try {
    await chatStop(id);
  } catch (err) {
    reportError(err, 'Could not stop the chat');
  }
}

export async function continueChat(id: string): Promise<void> {
  try {
    await chatContinue(id);
  } catch (err) {
    reportError(err, 'Could not continue the chat');
  }
}

export function confirmDeleteChat(id: string): void {
  const chat = getChat(id);
  if (!chat) return;
  useUiStore.getState().openDialog({
    kind: 'confirm',
    title: 'Delete Chat',
    message: `Delete chat "${chat.name}"?`,
    detail:
      'Its messages are moved to the HuddlePane trash. The bots stay, so you can use them in other chats.',
    confirmLabel: 'Delete',
    danger: true,
    onConfirm: async () => {
      try {
        await chatDelete(id);
        useLayoutStore.getState().closeSession(chatTabId(id));
        await useChatsStore.getState().refresh();
      } catch (err) {
        reportError(err, 'Could not delete the chat');
      }
    },
  });
}

export function confirmDeleteBot(id: string): void {
  const bot = getBot(id);
  if (!bot) return;
  const used = useChatsStore.getState().chats.filter((c) => c.botIds.includes(id));
  if (used.length > 0) {
    toast(
      `${bot.name} is in: ${used.map((c) => c.name).join(', ')}. Remove it from there, or delete the chat, first.`,
      'warning',
    );
    return;
  }
  useUiStore.getState().openDialog({
    kind: 'confirm',
    title: 'Delete Bot',
    message: `Delete bot "${bot.name}"?`,
    detail: `The account "${bot.profile}" stays.`,
    confirmLabel: 'Delete',
    danger: true,
    onConfirm: async () => {
      try {
        await botDelete(id);
        await useChatsStore.getState().refresh();
      } catch (err) {
        reportError(err, 'Could not delete the bot');
      }
    },
  });
}

// ---- menus -------------------------------------------------------------------

export function chatMenuItems(id: string): MenuEntry[] {
  const chat = getChat(id);
  if (!chat) return [];
  return [
    { id: 'open', label: 'Open', icon: 'go-to-file', run: () => openChatTab(id) },
    {
      id: 'stop',
      label: 'Stop',
      icon: 'debug-stop',
      disabled: chat.state !== 'working',
      run: () => void stopChat(id),
    },
    {
      id: 'continue',
      label: 'Continue',
      icon: 'debug-continue',
      disabled: chat.state !== 'paused',
      run: () => void continueChat(id),
    },
    'separator',
    ...chatFolderMenuItems(id),
    'separator',
    { id: 'edit', label: 'Edit Chat...', icon: 'edit', run: () => editChatDialog(id) },
    {
      id: 'delete',
      label: 'Delete',
      icon: 'trash',
      danger: true,
      run: () => confirmDeleteChat(id),
    },
  ];
}

/** What to do with the project folder of a chat. */
export function chatFolderMenuItems(id: string): MenuEntry[] {
  const chat = getChat(id);
  if (!chat) return [];
  const { cwd } = chat;
  const busy = chat.state === 'working';
  const pick: MenuEntry = {
    id: 'folder',
    label: cwd ? 'Change Folder...' : 'Open Folder...',
    icon: 'folder-opened',
    disabled: busy,
    run: () => void pickChatFolder(id),
  };
  if (!cwd) return [pick];
  return [
    {
      id: 'terminal',
      label: 'Open Terminal Here',
      icon: 'terminal',
      run: () => void newShell(undefined, cwd),
    },
    {
      id: 'reveal',
      label: 'Show Folder',
      icon: 'folder',
      run: () => {
        openFolder(cwd).catch((err: unknown) => reportError(err, 'Could not open the folder'));
      },
    },
    'separator',
    pick,
    {
      id: 'none',
      label: 'Use No Folder',
      icon: 'close',
      disabled: busy,
      run: () => void setChatFolder(id, null),
    },
  ];
}

export function botMenuItems(bot: Bot): MenuEntry[] {
  return [
    { id: 'edit', label: 'Edit Bot...', icon: 'edit', run: () => editBotDialog(bot) },
    {
      id: 'delete',
      label: 'Delete',
      icon: 'trash',
      danger: true,
      run: () => confirmDeleteBot(bot.id),
    },
  ];
}
