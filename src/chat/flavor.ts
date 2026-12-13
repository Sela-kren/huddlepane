/** Small differences between the bots at work, so that their lines do not all look the same. */
import { useEffect, useState } from 'react';

import type { LiveTurn } from '../stores/live';
import { nowLabel } from './team';

/** The moving signs of `work.css`, `spin-0` and up. */
export const SPINNERS = 8;

/** The sign of the bot at this place of the chat. No two are the same until they run out. */
export const spinnerOf = (place: number) => `spin-${Math.max(0, place) % SPINNERS}`;

/** How `nowLabel` can start, and other words for it that are just as true. */
const WORDS: Readonly<Record<string, readonly string[]>> = {
  Thinking: [
    'Thinking',
    'Working it out',
    'Pondering',
    'Weighing the options',
    'Mulling it over',
    'Connecting the dots',
    'Looking for the best way',
    'Turning it over',
  ],
  Writing: ['Writing', 'Putting it into words', 'Writing it down', 'Drafting the answer'],
  Reading: ['Reading', 'Going through', 'Looking at', 'Studying'],
  'Searching for': ['Searching for', 'Looking for', 'Hunting for'],
  Changing: ['Changing', 'Editing', 'Working on', 'Updating'],
  Running: ['Running', 'Busy with', 'Working through'],
  'Searching the web for': ['Searching the web for', 'Looking on the web for'],
  Opening: ['Opening', 'Visiting'],
  Using: ['Using', 'Working with'],
};

/** Say `label` in one of the other ways, picked by `seed`. */
export function inOtherWords(label: string, seed: number): string {
  for (const [plain, words] of Object.entries(WORDS)) {
    if (label !== plain && !label.startsWith(`${plain} `)) continue;
    return (words[Math.abs(seed) % words.length] ?? plain) + label.slice(plain.length);
  }
  return label;
}

/** How long (ms) a bot that only thinks or writes keeps its words. */
const CHANGE_EVERY = 9000;

/**
 * What a bot does this moment, in words that differ from bot to bot and change from step to step,
 * or with time when there are no steps.
 */
export function useDoing(turn: LiveTurn | undefined, place: number): string {
  const label = nowLabel(turn);
  const alone = label in WORDS;
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!alone) return;
    const timer = setInterval(() => setRound((n) => n + 1), CHANGE_EVERY);
    return () => clearInterval(timer);
  }, [alone]);
  return inOtherWords(label, place + (turn?.steps.length ?? 0) + (alone ? round : 0));
}
