/** The task list of a group, in words. */
import type { ChatTask } from '../ipc/types';

/** Ids of the tasks that must be done before this one. One that is gone holds up nothing. */
export function blockedBy(task: ChatTask, tasks: readonly ChatTask[]): number[] {
  if (task.state !== 'todo') return [];
  return task.after.filter((id) => tasks.some((t) => t.id === id && t.state !== 'done'));
}

/** `2 of 4 done`. */
export function taskLine(tasks: readonly ChatTask[]): string {
  if (tasks.length === 0) return '';
  return `${tasks.filter((t) => t.state === 'done').length} of ${tasks.length} done`;
}

/**
 * Nobody is at work in the chat, yet the task is still in work: its bot
 * stopped without saying it is done.
 */
export function isStuck(
  task: ChatTask,
  chat: { workingBotIds: readonly string[]; queuedBotIds: readonly string[] },
): boolean {
  return (
    task.state === 'doing' && chat.workingBotIds.length === 0 && chat.queuedBotIds.length === 0
  );
}

/** The user has not said yet whether it is good. A bot must have done it. */
export function needsReview(task: ChatTask): boolean {
  return task.state === 'done' && !task.approved && task.botId !== null;
}

/** Finished tasks, folded away, and the ones still to do, in list order. */
export function splitTasks(tasks: readonly ChatTask[]): {
  done: ChatTask[];
  open: ChatTask[];
} {
  return {
    done: tasks.filter((t) => t.state === 'done'),
    open: tasks.filter((t) => t.state !== 'done'),
  };
}

/** `20 done` and, when some wait for the user, `3 waiting for your OK`. */
export function doneLine(done: readonly ChatTask[]): { count: string; waiting: string } {
  const waiting = done.filter(needsReview).length;
  return {
    count: `${done.length} done`,
    waiting: waiting ? `${waiting} waiting for your OK` : '',
  };
}
