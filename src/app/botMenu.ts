/** The menu of a bot in a chat: what its agent offers as commands, such as /compact and /model. */
import { effortName, effortOption, modelName } from '../chat/brain';
import { contextLabel, contextShare } from '../chat/context';
import { botModels, botSave } from '../ipc/api';
import type { Bot, BotContext, ModelChoice } from '../ipc/types';
import { getBot, useChatsStore } from '../stores/chats';
import { useProfilesStore } from '../stores/profiles';
import { useUiStore, type MenuEntry } from '../stores/ui';
import { clearChat, compactChat, editBotDialog, openBotTerminal, stopChat } from './chatCommands';
import { reportError } from './commands';

function memoryLabel(context: BotContext | undefined): string {
  if (!context) return 'Memory: empty';
  const share = contextShare(context);
  const part = share === null ? ' tokens' : ` (${Math.round(share * 100)}% full)`;
  return `Memory: ${contextLabel(context)}${part}`;
}

/** Give a bot another model or effort. It goes on with what it remembers. */
async function setBrain(id: string, brain: Pick<Bot, 'model' | 'effort'>): Promise<void> {
  const bot = getBot(id);
  if (!bot) return;
  try {
    await botSave({ ...bot, ...brain });
    await useChatsStore.getState().refresh();
  } catch (err) {
    reportError(err, `Could not change ${bot.name}`);
  }
}

function confirmForget(chatId: string, bot: Bot): void {
  useUiStore.getState().openDialog({
    kind: 'confirm',
    title: 'Clear Memory',
    message: `Let ${bot.name} forget this chat?`,
    detail: `${bot.name} starts fresh and no longer knows what was said here. The messages stay. To keep the important parts, use Compact Memory.`,
    confirmLabel: 'Clear Memory',
    danger: true,
    onConfirm: async () => {
      await clearChat(chatId, bot.id);
    },
  });
}

/** Open a list to pick from, where the menu of the bot was. */
function openChoices(at: HTMLElement, items: MenuEntry[]): void {
  const r = at.getBoundingClientRect();
  useUiStore.getState().openMenu({ x: r.left, y: r.bottom + 2, items, returnFocus: at });
}

async function modelsOf(bot: Bot): Promise<ModelChoice[]> {
  return botModels(bot.profile).catch(() => []);
}

async function chooseModel(at: HTMLElement, bot: Bot): Promise<void> {
  const models = await modelsOf(bot);
  const item = (id: string, name: string, efforts?: readonly string[]): MenuEntry => ({
    id: id || 'default',
    label: name,
    icon: (bot.model ?? '') === id ? 'check' : undefined,
    run: () => {
      // A level that the new model does not take goes back to its default.
      const keep = !efforts || !bot.effort || efforts.includes(bot.effort);
      void setBrain(bot.id, { model: id || undefined, effort: keep ? bot.effort : undefined });
    },
  });
  const other = bot.model && !models.some((m) => m.id === bot.model) ? bot.model : null;
  openChoices(at, [
    item('', 'Account default'),
    ...(other ? [item(other, modelName(other))] : []),
    ...models.map((m) => item(m.id, m.name, m.efforts)),
  ]);
}

async function chooseEffort(at: HTMLElement, bot: Bot): Promise<void> {
  const models = await modelsOf(bot);
  const picked = models.find((m) => m.id === bot.model);
  const [first, ...rest] = models;
  const levels =
    picked?.efforts ??
    (first?.efforts ?? []).filter((e) => rest.every((m) => m.efforts.includes(e)));
  const item = (effort: string, label: string): MenuEntry => ({
    id: effort || 'default',
    label,
    icon: (bot.effort ?? '') === effort ? 'check' : undefined,
    run: () => void setBrain(bot.id, { model: bot.model, effort: effort || undefined }),
  });
  openChoices(at, [item('', 'Model default'), ...levels.map((e) => item(e, effortOption(e)))]);
}

export function openBotMenu(
  at: HTMLElement,
  chatId: string,
  bot: Bot,
  context: BotContext | undefined,
  busy: boolean,
): void {
  const agent = useProfilesStore.getState().profiles.find((p) => p.name === bot.profile)?.agent;
  const program = agent?.type === 'codex' ? 'Codex' : 'Claude Code';
  const items: MenuEntry[] = [
    {
      id: 'memory',
      label: memoryLabel(context),
      icon: 'dashboard',
      disabled: true,
      run: () => undefined,
    },
    {
      id: 'compact',
      label: 'Compact Memory',
      icon: 'fold',
      disabled: busy || !context,
      run: () => void compactChat(chatId, bot.id),
    },
    {
      id: 'clear',
      label: 'Clear Memory...',
      icon: 'clear-all',
      disabled: busy || !context,
      run: () => confirmForget(chatId, bot),
    },
    'separator',
    {
      id: 'model',
      label: `Model: ${bot.model ? modelName(bot.model) : 'Account default'}...`,
      icon: 'sparkle',
      run: () => void chooseModel(at, bot),
    },
    {
      id: 'effort',
      label: `Effort: ${bot.effort ? effortName(bot.effort) : 'Model default'}...`,
      icon: 'lightbulb',
      run: () => void chooseEffort(at, bot),
    },
    {
      id: 'edit',
      label: 'Role, Permissions and Tools...',
      icon: 'settings-gear',
      run: () => editBotDialog(bot),
    },
    'separator',
    {
      id: 'terminal',
      label: `Open in ${program}`,
      icon: 'terminal',
      run: () => void openBotTerminal(chatId, bot.id),
    },
  ];
  if (busy) {
    items.push({
      id: 'stop',
      label: 'Stop',
      icon: 'debug-stop',
      run: () => void stopChat(chatId, bot.id),
    });
  }
  openChoices(at, items);
}
