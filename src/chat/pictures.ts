/** The pictures of bots and users: which ones a chat has, and loading them. */
import { useEffect, useState } from 'react';

import { chatImage } from '../ipc/api';
import type { Bot, ChatMessage } from '../ipc/types';
import type { LiveTurns } from '../stores/live';
import { useUiStore } from '../stores/ui';

export interface Picture {
  name: string;
  botId: string | null;
  /** Who made or added it. */
  author: string;
  /** RFC 3339, `null` while the bot is still at work. */
  at: string | null;
}

const authorOf = (m: ChatMessage) => (m.kind === 'user' ? 'You' : m.name);

/** Every picture of a chat, the oldest first. One that was shown again counts once. */
export function picturesOf(
  messages: readonly ChatMessage[],
  turns: LiveTurns = {},
  bots: readonly Pick<Bot, 'id' | 'name'>[] = [],
): Picture[] {
  const found = new Map<string, Picture>();
  const add = (name: string, rest: Omit<Picture, 'name'>) => {
    if (!found.has(name)) found.set(name, { name, ...rest });
  };
  for (const m of messages) {
    for (const name of m.images ?? []) add(name, { botId: m.botId, author: authorOf(m), at: m.at });
  }
  for (const t of Object.values(turns)) {
    const author = bots.find((b) => b.id === t.botId)?.name ?? '';
    for (const name of t.images) add(name, { botId: t.botId, author, at: null });
  }
  return [...found.values()];
}

export function openPicture(chatId: string, name: string): void {
  useUiStore.getState().openDialog({ kind: 'pictures', chatId, name });
}

export interface LoadedPicture {
  url: string;
  width: number;
  height: number;
}

const keyOf = (chatId: string, name: string) => `${chatId}/${name}`;

// A name stands for its content, so nothing here ever gets old.
const loading = new Map<string, Promise<LoadedPicture>>();
const ready = new Map<string, LoadedPicture>();

async function decode(url: string): Promise<LoadedPicture> {
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
  return { url, width: img.naturalWidth, height: img.naturalHeight };
}

async function fetchPicture(chatId: string, name: string): Promise<LoadedPicture> {
  return decode(URL.createObjectURL(await chatImage(chatId, name)));
}

/** The user just added this one, so it needs no loading. */
export function keepPicture(chatId: string, name: string, url: string): void {
  const key = keyOf(chatId, name);
  if (loading.has(key)) return;
  const picture = decode(url);
  loading.set(key, picture);
  picture.then(
    (p) => ready.set(key, p),
    () => loading.delete(key),
  );
}

function load(chatId: string, name: string): Promise<LoadedPicture> {
  const key = keyOf(chatId, name);
  let picture = loading.get(key);
  if (!picture) {
    picture = fetchPicture(chatId, name);
    loading.set(key, picture);
    picture.then(
      (p) => ready.set(key, p),
      // Try again the next time it is shown.
      () => loading.delete(key),
    );
  }
  return picture;
}

/** Load a picture once `wanted`. */
export function usePicture(
  chatId: string,
  name: string,
  wanted = true,
): { picture: LoadedPicture | undefined; atOnce: boolean; failed: boolean } {
  const key = keyOf(chatId, name);
  const [result, setResult] = useState<{ key: string; failed: boolean } | null>(null);
  const picture = ready.get(key);
  // One that was there from the start needs no fading in.
  const [atOnce] = useState(picture !== undefined);
  const start = wanted && !picture;

  useEffect(() => {
    if (!start) return;
    let gone = false;
    const done = (failed: boolean) => {
      if (!gone) setResult({ key, failed });
    };
    load(chatId, name).then(
      () => done(false),
      () => done(true),
    );
    return () => {
      gone = true;
    };
  }, [start, key, chatId, name]);

  return { picture, atOnce, failed: !picture && result?.key === key && result.failed };
}
