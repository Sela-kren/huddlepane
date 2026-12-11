import type { ChatState, SessionStatus } from '../ipc/types';

export const STATUS_LABELS: Record<SessionStatus, string> = {
  working: 'Working',
  idle: 'Idle',
  waiting: 'Waiting for input',
  stopped: 'Stopped',
};

export const CHAT_STATE_LABELS: Record<ChatState, string> = {
  idle: 'Ready',
  working: 'A bot is writing',
  paused: 'Paused',
};
