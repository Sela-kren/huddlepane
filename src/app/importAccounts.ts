/**
 * Offer the agent logins already on this computer: once at first start, and
 * whenever the user asks from Accounts.
 */
import { agentsDetect } from '../ipc/api';
import type { Profile } from '../ipc/types';
import { useUiStore } from '../stores/ui';
import { reportError, toast } from './commands';

const OFFERED_KEY = 'agentdeck.importOffered';

function wasOffered(): boolean {
  try {
    return localStorage.getItem(OFFERED_KEY) !== null;
  } catch {
    return true; // Without storage it would ask at every start.
  }
}

/** At start: ask once, and only if there is something to use. */
export async function offerImportOnce(): Promise<void> {
  if (wasOffered()) return;
  const found = await agentsDetect();
  if (!found.some((d) => d.installed) || useUiStore.getState().dialog) return;
  useUiStore.getState().openDialog({ kind: 'importAccounts', found });
  try {
    localStorage.setItem(OFFERED_KEY, '1');
  } catch {
    // ignore
  }
}

export async function importAccounts(): Promise<void> {
  try {
    const found = await agentsDetect();
    if (found.length > 0) useUiStore.getState().openDialog({ kind: 'importAccounts', found });
    else toast('No other agent logins were found on this computer.');
  } catch (err) {
    reportError(err, 'Could not look for accounts');
  }
}

/** `base`, or `base-2`, `base-3`... if an account has that name. */
export function freeAccountName(base: string, profiles: readonly Profile[]): string {
  const taken = new Set(profiles.map((p) => p.name.toLowerCase()));
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}
