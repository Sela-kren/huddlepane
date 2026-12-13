/** How full the memory of a bot is, in words. */
import type { BotContext } from '../ipc/types';

/** From here on it is worth shortening. Claude does it by itself close to the end. */
const FULL = 0.8;

/** `950`, `12k`, `311k`, `1M`, `1.2M`. */
export function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace('.0', '')}M`;
}

/** The newest count: of the turn that goes on, or of the last one. */
export function contextNow(
  saved: BotContext | undefined,
  live: BotContext | null | undefined,
): BotContext | undefined {
  if (!live) return saved;
  // How much fits is told at the end of a turn.
  return { used: live.used, window: live.window ?? saved?.window ?? null };
}

/** 0 to 1, or null when it is not known how much fits. */
export function contextShare({ used, window }: BotContext): number | null {
  return window ? Math.min(1, used / window) : null;
}

/** `132k/400k`, or `132k` when it is not known how much fits. */
export function contextLabel({ used, window }: BotContext): string {
  return window ? `${tokens(used)}/${tokens(window)}` : tokens(used);
}

export function contextFull(context: BotContext): boolean {
  return (contextShare(context) ?? 0) >= FULL;
}

/** For tooltips. */
export function contextAbout(name: string, context: BotContext | undefined): string {
  if (!context) return `${name} remembers nothing of this chat yet.`;
  const share = contextShare(context);
  const part =
    share === null
      ? ''
      : `, ${Math.round(share * 100)}% of the ${tokens(context.window ?? 0)} that fit`;
  return `${name} remembers ${tokens(context.used)} tokens of this chat${part}. All of it goes along with every reply, so a shorter memory uses less of your limit.`;
}
