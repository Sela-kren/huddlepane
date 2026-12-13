/** What a bot did during a turn, in words. */
import type { BotStep } from '../ipc/types';

type Verb = 'read' | 'search' | 'change' | 'run' | 'web' | 'open' | 'use' | 'compact';

function verbOf(tool: string): Verb {
  if (tool === 'Read') return 'read';
  if (tool === 'Grep' || tool === 'Glob') return 'search';
  if (tool === 'Edit' || tool === 'Write') return 'change';
  if (tool === 'Shell' || tool === 'Bash' || tool === 'PowerShell') return 'run';
  if (tool === 'WebSearch') return 'web';
  if (tool === 'WebFetch') return 'open';
  if (tool === 'Compact') return 'compact';
  return 'use';
}

/** What an MCP tool is called in Claude Code: `mcp__<server>__<tool>`. */
const MCP = /^mcp__(.+?)(?:__(.+))?$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;
/** A path up to this long is shown as it is. */
const MAX_PATH = 40;

/** The end of a long path, which says most: `…/town/island.py`. */
export function shortPath(path: string): string {
  if (path.length <= MAX_PATH) return path;
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const last = parts.pop();
  if (!last) return path;
  if (UUID.test(last)) return `…/${last.slice(0, 8)}`;
  const folder = parts.pop();
  return folder && !UUID.test(folder) ? `…/${folder}/${last}` : `…/${last}`;
}

/** `cd folder &&`, `NAME=value;` or `NAME=value` before a command: not what it does. */
const LEAD = new RegExp(
  String.raw`^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)[ \t]*(?:&&|;|\n)|` +
    String.raw`(?:export\s+)?\w+=(?:"[^"$\x60]*"|'[^']*'|[^\s;&|$\x60("']*)(?:[ \t]*(?:&&|;|\n)|[ \t]+))\s*(?=\S)`,
);
const QUOTED_PATH = /(["'])((?:[a-z]:[\\/]|\/)[^"'\n]*)\1/gi;
const BARE_PATH = /(?<![\w.:~*}$/\\-])(?:[a-z]:[\\/]|\/)[^\s"';|&()<>]+/gi;

/** What a command does, without the folder it starts in and the text of a script in it. */
export function shortCommand(command: string): string {
  let text = command.trim();
  for (let lead = LEAD.exec(text); lead; lead = LEAD.exec(text)) text = text.slice(lead[0].length);
  text = text
    .replace(/\s*<<-?\s*["']?\w+["']?[\s\S]*$/, '')
    .replace(/\b(python3?|node) -[ce] ["'][\s\S]*$/, '$1 -')
    .replace(/\b(python3?|node) -$/, '$1 script')
    .replace(QUOTED_PATH, (_, _quote, path: string) => shortPath(path))
    .replace(BARE_PATH, shortPath)
    .replace(/\s+/g, ' ')
    .trim();
  if (/^python3? script$/.test(text)) return 'a Python script';
  if (text === 'node script') return 'a Node script';
  return text;
}

/**
 * What was used: `blender: get objects summary`, `the skill blender-3d`. `full` keeps paths and
 * commands as they are.
 */
function usedName({ tool, target }: BotStep, full: boolean): string {
  const [, server, name] = MCP.exec(tool) ?? [];
  if (server) {
    const what = [name?.replace(/[_-]+/g, ' ').trim(), target].filter(Boolean).join(' ');
    return what ? `${server}: ${what}` : server;
  }
  if (tool === 'Skill') {
    // `plugin:skill`
    const skill = target.slice(target.lastIndexOf(':') + 1);
    return skill ? `the skill ${skill}` : 'a skill';
  }
  if (tool === 'Compact') return 'its memory';
  // A command can have several lines.
  const what = target.replace(/\s+/g, ' ').trim();
  if (tool === 'WebSearch') return what || 'something';
  if (tool === 'WebFetch') return what || 'a page';
  const verb = verbOf(tool);
  if (verb === 'run') return (full ? what : shortCommand(target)) || what || 'a command';
  if (!full && (verb === 'read' || verb === 'change')) return shortPath(what) || tool;
  return what || tool;
}

const NOW: Record<Verb, string> = {
  read: 'Reading',
  search: 'Searching for',
  change: 'Changing',
  run: 'Running',
  web: 'Searching the web for',
  open: 'Opening',
  use: 'Using',
  compact: 'Shortening',
};

const DONE: Record<Verb, string> = {
  read: 'Read',
  search: 'Searched for',
  change: 'Changed',
  run: 'Ran',
  web: 'Searched the web for',
  open: 'Opened',
  use: 'Used',
  compact: 'Shortened',
};

const TRY: Record<Verb, string> = {
  read: 'read',
  search: 'search for',
  change: 'change',
  run: 'run',
  web: 'search the web for',
  open: 'open',
  use: 'use',
  compact: 'shorten',
};

const ICONS: Record<Verb, string> = {
  read: 'file',
  search: 'search',
  change: 'edit',
  run: 'terminal',
  web: 'globe',
  open: 'globe',
  use: 'tools',
  compact: 'fold',
};

export function stepIcon(step: BotStep): string {
  if (step.failed) return 'circle-slash';
  if (step.missing) return 'search';
  return step.tool === 'Skill' ? 'book' : ICONS[verbOf(step.tool)];
}

/** HuddlePane's own tools, in words: while it runs, once it is over, failed. */
const HUDDLE = new Map<string, readonly [string, string, string]>([
  [
    'mcp__huddle__start_background_blender',
    [
      'Starting a background Blender',
      'Started a background Blender',
      'Could not start a background Blender',
    ],
  ],
  [
    'mcp__huddle__wait_for_job',
    [
      'Waiting for the background Blender',
      'Waited for the background Blender',
      'Could not wait for the background Blender',
    ],
  ],
  [
    'mcp__huddle__list_jobs',
    [
      'Looking at the background Blenders',
      'Looked at the background Blenders',
      'Could not look at the background Blenders',
    ],
  ],
]);

/**
 * One step: `Reading src/a.ts`, or `Read src/a.ts` once it is over. `full`: with the whole path or
 * command, for a tooltip.
 */
export function stepLabel(step: BotStep, now = false, full = false): string {
  const own = HUDDLE.get(step.tool);
  if (own && !step.missing) return own[step.failed ? 2 : now ? 0 : 1];
  // A skill is a text that the bot reads.
  const verb = step.tool === 'Skill' ? 'read' : verbOf(step.tool);
  const what = usedName(step, full);
  if (step.failed) return `Could not ${TRY[verb]} ${what}`;
  if (step.missing) return `Did not find ${what}`;
  return `${(now ? NOW : DONE)[verb]} ${what}`;
}

/** All of them: `Read 2 files, changed 1 file`. Counts each file once. */
export function stepSummary(steps: readonly BotStep[]): string {
  const ok = steps.filter((s) => !s.failed && !s.missing);
  const count = (verb: Verb) =>
    new Set(ok.filter((s) => verbOf(s.tool) === verb).map((s) => s.target)).size;
  const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
  const parts: string[] = [];
  const read = count('read');
  if (read) parts.push(`read ${files(read)}`);
  const searched = ok.filter((s) => verbOf(s.tool) === 'search').length;
  if (searched) parts.push(searched === 1 ? 'searched once' : `searched ${searched} times`);
  const changed = count('change');
  if (changed) parts.push(`changed ${files(changed)}`);
  const ran = ok.filter((s) => verbOf(s.tool) === 'run').length;
  if (ran) parts.push(`ran ${ran === 1 ? 'a command' : `${ran} commands`}`);
  if (ok.some((s) => verbOf(s.tool) === 'web')) parts.push('searched the web');
  const pages = count('open');
  if (pages) parts.push(`opened ${pages === 1 ? 'a page' : `${pages} pages`}`);
  const used = ok.filter((s) => verbOf(s.tool) === 'use').length;
  if (used) parts.push(`used ${used === 1 ? 'a tool' : `${used} tools`}`);
  const failed = steps.filter((s) => s.failed).length;
  if (failed) parts.push(`${failed} did not work`);
  // Not worth a word next to what it did find.
  if (parts.length === 0 && steps.length > 0) return 'Did not find what it looked for';
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
