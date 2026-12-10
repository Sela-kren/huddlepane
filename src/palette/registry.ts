/**
 * The action registry. Every user-facing command is registered here once
 * (id, title, category, run) and drives the command palette, menus and
 * keybindings. Dynamic actions (one per session or account) come from
 * providers that are evaluated on demand.
 */
import { ALL_KEYBINDINGS, type Keybinding } from './keybindings';
import { bindingFor, isMacPlatform, matchKeybinding, type KeyLike } from './keys';

export interface Action {
  id: string;
  title: string;
  category: string;
  /** Codicon name without the `codicon-` prefix. */
  icon?: string;
  /** Whether the action is currently available. Default: always. */
  when?: () => boolean;
  /** Hide from the command palette (still usable from keys and menus). */
  hidden?: boolean;
  run: () => void | Promise<void>;
}

export type ActionProvider = () => Action[];

export class ActionRegistry {
  private actions = new Map<string, Action>();
  private providers = new Set<ActionProvider>();

  constructor(
    private readonly bindings: readonly Keybinding[] = ALL_KEYBINDINGS,
    private readonly mac = isMacPlatform(),
  ) {}

  /** Register an action; returns an unregister function. Re-registering replaces. */
  register(action: Action): () => void {
    this.actions.set(action.id, action);
    return () => {
      if (this.actions.get(action.id) === action) this.actions.delete(action.id);
    };
  }

  registerProvider(provider: ActionProvider): () => void {
    this.providers.add(provider);
    return () => this.providers.delete(provider);
  }

  get(id: string): Action | undefined {
    return this.actions.get(id) ?? this.dynamic().find((a) => a.id === id);
  }

  private dynamic(): Action[] {
    return [...this.providers].flatMap((p) => p());
  }

  isEnabled(action: Action): boolean {
    try {
      return action.when ? action.when() : true;
    } catch {
      return false;
    }
  }

  /** All enabled actions (static then dynamic). */
  all(options: { includeHidden?: boolean } = {}): Action[] {
    return [...this.actions.values(), ...this.dynamic()].filter(
      (a) => (options.includeHidden || !a.hidden) && this.isEnabled(a),
    );
  }

  /** Shortcut text of an action for the current platform. */
  shortcut(id: string): string | undefined {
    const b = this.bindings.find((k) => k.id === id);
    return b ? bindingFor(b, this.mac) : undefined;
  }

  /** Run an action by id. Returns false when it is unknown or disabled. */
  run(id: string): boolean {
    const action = this.get(id);
    if (!action || !this.isEnabled(action)) return false;
    void Promise.resolve()
      .then(() => action.run())
      .catch((err: unknown) => console.error(`action ${id} failed`, err));
    return true;
  }

  /** The registered, enabled action bound to this key event, if any. */
  actionForEvent(e: KeyLike): Action | undefined {
    const id = matchKeybinding(e, this.bindings, this.mac);
    if (!id) return undefined;
    const action = this.get(id);
    return action && this.isEnabled(action) ? action : undefined;
  }

  /** True when the event is bound to any app shortcut (enabled or not). */
  isAppChord(e: KeyLike): boolean {
    return matchKeybinding(e, this.bindings, this.mac) !== undefined;
  }
}

export const registry = new ActionRegistry();
