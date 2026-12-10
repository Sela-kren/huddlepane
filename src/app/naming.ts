/**
 * Session naming rules, mirrored from `src-tauri/src/core/session.rs` so
 * dialogs can preview what the backend will create.
 */

/** Lowercase ASCII slug, `[a-z0-9-]`, at most 40 characters (`session` if empty). */
export function slugify(name: string): string {
  let out = '';
  let dash = false;
  for (const c of name) {
    if (/^[A-Za-z0-9]$/.test(c)) {
      out += c.toLowerCase();
      dash = false;
    } else if (out && !dash) {
      out += '-';
      dash = true;
    }
    if (out.length >= 40) break;
  }
  out = out.replace(/^-+|-+$/g, '');
  return out || 'session';
}

/** `<base> N` with the smallest N not taken (case-insensitive). */
export function generateName(base: string, taken: readonly string[]): string {
  const lower = new Set(taken.map((n) => n.toLowerCase()));
  for (let n = 1; ; n++) {
    const candidate = `${base} ${n}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}
