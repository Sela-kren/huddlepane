/** Command palette ranking and the recently-used list. */
import { fuzzyMatch } from './fuzzy';
import type { Action } from './registry';

const MRU_KEY = 'agentdeck.palette.mru';
const MRU_MAX = 20;

export function loadMru(): string[] {
  try {
    const raw = localStorage.getItem(MRU_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

export function pushMru(id: string): void {
  const next = [id, ...loadMru().filter((x) => x !== id)].slice(0, MRU_MAX);
  try {
    localStorage.setItem(MRU_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

export interface PaletteItem {
  action: Action;
  label: string;
  indices: number[];
  recent: boolean;
  score: number;
}

/** Rank actions for a query: recently used first when empty, best match otherwise. */
export function rankActions(actions: Action[], query: string, mru: string[]): PaletteItem[] {
  const recentRank = new Map(mru.map((id, i) => [id, i]));
  const items: PaletteItem[] = [];
  for (const action of actions) {
    const label = `${action.category}: ${action.title}`;
    const m = fuzzyMatch(query, label);
    if (!m) continue;
    items.push({
      action,
      label,
      indices: m.indices,
      recent: recentRank.has(action.id),
      score: m.score,
    });
  }
  const rank = (a: PaletteItem) => recentRank.get(a.action.id) ?? Infinity;
  if (!query.trim()) {
    items.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  } else {
    items.sort((a, b) => b.score - a.score || rank(a) - rank(b) || a.label.localeCompare(b.label));
  }
  return items;
}
