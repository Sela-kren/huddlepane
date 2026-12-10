/**
 * Fuzzy subsequence matcher in the spirit of VS Code's quick open: every
 * query character must appear in order. Matches at word starts and runs of
 * consecutive characters score higher. Returns the matched indices so the
 * UI can highlight them.
 */
export interface FuzzyMatch {
  score: number;
  indices: number[];
}

function isWordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1] ?? '';
  const cur = text[i] ?? '';
  if (/[\s\-_:./\\()]/.test(prev)) return true;
  // camelCase boundary
  return prev === prev.toLowerCase() && cur !== cur.toLowerCase();
}

/**
 * Score `query` against `text`. Returns null when not every query character
 * can be matched in order. Whitespace in the query is ignored.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = query.replace(/\s+/g, '');
  if (!q) return { score: 0, indices: [] };
  const lowerText = text.toLowerCase();
  const lowerQuery = q.toLowerCase();

  // Dynamic programming over (query index, text index) keeping the best
  // score that ends with query[i] matched at text[j].
  const n = lowerQuery.length;
  const m = lowerText.length;
  if (n > m) return null;
  const NEG = -Infinity;
  const score: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(NEG));
  const back: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(-1));

  for (let i = 0; i < n; i++) {
    const qc = lowerQuery[i];
    let bestPrev = NEG;
    let bestPrevIdx = -1;
    for (let j = 0; j < m; j++) {
      // best score for query[i-1] ending strictly before j
      if (i > 0 && j > 0) {
        const cand = score[i - 1]?.[j - 1] ?? NEG;
        if (cand > bestPrev) {
          bestPrev = cand;
          bestPrevIdx = j - 1;
        }
      }
      if (lowerText[j] !== qc) continue;
      let s = 1;
      if (isWordStart(text, j)) s += 8;
      if (text[j] === q[i]) s += 1;
      if (j === 0) s += 4;
      if (i === 0) {
        s -= Math.min(j, 10) * 0.2;
        (score[i] as number[])[j] = s;
        continue;
      }
      const consecutive = score[i - 1]?.[j - 1] ?? NEG;
      let total = NEG;
      let from = -1;
      if (consecutive > NEG) {
        total = consecutive + s + 6;
        from = j - 1;
      }
      if (bestPrev > NEG) {
        const gap = bestPrev + s - Math.min(j - bestPrevIdx - 1, 8) * 0.3;
        if (gap > total) {
          total = gap;
          from = bestPrevIdx;
        }
      }
      if (from >= 0) {
        (score[i] as number[])[j] = total;
        (back[i] as number[])[j] = from;
      }
    }
  }

  let bestJ = -1;
  let best = NEG;
  const last = score[n - 1] ?? [];
  for (let j = 0; j < m; j++) {
    const s = last[j] ?? NEG;
    if (s > best) {
      best = s;
      bestJ = j;
    }
  }
  if (bestJ < 0) return null;
  const indices: number[] = new Array<number>(n);
  let j = bestJ;
  for (let i = n - 1; i >= 0; i--) {
    indices[i] = j;
    j = back[i]?.[j] ?? -1;
  }
  // Prefer shorter texts slightly when scores tie.
  return { score: best - m * 0.01, indices };
}

/** Split text into highlighted and plain segments for rendering. */
export function highlightSegments(
  text: string,
  indices: readonly number[],
): { text: string; match: boolean }[] {
  const set = new Set(indices);
  const out: { text: string; match: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const match = set.has(i);
    const last = out[out.length - 1];
    if (last && last.match === match) last.text += text[i];
    else out.push({ text: text[i] ?? '', match });
  }
  return out;
}
