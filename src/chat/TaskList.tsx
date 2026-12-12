import { useId, useRef, useState, type KeyboardEvent } from 'react';

import { changeTasks } from '../app/chatCommands';
import { Codicon } from '../components/primitives';
import { IconButton } from '../components/views/common';
import type { Bot, ChatDetail, ChatTask, ChatTaskState } from '../ipc/types';
import { useUiStore, type MenuEntry } from '../stores/ui';
import { BotBadge } from './parts';
import { PictureButton } from './PictureTiles';
import { blockedBy, doneLine, isStuck, needsReview, splitTasks, taskLine } from './tasks';

const STATES: Record<ChatTaskState, { label: string; icon: string }> = {
  todo: { label: 'To do', icon: 'circle-large-outline' },
  doing: { label: 'Being done', icon: 'loading' },
  done: { label: 'Done', icon: 'pass-filled' },
};

/** The work of a group, split into tasks. */
export function TaskList({
  chat,
  bots,
  onPlan,
}: {
  chat: ChatDetail;
  bots: readonly Bot[];
  /** Ask the first bot to make the list. */
  onPlan: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const doneId = useId();
  const { tasks } = chat;
  const { done, open } = splitTasks(tasks);
  const folded = doneLine(done);
  const row = (t: ChatTask, compact: boolean) => (
    <TaskRow
      key={t.id}
      chatId={chat.id}
      task={t}
      tasks={tasks}
      bots={bots}
      stuck={isStuck(t, chat)}
      compact={compact}
    />
  );
  const stopAdding = () => {
    setAdding(false);
    // The button is back after this render.
    setTimeout(() => addButton.current?.focus(), 0);
  };
  return (
    <section className="tasks" aria-label="Tasks">
      <header className="tasks-head">
        <h4>Tasks</h4>
        <span className="team-line">{taskLine(tasks)}</span>
      </header>
      {tasks.length === 0 && !adding && (
        <p className="tasks-empty">Ask the first bot to plan the work, or add a task.</p>
      )}
      {done.length > 0 && (
        <>
          <button
            type="button"
            className="tasks-done-toggle"
            aria-expanded={showDone}
            aria-controls={doneId}
            onClick={() => setShowDone(!showDone)}
          >
            <Codicon name={showDone ? 'chevron-down' : 'chevron-right'} />
            <Codicon name="pass-filled" className="tasks-done-icon" />
            <span>{folded.count}</span>
            {folded.waiting && <span className="tasks-waiting">· {folded.waiting}</span>}
          </button>
          {showDone && (
            <ul className="task-list done-list" id={doneId}>
              {done.map((t) => row(t, true))}
            </ul>
          )}
        </>
      )}
      {open.length > 0 && <ul className="task-list">{open.map((t) => row(t, false))}</ul>}
      {adding ? (
        <AddTask chatId={chat.id} bots={bots} onClose={stopAdding} />
      ) : (
        <div className="tasks-buttons">
          {tasks.length === 0 && (
            <button type="button" className="btn secondary" onClick={onPlan}>
              Plan the Work
            </button>
          )}
          <button
            ref={addButton}
            type="button"
            className="tasks-add"
            onClick={() => setAdding(true)}
          >
            <Codicon name="add" />
            Add Task
          </button>
        </div>
      )}
    </section>
  );
}

function TaskRow({
  chatId,
  task,
  tasks,
  bots,
  stuck,
  compact,
}: {
  chatId: string;
  task: ChatTask;
  tasks: readonly ChatTask[];
  bots: readonly Bot[];
  /** Its bot stopped without saying it is done. */
  stuck: boolean;
  /** One line until it is opened: a finished task. */
  compact: boolean;
}) {
  const [asking, setAsking] = useState(false);
  // A compact row opens fully; a long title is cut to a few lines until clicked.
  const [open, setOpen] = useState(false);
  const full = !compact || open;
  const [busy, setBusy] = useState(false);
  const bot = bots.find((b) => b.id === task.botId);
  const blocked = blockedBy(task, tasks);
  const { label, icon } = STATES[task.state];
  const picture = task.state === 'done' ? task.images[task.images.length - 1] : undefined;
  const state = task.approved ? 'Done, looks good' : stuck ? 'Stopped, still in work' : label;

  const set = (next: ChatTaskState) =>
    void changeTasks(chatId, { type: 'set', taskId: task.id, state: next });
  const menu: MenuEntry[] = [
    task.state === 'done'
      ? { id: 'reopen', label: 'Reopen', icon: 'discard', run: () => set('todo') }
      : { id: 'done', label: 'Mark Done', icon: 'check', run: () => set('done') },
    'separator',
    {
      id: 'remove',
      label: 'Remove',
      icon: 'trash',
      danger: true,
      run: () => void changeTasks(chatId, { type: 'remove', taskId: task.id }),
    },
  ];

  return (
    <li className={`task ${task.state}${full ? '' : ' compact'}`}>
      <span className="task-state" role="img" aria-label={state} title={state}>
        <Codicon
          name={task.approved ? 'verified-filled' : stuck ? 'debug-pause' : icon}
          className={task.state === 'doing' && !stuck ? 'codicon-modifier-spin' : ''}
        />
      </span>
      <div className="task-main">
        <button
          type="button"
          className={`task-title${open ? ' open' : ''}`}
          aria-expanded={open}
          title={open ? undefined : task.title}
          onClick={() => setOpen(!open)}
        >
          <span className="task-number">{task.id}</span> {task.title}
        </button>
        {full && (bot || blocked.length > 0 || task.approved) && (
          <div className="task-info">
            {bot && (
              <>
                <BotBadge botId={bot.id} name={bot.name} />
                <span>{bot.name}</span>
              </>
            )}
            {blocked.length > 0 && <span className="task-after">after {blocked.join(', ')}</span>}
            {task.approved && <span>looks good</span>}
          </div>
        )}
        {full && picture && (
          <div className="task-picture">
            <PictureButton
              chatId={chatId}
              name={picture}
              label={`Open the picture of task ${task.id}`}
            />
          </div>
        )}
        {full && needsReview(task) && !asking && (
          <div className="task-review">
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void changeTasks(chatId, { type: 'approve', taskId: task.id }).finally(() =>
                  setBusy(false),
                );
              }}
            >
              Looks Good
            </button>
            <button type="button" className="btn secondary" onClick={() => setAsking(true)}>
              Ask for Changes
            </button>
          </div>
        )}
        {stuck && !asking && (
          <div className="task-stuck">
            <span>
              {bot ? `${bot.name} stopped` : 'Nobody is on it'}, but this is still in work.
            </span>
            <div className="task-review">
              <button type="button" className="btn" onClick={() => set('done')}>
                Mark Done
              </button>
              <button type="button" className="btn secondary" onClick={() => setAsking(true)}>
                Ask Again
              </button>
            </div>
          </div>
        )}
        {(needsReview(task) || stuck) && asking && (
          <AskForChanges
            chatId={chatId}
            task={task}
            name={bot?.name ?? 'the bot'}
            onClose={() => setAsking(false)}
          />
        )}
      </div>
      <IconButton
        icon="ellipsis"
        label={`More for task ${task.id}`}
        className="task-more"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          useUiStore.getState().openMenu({
            x: r.left,
            y: r.bottom + 2,
            items: menu,
            returnFocus: e.currentTarget,
          });
        }}
      />
    </li>
  );
}

/** Esc closes a small form, and nothing around it. */
function closeOnEscape(e: KeyboardEvent, onClose: () => void): void {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  onClose();
}

function AskForChanges({
  chatId,
  task,
  name,
  onClose,
}: {
  chatId: string;
  task: ChatTask;
  name: string;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const change = { type: 'redo', taskId: task.id, text: text.trim() } as const;
    if (await changeTasks(chatId, change)) onClose();
    else setBusy(false);
  };
  return (
    <form
      className="task-form"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onKeyDown={(e) => closeOnEscape(e, onClose)}
    >
      <textarea
        className="input"
        rows={3}
        autoFocus
        value={text}
        aria-label={`What ${name} should change`}
        placeholder={`What should ${name} change?`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void send();
        }}
      />
      <div className="task-review">
        <button type="submit" className="btn" disabled={!text.trim() || busy}>
          Send
        </button>
        <button type="button" className="btn secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AddTask({
  chatId,
  bots,
  onClose,
}: {
  chatId: string;
  bots: readonly Bot[];
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [botId, setBotId] = useState('');
  const [busy, setBusy] = useState(false);
  const id = useId();
  const bot = bots.find((b) => b.id === botId);
  const add = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const change = { type: 'add' as const, title: title.trim(), botId: bot?.id ?? null, after: [] };
    if (await changeTasks(chatId, change)) onClose();
    else setBusy(false);
  };
  return (
    <form
      className="task-form"
      aria-label="New task"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
      onKeyDown={(e) => closeOnEscape(e, onClose)}
    >
      <input
        className="input"
        autoFocus
        value={title}
        maxLength={300}
        aria-label="What there is to do"
        placeholder="What there is to do"
        onChange={(e) => setTitle(e.target.value)}
      />
      <select
        className="select"
        value={bot?.id ?? ''}
        aria-label="Who does it"
        aria-describedby={id}
        onChange={(e) => setBotId(e.target.value)}
      >
        <option value="">Nobody yet</option>
        {bots.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <span className="hint" id={id}>
        {bot ? `${bot.name} starts when you add it.` : 'Pick a bot to get it started.'}
      </span>
      <div className="task-review">
        <button type="submit" className="btn" disabled={!title.trim() || busy}>
          Add
        </button>
        <button type="button" className="btn secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
