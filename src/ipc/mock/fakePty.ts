/**
 * A fake PTY for the development mock. It echoes input, runs a few shell
 * commands, and plays agent-like transcripts with ANSI colours so the UI
 * can be exercised without the Rust backend.
 */
import type { SessionStatus } from '../types';
import * as a from './ansi';

export interface FakePtyHost {
  setStatus(status: SessionStatus): void;
  /** The fake process ended on its own (for example `exit`). */
  exited(): void;
}

export type FakePtyKind =
  { kind: 'agent'; agent: string; profile: string } | { kind: 'shell'; shell: string };

const MAX_BUFFER = 256 * 1024;

interface Step {
  delay: number;
  text: string;
}

const PROMPT_HINT = a.dim('  ? for shortcuts');

const SCENARIOS: { steps: Step[]; question?: Step[]; answer?: Step[] }[] = [
  {
    steps: [
      { delay: 500, text: `${a.bold('●')} I'll look at how the order totals are computed.\n\n` },
      { delay: 700, text: `${a.green('●')} ${a.bold('Read')}(src/orders/total.ts)\n` },
      { delay: 300, text: `  ${a.gray('⎿')}  Read ${a.bold('84')} lines\n\n` },
      { delay: 900, text: `${a.green('●')} ${a.bold('Update')}(src/orders/total.ts)\n` },
      {
        delay: 300,
        text:
          `  ${a.gray('⎿')}  Updated ${a.bold('src/orders/total.ts')} with ${a.bold('2')} additions and ${a.bold('1')} removal\n` +
          `       ${a.gray('41')}    const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);\n` +
          `       ${a.delLine(`42 -    return subtotal * (1 + taxRate);              `)}\n` +
          `       ${a.addLine(`42 +    const tax = Math.round(subtotal * taxRate * 100) / 100;`)}\n` +
          `       ${a.addLine(`43 +    return subtotal + tax;                        `)}\n\n`,
      },
      { delay: 1200, text: `${a.green('●')} ${a.bold('Bash')}(npm test -- orders)\n` },
      {
        delay: 1400,
        text: `  ${a.gray('⎿')}  ${a.green('PASS')} src/orders/total.test.ts ${a.dim('(12 tests, 0.84 s)')}\n\n`,
      },
      {
        delay: 600,
        text: `${a.bold('●')} Rounding now applies to the tax amount only. All 12 order tests pass.\n\n`,
      },
    ],
  },
  {
    steps: [
      { delay: 500, text: `${a.bold('●')} Let me find where sessions are persisted.\n\n` },
      {
        delay: 800,
        text: `${a.green('●')} ${a.bold('Search')}(pattern: "sessions.json", path: "src")\n`,
      },
      { delay: 300, text: `  ${a.gray('⎿')}  Found ${a.bold('3')} files\n\n` },
      { delay: 700, text: `${a.green('●')} ${a.bold('Read')}(src/store/session.ts)\n` },
      { delay: 300, text: `  ${a.gray('⎿')}  Read ${a.bold('212')} lines\n\n` },
      {
        delay: 900,
        text:
          `${a.bold('●')} Sessions are written with a plain ${a.cyan('fs.writeFile')}, so a crash mid-write can\n` +
          `  truncate the file. I'll switch it to write a temp file and rename it.\n\n`,
      },
    ],
    question: [
      {
        delay: 600,
        text: `${a.green('●')} ${a.bold('Bash')}(git push origin feature/atomic-writes)\n`,
      },
      {
        delay: 300,
        text:
          `\n  ${a.bold('Do you want to proceed?')}\n` +
          `  ${a.brightBlue('❯ 1. Yes')}\n` +
          `    2. Yes, and don't ask again for ${a.bold('git push')}\n` +
          `    3. No, and tell the agent what to do differently ${a.dim('(esc)')}\n\n`,
      },
    ],
    answer: [
      { delay: 900, text: `  ${a.gray('⎿')}  To github.com:example/shop.git\n` },
      { delay: 200, text: `     ${a.green('*')} [new branch]  feature/atomic-writes\n\n` },
      { delay: 500, text: `${a.bold('●')} Pushed. The branch is ready for a pull request.\n\n` },
    ],
  },
  {
    steps: [
      { delay: 600, text: `${a.bold('●')} Running the linter first.\n\n` },
      { delay: 900, text: `${a.green('●')} ${a.bold('Bash')}(npm run lint)\n` },
      {
        delay: 1200,
        text:
          `  ${a.gray('⎿')}  ${a.yellow('warning')}  'user' is assigned a value but never used  ${a.dim('src/api/auth.ts:18')}\n` +
          `     ${a.red('error')}    Missing return type on function       ${a.dim('src/api/auth.ts:44')}\n\n`,
      },
      { delay: 900, text: `${a.green('●')} ${a.bold('Update')}(src/api/auth.ts)\n` },
      {
        delay: 300,
        text: `  ${a.gray('⎿')}  Updated ${a.bold('src/api/auth.ts')} with ${a.bold('1')} addition and ${a.bold('2')} removals\n\n`,
      },
      {
        delay: 700,
        text: `${a.bold('●')} Lint is clean now: ${a.green('0 errors')}, ${a.green('0 warnings')}.\n\n`,
      },
    ],
  },
];

export class FakePty {
  private buffer = '';
  private subs = new Map<string, (text: string) => void>();
  private line = '';
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private scenarioIndex = 0;
  private pendingAnswer: Step[] | null = null;
  private mode: 'prompt' | 'busy' | 'question' = 'prompt';
  cols = 80;
  rows = 24;
  alive = true;

  constructor(
    private readonly cwd: string,
    private readonly kind: FakePtyKind,
    private readonly host: FakePtyHost,
    initialStatus: SessionStatus,
  ) {
    this.boot(initialStatus);
  }

  subscribe(id: string, cb: (text: string) => void): void {
    this.subs.set(id, cb);
    if (this.buffer) cb(this.buffer);
  }

  unsubscribe(id: string): void {
    this.subs.delete(id);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }

  kill(): void {
    this.alive = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** Simulate the agent picking up work on its own (used by the mock's activity loop). */
  autoRun(): boolean {
    if (!this.alive || this.kind.kind !== 'agent' || this.mode !== 'prompt' || this.line) {
      return false;
    }
    const prompt = 'continue with the next item on the todo list';
    this.emit(`${prompt}\n`);
    this.runScenario();
    return true;
  }

  write(data: string): void {
    if (!this.alive) return;
    // eslint-disable-next-line no-control-regex -- strip bracketed-paste markers
    const clean = data.replace(/\x1b\[20[01]~/g, '');
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i] ?? '';
      if (ch === '\x1b') {
        // Skip escape sequences (arrow keys and friends).
        const rest = clean.slice(i);
        // eslint-disable-next-line no-control-regex -- match one escape sequence
        const m = /^\x1b(\[[0-9;?]*[ -/]*[@-~]|O.|.)/.exec(rest);
        i += m ? m[0].length - 1 : 0;
        continue;
      }
      this.key(ch);
    }
  }

  private key(ch: string): void {
    if (this.mode === 'busy') {
      if (ch === '\x03') this.emit('^C\n');
      return;
    }
    if (this.mode === 'question') {
      if (/[123yYnN\r]/.test(ch)) this.answer(ch);
      return;
    }
    if (ch === '\r') {
      const cmd = this.line;
      this.line = '';
      this.emit('\n');
      this.submit(cmd.trim());
    } else if (ch === '\x7f' || ch === '\b') {
      if (this.line.length > 0) {
        this.line = this.line.slice(0, -1);
        this.emit('\b \b');
      }
    } else if (ch === '\x03') {
      this.line = '';
      this.emit('^C\n');
      this.prompt();
    } else if (ch === '\x0c') {
      this.emit('\x1b[2J\x1b[3J\x1b[H');
      this.prompt();
    } else if (ch >= ' ' || ch === '\t') {
      this.line += ch;
      this.emit(ch);
    }
  }

  private emit(text: string): void {
    const out = a.crlf(text);
    this.buffer += out;
    if (this.buffer.length > MAX_BUFFER) this.buffer = this.buffer.slice(-MAX_BUFFER);
    for (const cb of this.subs.values()) cb(out);
  }

  private later(delay: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (this.alive) fn();
    }, delay);
    this.timers.add(t);
  }

  private play(steps: Step[], done: () => void): void {
    let at = 0;
    for (const step of steps) {
      at += step.delay;
      this.later(at, () => this.emit(step.text));
    }
    this.later(at + 50, done);
  }

  private boot(status: SessionStatus): void {
    if (this.kind.kind === 'agent') {
      const { agent, profile } = this.kind;
      this.emit(
        `\n ${a.orange('✻')} ${a.bold('Mock agent')} ${a.dim(`(${agent}, account ${profile})`)}\n` +
          `   ${a.dim('This is the HuddlePane development mock. Type a prompt and press Enter.')}\n` +
          `   ${a.dim(`cwd: ${this.cwd}`)}\n\n`,
      );
      if (status === 'working') {
        this.emit(`${a.gray('>')} refactor the order totals to round tax separately\n`);
        this.runScenario();
      } else if (status === 'waiting') {
        // Replay a finished transcript that ends in a question, without delays.
        this.emit(`${a.gray('>')} push the fix once tests pass\n\n`);
        const scenario = SCENARIOS[1];
        for (const step of [...(scenario?.steps ?? []), ...(scenario?.question ?? [])]) {
          this.emit(step.text);
        }
        this.scenarioIndex = 2;
        this.mode = 'question';
        this.pendingAnswer = scenario?.answer ?? [];
      } else {
        this.prompt();
      }
    } else {
      this.emit(
        `PowerShell 7.5.0 ${a.dim('(HuddlePane development mock)')}\n` +
          `${a.dim('Type "help" to list the fake commands.')}\n\n`,
      );
      this.prompt();
    }
  }

  private rule(): string {
    return a.gray('─'.repeat(Math.max(20, Math.min(this.cols - 1, 120))));
  }

  private prompt(): void {
    this.mode = 'prompt';
    if (this.kind.kind === 'agent') {
      this.emit(`${this.rule()}\n${PROMPT_HINT}\n${a.gray('>')} `);
    } else {
      this.emit(`${a.bold('PS')} ${this.cwd}> `);
    }
  }

  private submit(cmd: string): void {
    if (this.kind.kind === 'agent') {
      if (!cmd) return this.prompt();
      if (cmd === '/login') {
        this.emit(
          `\n ${a.bold('Log in')}\n` +
            `   ${a.dim('A real agent would open your browser here. The mock pretends it worked.')}\n` +
            `   ${a.green('✓')} Logged in. Credentials stay in this account's folder.\n\n`,
        );
        return this.prompt();
      }
      if (cmd === '/exit' || cmd === 'exit') return this.exit();
      this.runScenario();
      return;
    }
    this.shell(cmd);
  }

  private runScenario(): void {
    const scenario = SCENARIOS[this.scenarioIndex % SCENARIOS.length];
    this.scenarioIndex++;
    if (!scenario) return;
    this.mode = 'busy';
    this.host.setStatus('working');
    this.emit(`\n${a.orange('✻')} ${a.italic('Thinking…')} ${a.dim('(esc to interrupt)')}\n\n`);
    this.play(scenario.steps, () => {
      if (scenario.question) {
        this.play(scenario.question, () => {
          this.mode = 'question';
          this.pendingAnswer = scenario.answer ?? [];
          this.host.setStatus('waiting');
        });
      } else {
        this.host.setStatus('idle');
        this.prompt();
      }
    });
  }

  private answer(ch: string): void {
    const steps = this.pendingAnswer ?? [];
    this.pendingAnswer = null;
    this.mode = 'busy';
    this.host.setStatus('working');
    if (/[nN3]/.test(ch)) {
      this.emit(
        `  ${a.gray('⎿')}  ${a.yellow('Skipped.')} Tell the agent what to do differently.\n\n`,
      );
      this.host.setStatus('idle');
      this.prompt();
      return;
    }
    this.play(steps, () => {
      this.host.setStatus('idle');
      this.prompt();
    });
  }

  private exit(): void {
    this.emit(`\n${a.dim('[process exited with code 0]')}\n`);
    this.kill();
    this.host.exited();
  }

  private shell(cmd: string): void {
    const [name = '', ...args] = cmd.split(/\s+/);
    switch (name.toLowerCase()) {
      case '':
        break;
      case 'help':
        this.emit(
          `Fake commands: ${['ls', 'git status', 'npm test', 'echo', 'clear', 'colors', 'exit'].map((c) => a.cyan(c)).join(', ')}\n`,
        );
        break;
      case 'ls':
      case 'dir':
        this.emit(
          `${a.brightBlue('.github')}  ${a.brightBlue('docs')}  ${a.brightBlue('src')}  ${a.brightBlue('tests')}  ` +
            `package.json  README.md  ${a.green('build.ps1')}  tsconfig.json\n`,
        );
        break;
      case 'git':
        if (args[0] === 'status') {
          this.emit(
            `On branch ${a.bold('main')}\nYour branch is up to date with 'origin/main'.\n\n` +
              `Changes not staged for commit:\n` +
              `\t${a.red('modified:   src/orders/total.ts')}\n` +
              `\t${a.red('modified:   src/orders/total.test.ts')}\n\n` +
              `Untracked files:\n\t${a.red('notes.md')}\n\n`,
          );
        } else {
          this.emit(`${a.dim('(mock) git ' + args.join(' '))}\n`);
        }
        break;
      case 'npm':
        this.mode = 'busy';
        this.host.setStatus('working');
        this.play(
          [
            { delay: 300, text: `\n> shop@1.4.0 test\n> vitest run\n\n` },
            {
              delay: 700,
              text: ` ${a.green('✓')} src/orders/total.test.ts ${a.dim('(12 tests) 84ms')}\n`,
            },
            {
              delay: 400,
              text: ` ${a.green('✓')} src/api/auth.test.ts ${a.dim('(9 tests) 51ms')}\n`,
            },
            {
              delay: 500,
              text: ` ${a.green('✓')} src/store/session.test.ts ${a.dim('(6 tests) 33ms')}\n\n`,
            },
            {
              delay: 200,
              text: ` ${a.dim('Test Files')}  ${a.brightGreen('3 passed')} (3)\n      ${a.dim('Tests')}  ${a.brightGreen('27 passed')} (27)\n\n`,
            },
          ],
          () => {
            this.host.setStatus('idle');
            this.prompt();
          },
        );
        return;
      case 'echo':
        this.emit(`${args.join(' ')}\n`);
        break;
      case 'clear':
      case 'cls':
        this.emit('\x1b[2J\x1b[3J\x1b[H');
        break;
      case 'colors': {
        let out = '';
        for (let i = 0; i < 16; i++) out += `\x1b[48;5;${i}m  ${a.reset}`;
        this.emit(`${out}\n`);
        break;
      }
      case 'exit':
        return this.exit();
      default:
        this.emit(
          a.red(
            `${name}: The term '${name}' is not recognized as a name of a cmdlet, function, script file, or executable program.`,
          ) + '\n',
        );
    }
    this.prompt();
  }
}
