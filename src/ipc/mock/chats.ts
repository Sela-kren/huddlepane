/**
 * In-memory chats for the mock backend. Follows the rules of
 * `src-tauri/src/core/chat.rs`, with bots that answer canned text after a
 * short delay.
 *
 * Words in the user's message steer the fake bots: "forever" keeps them
 * talking until the limit pauses the chat, "fail" makes the first answer fail.
 */
import { mentionedNames } from '../../chat/mentions';
import type {
  AppError,
  Bot,
  BotStep,
  ChatDetail,
  ChatKind,
  ChatLiveEvent,
  ChatMessage,
  ChatSummary,
  ErrorCode,
  Profile,
} from '../types';

export const MAX_AUTO_REPLIES = 10;
/** A fake direct conversation is settled after this many replies. */
const DIRECT_REPLIES = 4;

/** A chat as saved. `pending` is the queue of bots due to speak. */
interface MockChat {
  id: string;
  kind: ChatKind;
  name: string;
  cwd: string | null;
  botIds: string[];
  createdAt: string;
  messages: ChatMessage[];
  pending: string[];
}

export interface MockChatsData {
  bots: Bot[];
  chats: MockChat[];
}

interface Runtime {
  /** Set while a bot writes; that bot is `pending[0]`. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Shows the reply as it grows. */
  typing: ReturnType<typeof setInterval> | null;
  paused: boolean;
  autoReplies: number;
  failed: boolean;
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
  'bot_delete',
  'chats_list',
  'chat_get',
  'chat_create',
  'chat_update',
  'chat_delete',
  'chat_send',
  'chat_stop',
  'chat_continue',
]);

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

function err(code: ErrorCode, message: string): AppError {
  return { code, message };
}

export class MockChats {
  private runtime = new Map<string, Runtime>();

  constructor(private readonly host: Host) {
    // Bots never start talking by themselves after a restart.
    for (const c of host.data.chats) this.rt(c.id).paused = true;
  }

  handles(cmd: string): boolean {
    return COMMANDS.has(cmd);
  }

  dispose(): void {
    for (const rt of this.runtime.values()) this.endTurn(rt);
  }

  /** A bot of this account is in a chat where bots are writing. */
  profileBusy(profile: string): boolean {
    return this.host.data.chats.some(
      (c) => this.rt(c.id).timer && c.botIds.some((id) => this.bot(id)?.profile === profile),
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
    const ids = (): string[] => (Array.isArray(args.botIds) ? args.botIds.map(String) : []);
    switch (cmd) {
      case 'bots_list':
        return structuredClone(data.bots);
      case 'bot_save':
        return this.saveBot(
          str('id') || null,
          str('name'),
          str('role'),
          str('profile'),
          args.canEdit === true,
        );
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
        return this.send(this.chat(str('id')), str('text'));
      case 'chat_stop': {
        const c = this.chat(str('id'));
        this.stop(c);
        this.host.changed(c.id);
        return null;
      }
      case 'chat_continue': {
        const c = this.chat(str('id'));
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
      rt = { timer: null, typing: null, paused: false, autoReplies: 0, failed: false };
      this.runtime.set(id, rt);
    }
    return rt;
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
    const working = rt.timer !== null;
    return structuredClone({
      id: c.id,
      kind: c.kind,
      name: c.name,
      cwd: c.cwd,
      botIds: c.botIds,
      state: working ? 'working' : rt.paused && c.pending.length > 0 ? 'paused' : 'idle',
      workingBotId: working ? (c.pending[0] ?? null) : null,
      queuedBotIds: working ? c.pending.slice(1) : c.pending,
      lastMessage: c.messages[c.messages.length - 1] ?? null,
      replyCount: c.messages.filter((m) => m.kind !== 'user').length,
      createdAt: c.createdAt,
    });
  }

  private detail(c: MockChat): ChatDetail {
    return { ...this.summary(c), messages: structuredClone(c.messages) };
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
    canEdit: boolean,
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
    if (account.agent.type !== 'claude') {
      throw err('invalid_name', 'Only Claude Code accounts can be chat bots for now.');
    }
    const bot: Bot = { id: id ?? crypto.randomUUID(), name, role, profile, canEdit };
    if (id) {
      if (!this.bot(id)) throw err('bot_not_found', 'That bot no longer exists.');
      const busy = data.chats.find((c) => c.botIds.includes(id) && this.rt(c.id).timer);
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
    };
    this.host.data.chats.push(c);
    this.host.changed(c.id);
    return this.detail(c);
  }

  private update(id: string, name: string, cwd: string, botIds: string[]): ChatDetail {
    const c = this.chat(id);
    if (!name) throw err('invalid_name', 'Chat names need 1 to 64 characters.');
    const ids = this.checkBots(c.kind, botIds);
    if (this.rt(id).timer) throw this.busy(c);
    c.name = name;
    c.cwd = cwd || null;
    c.botIds = ids;
    c.pending = c.pending.filter((p) => ids.includes(p));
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
    const waiting = this.rt(c.id).timer ? c.pending.slice(1) : c.pending;
    if (!waiting.includes(botId)) c.pending.push(botId);
  }

  private send(c: MockChat, text: string): ChatDetail {
    if (!text) throw err('invalid_name', 'Type a message first.');
    const rt = this.rt(c.id);
    const running = rt.timer !== null;
    // When nobody is talking the message starts over.
    const dropped = running ? [] : c.pending.splice(0);
    let next = this.mentioned(c, text);
    if (next.length === 0 && !(c.kind === 'direct' && running)) {
      const main = c.botIds[0];
      const first = c.kind === 'direct' ? (dropped[0] ?? main) : main;
      next = first ? [first] : [];
    }
    this.push(c, 'user', null, text);
    Object.assign(rt, { paused: false, autoReplies: 0, failed: false });
    next.forEach((id) => this.enqueue(c, id));
    this.run(c);
    this.host.changed(c.id);
    return this.detail(c);
  }

  private stop(c: MockChat): void {
    const rt = this.rt(c.id);
    if (!rt.timer) return;
    this.endTurn(rt);
    rt.paused = true;
  }

  private endTurn(rt: Runtime): void {
    if (rt.timer) clearTimeout(rt.timer);
    if (rt.typing) clearInterval(rt.typing);
    rt.timer = null;
    rt.typing = null;
  }

  /** Let the next bot speak, if any is due. */
  private run(c: MockChat): void {
    const rt = this.rt(c.id);
    if (rt.timer || rt.paused || c.pending.length === 0) return;
    const { delay } = this.host;
    if (delay >= 200) this.type(c, rt, delay);
    rt.timer = setTimeout(() => {
      this.endTurn(rt);
      this.reply(c, rt);
      this.run(c);
      this.host.changed(c.id);
    }, delay);
  }

  /** Show the reply bit by bit, after a look at a file. */
  private type(c: MockChat, rt: Runtime, delay: number): void {
    const line = LINES[rt.autoReplies % LINES.length] ?? '';
    const ticks = Math.max(1, Math.floor(delay / 60));
    let tick = 0;
    const show = () => {
      const part = Math.max(0, (tick / ticks - 0.35) / 0.65);
      this.host.live({
        id: c.id,
        botId: c.pending[0] ?? '',
        text: line.slice(0, Math.ceil(line.length * part)),
        steps: tick > ticks * 0.1 && c.cwd ? STEPS : [],
      });
      tick++;
    };
    show();
    rt.typing = setInterval(show, 60);
  }

  private reply(c: MockChat, rt: Runtime): void {
    const bot = this.bot(c.pending[0]);
    const asked = [...c.messages].reverse().find((m) => m.kind === 'user')?.text ?? '';
    if (bot && /\bfail\b/i.test(asked) && !rt.failed) {
      rt.failed = true;
      rt.paused = true;
      this.push(
        c,
        'error',
        bot,
        `The account "${bot.profile}" is not logged in. Open a session with it, run /login, then press Continue.`,
      );
      return;
    }
    c.pending.shift();
    if (!bot) return;

    const others = this.members(c).filter((b) => b.id !== bot.id);
    const endless = /\bforever\b/i.test(asked);
    let text = LINES[rt.autoReplies % LINES.length] ?? '';
    const other = others[rt.autoReplies % Math.max(1, others.length)];
    if (c.kind === 'group' && other && (endless || rt.autoReplies === 0)) {
      text += `\n\n@${other.name} can you check this?`;
    }
    this.push(c, 'bot', bot, text);
    const said = c.messages[c.messages.length - 1];
    if (said && c.cwd) said.steps = STEPS;
    rt.autoReplies += 1;

    const settled = !endless && rt.autoReplies >= DIRECT_REPLIES;
    const next =
      c.kind === 'group' ? this.mentioned(c, text) : settled ? [] : others.map((b) => b.id);
    next.filter((id) => id !== bot.id).forEach((id) => this.enqueue(c, id));

    if (rt.autoReplies >= MAX_AUTO_REPLIES && c.pending.length > 0) {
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
