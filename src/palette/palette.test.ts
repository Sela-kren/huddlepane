import { describe, expect, it, vi } from 'vitest';

import { fuzzyMatch, highlightSegments } from './fuzzy';
import { ALL_KEYBINDINGS, KEYBINDINGS } from './keybindings';
import {
  chordMatches,
  chordParts,
  eventKey,
  matchKeybinding,
  parseChord,
  type KeyLike,
} from './keys';
import { rankActions } from './rank';
import { ActionRegistry, type Action } from './registry';

function key(code: string, mods: Partial<KeyLike> = {}): KeyLike {
  return { code, key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods };
}

describe('fuzzyMatch', () => {
  it('matches subsequences and reports indices', () => {
    const m = fuzzyMatch('nse', 'New Session');
    expect(m).not.toBeNull();
    expect(m?.indices.map((i) => 'New Session'[i]).join('')).toBe('NSe');
  });

  it('rejects when characters are missing or out of order', () => {
    expect(fuzzyMatch('xyz', 'New Session')).toBeNull();
    expect(fuzzyMatch('sn', 'Sn')).not.toBeNull();
    expect(fuzzyMatch('ns', 'sn')).toBeNull();
  });

  it('is case insensitive and ignores whitespace in the query', () => {
    expect(fuzzyMatch('SPLIT r', 'View: Split Right')).not.toBeNull();
  });

  it('empty query matches everything with score 0', () => {
    expect(fuzzyMatch('', 'anything')).toEqual({ score: 0, indices: [] });
  });

  it('prefers word starts and consecutive runs', () => {
    const wordStart = fuzzyMatch('sr', 'Split Right')?.score ?? 0;
    const inside = fuzzyMatch('sr', 'Possibly Arrr')?.score ?? 0;
    expect(wordStart).toBeGreaterThan(inside);
    const run = fuzzyMatch('split', 'Split Right')?.score ?? 0;
    const scattered = fuzzyMatch('split', 'Sxpxlxixt')?.score ?? 0;
    expect(run).toBeGreaterThan(scattered);
  });

  it('builds highlight segments', () => {
    expect(highlightSegments('abcd', [1, 2])).toEqual([
      { text: 'a', match: false },
      { text: 'bc', match: true },
      { text: 'd', match: false },
    ]);
  });
});

describe('keys', () => {
  it('parses chords', () => {
    expect(parseChord('Ctrl+Shift+N')).toEqual({
      ctrl: true,
      shift: true,
      alt: false,
      meta: false,
      key: 'N',
    });
    expect(parseChord('Cmd+\\').key).toBe('\\');
    expect(parseChord('Alt+Left')).toMatchObject({ alt: true, key: 'Left' });
    expect(parseChord('Ctrl++').key).toBe('+');
  });

  it('normalizes event keys by code', () => {
    expect(eventKey(key('KeyN'))).toBe('N');
    expect(eventKey(key('Digit3'))).toBe('3');
    expect(eventKey(key('Backslash', { key: '|' }))).toBe('\\');
    expect(eventKey(key('ArrowLeft'))).toBe('Left');
    expect(eventKey(key('ShiftLeft'))).toBe('');
  });

  it('matches exact modifiers only', () => {
    const c = parseChord('Ctrl+Shift+\\');
    expect(chordMatches(c, key('Backslash', { ctrlKey: true, shiftKey: true, key: '|' }))).toBe(
      true,
    );
    expect(chordMatches(c, key('Backslash', { ctrlKey: true }))).toBe(false);
    expect(chordMatches(c, key('Backslash', { ctrlKey: true, shiftKey: true, altKey: true }))).toBe(
      false,
    );
  });

  it('maps events to binding ids per platform', () => {
    expect(
      matchKeybinding(key('KeyN', { ctrlKey: true, shiftKey: true }), ALL_KEYBINDINGS, false),
    ).toBe('session.new');
    expect(
      matchKeybinding(key('KeyN', { metaKey: true, shiftKey: true }), ALL_KEYBINDINGS, true),
    ).toBe('session.new');
    expect(
      matchKeybinding(key('KeyN', { ctrlKey: true, shiftKey: true }), ALL_KEYBINDINGS, true),
    ).toBeUndefined();
    expect(matchKeybinding(key('Backslash', { ctrlKey: true }), ALL_KEYBINDINGS, false)).toBe(
      'pane.splitRight',
    );
    expect(
      matchKeybinding(key('Backslash', { ctrlKey: true, shiftKey: true }), ALL_KEYBINDINGS, false),
    ).toBe('pane.splitDown');
    expect(matchKeybinding(key('Tab', { ctrlKey: true }), ALL_KEYBINDINGS, true)).toBe('tab.next');
    expect(
      matchKeybinding(key('Tab', { ctrlKey: true, shiftKey: true }), ALL_KEYBINDINGS, false),
    ).toBe('tab.prev');
    expect(matchKeybinding(key('ArrowUp', { altKey: true }), ALL_KEYBINDINGS, false)).toBe(
      'pane.focusUp',
    );
    expect(matchKeybinding(key('Digit4', { ctrlKey: true }), ALL_KEYBINDINGS, false)).toBe(
      'tab.focus4',
    );
    expect(matchKeybinding(key('KeyB', { ctrlKey: true }), ALL_KEYBINDINGS, false)).toBe(
      'sidebar.toggle',
    );
    expect(
      matchKeybinding(key('KeyA', { ctrlKey: true, shiftKey: true }), ALL_KEYBINDINGS, false),
    ).toBe('account.add');
    expect(matchKeybinding(key('KeyC', { ctrlKey: true }), ALL_KEYBINDINGS, false)).toBeUndefined();
  });

  it('every documented binding except the Alt+Arrow shorthand is concrete', () => {
    for (const b of KEYBINDINGS) {
      if (b.id === 'pane.focus') {
        expect(ALL_KEYBINDINGS.some((x) => x.id === 'pane.focus')).toBe(false);
      } else {
        expect(ALL_KEYBINDINGS).toContainEqual(b);
      }
    }
  });

  it('formats chords for display', () => {
    expect(chordParts('Ctrl+Shift+P', false)).toEqual(['Ctrl', 'Shift', 'P']);
    expect(chordParts('Cmd+Shift+P', true)).toEqual(['⇧', '⌘', 'P']);
    expect(chordParts('Alt+Left', false)).toEqual(['Alt', '←']);
  });
});

describe('ActionRegistry', () => {
  const make = (id: string, extra: Partial<Action> = {}): Action => ({
    id,
    title: id,
    category: 'Test',
    run: vi.fn(),
    ...extra,
  });

  it('registers, runs and unregisters actions', async () => {
    const reg = new ActionRegistry(ALL_KEYBINDINGS, false);
    const a = make('session.new');
    const off = reg.register(a);
    expect(reg.get('session.new')).toBe(a);
    expect(reg.run('session.new')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(a.run).toHaveBeenCalledOnce();
    off();
    expect(reg.get('session.new')).toBeUndefined();
    expect(reg.run('session.new')).toBe(false);
  });

  it('respects when() and hidden', () => {
    const reg = new ActionRegistry(ALL_KEYBINDINGS, false);
    reg.register(make('a', { when: () => false }));
    reg.register(make('b', { hidden: true }));
    reg.register(
      make('c', {
        when: () => {
          throw new Error('boom');
        },
      }),
    );
    reg.register(make('d'));
    expect(reg.all().map((x) => x.id)).toEqual(['d']);
    expect(reg.all({ includeHidden: true }).map((x) => x.id)).toEqual(['b', 'd']);
    expect(reg.run('a')).toBe(false);
  });

  it('includes dynamic actions from providers', () => {
    const reg = new ActionRegistry(ALL_KEYBINDINGS, false);
    let names = ['x'];
    const off = reg.registerProvider(() => names.map((n) => make(`open:${n}`)));
    expect(reg.all().map((a) => a.id)).toEqual(['open:x']);
    names = ['x', 'y'];
    expect(reg.get('open:y')?.id).toBe('open:y');
    off();
    expect(reg.all()).toEqual([]);
  });

  it('resolves shortcuts and key events', () => {
    const reg = new ActionRegistry(ALL_KEYBINDINGS, false);
    reg.register(make('palette.open'));
    reg.register(make('tab.close', { when: () => false }));
    expect(reg.shortcut('palette.open')).toBe('Ctrl+Shift+P');
    expect(reg.actionForEvent(key('KeyP', { ctrlKey: true, shiftKey: true }))?.id).toBe(
      'palette.open',
    );
    // disabled action: not returned, but still recognised as an app chord
    expect(reg.actionForEvent(key('KeyW', { ctrlKey: true }))).toBeUndefined();
    expect(reg.isAppChord(key('KeyW', { ctrlKey: true }))).toBe(true);
    expect(reg.isAppChord(key('KeyC', { ctrlKey: true }))).toBe(false);
  });
});

describe('rankActions', () => {
  const actions: Action[] = [
    { id: 'split.right', title: 'Split Right', category: 'View', run: () => undefined },
    { id: 'split.down', title: 'Split Down', category: 'View', run: () => undefined },
    {
      id: 'theme',
      title: 'Toggle Light/Dark Theme',
      category: 'Preferences',
      run: () => undefined,
    },
  ];

  it('puts recently used first for an empty query', () => {
    const ranked = rankActions(actions, '', ['theme']);
    expect(ranked.map((r) => r.action.id)).toEqual(['theme', 'split.down', 'split.right']);
    expect(ranked[0]?.recent).toBe(true);
  });

  it('filters and orders by score for a query', () => {
    const ranked = rankActions(actions, 'split r', []);
    expect(ranked[0]?.action.id).toBe('split.right');
    expect(ranked.some((r) => r.action.id === 'theme')).toBe(false);
  });
});
