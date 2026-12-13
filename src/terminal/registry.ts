/**
 * Registry of live xterm.js instances, keyed by session id.
 *
 * A terminal is created the first time its tab is shown and lives until its
 * session leaves the layout (tab closed) or is removed. Hiding a tab or
 * moving it to another group only re-parents the terminal's DOM element, so
 * the attachment, scrollback and renderer survive. React components call
 * `mount()` / the returned cleanup; nothing here depends on React.
 */
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal, type IWindowsPty } from '@xterm/xterm';
import { create } from 'zustand';

import { onPtyExit, openUrl, ptyAttach, toAppError, type PtyAttachment } from '../ipc/api';
import type { EnvInfo, Settings } from '../ipc/types';
import { registry as actions } from '../palette/registry';
import { isMacPlatform } from '../palette/keys';
import { minimumContrast, SEARCH_COLORS, TERMINAL_THEMES } from './theme';

export type TermPhase = 'new' | 'attaching' | 'attached' | 'ended';

export interface TermUi {
  phase: TermPhase;
  searchOpen: boolean;
  /** Message shown in the ended strip. */
  message?: string;
}

interface TermUiStore {
  terms: Record<string, TermUi>;
}

/** Per-terminal UI state for React (phase, search box). */
export const useTermUiStore = create<TermUiStore>()(() => ({ terms: {} }));

function setUi(sessionId: string, patch: Partial<TermUi>): void {
  const terms = useTermUiStore.getState().terms;
  const cur = terms[sessionId] ?? { phase: 'new', searchOpen: false };
  useTermUiStore.setState({ terms: { ...terms, [sessionId]: { ...cur, ...patch } } });
}

function dropUi(sessionId: string): void {
  const { [sessionId]: _gone, ...rest } = useTermUiStore.getState().terms;
  useTermUiStore.setState({ terms: rest });
}

export interface TerminalHooks {
  /** Current status of a session (to avoid attaching to stopped ones). */
  isStopped: (sessionId: string) => boolean;
  settings: () => Settings;
  env: () => Pick<EnvInfo, 'platform' | 'windowsBuild'> | null;
  onError: (message: string) => void;
  /** Right-click inside a terminal. */
  onContextMenu: (sessionId: string, x: number, y: number) => void;
  /** A terminal's stream ended by itself (`pty-exit`): the process probably exited. */
  onStreamEnded: (sessionId: string) => void;
}

const RESIZE_DEBOUNCE_MS = 80;

/**
 * Undo what a program that was cut off left behind: alternate screen, mouse
 * reporting, bracketed paste, hidden cursor.
 */
const RESET_MODES = '\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h';

/**
 * With the build xterm.js knows whether Windows wraps long lines again after a
 * resize. Without it lines stay as wide as the pane was when they were printed.
 */
function windowsPty(env: ReturnType<TerminalHooks['env']>): IWindowsPty | undefined {
  if (env?.platform !== 'windows') return undefined;
  return { backend: 'conpty', buildNumber: env.windowsBuild ?? undefined };
}

/** Cascadia is heavy at small sizes. Other fonts may have no weight between light and normal. */
function textWeight(fontFamily: string): number {
  return /^["']?Cascadia/i.test(fontFamily) ? 350 : 400;
}

class TermEntry {
  readonly term: Terminal;
  readonly fit = new FitAddon();
  readonly search = new SearchAddon({ highlightLimit: 2000 });
  readonly element: HTMLDivElement;
  private webgl: WebglAddon | null = null;
  private opened = false;
  private attachment: PtyAttachment | null = null;
  /** Input typed while a write is in flight; sent next, in order. */
  private pendingInput = '';
  private writing = false;
  private attachSeq = 0;
  private sentSize = { cols: 0, rows: 0 };
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private fitFrame = 0;
  private observer: ResizeObserver | null = null;
  private container: HTMLElement | null = null;
  disposed = false;

  constructor(
    readonly sessionId: string,
    private readonly hooks: TerminalHooks,
  ) {
    const s = hooks.settings();
    const pty = windowsPty(hooks.env());
    this.term = new Terminal({
      fontFamily: s.fontFamily,
      fontSize: s.fontSize,
      scrollback: s.scrollback,
      theme: TERMINAL_THEMES[s.theme],
      // Room between the lines, as in Claude's own apps. Boxes and blocks still join.
      lineHeight: 1.15,
      fontWeight: textWeight(s.fontFamily),
      fontWeightBold: 600,
      cursorBlink: true,
      cursorStyle: 'block',
      cursorInactiveStyle: 'outline',
      drawBoldTextInBrightColors: true,
      minimumContrastRatio: minimumContrast(s.theme),
      allowProposedApi: true,
      macOptionIsMeta: false,
      rightClickSelectsWord: false,
      scrollOnUserInput: true,
      // Symbols that another font draws wider than a cell, such as ✻ and ⏺.
      rescaleOverlappingGlyphs: true,
      ...(pty ? { windowsPty: pty } : {}),
    });
    this.element = document.createElement('div');
    this.element.className = 'term-host';
    this.element.dataset.sessionId = sessionId;
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    // Emoji take two cells, as agents and the Windows console count them.
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.term.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault();
        // window.open is a no-op in the app's webview: the backend opens
        // the link in the default browser.
        openUrl(uri).catch((err: unknown) => console.warn('Could not open link', uri, err));
      }),
    );
    this.term.attachCustomKeyEventHandler((e) => this.onKey(e));
    this.term.onData((data) => this.send(data));
    this.term.onBinary((data) => this.send(data));
    this.element.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      hooks.onContextMenu(sessionId, e.clientX, e.clientY);
    });
    setUi(sessionId, { phase: 'new', searchOpen: false });
  }

  // ---- input ----------------------------------------------------------------

  /**
   * Send input in order. Each `pty_write` is an independent async IPC call,
   * so firing one per keystroke could reorder fast typing or a paste; keep
   * one in flight and batch whatever arrives meanwhile.
   */
  private send(data: string): void {
    if (!this.attachment) return;
    this.pendingInput += data;
    if (!this.writing) void this.flushInput();
  }

  private async flushInput(): Promise<void> {
    this.writing = true;
    try {
      while (this.pendingInput && this.attachment) {
        const chunk = this.pendingInput;
        this.pendingInput = '';
        await this.attachment.write(chunk).catch(() => undefined);
      }
    } finally {
      this.pendingInput = '';
      this.writing = false;
    }
  }

  // ---- keyboard -----------------------------------------------------------

  /** Return false to stop xterm from handling the event. */
  private onKey(e: KeyboardEvent): boolean {
    // App shortcuts bubble to the window handler untouched.
    if (actions.isAppChord(e)) return false;
    const mac = isMacPlatform();
    const mod = mac ? e.metaKey : e.ctrlKey;
    const key = e.code;
    const plainMod = mod && !e.altKey && (mac ? !e.ctrlKey : !e.metaKey);

    // Copy: Ctrl/Cmd+Shift+C, or Ctrl/Cmd+C with a selection.
    if (plainMod && key === 'KeyC' && (e.shiftKey || this.term.hasSelection())) {
      if (e.type === 'keydown') {
        e.preventDefault();
        this.copy();
      }
      return false;
    }
    // Paste: let the browser fire its native paste event into xterm's textarea.
    if (plainMod && key === 'KeyV') return false;
    if (plainMod && !e.shiftKey && key === 'KeyF') {
      if (e.type === 'keydown') {
        e.preventDefault();
        setUi(this.sessionId, { searchOpen: true });
      }
      return false;
    }
    if (e.key === 'Escape' && e.type === 'keydown' && this.ui().searchOpen) {
      this.closeSearch();
      return false;
    }
    return true;
  }

  private ui(): TermUi {
    return useTermUiStore.getState().terms[this.sessionId] ?? { phase: 'new', searchOpen: false };
  }

  copy(): void {
    const text = this.term.getSelection();
    if (!text) return;
    navigator.clipboard
      ?.writeText(text)
      .catch(() => this.hooks.onError('Could not copy to the clipboard.'));
    this.term.clearSelection();
  }

  async paste(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText();
      if (text) this.term.paste(text);
    } catch {
      this.hooks.onError('Clipboard access was blocked. Use Ctrl+V to paste.');
    }
    this.term.focus();
  }

  // ---- mounting ---------------------------------------------------------------

  mount(container: HTMLElement): () => void {
    this.container = container;
    container.appendChild(this.element);
    if (!this.opened) {
      this.term.open(this.element);
      this.opened = true;
      this.loadRenderer();
    }
    this.observer?.disconnect();
    this.observer = new ResizeObserver(() => this.scheduleFit());
    this.observer.observe(container);
    this.fitNow();
    this.term.refresh(0, this.term.rows - 1);
    if (this.ui().phase === 'new') {
      if (this.hooks.isStopped(this.sessionId)) {
        setUi(this.sessionId, { phase: 'ended', message: 'This session has stopped.' });
      } else {
        void this.attach();
      }
    }
    return () => {
      if (this.container !== container) return;
      this.observer?.disconnect();
      this.observer = null;
      this.container = null;
      if (this.element.parentElement === container) container.removeChild(this.element);
    };
  }

  private loadRenderer(): void {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        // Fall back to the DOM renderer; it is slower but always works.
        webgl.dispose();
        if (this.webgl === webgl) this.webgl = null;
      });
      this.term.loadAddon(webgl);
      this.webgl = webgl;
    } catch {
      this.webgl = null;
    }
  }

  get hasWebgl(): boolean {
    return this.webgl !== null;
  }

  get mounted(): boolean {
    return this.container !== null;
  }

  private scheduleFit(): void {
    if (this.fitFrame) cancelAnimationFrame(this.fitFrame);
    this.fitFrame = requestAnimationFrame(() => {
      this.fitFrame = 0;
      this.fitNow();
    });
  }

  fitNow(): void {
    if (this.disposed || !this.container || !this.element.isConnected) return;
    const { clientWidth, clientHeight } = this.container;
    if (clientWidth < 20 || clientHeight < 20) return;
    try {
      const dims = this.fit.proposeDimensions();
      if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
      const cols = Math.max(2, dims.cols);
      const rows = Math.max(1, dims.rows);
      if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
    } catch {
      return;
    }
    this.queueRemoteResize();
  }

  private queueRemoteResize(): void {
    if (!this.attachment) return;
    const { cols, rows } = this.term;
    if (cols === this.sentSize.cols && rows === this.sentSize.rows) return;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      const att = this.attachment;
      if (!att) return;
      const size = { cols: this.term.cols, rows: this.term.rows };
      this.sentSize = size;
      att.resize(size.cols, size.rows).catch(() => undefined);
    }, RESIZE_DEBOUNCE_MS);
  }

  // ---- attachment -----------------------------------------------------------

  async attach(): Promise<void> {
    const seq = ++this.attachSeq;
    setUi(this.sessionId, { phase: 'attaching', message: undefined });
    try {
      const { cols, rows } = this.term;
      const att = await ptyAttach(this.sessionId, cols, rows, (bytes) => {
        if (seq === this.attachSeq && !this.disposed) this.term.write(bytes);
      });
      if (seq !== this.attachSeq || this.disposed) {
        att.detach().catch(() => undefined);
        return;
      }
      this.attachment = att;
      this.sentSize = { cols, rows };
      setUi(this.sessionId, { phase: 'attached' });
      this.queueRemoteResize();
    } catch (err) {
      if (seq !== this.attachSeq || this.disposed) return;
      const e = toAppError(err);
      setUi(this.sessionId, { phase: 'ended', message: e.message });
    }
  }

  ownsAttach(attachId: string): boolean {
    return this.attachment?.attachId === attachId;
  }

  /** The stream ended (process exit or detach from elsewhere). */
  markEnded(message = 'Session ended.'): void {
    this.attachSeq++;
    this.attachment = null;
    if (this.ui().phase !== 'ended') setUi(this.sessionId, { phase: 'ended', message });
  }

  /** Reattach after the session runs again (restart from elsewhere) or can be reached again. */
  reattach(reconnected = false): void {
    if (this.ui().phase !== 'ended') return;
    this.restarted(reconnected);
  }

  /**
   * The session was restarted: drop the old attachment (its stream belongs
   * to the old process and may not have reported its end yet) and attach to
   * the new process.
   */
  restarted(reconnected = false): void {
    // 'attaching': the session-status event of the restart (which the
    // backend emits before the restart command returns) already started an
    // attachment to the new process.
    const phase = this.ui().phase;
    if (this.disposed || phase === 'new' || phase === 'attaching') return;
    this.attachSeq++;
    const old = this.attachment;
    this.attachment = null;
    old?.detach().catch(() => undefined);
    this.term.write(
      reconnected
        ? `${RESET_MODES}\r\n\x1b[2m--- reconnected ---\x1b[0m\r\n`
        : '\r\n\x1b[2m--- session restarted ---\x1b[0m\r\n',
    );
    void this.attach();
  }

  // ---- search -----------------------------------------------------------------

  searchOptions(theme: Settings['theme'], opts: Partial<ISearchOptions>): ISearchOptions {
    const c = SEARCH_COLORS[theme];
    return {
      ...opts,
      decorations: {
        matchBackground: c.match,
        matchOverviewRuler: c.ruler,
        activeMatchBackground: c.active,
        activeMatchBorder: c.activeBorder,
        activeMatchColorOverviewRuler: c.ruler,
      },
    };
  }

  closeSearch(): void {
    this.search.clearDecorations();
    this.term.clearSelection();
    setUi(this.sessionId, { searchOpen: false });
    this.term.focus();
  }

  // ---- settings -------------------------------------------------------------

  applySettings(s: Settings): void {
    const o = this.term.options;
    if (o.fontFamily !== s.fontFamily) {
      o.fontFamily = s.fontFamily;
      o.fontWeight = textWeight(s.fontFamily);
    }
    if (o.fontSize !== s.fontSize) o.fontSize = s.fontSize;
    if (o.scrollback !== s.scrollback) o.scrollback = s.scrollback;
    o.theme = TERMINAL_THEMES[s.theme];
    o.minimumContrastRatio = minimumContrast(s.theme);
    this.scheduleFit();
  }

  applyEnv(): void {
    const pty = windowsPty(this.hooks.env());
    if (pty) this.term.options.windowsPty = pty;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.attachSeq++;
    const att = this.attachment;
    this.attachment = null;
    att?.detach().catch(() => undefined);
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    if (this.fitFrame) cancelAnimationFrame(this.fitFrame);
    this.observer?.disconnect();
    this.element.remove();
    this.webgl = null;
    this.term.dispose();
    dropUi(this.sessionId);
  }
}

class TerminalRegistry {
  private entries = new Map<string, TermEntry>();
  private hooks: TerminalHooks | null = null;
  private exitListening = false;

  /** Must be called once before the first mount. */
  init(hooks: TerminalHooks): void {
    this.hooks = hooks;
    if (!this.exitListening) {
      this.exitListening = true;
      onPtyExit(({ attachId }) => {
        for (const entry of this.entries.values()) {
          if (entry.ownsAttach(attachId)) {
            entry.markEnded();
            this.hooks?.onStreamEnded(entry.sessionId);
          }
        }
      }).catch((err: unknown) => console.warn('listen pty-exit failed', err));
    }
  }

  private entry(sessionId: string): TermEntry {
    let e = this.entries.get(sessionId);
    if (!e) {
      if (!this.hooks) throw new Error('terminal registry used before init()');
      e = new TermEntry(sessionId, this.hooks);
      this.entries.set(sessionId, e);
    }
    return e;
  }

  get(sessionId: string): TermEntry | undefined {
    return this.entries.get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  ids(): string[] {
    return [...this.entries.keys()];
  }

  mount(sessionId: string, container: HTMLElement): () => void {
    return this.entry(sessionId).mount(container);
  }

  focus(sessionId: string): void {
    const e = this.entries.get(sessionId);
    if (e?.mounted) e.term.focus();
  }

  dispose(sessionId: string): void {
    this.entries.get(sessionId)?.dispose();
    this.entries.delete(sessionId);
  }

  /** Dispose every terminal whose session is not in `keep`. */
  retain(keep: ReadonlySet<string>): void {
    for (const id of [...this.entries.keys()]) if (!keep.has(id)) this.dispose(id);
  }

  /** React to a session status change (stopped, or running or reachable again). */
  statusChanged(sessionId: string, stopped: boolean, reconnected = false): void {
    const e = this.entries.get(sessionId);
    if (!e) return;
    if (stopped) e.markEnded('Session ended.');
    else e.reattach(reconnected);
  }

  /** Attach again to a remote session whose connection was lost. */
  reattach(sessionId: string): void {
    this.entries.get(sessionId)?.reattach(true);
  }

  /** The session was restarted: attach every open terminal to the new process. */
  restarted(sessionId: string): void {
    this.entries.get(sessionId)?.restarted();
  }

  applySettings(s: Settings): void {
    for (const e of this.entries.values()) e.applySettings(s);
  }

  /** The computer is known now: terminals of the last run are there before. */
  applyEnv(): void {
    for (const e of this.entries.values()) e.applyEnv();
  }

  refitAll(): void {
    for (const e of this.entries.values()) e.fitNow();
  }

  openSearch(sessionId: string): void {
    if (this.entries.has(sessionId)) setUi(sessionId, { searchOpen: true });
  }
}

export const terminals = new TerminalRegistry();

/**
 * Test hook: with `localStorage['agentdeck.debug'] === '1'` (set by an
 * automation script), expose a read-only view of the terminals so end-to-end
 * tests can read buffers and renderer state. Off by default.
 */
function installDebugHook(): void {
  try {
    if (typeof window === 'undefined' || localStorage.getItem('agentdeck.debug') !== '1') return;
  } catch {
    return;
  }
  (window as unknown as Record<string, unknown>).__agentdeck = {
    ids: () => terminals.ids(),
    info: (id: string) => {
      const e = terminals.get(id);
      if (!e) return null;
      const buf = e.term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++)
        lines.push(buf.getLine(i)?.translateToString(true) ?? '');
      return {
        cols: e.term.cols,
        rows: e.term.rows,
        webgl: e.hasWebgl,
        phase: useTermUiStore.getState().terms[id]?.phase,
        cursorY: buf.cursorY,
        baseY: buf.baseY,
        lines,
      };
    },
  };
}
installDebugHook();
