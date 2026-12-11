/** What the bots of a chat may do with its folder, in words. */
import type { Bot } from '../ipc/types';

type Editor = Pick<Bot, 'name' | 'canEdit'>;

/** The bots that may change files: only those allowed to, and only in a folder. */
export function editorsIn<T extends Editor>(cwd: string | null, bots: readonly T[]): T[] {
  return cwd === null ? [] : bots.filter((b) => b.canEdit);
}

/** One or two sentences about the files in a chat's folder. */
export function folderAccess(bots: readonly Editor[]): string {
  const editors = bots.filter((b) => b.canEdit).map((b) => b.name);
  const last = editors.pop();
  if (last === undefined) return 'Bots can read the files here. They cannot change them.';
  const names = editors.length ? `${editors.join(', ')} and ${last}` : last;
  const readers = bots.filter((b) => !b.canEdit).length;
  if (readers === 0) return `${names} can read and change the files here.`;
  return `${names} can change the files here. The other ${readers === 1 ? 'bot' : 'bots'} can only read them.`;
}
