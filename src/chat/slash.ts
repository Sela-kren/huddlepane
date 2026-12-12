/** Commands typed in the message box: `/clear`, `/compact @Ann`. */
import { findMentions } from './mentions';

export type SlashName =
  'tasks' | 'compact' | 'clear' | 'stop' | 'continue' | 'bots' | 'folder' | 'help';

export interface SlashCommand {
  name: SlashName;
  icon: string;
  /** What it does, in one line. */
  hint: string;
  /** `@Name` after it means only that bot. */
  forBot?: boolean;
  /** Only in a group. */
  forGroup?: boolean;
}

export const SLASH: readonly SlashCommand[] = [
  { name: 'tasks', icon: 'tasklist', hint: 'Show the tasks of this group', forGroup: true },
  {
    name: 'compact',
    icon: 'fold',
    hint: 'Shorten what the bots remember, to use less of your limit',
    forBot: true,
  },
  { name: 'clear', icon: 'clear-all', hint: 'Empty this chat and start over', forBot: true },
  { name: 'stop', icon: 'debug-stop', hint: 'Stop the bots that are working' },
  { name: 'continue', icon: 'debug-continue', hint: 'Let paused bots go on' },
  { name: 'bots', icon: 'hubot', hint: 'Add or remove bots' },
  { name: 'folder', icon: 'folder-opened', hint: 'Change the project folder' },
  { name: 'help', icon: 'question', hint: 'Show what you can type here' },
];

/** A command as it was typed. */
export interface SlashLine {
  command: SlashName;
  /** Only for this bot. */
  bot?: string;
  /** What is wrong with it; it must not run. */
  problem?: string;
}

/** The letters of the command being typed at the start of the box, or `null`. */
export function slashQuery(text: string, caret: number): string | null {
  return /^\/([a-z]*)$/i.exec(text.slice(0, caret))?.[1] ?? null;
}

export function slashOptions(query: string, group = true): SlashCommand[] {
  const start = query.toLowerCase();
  return SLASH.filter((c) => c.name.startsWith(start) && (group || !c.forGroup));
}

/**
 * The command in a message, or `null` for a normal message: only a known
 * command as the first word counts, so a path like `/usr/bin` is just text.
 */
export function parseSlash(text: string, names: readonly string[]): SlashLine | null {
  const [, word, rest = ''] = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
  const command = SLASH.find((c) => c.name === word);
  if (!command) return null;
  const { name, forBot } = command;
  const who = rest.trim();
  if (!who) return { command: name };
  const [mention] = forBot ? findMentions(who, names) : [];
  if (mention && mention.start === 0 && mention.end === who.length) {
    return mention.name === null ? { command: name } : { command: name, bot: mention.name };
  }
  return {
    command: name,
    problem: forBot
      ? `Write /${name} alone, or /${name} @Name for one bot of this chat.`
      : `Write /${name} alone.`,
  };
}
