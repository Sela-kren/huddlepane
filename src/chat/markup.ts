/** Drawing on a picture: what was drawn, and how it looks. */

export type MarkTool = 'pen' | 'arrow' | 'box' | 'circle' | 'text';

/** In pixels of the picture, not of the screen. */
export interface Point {
  x: number;
  y: number;
}

export interface Mark {
  tool: MarkTool;
  color: string;
  /** The way of the pen, the start and end of a shape, or where a text starts. */
  points: readonly Point[];
  text?: string;
}

export const MARK_COLORS = [
  { name: 'Red', value: '#ff3b30' },
  { name: 'Yellow', value: '#ffd60a' },
  { name: 'Green', value: '#30d158' },
  { name: 'Blue', value: '#2f8bff' },
  { name: 'White', value: '#ffffff' },
  { name: 'Black', value: '#111111' },
] as const;

/** Every state of a drawing, for undo and redo. */
export interface History {
  states: readonly (readonly Mark[])[];
  at: number;
}

export const NO_MARKS: History = { states: [[]], at: 0 };

export function marksOf(history: History): readonly Mark[] {
  return history.states[history.at] ?? [];
}

/** Something was drawn or cleared. What had been undone is gone. */
export function change(history: History, marks: readonly Mark[]): History {
  return { states: [...history.states.slice(0, history.at + 1), marks], at: history.at + 1 };
}

/** Undo (-1) or redo (1), as far as there is something. */
export function step(history: History, by: -1 | 1): History {
  const at = Math.max(0, Math.min(history.states.length - 1, history.at + by));
  return at === history.at ? history : { ...history, at };
}

interface Size {
  width: number;
  height: number;
}

/** Lines and letters grow with the picture, so they look the same on a small and a big one. */
const unitOf = ({ width, height }: Size) => Math.max(width, height) / 1000;

/** Height of a text, in pixels of the picture. */
export const textSize = (size: Size) => 30 * unitOf(size);

/** Where `box` shows the picture: all of it, centred, like `object-fit: contain`. */
export function placeOf(box: Size, picture: Size): { left: number; top: number; scale: number } {
  const scale = Math.min(box.width / picture.width, box.height / picture.height);
  return {
    left: (box.width - picture.width * scale) / 2,
    top: (box.height - picture.height * scale) / 2,
    scale,
  };
}

/** The point of the picture under a point of `box`. Outside of it, the nearest one. */
export function toPicture(at: Point, box: Size, picture: Size): Point {
  const { left, top, scale } = placeOf(box, picture);
  const inside = (n: number, max: number) => Math.max(0, Math.min(max, n));
  return {
    x: inside((at.x - left) / scale, picture.width),
    y: inside((at.y - top) / scale, picture.height),
  };
}

/** A click with a shape, or a text without letters, draws nothing. */
export function isWorthIt(mark: Mark, size: Size): boolean {
  if (mark.tool === 'pen') return mark.points.length > 0;
  if (mark.tool === 'text') return !!mark.text?.trim();
  const a = mark.points[0];
  const b = mark.points[mark.points.length - 1];
  return !!a && !!b && Math.hypot(b.x - a.x, b.y - a.y) > 8 * unitOf(size);
}

function trace(ctx: CanvasRenderingContext2D, { tool, points }: Mark, unit: number): void {
  const a = points[0];
  const b = points[points.length - 1];
  if (!a || !b) return;
  ctx.beginPath();
  if (tool === 'box') {
    ctx.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  } else if (tool === 'circle') {
    const [rx, ry] = [Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2];
    ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, rx, ry, 0, 0, Math.PI * 2);
  } else if (tool === 'arrow') {
    const way = Math.atan2(b.y - a.y, b.x - a.x);
    const head = Math.min(26 * unit, Math.hypot(b.x - a.x, b.y - a.y) * 0.6);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    for (const side of [-0.5, 0.5]) {
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - head * Math.cos(way + side), b.y - head * Math.sin(way + side));
    }
  } else {
    ctx.moveTo(a.x, a.y);
    // Through the middle of every two points, which makes it smooth.
    points.forEach((p, i) => {
      const next = points[i + 1] ?? p;
      ctx.quadraticCurveTo(p.x, p.y, (p.x + next.x) / 2, (p.y + next.y) / 2);
    });
  }
}

/** Draw the picture and everything on it. */
export function paint(
  ctx: CanvasRenderingContext2D,
  picture: CanvasImageSource,
  size: Size,
  marks: readonly Mark[],
): void {
  const unit = unitOf(size);
  ctx.clearRect(0, 0, size.width, size.height);
  ctx.drawImage(picture, 0, 0, size.width, size.height);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const mark of marks) {
    // An edge keeps every colour visible on every picture.
    const edge = mark.color === '#111111' ? 'rgba(255, 255, 255, 0.6)' : 'rgba(0, 0, 0, 0.45)';
    if (mark.tool === 'text') {
      const at = mark.points[0];
      const text = mark.text?.trim();
      if (!at || !text) continue;
      ctx.font = `600 ${textSize(size)}px system-ui, sans-serif`;
      ctx.textBaseline = 'top';
      // One that starts too far to the right or down moves in.
      const x = Math.max(0, Math.min(at.x, size.width - ctx.measureText(text).width - 6 * unit));
      const y = Math.max(0, Math.min(at.y, size.height - textSize(size) * 1.2));
      ctx.lineWidth = 5 * unit;
      ctx.strokeStyle = edge;
      ctx.strokeText(text, x, y);
      ctx.fillStyle = mark.color;
      ctx.fillText(text, x, y);
      continue;
    }
    trace(ctx, mark, unit);
    ctx.lineWidth = 7 * unit;
    ctx.strokeStyle = edge;
    ctx.stroke();
    ctx.lineWidth = 4.5 * unit;
    ctx.strokeStyle = mark.color;
    ctx.stroke();
  }
}

/** From this size (bytes) on, a PNG is sent as a JPG. */
const BIG = 6 * 1024 * 1024;

function blobOf(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The picture could not be saved.'))),
      type,
      0.92,
    );
  });
}

export async function exportCanvas(canvas: HTMLCanvasElement): Promise<Blob> {
  const png = await blobOf(canvas, 'image/png');
  return png.size > BIG ? blobOf(canvas, 'image/jpeg') : png;
}

/** What is sent: who should answer, then the request. */
export function requestText(to: string, text: string): string {
  return [to.trim(), text.trim()].filter(Boolean).join(' ');
}
