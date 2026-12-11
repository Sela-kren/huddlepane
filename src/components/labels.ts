import type { ChatState, LinkState, Machine, SessionStatus } from '../ipc/types';

export const STATUS_LABELS: Record<SessionStatus, string> = {
  working: 'Working',
  idle: 'Idle',
  waiting: 'Waiting for input',
  stopped: 'Stopped',
  disconnected: 'Disconnected',
};

export const LINK_LABELS: Record<LinkState, string> = {
  unknown: 'Not connected',
  checking: 'Connecting...',
  connected: 'Connected',
  retrying: 'Disconnected, trying again',
  offline: 'Disconnected',
};

export const CHAT_STATE_LABELS: Record<ChatState, string> = {
  idle: 'Ready',
  working: 'A bot is writing',
  paused: 'Paused',
};

/** Sentence about a lost connection. The session itself is not over. */
export function disconnectedText(machine: Machine | undefined, message?: string): string {
  if (!machine) return message ?? 'Disconnected.';
  const lost = `Disconnected from ${machine.name}.`;
  switch (machine.link) {
    case 'checking':
      return `${lost} Reconnecting...`;
    case 'retrying':
      return `${lost} ${machine.message ?? ''} Trying again soon.`.replace(/ +/g, ' ');
    case 'offline':
      return machine.message ? `${lost} ${machine.message}` : lost;
    default:
      return lost;
  }
}
