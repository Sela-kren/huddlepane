import type { ChatState, LinkState, Machine, SessionStatus, ToolInfo } from '../ipc/types';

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
  working: 'Bots are working',
  paused: 'Paused',
};

export function chatStateLabel(
  chat: { state: ChatState; asks: readonly unknown[] } | undefined,
): string {
  if (chat && chat.asks.length > 0) return 'Needs you';
  return CHAT_STATE_LABELS[chat?.state ?? 'idle'];
}

export const TOOL_KIND_LABELS: Record<ToolInfo['kind'], string> = {
  mcp: 'MCP server',
  skill: 'Skill',
};

/** Codicon names. */
export const TOOL_ICONS: Record<ToolInfo['kind'], string> = {
  mcp: 'mcp',
  skill: 'book',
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
