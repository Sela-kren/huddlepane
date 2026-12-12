import type { Bot } from '../ipc/types';

/** Effort levels in plain words. */
const EFFORTS: Record<string, string> = {
  none: 'none',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'extra high',
  max: 'max',
  ultra: 'ultra',
};

/** What the effort picker says about a level. */
const EFFORT_HINTS: Record<string, string> = {
  low: 'fastest, uses the least',
  medium: 'balanced',
  high: 'thinks more',
  xhigh: 'for hard work',
  max: 'slowest, uses the most',
  ultra: 'the most Codex can do',
};

export function effortName(effort: string): string {
  return EFFORTS[effort] ?? effort;
}

export function effortOption(effort: string): string {
  const hint = EFFORT_HINTS[effort];
  const name = effortName(effort);
  return hint ? `${name[0]?.toUpperCase()}${name.slice(1)} (${hint})` : name;
}

/** `opus` → `Opus`; Codex models keep their name, such as `gpt-6.2-sol`. */
export function modelName(model: string): string {
  return /^[a-z]+$/.test(model) ? `${model[0]?.toUpperCase()}${model.slice(1)}` : model;
}

/** "Opus · high", or null when the bot uses the account's defaults. */
export function brainLabel(bot: Pick<Bot, 'model' | 'effort'>): string | null {
  const parts = [bot.model && modelName(bot.model), bot.effort && effortName(bot.effort)];
  const shown = parts.filter(Boolean);
  if (shown.length === 0) return null;
  if (!bot.model) shown.unshift('Default model');
  return shown.join(' · ');
}

/** For tooltips: what the bot runs on, also when it is the default. */
export function brainAbout(bot: Pick<Bot, 'model' | 'effort'>): string {
  const model = bot.model ? modelName(bot.model) : "the account's default model";
  const effort = bot.effort ? `${effortName(bot.effort)} effort` : 'its default effort';
  return `Runs on ${model}, ${effort}`;
}

/** A name for a copy of `name` that no bot has yet: Coder → Coder-2. */
export function copyName(name: string, taken: readonly string[]): string {
  const lower = new Set(taken.map((n) => n.toLowerCase()));
  const base = name.replace(/-\d+$/, '');
  for (let i = 2; ; i++) {
    const tail = `-${i}`;
    const candidate = `${[...base].slice(0, 32 - tail.length).join('')}${tail}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}
