// Shared name-index primitives for the OCR name dictionaries (Kelany v3).
//
// Two dictionaries share the same machinery:
//  - Arabic (nameDictionary.ts): confusable-letter groups for Arabic script.
//  - Latin (latinNameDictionary.ts): confusable-letter groups for Latin script.
//
// Index: TRIGRAM index (not a BK-tree).
//
// Measured 2026-12-05 (19,982-entry Arabic dictionary): a BK-tree query
// with radius 1.5-2 visited 3,300-9,900 nodes — 20-50% of the whole
// dictionary — to return 0-73 true hits. The radius is large relative to
// how dense Egyptian names are, so triangle-inequality pruning barely
// prunes. A trigram index instead generates candidates from the 3-letter
// sequences the query actually shares with an entry, then runs the exact
// weighted distance on those few hundred candidates: ~10-40x fewer
// distance computations, and the build is O(total trigrams) instead of
// O(n log n) distance calls (BK-tree build took ~13s under contention;
// trigram build is ~0.1s). That matters because the index builds lazily
// on the first scan after server start.
//
// SOUNDNESS (what the index guarantees, and what it does not):
//  - A 1-edit corruption (one substitution / insertion / deletion) always
//    shares a padded trigram with its source entry, so it is always found.
//    That is the case the dictionary is designed to fix, and the case the
//    consistency tests pin (1-letter corruptions of every sampled entry).
//  - A corruption of >= 2 confusable substitutions on a short word
//    (<= 4 letters), >= 3 on a 5-6 letter word, or >= 4 on a longer word
//    can share NO trigram with its source entry (every trigram destroyed),
//    so the index can MISS it. That is a deliberate, safe failure: the
//    word is then NOT corrected at all — it goes to human review with the
//    OCR text untouched — instead of being guessed. If 40-60% of a name's
//    letters are misread, a dictionary should not guess; the receptionist
//    reads the card. Pinned by tests/name-dictionary-index.test.ts
//    ("multi-confusable-sub corruption is NOT auto-corrected").
//  - Short words (<= 2 letters) have too few trigrams to filter soundly,
//    so they are answered by a direct scan of the same-length bucket
//    (tiny: only same-length entries can be within radius 0.5).
//  - The length prefilter (|len diff| > radius) is exact: length
//    difference is a lower bound on edit distance, so no true match is
//    ever pruned by it.
//
// All distances are multiples of 0.5; the query returns the same shape
// as a brute-force scan bounded by the same radius (candidates are
// filtered by the exact distance, never by a heuristic score), so the
// caller's best/second selection and ambiguity guard behave identically
// to a full scan on every word the index finds.

export type SubstitutionCost = (a: string, b: string) => number;

/** Levenshtein with a caller-supplied substitution cost; insert/delete cost 1. */
export function levenshteinWeighted(a: string, b: string, substitutionCost: SubstitutionCost): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let cur = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + substitutionCost(a[i - 1], b[j - 1])
      );
    }
    [prev, cur] = [cur, prev];
  }
  return Math.round(prev[n] * 2) / 2;
}

/** Build a substitution-cost function from confusable-letter groups (0.5 inside a group, 1 otherwise). */
export function substitutionCostFromGroups(groups: string[][]): SubstitutionCost {
  return (a: string, b: string): number => {
    if (a === b) return 0;
    for (const group of groups) {
      if (group.includes(a) && group.includes(b)) return 0.5;
    }
    return 1;
  };
}

export interface NameIndexEntry {
  norm: string;
  canonical: string;
}

/** Padded trigrams of a word: '^^' + word + '$$', all 3-char windows. */
function trigrams(word: string): string[] {
  const padded = '^^' + word + '$$';
  const out: string[] = [];
  for (let i = 0; i + 3 <= padded.length; i++) out.push(padded.slice(i, i + 3));
  return out;
}

/**
 * Trigram index over dictionary entries. Query returns every entry the
 * index finds within the radius, with its exact weighted distance — the
 * caller then applies its own best/second selection, so a trigram query
 * is exactly equivalent to a brute-force scan bounded by the same radius
 * on every word the index finds (see the soundness note in the header).
 * Pinned by tests/name-dictionary-index.test.ts (consistency vs brute
 * force over the real dictionary).
 */
export class TrigramIndex {
  private readonly entries: NameIndexEntry[];
  private readonly distance: (a: string, b: string) => number;
  private readonly byTrigram = new Map<string, number[]>();
  private readonly byLength = new Map<number, number[]>();

  constructor(entries: NameIndexEntry[], distance: (a: string, b: string) => number) {
    this.entries = entries;
    this.distance = distance;
    entries.forEach((entry, i) => {
      for (const tri of trigrams(entry.norm)) {
        let list = this.byTrigram.get(tri);
        if (!list) {
          list = [];
          this.byTrigram.set(tri, list);
        }
        list.push(i);
      }
      let lenList = this.byLength.get(entry.norm.length);
      if (!lenList) {
        lenList = [];
        this.byLength.set(entry.norm.length, lenList);
      }
      lenList.push(i);
    });
  }

  /** All entries found with distance(word, entry.norm) <= radius, with their distances. */
  query(word: string, radius: number): Array<{ entry: NameIndexEntry; distance: number }> {
    const out: Array<{ entry: NameIndexEntry; distance: number }> = [];
    if (this.entries.length === 0 || word.length === 0) return out;
    const candidates = new Set<number>();
    if (word.length <= 2) {
      // Too few trigrams to filter soundly — scan the same-length bucket
      // directly. Only same-length entries can be within radius 0.5 of a
      // <= 2-letter word (length difference alone costs >= 1), and the
      // bucket is tiny.
      for (const i of this.byLength.get(word.length) ?? []) candidates.add(i);
    } else {
      for (const tri of trigrams(word)) {
        for (const i of this.byTrigram.get(tri) ?? []) candidates.add(i);
      }
    }
    for (const i of candidates) {
      const entry = this.entries[i];
      // Length difference is a lower bound on edit distance — exact prune.
      if (Math.abs(entry.norm.length - word.length) > radius) continue;
      const d = this.distance(word, entry.norm);
      if (d <= radius) out.push({ entry, distance: d });
    }
    return out;
  }

  size(): number {
    return this.entries.length;
  }
}
