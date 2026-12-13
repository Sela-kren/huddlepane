/** User-level chat operations, like `commands.ts` for sessions. */
import type { SlashLine } from '../chat/slash';
import { folderAccess, usesServers } from '../chat/access';
import {
  botDelete,
  chatAnswer,
  chatClear,
  chatCompact,
  chatContinue,
  chatDelete,
  chatSend,
  chatStop,
  chatTask,
  chatTerminal,
  chatUpdate,
  openFolder,
  pickFolder,
} from '../ipc/api';
import type { Bot, ChatAsk, ChatKind, ChatTaskChange } from '../ipc/types';
import { activeSessionOf, chatIdOfTab, chatTabId, findGroup, groupOfSession } from '../panes/tree';
import { getBot, getChat, isBotAccount, useChatsStore } from '../stores/chats';
import { useLayoutStore } from '../stores/layout';
import { useProfilesStore } from '../stores/profiles';
import { useSessionsStore } from '../stores/sessions';
import { useUiStore, type ChatDialogState, type MenuEntry } from '../stores/ui';
import { newShell, reportError, stopSession, toast } from './commands';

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
  toast('Add a Claude Code or Codex account first. Bots use it to answer.');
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
        : `${chat.name} has no project folder now.${bots.some(usesServers) ? '' : ' The bots just talk.'}`,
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
export async function sendChat(id: string, text: string, images: string[] = []): Promise<boolean> {
  try {
    useChatsStore.getState().applyDetail(await chatSend(id, text, images));
    return true;
  } catch (err) {
    reportError(err, 'Could not send the message');
    return false;
  }
}

/** Stop the bots of a chat, or only `botId`. */
export async function stopChat(id: string, botId?: string): Promise<void> {
  try {
    await chatStop(id, botId);
  } catch (err) {
    reportError(err, botId ? 'Could not stop the bot' : 'Could not stop the chat');
  }
}

/** Let the bots go on. With `botId` that bot, which failed, answers again. */
export async function continueChat(id: string, botId?: string): Promise<void> {
  try {
    await chatContinue(id, botId);
  } catch (err) {
    reportError(err, botId ? 'The bot could not try again' : 'Could not continue the chat');
  }
}

/** Answer a bot that asks. False when that did not work. */
export async function answerAsk(
  id: string,
  ask: ChatAsk,
  allow: boolean,
  always = false,
): Promise<boolean> {
  const store = useChatsStore.getState();
  try {
    await chatAnswer(id, ask.id, allow, always);
    await store.loadDetail(id);
    return true;
  } catch (err) {
    reportError(err, 'Could not answer');
    // Maybe it is not asking any more.
    store.loadDetail(id).catch(() => undefined);
    return false;
  }
}

/** Change the task list of a group. False when that did not work. */
export async function changeTasks(id: string, change: ChatTaskChange): Promise<boolean> {
  try {
    useChatsStore.getState().applyDetail(await chatTask(id, change));
    return true;
  } catch (err) {
    reportError(err, 'Could not change the tasks');
    return false;
  }
}

/** Let the bots of a chat, or one, go on from a short summary. False when it did not start. */
export async function compactChat(id: string, botId?: string): Promise<boolean> {
  try {
    useChatsStore.getState().applyDetail(await chatCompact(id, botId));
    return true;
  } catch (err) {
    reportError(err, 'Could not shorten the memory');
    return false;
  }
}

export async function clearChat(id: string, botId?: string): Promise<boolean> {
  try {
    const store = useChatsStore.getState();
    store.applyDetail(await chatClear(id, botId));
    await store.refresh();
    return true;
  } catch (err) {
    reportError(err, 'Could not clear the chat');
    return false;
  }
}

/** Ask, then empty a chat. */
export function confirmClearChat(id: string): void {
  const chat = getChat(id);
  if (!chat) return;
  useUiStore.getState().openDialog({
    kind: 'confirm',
    title: 'Clear Chat',
    message: `Clear chat "${chat.name}"?`,
    detail:
      "The bots forget everything said here. The messages, tasks, pictures and the files the bots made for this chat are moved to HuddlePane's trash, which is emptied after 30 days. Your project folder is not touched.",
    confirmLabel: 'Clear',
    danger: true,
    onConfirm: async () => {
      await clearChat(id);
    },
  });
}

/**
 * Run a command typed in a chat. False when it did nothing (the text is
 * kept). `showTasks` shows the task list of the chat.
 */
export async function runSlash(
  id: string,
  line: SlashLine,
  showTasks: () => void,
): Promise<boolean> {
  const chat = getChat(id);
  if (!chat) return false;
  if (line.problem) {
    toast(line.problem);
    return false;
  }
  const bot = line.bot
    ? useChatsStore.getState().bots.find((b) => chat.botIds.includes(b.id) && b.name === line.bot)
        ?.id
    : undefined;
  const busy = chat.state === 'working';
  switch (line.command) {
    case 'tasks':
      if (chat.kind === 'group') showTasks();
      else toast('Only group chats have tasks.');
      return true;
    case 'compact':
      return compactChat(id, bot);
    case 'clear':
      if (busy) {
        toast('Bots are working. Press Stop first, then clear.');
        return false;
      }
      if (bot) return clearChat(id, bot);
      confirmClearChat(id);
      return true;
    case 'stop':
      if (busy) await stopChat(id);
      else toast('No bot is working right now.');
      return true;
    case 'continue':
      if (chat.state === 'paused') await continueChat(id);
      else toast(busy ? 'The bots are already working.' : 'There is nothing to continue.');
      return true;
    case 'bots':
      editChatDialog(id);
      return true;
    case 'folder':
      if (busy) {
        toast('Bots are working. Press Stop first, then change the folder.');
        return false;
      }
      await pickChatFolder(id);
      return true;
    case 'help':
      useUiStore.getState().openDialog({ kind: 'chatHelp' });
      return true;
  }
}

/** The chat in the active tab. */
export function activeChatId(): string | null {
  const { root, focusedGroupId } = useLayoutStore.getState();
  const tab = activeSessionOf(focusedGroupId ? findGroup(root, focusedGroupId) : undefined);
  return tab ? chatIdOfTab(tab) : null;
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
      id: 'compact',
      label: 'Shorten Memory',
      icon: 'fold',
      disabled: chat.state === 'working' || !chat.lastMessage,
      run: () => void compactChat(id),
    },
    {
      id: 'clear',
      label: 'Clear...',
      icon: 'clear-all',
      disabled: chat.state === 'working' || !chat.lastMessage,
      run: () => confirmClearChat(id),
    },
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

/**
 * Talk to a bot directly in a terminal, next to the chat. It goes on from a
 * copy of what the bot remembers; a second click shows the same terminal.
 */
export async function openBotTerminal(chatId: string, botId: string): Promise<void> {
  try {
    const session = await chatTerminal(chatId, botId);
    useSessionsStore.getState().upsert(session);
    void useSessionsStore
      .getState()
      .refresh()
      .catch(() => undefined);
    const layout = useLayoutStore.getState();
    const shown = groupOfSession(layout.root, session.id);
    const chat = groupOfSession(layout.root, chatTabId(chatId));
    if (shown) layout.open(session.id, shown.id);
    else if (chat) layout.split(chat.id, 'bottom', session.id);
    else layout.open(session.id);
    stopWhenClosed(session.id);
  } catch (err) {
    reportError(err);
  }
}

/** Bot terminals that are open in a tab. */
const botTerminals = new Set<string>();
let watchingTabs = false;

/**
 * Stop a bot terminal once its tab is closed: an agent left running in the
 * background keeps hundreds of MB of memory. Its conversation is saved.
 */
function stopWhenClosed(id: string): void {
  botTerminals.add(id);
  if (watchingTabs) return;
  watchingTabs = true;
  useLayoutStore.subscribe(({ root }) => {
    for (const sid of [...botTerminals]) {
      if (groupOfSession(root, sid)) continue;
      botTerminals.delete(sid);
      void stopSession(sid);
    }
  });
}

export function botMenuItems(bot: Bot): MenuEntry[] {
  return [
    { id: 'edit', label: 'Edit Bot...', icon: 'edit', run: () => editBotDialog(bot) },
    {
      id: 'copy',
      label: 'Make a Copy...',
      icon: 'copy',
      run: () => useUiStore.getState().openDialog({ kind: 'bot', copyOf: bot }),
    },
    {
      id: 'delete',
      label: 'Delete',
      icon: 'trash',
      danger: true,
      run: () => confirmDeleteBot(bot.id),
    },
  ];
}
