import type { SessionStatus } from '../ipc/types';

export const STATUS_LABELS: Record<SessionStatus, string> = {
  working: 'Working',
  idle: 'Idle',
  waiting: 'Waiting for input',
  stopped: 'Stopped',
};
