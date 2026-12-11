/**
 * Remote machines of the mock backend. Any machine connects, except one
 * whose address contains "offline".
 */
import type { AppError, ErrorCode, Machine, MachineCheck, Session } from '../types';

export type MockMachine = Machine;

interface RemoteRequest {
  machine: Machine;
  name: string | null;
  cwd: string;
  command: string | null;
}

interface Host {
  machines: MockMachine[];
  sessions: () => Session[];
  /** How long connecting takes, in ms. */
  delay: number;
  changed: () => void;
  add: (req: RemoteRequest) => Session;
  /** A machine can be reached again. */
  reached: (machineId: string) => void;
}

export function seedMachines(): MockMachine[] {
  return [
    {
      id: 'build-box',
      name: 'Build box',
      destination: 'you@build-box',
      port: null,
      link: 'connected',
      message: null,
    },
    {
      id: 'mac-mini',
      name: 'Mac mini',
      destination: 'you@mac-mini.tail1234.ts.net',
      port: 2222,
      link: 'offline',
      message: 'Could not reach Mac mini. Check that it is on and reachable.',
    },
  ];
}

function err(code: ErrorCode, message: string): AppError {
  return { code, message };
}

const DESTINATION = /^([A-Za-z0-9_][\w.+-]*@)?[A-Za-z0-9_][\w.-]*$/;

export class MockMachines {
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly host: Host) {}

  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
  }

  handles(cmd: string): boolean {
    return cmd.startsWith('machine') || cmd === 'remote_session_create';
  }

  async handle(cmd: string, args: Record<string, unknown>): Promise<unknown> {
    const { machines } = this.host;
    const text = (key: string) => (typeof args[key] === 'string' ? args[key].trim() : '');
    switch (cmd) {
      case 'machines_list':
        return structuredClone(machines);

      case 'machine_save': {
        const name = text('name');
        const destination = this.destination(text('destination'));
        const port = typeof args.port === 'number' ? args.port : null;
        const id = text('id');
        if (!name) {
          throw err('invalid_name', 'Give the machine a name of 1 to 64 characters.');
        }
        if (machines.some((m) => m.id !== id && m.name.toLowerCase() === name.toLowerCase())) {
          throw err('invalid_name', `A machine named "${name}" already exists. Pick another name.`);
        }
        let machine: Machine;
        if (id) {
          machine = this.find(id);
          Object.assign(machine, { name, destination, port });
        } else {
          machine = {
            id: crypto.randomUUID(),
            name,
            destination,
            port,
            link: 'unknown',
            message: null,
          };
          machines.push(machine);
        }
        this.host.changed();
        return { id: machine.id, name, destination, port };
      }

      case 'machine_delete': {
        const m = this.find(text('id'));
        const count = this.host.sessions().filter((s) => s.machine === m.id).length;
        if (count > 0) {
          throw err(
            'machine_in_use',
            `${m.name} still has ${count} session${count === 1 ? '' : 's'} in the list. Remove ${count === 1 ? 'it' : 'them'} first.`,
          );
        }
        machines.splice(machines.indexOf(m), 1);
        this.host.changed();
        return null;
      }

      case 'machine_test': {
        const destination = this.destination(text('destination'));
        await new Promise((r) => setTimeout(r, this.host.delay));
        const off = destination.includes('offline');
        const check: MachineCheck = {
          reachable: !off,
          message: off
            ? `Could not reach ${destination}. Check that it is on and reachable.`
            : null,
          signIn: false,
          tmux: off ? null : '3.4',
          agents: off ? {} : { claude: true, codex: true, gemini: false, aider: false },
        };
        return check;
      }

      case 'machine_reconnect': {
        const m = this.find(text('id'));
        m.link = 'checking';
        this.host.changed();
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          const off = m.destination.includes('offline');
          m.link = off ? 'offline' : 'connected';
          m.message = off ? `Could not reach ${m.name}. Check that it is on and reachable.` : null;
          if (!off) this.host.reached(m.id);
          this.host.changed();
        }, this.host.delay);
        this.timers.add(timer);
        return null;
      }

      case 'remote_session_create': {
        const machine = this.find(text('machine'));
        const cwd = text('cwd') || '~';
        if (!/^(\/|~($|\/))/.test(cwd)) {
          throw err(
            'io',
            `"${cwd}" is not a full folder path. Use a path such as /home/you/project or ~/project.`,
          );
        }
        if (machine.destination.includes('offline')) {
          throw err(
            'machine_unreachable',
            `Could not reach ${machine.name}. Check that it is on and reachable.`,
          );
        }
        const s = this.host.add({
          machine,
          name: text('name') || null,
          cwd,
          command: text('command') || null,
        });
        machine.link = 'connected';
        machine.message = null;
        this.host.changed();
        return s;
      }

      default:
        throw err('internal', `The mock does not implement "${cmd}".`);
    }
  }

  private find(id: string): MockMachine {
    const m = this.host.machines.find((x) => x.id === id);
    if (!m) throw err('machine_not_found', 'That machine is no longer in the list.');
    return m;
  }

  private destination(text: string): string {
    if (!DESTINATION.test(text)) {
      throw err('invalid_name', `"${text}" is not a valid SSH address. Use user@host.`);
    }
    return text;
  }
}
