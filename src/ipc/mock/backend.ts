/**
 * In-memory implementation of every backend command, for development in a
 * plain browser and for tests. It follows ARCHITECTURE.md sections 4 to 7:
 * camelCase arguments, `AppError` rejections, the same events.
 */
import {
  EVENTS,
  PROFILE_NAME_RE,
  type AgentKind,
  type AppError,
  type DetectedAgent,
  type EnvInfo,
  type ErrorCode,
  type GitInfo,
  type Profile,
  type Session,
  type SessionStatus,
  type Settings,
  type ToolInfo,
} from '../types';
import { MockChats, type MockChatsData } from './chats';
import { FakePty } from './fakePty';
import { MockMachines, seedMachines, type MockMachine } from './machines';

export interface MockChannel {
  onmessage: (msg: ArrayBuffer) => void;
}

interface Persisted {
  profiles: Profile[];
  sessions: Session[];
  layout: unknown;
  settings: Settings;
  /** Missing in state saved before chats existed. */
  chats?: MockChatsData;
  /** Missing in state saved before remote machines existed. */
  machines?: MockMachine[];
}

export interface MockOptions {
  /** Persist state in localStorage between reloads. */
  persist?: boolean;
  /** Simulated command latency in ms. */
  latency?: number;
  /** Let one agent session pick up work by itself every so often. */
  activity?: boolean;
  /** How long a fake chat bot writes, in ms. */
  chatDelay?: number;
}

const STORAGE_KEY = 'agentdeck.mock.v1';
const HOME = 'C:\\Users\\you';

export const MOCK_DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  backend: 'auto',
  fontSize: 14,
  fontFamily:
    '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", monospace',
  scrollback: 10000,
  notifyInput: true,
  notifyFinished: false,
  shareTools: true,
};

const ENV: EnvInfo = {
  backend: 'native',
  tmuxVersion: null,
  agents: { claude: true, codex: true, gemini: false, aider: false },
  platform: 'windows',
  defaultShell: 'pwsh.exe',
  homeDir: HOME,
  windowsBuild: 26100,
};

const TOOLS: ToolInfo[] = [
  { id: 'mcp:blender', kind: 'mcp', name: 'blender', detail: 'blender-mcp.exe', folder: null },
  {
    id: 'mcp:figma',
    kind: 'mcp',
    name: 'figma',
    detail: 'mcp.figma.com',
    folder: 'C:\\dev\\shop-api',
  },
  {
    id: 'skill:blender-3d',
    kind: 'skill',
    name: 'blender-3d',
    detail:
      'Build, fix and export 3D models in Blender. Use it whenever somebody asks for a model, a scene or a render.',
    folder: null,
  },
];

const PICK_FOLDERS = [
  'C:\\dev\\shop-api',
  'C:\\dev\\docs-site',
  'C:\\dev\\new-project',
  'C:\\tmp\\scratch',
];

function err(code: ErrorCode, message: string): AppError {
  return { code, message };
}

function uuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function parentDir(path: string): string {
  const idx = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return idx > 0 ? path.slice(0, idx) : path;
}

function profile(name: string, agent: AgentKind, color: string): Profile {
  return {
    name,
    agent,
    color,
    configDir: `${HOME}\\.agentdeck\\profiles\\${name}`,
    linked: false,
  };
}

/** Agent logins "on this computer". */
const DETECTED: DetectedAgent[] = [
  { agent: { type: 'claude' }, configDir: `${HOME}\\.claude`, installed: true },
  { agent: { type: 'codex' }, configDir: `${HOME}\\.codex`, installed: false },
];

function seedSession(
  name: string,
  prof: string | null,
  cwd: string,
  status: SessionStatus,
  gitBranch: string | null,
  minutesAgo: number,
): Session {
  const id = uuid();
  return {
    id,
    name,
    profile: prof,
    cwd,
    worktree: null,
    command: null,
    backend: 'native',
    machine: null,
    backendName: `agentdeck-${id.slice(0, 8)}`,
    status,
    gitBranch,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  };
}

function seed(): Persisted {
  const billing = seedSession(
    'billing-rounding',
    'personal',
    'C:\\dev\\billing-billing-rounding',
    'waiting',
    'agentdeck/billing-rounding',
    18,
  );
  billing.worktree = {
    path: 'C:\\dev\\billing-billing-rounding',
    branch: 'agentdeck/billing-rounding',
    repoRoot: 'C:\\dev\\billing',
  };
  const onMachine = (s: Session, machine: string, command: string | null): Session => ({
    ...s,
    machine,
    command,
    backend: 'remote',
  });
  return {
    machines: seedMachines(),
    profiles: [
      profile('work', { type: 'claude' }, '#d97757'),
      profile('personal', { type: 'claude' }, '#b180d7'),
      profile('codex-lab', { type: 'codex' }, '#4ec9b0'),
    ],
    sessions: [
      seedSession('shop-api', 'work', 'C:\\dev\\shop-api', 'working', 'feature/tax-rounding', 42),
      seedSession('docs-site', 'work', 'C:\\dev\\docs-site', 'idle', 'main', 95),
      billing,
      seedSession('experiments', 'codex-lab', 'C:\\dev\\experiments', 'stopped', 'main', 300),
      seedSession('pwsh', null, 'C:\\dev\\shop-api', 'idle', 'feature/tax-rounding', 30),
      onMachine(
        seedSession('api-tests', null, '~/shop-api', 'idle', null, 55),
        'build-box',
        'claude',
      ),
      onMachine(
        seedSession('backup', null, '~/backup', 'disconnected', null, 400),
        'mac-mini',
        null,
      ),
    ],
    layout: null,
    chats: {
      bots: [
        {
          id: uuid(),
          name: 'Modeler',
          role: 'Build 3D models in Blender.',
          profile: 'work',
          canEdit: false,
          canRun: true,
          canSearch: false,
          tools: ['mcp:blender', 'skill:blender-3d'],
        },
        {
          id: uuid(),
          name: 'Painter',
          role: 'Pick the colors and materials.',
          profile: 'personal',
          canEdit: false,
          canRun: false,
          canSearch: true,
          tools: ['mcp:blender'],
        },
        {
          id: uuid(),
          name: 'Checker',
          role: 'Look at the result and say what is wrong with it.',
          profile: 'codex-lab',
          canEdit: false,
          canRun: false,
          canSearch: false,
          tools: [],
        },
      ],
      chats: [],
    },
    settings: { ...MOCK_DEFAULT_SETTINGS },
  };
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

type Listener = (payload: unknown) => void;

interface Attachment {
  sessionId: string;
  channel: MockChannel;
}

export class MockBackend {
  private state: Persisted;
  private ptys = new Map<string, FakePty>();
  private attachments = new Map<string, Attachment>();
  private listeners = new Map<string, Set<Listener>>();
  private encoder = new TextEncoder();
  private pickIndex = 0;
  private chats: MockChats;
  private machines: MockMachines;
  private activityTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: MockOptions = {}) {
    this.state = this.load();
    this.state.chats ??= { bots: [], chats: [] };
    this.chats = new MockChats({
      data: this.state.chats,
      delay: options.chatDelay ?? 1500,
      profiles: () => this.state.profiles,
      changed: (id) => {
        this.save();
        this.emit(EVENTS.chatChanged, { id });
      },
      live: (event) => this.emit(EVENTS.chatLive, event),
    });
    this.state.machines ??= [];
    this.machines = new MockMachines({
      machines: this.state.machines,
      sessions: () => this.state.sessions,
      delay: options.chatDelay ?? 1500,
      changed: () => {
        this.save();
        this.emit(EVENTS.machinesChanged, null);
      },
      add: (req) => {
        if (req.name && this.nameTaken(req.name)) {
          throw err(
            'session_name_clash',
            `A session named "${req.name}" already exists. Pick another name.`,
          );
        }
        const name = req.name ?? this.uniqueName(req.machine.name);
        const s = seedSession(name, null, req.cwd, 'idle', null, 0);
        s.machine = req.machine.id;
        s.backend = 'remote';
        s.command = req.command;
        this.state.sessions.push(s);
        this.spawn(s, 'idle');
        this.save();
        this.emit(EVENTS.sessionsChanged, null);
        return structuredClone(s);
      },
      reached: (machine) => {
        for (const s of this.state.sessions) {
          if (s.machine === machine && s.status === 'disconnected') {
            this.spawn(s, 'idle');
            this.setStatus(s, 'idle');
          }
        }
      },
    });
    for (const s of this.state.sessions) {
      if (s.status !== 'stopped' && s.status !== 'disconnected') this.spawn(s, s.status);
    }
    if (options.activity) {
      this.activityTimer = setInterval(() => this.activity(), 25_000);
    }
  }

  dispose(): void {
    if (this.activityTimer) clearInterval(this.activityTimer);
    for (const pty of this.ptys.values()) pty.kill();
    this.chats.dispose();
    this.machines.dispose();
  }

  // ---- events ---------------------------------------------------------------

  listen(event: string, cb: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
    return () => set.delete(cb);
  }

  private emit(event: string, payload: unknown): void {
    setTimeout(() => {
      for (const cb of this.listeners.get(event) ?? []) cb(payload);
    }, 0);
  }

  // ---- persistence ----------------------------------------------------------

  private load(): Persisted {
    if (this.options.persist) {
      const raw = storage()?.getItem(STORAGE_KEY);
      if (raw) {
        try {
          return JSON.parse(raw) as Persisted;
        } catch {
          // fall through to a fresh seed
        }
      }
    }
    return seed();
  }

  private save(): void {
    if (!this.options.persist) return;
    storage()?.setItem(STORAGE_KEY, JSON.stringify(this.state));
  }

  // ---- helpers --------------------------------------------------------------

  private session(id: string): Session {
    const s = this.state.sessions.find((x) => x.id === id);
    if (!s)
      throw err('session_not_found', 'That session no longer exists. Refresh the session list.');
    return s;
  }

  private assertProfileIdle(name: string, action: string): void {
    const running = this.state.sessions.filter(
      (x) => x.profile === name && x.status !== 'stopped',
    ).length;
    if (running > 0) {
      throw err(
        'profile_in_use',
        `Cannot ${action} "${name}" while ${running} of its sessions ${running === 1 ? 'is' : 'are'} running. Stop them first.`,
      );
    }
    if (this.chats.profileBusy(name)) {
      throw err(
        'profile_in_use',
        `Cannot ${action} "${name}" while one of its bots is writing. Stop the chat first.`,
      );
    }
  }

  private findProfile(name: string): Profile {
    const p = this.state.profiles.find((x) => x.name === name);
    if (!p) throw err('profile_not_found', `No account named "${name}".`);
    return p;
  }

  private setStatus(session: Session, status: SessionStatus): void {
    if (session.status === status) return;
    session.status = status;
    this.save();
    this.emit(EVENTS.sessionStatus, { id: session.id, status });
  }

  private spawn(session: Session, initial: SessionStatus): void {
    const prof = session.profile
      ? this.state.profiles.find((p) => p.name === session.profile)
      : undefined;
    const kind =
      session.profile && prof
        ? {
            kind: 'agent' as const,
            agent: prof.agent.type === 'custom' ? prof.agent.command : prof.agent.type,
            profile: prof.name,
          }
        : session.machine && session.command
          ? {
              kind: 'agent' as const,
              agent: session.command.split(' ')[0] ?? '',
              profile: 'remote login',
            }
          : { kind: 'shell' as const, shell: ENV.defaultShell };
    const pty = new FakePty(
      session.cwd,
      kind,
      {
        setStatus: (status) => this.setStatus(session, status),
        exited: () => this.processExited(session.id),
      },
      initial,
    );
    this.ptys.set(session.id, pty);
  }

  private processExited(sessionId: string): void {
    this.ptys.delete(sessionId);
    for (const [attachId, att] of this.attachments) {
      if (att.sessionId === sessionId) {
        this.attachments.delete(attachId);
        this.emit(EVENTS.ptyExit, { attachId });
      }
    }
    const s = this.state.sessions.find((x) => x.id === sessionId);
    if (s) this.setStatus(s, 'stopped');
  }

  /** Like the backend: `<base> N`, unique case-insensitively. */
  private uniqueName(base: string): string {
    const taken = new Set(this.state.sessions.map((s) => s.name.toLowerCase()));
    for (let i = 1; ; i++) {
      const candidate = `${base} ${i}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  private nameTaken(name: string, exceptId?: string): boolean {
    const lower = name.toLowerCase();
    return this.state.sessions.some((s) => s.id !== exceptId && s.name.toLowerCase() === lower);
  }

  private gitInfoFor(path: string): GitInfo {
    const m = /^([A-Za-z]:\\dev\\[^\\]+)/.exec(path);
    if (!m?.[1]) return { isRepo: false, branch: null, root: null };
    return { isRepo: true, branch: path.includes('experiments') ? 'main' : 'main', root: m[1] };
  }

  private activity(): void {
    const idle = this.state.sessions.filter((s) => s.profile && s.status === 'idle');
    const pick = idle[Math.floor(Math.random() * idle.length)];
    if (pick) this.ptys.get(pick.id)?.autoRun();
  }

  // ---- commands -------------------------------------------------------------

  async handle(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const latency = this.options.latency ?? 0;
    if (latency > 0) await new Promise((r) => setTimeout(r, latency));
    const str = (key: string): string => {
      const v = args[key];
      if (typeof v !== 'string') throw err('internal', `Missing argument "${key}" for ${cmd}.`);
      return v;
    };
    const optStr = (key: string): string | null => {
      const v = args[key];
      return typeof v === 'string' && v.length > 0 ? v : null;
    };
    const num = (key: string): number => {
      const v = args[key];
      return typeof v === 'number' ? v : 0;
    };

    switch (cmd) {
      case 'profiles_list':
        return structuredClone(this.state.profiles);

      case 'profile_add': {
        const name = str('name');
        if (!PROFILE_NAME_RE.test(name)) {
          throw err(
            'invalid_name',
            'Account names may use letters, digits, "-" and "_" (up to 32 characters).',
          );
        }
        if (this.state.profiles.some((p) => p.name === name)) {
          throw err(
            'profile_exists',
            `An account named "${name}" already exists. Pick another name.`,
          );
        }
        const p = profile(name, args.agent as AgentKind, str('color'));
        this.state.profiles.push(p);
        this.save();
        return structuredClone(p);
      }

      case 'agents_detect':
        return structuredClone(
          DETECTED.filter(
            (d) => !this.state.profiles.some((p) => p.linked && p.agent.type === d.agent.type),
          ),
        );

      case 'profile_link': {
        const agent = args.agent as AgentKind;
        const found = DETECTED.find((d) => d.agent.type === agent.type);
        if (!found) {
          throw err('profile_not_found', 'No login for this agent was found on this computer.');
        }
        const p = (await this.handle('profile_add', args)) as Profile;
        const stored = this.findProfile(p.name);
        stored.linked = true;
        stored.configDir = found.configDir;
        this.save();
        return structuredClone(stored);
      }

      case 'profile_rename': {
        const name = str('name');
        const newName = str('newName');
        const p = this.findProfile(name);
        if (name !== newName) this.assertProfileIdle(name, 'rename');
        if (!PROFILE_NAME_RE.test(newName)) {
          throw err(
            'invalid_name',
            'Account names may use letters, digits, "-" and "_" (up to 32 characters).',
          );
        }
        if (name !== newName && this.state.profiles.some((x) => x.name === newName)) {
          throw err(
            'profile_exists',
            `An account named "${newName}" already exists. Pick another name.`,
          );
        }
        p.name = newName;
        if (!p.linked) p.configDir = `${HOME}\\.agentdeck\\profiles\\${newName}`;
        for (const s of this.state.sessions) if (s.profile === name) s.profile = newName;
        this.chats.profileRenamed(name, newName);
        this.save();
        this.emit(EVENTS.sessionsChanged, null);
        return structuredClone(p);
      }

      case 'profile_delete': {
        const name = str('name');
        this.findProfile(name);
        this.assertProfileIdle(name, 'delete');
        this.state.profiles = this.state.profiles.filter((p) => p.name !== name);
        this.save();
        return null;
      }

      case 'sessions_list':
        return structuredClone(this.state.sessions);

      case 'session_create': {
        const profName = optStr('profile');
        const cwd = str('cwd');
        const command = optStr('command');
        const prof = profName ? this.findProfile(profName) : null;
        if (prof && !command && prof.agent.type !== 'custom' && !ENV.agents[prof.agent.type]) {
          throw err(
            'agent_not_on_path',
            `Could not find "${prof.agent.type}" on your PATH. Install it or set a command override.`,
          );
        }
        if (!cwd.trim()) throw err('io', 'Pick a folder for the session.');
        const requested = optStr('name')?.trim() || null;
        if (requested && this.nameTaken(requested)) {
          throw err(
            'session_name_clash',
            `A session named "${requested}" already exists. Pick another name.`,
          );
        }
        const name = requested ?? this.uniqueName(prof?.name ?? 'shell');
        const git = this.gitInfoFor(cwd);
        let worktree: Session['worktree'] = null;
        let runCwd = cwd;
        if (args.worktree === true) {
          if (!git.isRepo || !git.root) {
            throw err('not_a_git_repo', `${cwd} is not inside a git repository.`);
          }
          const slug =
            name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 40) || 'session';
          const path = `${parentDir(git.root)}\\${basename(git.root)}-${slug}`;
          worktree = { path, branch: `agentdeck/${slug}`, repoRoot: git.root };
          runCwd = path;
        }
        const s = seedSession(name, prof?.name ?? null, runCwd, 'idle', null, 0);
        s.command = command;
        s.worktree = worktree;
        s.gitBranch = worktree ? worktree.branch : git.branch;
        this.state.sessions.push(s);
        this.spawn(s, 'idle');
        this.save();
        this.emit(EVENTS.sessionsChanged, null);
        return structuredClone(s);
      }

      case 'session_stop': {
        const s = this.session(str('id'));
        const pty = this.ptys.get(s.id);
        if (pty) {
          pty.kill();
          this.processExited(s.id);
        }
        this.setStatus(s, 'stopped');
        return null;
      }

      case 'session_restart': {
        const s = this.session(str('id'));
        const old = this.ptys.get(s.id);
        if (old) {
          old.kill();
          this.processExited(s.id);
        }
        this.spawn(s, 'idle');
        this.setStatus(s, 'idle');
        return structuredClone(s);
      }

      case 'session_rename': {
        const s = this.session(str('id'));
        const name = str('name').trim();
        if (!name) throw err('invalid_name', 'Session names cannot be empty.');
        if (this.nameTaken(name, s.id)) {
          throw err(
            'session_name_clash',
            `A session named "${name}" already exists. Pick another name.`,
          );
        }
        s.name = name;
        this.save();
        this.emit(EVENTS.sessionsChanged, null);
        return structuredClone(s);
      }

      case 'session_remove': {
        const id = str('id');
        this.session(id);
        const pty = this.ptys.get(id);
        if (pty) {
          pty.kill();
          this.processExited(id);
        }
        this.state.sessions = this.state.sessions.filter((s) => s.id !== id);
        this.save();
        this.emit(EVENTS.sessionsChanged, null);
        return null;
      }

      case 'pty_attach': {
        const s = this.session(str('sessionId'));
        if (s.status === 'disconnected') {
          // ssh runs for a while, then gives up.
          const attachId = uuid();
          setTimeout(() => this.emit(EVENTS.ptyExit, { attachId }), 1000);
          return attachId;
        }
        const pty = this.ptys.get(s.id);
        if (!pty || !pty.alive) {
          throw err('session_not_found', `Session "${s.name}" is not running. Restart it first.`);
        }
        const channel = args.onData as MockChannel;
        const attachId = uuid();
        this.attachments.set(attachId, { sessionId: s.id, channel });
        pty.resize(num('cols'), num('rows'));
        // Deliver asynchronously, like the real channel.
        setTimeout(() => {
          pty.subscribe(attachId, (text) => {
            const bytes = this.encoder.encode(text);
            channel.onmessage(
              bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            );
          });
        }, 0);
        return attachId;
      }

      case 'pty_write': {
        const att = this.attachments.get(str('attachId'));
        if (!att) throw err('session_not_found', 'This terminal is no longer attached.');
        this.ptys.get(att.sessionId)?.write(str('data'));
        return null;
      }

      case 'pty_resize': {
        const att = this.attachments.get(str('attachId'));
        if (!att) throw err('session_not_found', 'This terminal is no longer attached.');
        this.ptys.get(att.sessionId)?.resize(num('cols'), num('rows'));
        return null;
      }

      case 'pty_detach': {
        const attachId = str('attachId');
        const att = this.attachments.get(attachId);
        if (att) {
          // Like the real backend: an explicit detach emits no pty-exit.
          this.ptys.get(att.sessionId)?.unsubscribe(attachId);
          this.attachments.delete(attachId);
        }
        return null;
      }

      case 'layout_load':
        return structuredClone(this.state.layout ?? null);

      case 'layout_save':
        this.state.layout = structuredClone(args.layout ?? null);
        this.save();
        return null;

      case 'settings_get':
        return { ...this.state.settings };

      case 'settings_set':
        this.state.settings = { ...(args.settings as Settings) };
        this.save();
        return null;

      case 'tools_list':
        return structuredClone(TOOLS);

      case 'env_check':
        return structuredClone(ENV);

      case 'git_info':
        return this.gitInfoFor(str('path'));

      case 'open_folder':
        console.info('[mock] open_folder', str('path'));
        return null;

      case 'open_url':
        window.open(str('url'), '_blank', 'noopener');
        return null;

      case 'notify_show':
        console.info(`[mock] notification: ${str('title')}: ${str('body')}`);
        return null;

      case 'window_focused':
        return typeof document === 'undefined' || document.hasFocus();

      case 'pick_folder': {
        await new Promise((r) => setTimeout(r, 150));
        const folder = PICK_FOLDERS[this.pickIndex++ % PICK_FOLDERS.length] ?? null;
        return folder;
      }

      case 'chat_terminal': {
        const plan = this.chats.terminalPlan(str('id'), str('botId'));
        const open = this.state.sessions.find(
          (s) => s.name.toLowerCase() === plan.name.toLowerCase() && s.status !== 'stopped',
        );
        if (open) return structuredClone(open);
        const name = this.nameTaken(plan.name) ? this.uniqueName(plan.name) : plan.name;
        return this.handle('session_create', { ...plan, name, command: null, worktree: false });
      }

      default:
        if (this.machines.handles(cmd)) return this.machines.handle(cmd, args);
        if (this.chats.handles(cmd)) return this.chats.handle(cmd, args);
        throw err('internal', `The mock does not implement "${cmd}".`);
    }
  }
}

/** Clear the persisted mock state (used by the `?mock-reset` URL flag). */
export function resetMockStorage(): void {
  storage()?.removeItem(STORAGE_KEY);
}
