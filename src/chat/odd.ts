/** Makes characters visible that could hide what a text really says. */

export interface TextPart {
  text: string;
  /** Stands for a character that cannot be seen: `U+200B`. */
  odd: boolean;
}

/**
 * Control and format characters (these turn text around), spaces that are no
 * plain space, and letters and marks that show nothing. Line breaks and tabs
 * are fine.
 */
const ODD = /\p{C}|\p{Default_Ignorable_Code_Point}|[\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}/gu;

const code = (ch: string) =>
  `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

export function visibleParts(text: string): TextPart[] {
  const clean = text.replace(/\r\n/g, '\n');
  const out: TextPart[] = [];
  let last = 0;
  for (const m of clean.matchAll(ODD)) {
    if (m[0] === '\n' || m[0] === '\t') continue;
    if (m.index > last) out.push({ text: clean.slice(last, m.index), odd: false });
    out.push({ text: code(m[0]), odd: true });
    last = m.index + m[0].length;
  }
  if (last < clean.length) out.push({ text: clean.slice(last), odd: false });
  return out;
}
