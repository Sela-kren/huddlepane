import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useUiStore, type MenuItem } from '../stores/ui';
import { Codicon, Kbd } from './primitives';

/** Global context menu, positioned at the pointer and kept on screen. */
export function ContextMenu() {
  const menu = useUiStore((s) => s.menu);
  const closeMenu = useUiStore((s) => s.closeMenu);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [active, setActive] = useState(-1);

  const items = menu?.items ?? [];
  const actionable = items
    .map((e, i) => (e !== 'separator' && !e.disabled ? i : -1))
    .filter((i) => i >= 0);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const x = Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 4));
    const y = menu.y + r.height > window.innerHeight - 4 ? Math.max(4, menu.y - r.height) : menu.y;
    setPos({ x, y });
    setActive(-1);
    ref.current.focus();
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeMenu();
    };
    const onBlur = () => closeMenu();
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onBlur);
    };
  }, [menu, closeMenu]);

  if (!menu) return null;

  const finish = (item?: MenuItem) => {
    const back = menu.returnFocus;
    closeMenu();
    if (back?.isConnected) back.focus();
    if (item) setTimeout(item.run, 0);
  };

  const step = (dir: 1 | -1) => {
    if (!actionable.length) return;
    const cur = actionable.indexOf(active);
    const next =
      cur < 0
        ? dir === 1
          ? actionable[0]
          : actionable[actionable.length - 1]
        : actionable[(cur + dir + actionable.length) % actionable.length];
    setActive(next ?? -1);
  };

  return (
    <div
      ref={ref}
      className="menu"
      role="menu"
      tabIndex={-1}
      style={{ left: pos.x, top: pos.y }}
      aria-activedescendant={active >= 0 ? `menu-${active}` : undefined}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          step(1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          step(-1);
        } else if (e.key === 'Home') {
          e.preventDefault();
          setActive(actionable[0] ?? -1);
        } else if (e.key === 'End') {
          e.preventDefault();
          setActive(actionable[actionable.length - 1] ?? -1);
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const item = items[active];
          if (item && item !== 'separator' && !item.disabled) finish(item);
        } else if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault();
          finish();
        }
      }}
    >
      {items.map((item, i) =>
        item === 'separator' ? (
          <div key={`sep-${i}`} className="menu-separator" role="separator" />
        ) : (
          <div
            key={item.id}
            id={`menu-${i}`}
            role="menuitem"
            aria-disabled={item.disabled || undefined}
            className={`menu-item ${i === active ? 'active' : ''} ${item.disabled ? 'disabled' : ''}`}
            onPointerEnter={() => setActive(item.disabled ? -1 : i)}
            onPointerLeave={() => setActive(-1)}
            onClick={() => {
              if (!item.disabled) finish(item);
            }}
          >
            <span className="icon-slot">{item.icon ? <Codicon name={item.icon} /> : null}</span>
            <span className="menu-label">{item.label}</span>
            {item.shortcut && (
              <span className="menu-shortcut">
                <Kbd chord={item.shortcut} />
              </span>
            )}
          </div>
        ),
      )}
    </div>
  );
}
