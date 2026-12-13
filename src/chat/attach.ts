/** Pictures that the user adds to a message, until it is sent. */
import { create } from 'zustand';

import { reportError, toast } from '../app/commands';
import { chatImageAdd } from '../ipc/api';
import { keepPicture } from './pictures';

export const MAX_PICTURES = 8;
export const MAX_BYTES = 20 * 1024 * 1024;
/** What the file picker offers. */
export const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export interface Attachment {
  key: number;
  /** To show it here. */
  url: string;
  /** Name of the file. */
  label: string;
  /** What the backend calls it. Missing while it is on its way there. */
  name?: string;
}

interface AttachState {
  /** By chat id, like the unsent text. */
  byChat: Readonly<Record<string, readonly Attachment[]>>;
}

export const useAttachStore = create<AttachState>()(() => ({ byChat: {} }));

const NONE: readonly Attachment[] = [];

export function attachmentsOf(state: AttachState, chatId: string): readonly Attachment[] {
  return state.byChat[chatId] ?? NONE;
}

function change(
  chatId: string,
  update: (list: readonly Attachment[]) => readonly Attachment[],
): void {
  const state = useAttachStore.getState();
  const list = update(attachmentsOf(state, chatId));
  useAttachStore.setState({ byChat: { ...state.byChat, [chatId]: list } });
}

/** Why a file cannot be added, or `null`. */
export function fileProblem(file: Pick<File, 'name' | 'type' | 'size'>): string | null {
  if (!PICTURE_TYPES.includes(file.type)) {
    return file.type.startsWith('image/')
      ? 'Only PNG, JPG, GIF and WebP pictures can be added.'
      : 'Only pictures can be added here. Put other files in the project folder, so the bots can read them.';
  }
  if (file.size === 0) return `${file.name || 'That picture'} is empty.`;
  if (file.size > MAX_BYTES) {
    return `${file.name || 'That picture'} is too big. A picture can have up to 20 MB.`;
  }
  return null;
}

export function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsDataURL(file);
  });
}

let lastKey = 0;

async function upload(chatId: string, file: File): Promise<void> {
  lastKey += 1;
  const key = lastKey;
  const url = URL.createObjectURL(file);
  change(chatId, (list) => [...list, { key, url, label: file.name || 'Picture' }]);
  try {
    const name = await chatImageAdd(chatId, await base64(file));
    if (!attachmentsOf(useAttachStore.getState(), chatId).some((a) => a.key === key)) return;
    keepPicture(chatId, name, url);
    change(chatId, (list) =>
      // The same picture twice is of no use.
      list.some((a) => a.name === name)
        ? list.filter((a) => a.key !== key)
        : list.map((a) => (a.key === key ? { ...a, name } : a)),
    );
  } catch (err) {
    removePicture(chatId, key);
    reportError(err, 'Could not add the picture');
  }
}

/** Add pictures to the next message of a chat. Says so when some cannot be added. */
export function addPictures(chatId: string, files: Iterable<File>): void {
  const problems = new Set<string>();
  let room = MAX_PICTURES - attachmentsOf(useAttachStore.getState(), chatId).length;
  for (const file of files) {
    const problem = fileProblem(file);
    if (problem) {
      problems.add(problem);
    } else if (room <= 0) {
      problems.add(`A message can have up to ${MAX_PICTURES} pictures.`);
    } else {
      room -= 1;
      void upload(chatId, file);
    }
  }
  problems.forEach((problem) => toast(problem, 'warning'));
}

export function removePicture(chatId: string, key: number): void {
  const gone = attachmentsOf(useAttachStore.getState(), chatId).find((a) => a.key === key);
  change(chatId, (list) => list.filter((a) => a.key !== key));
  // One that arrived may be shown elsewhere.
  if (gone && !gone.name) URL.revokeObjectURL(gone.url);
}

/** Take the pictures out, to send them. */
export function takePictures(chatId: string): readonly Attachment[] {
  const list = attachmentsOf(useAttachStore.getState(), chatId);
  if (list.length > 0) change(chatId, () => []);
  return list;
}

/** The message was not sent. */
export function returnPictures(chatId: string, list: readonly Attachment[]): void {
  if (list.length > 0) change(chatId, (now) => [...list, ...now].slice(0, MAX_PICTURES));
}
