import { useRef } from 'react';

import { useLayoutStore } from '../stores/layout';
import { useDndStore } from './dnd';
import { Sash } from './Sash';
import { TabGroup } from './TabGroup';
import { findGroup, type PaneNode, type SplitNode } from './tree';

const MIN_PX = { row: 160, column: 90 };

/** The tabbed / split terminal area. */
export function Workspace() {
  const root = useLayoutStore((s) => s.root);
  const maximizedGroupId = useLayoutStore((s) => s.maximizedGroupId);
  const drag = useDndStore((s) => s.drag);

  const maximized = maximizedGroupId ? findGroup(root, maximizedGroupId) : undefined;

  return (
    <main className="workspace" aria-label="Workspace">
      {maximized ? <TabGroup group={maximized} maximized /> : <PaneView node={root} />}
      {drag && (
        <div className="drag-ghost" style={{ left: drag.x + 12, top: drag.y + 12 }}>
          {drag.label}
        </div>
      )}
    </main>
  );
}

function PaneView({ node }: { node: PaneNode }) {
  if (node.kind === 'group') return <TabGroup group={node} />;
  return <SplitView node={node} />;
}

function SplitView({ node }: { node: SplitNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const startSizes = useRef<number[]>([]);
  const resize = useLayoutStore((s) => s.resize);
  const row = node.direction === 'row';
  const placed = node.children.map((child, i) => ({
    child,
    start: node.sizes.slice(0, i).reduce((a, b) => a + b, 0),
    size: node.sizes[i] ?? 0,
  }));

  return (
    <div
      className="split"
      ref={ref}
      role="group"
      aria-label={row ? 'Side by side panes' : 'Stacked panes'}
    >
      {placed.map(({ child, start, size }) => (
        <div
          key={child.id}
          className={`split-child ${node.direction}`}
          style={
            row
              ? { left: `${start * 100}%`, width: `${size * 100}%`, top: 0, bottom: 0 }
              : { top: `${start * 100}%`, height: `${size * 100}%`, left: 0, right: 0 }
          }
        >
          <PaneView node={child} />
        </div>
      ))}
      {placed.slice(1).map(({ child, start }, k) => (
        <Sash
          key={`sash-${child.id}`}
          orientation={row ? 'vertical' : 'horizontal'}
          style={row ? { left: `${start * 100}%` } : { top: `${start * 100}%` }}
          label="Resize panes"
          onStart={() => {
            startSizes.current = [...node.sizes];
            const rect = ref.current?.getBoundingClientRect();
            return row ? (rect?.width ?? 1) : (rect?.height ?? 1);
          }}
          onMove={(total, delta) => {
            const sizes = [...startSizes.current];
            const a = k;
            const b = k + 1;
            const pair = (sizes[a] ?? 0) + (sizes[b] ?? 0);
            const min = Math.min(pair / 2, MIN_PX[node.direction] / Math.max(1, total));
            const startA = startSizes.current[a] ?? 0;
            const nextA = Math.max(min, Math.min(pair - min, startA + delta / Math.max(1, total)));
            sizes[a] = nextA;
            sizes[b] = pair - nextA;
            resize(node.id, sizes);
          }}
          onReset={() => {
            const sizes = [...node.sizes];
            const pair = (sizes[k] ?? 0) + (sizes[k + 1] ?? 0);
            sizes[k] = pair / 2;
            sizes[k + 1] = pair / 2;
            resize(node.id, sizes);
          }}
        />
      ))}
    </div>
  );
}
