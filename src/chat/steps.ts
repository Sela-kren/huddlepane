/** What a bot did during a turn, in words. */
import type { BotStep } from '../ipc/types';

type Verb = 'read' | 'search' | 'change' | 'use';

function verbOf(tool: string): Verb {
  if (tool === 'Read') return 'read';
  if (tool === 'Grep' || tool === 'Glob') return 'search';
  if (tool === 'Edit' || tool === 'Write') return 'change';
  return 'use';
}

const NOW: Record<Verb, string> = {
  read: 'Reading',
  search: 'Searching for',
  change: 'Changing',
  use: 'Using',
};

const DONE: Record<Verb, string> = {
  read: 'Read',
  search: 'Searched for',
  change: 'Changed',
  use: 'Used',
};

const TRY: Record<Verb, string> = {
  read: 'read',
  search: 'search for',
  change: 'change',
  use: 'use',
};

const ICONS: Record<Verb, string> = {
  read: 'file',
  search: 'search',
  change: 'edit',
  use: 'tools',
};

export function stepIcon(step: BotStep): string {
  return step.failed ? 'circle-slash' : ICONS[verbOf(step.tool)];
}

/** One step: `Reading src/a.ts`, or `Read src/a.ts` once it is over. */
export function stepLabel(step: BotStep, now = false): string {
  const verb = verbOf(step.tool);
  const what = step.target || step.tool;
  if (step.failed) return `Could not ${TRY[verb]} ${what}`;
  return `${(now ? NOW : DONE)[verb]} ${what}`;
}

/** All of them: `Read 2 files, changed 1 file`. Counts each file once. */
export function stepSummary(steps: readonly BotStep[]): string {
  const ok = steps.filter((s) => !s.failed);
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
  const used = ok.filter((s) => verbOf(s.tool) === 'use').length;
  if (used) parts.push(`used ${used === 1 ? 'a tool' : `${used} tools`}`);
  const failed = steps.length - ok.length;
  if (failed) parts.push(`${failed} did not work`);
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
