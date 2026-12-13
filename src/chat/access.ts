/** What the bots of a chat may do, in words. */
import type { Bot } from '../ipc/types';

type Editor = Pick<Bot, 'name' | 'canEdit' | 'canRun' | 'tools'>;

/** The bots that may change files: only those allowed to, and only in a folder. */
export function editorsIn<T extends Editor>(cwd: string | null, bots: readonly T[]): T[] {
  return cwd === null ? [] : bots.filter((b) => b.canEdit);
}

/** The bots that may run commands, after asking: only in a folder. */
export function runnersIn<T extends Editor>(cwd: string | null, bots: readonly T[]): T[] {
  return cwd === null ? [] : bots.filter((b) => b.canRun);
}

/** What a bot may do, a line for each. */
export function abilities(
  bot: Pick<Bot, 'canEdit' | 'canRun' | 'canSearch' | 'autoRun' | 'tools'>,
): string[] {
  const names = toolNames(bot);
  return [
    bot.canEdit ? 'Can change files' : '',
    bot.canRun
      ? bot.autoRun
        ? 'Auto command: runs commands without asking'
        : 'Can run commands, asks you first'
      : '',
    bot.canSearch ? 'Can search the web' : '',
    names ? `Can use ${names}` : '',
  ].filter(Boolean);
}

export function isServer(toolId: string): boolean {
  return toolId.startsWith('mcp:');
}

/** It has an MCP server, so nobody knows what it can change, in any chat. */
export function usesServers(bot: Pick<Bot, 'tools'>): boolean {
  return bot.tools.some(isServer);
}

/** `blender` of `mcp:blender`. */
export function toolName(id: string): string {
  return id.slice(id.indexOf(':') + 1);
}

/** The MCP servers and skills of a bot: `blender, blender-3d`. Empty when it has none. */
export function toolNames(bot: Pick<Bot, 'tools'>): string {
  return [...new Set(bot.tools.map(toolName))].join(', ');
}

function join(bots: readonly Editor[]): string {
  const names = bots.map((b) => b.name);
  const last = names.pop() ?? '';
  return names.length ? `${names.join(', ')} and ${last}` : last;
}

/** A few short sentences about the files in a chat's folder. */
export function folderAccess(bots: readonly Editor[]): string {
  const editors = bots.filter((b) => b.canEdit);
  const users = bots.filter(usesServers);
  const runners = bots.filter((b) => b.canRun);
  const readers = bots.filter((b) => !b.canEdit && !b.canRun && !usesServers(b)).length;
  if (readers === bots.length) {
    return 'Bots can read the files here. They cannot change them.';
  }
  const all = editors.length === bots.length;
  const parts = [
    editors.length
      ? `${join(editors)} can ${all ? 'read and change' : 'change'} the files here.`
      : 'Bots can read the files here.',
  ];
  if (runners.length) parts.push(`${join(runners)} can run commands here if you allow them.`);
  if (users.length) {
    const have = users.length === 1 ? 'has' : 'have';
    parts.push(`${join(users)} ${have} MCP servers, which may change any file on this computer.`);
  }
  if (readers) parts.push(`The other ${readers === 1 ? 'bot' : 'bots'} can only read.`);
  return parts.join(' ');
}
