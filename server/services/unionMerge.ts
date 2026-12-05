// Union merge (OCR port track, 2026-12-04): V2's union of all tried
// preprocessing variants instead of winner-take-all.
//
// The scan's retry race tries several whole-page variants (first pass,
// raw-resize, minimal, CJK). Winner-take-all keeps ONE variant's text,
// so a field read by a losing variant is lost even when no single
// variant read everything (variant A has the name, variant B has the
// number — neither is a strict superset, so the retry stays with A).
// The union merges the LINES of every tried variant before field
// composition: near-duplicate lines (Levenshtein distance ≤ 1 after
// normalisation) collapse to the copy from the HIGHEST-CONFIDENCE
// variant, and distinct lines all survive, in first-seen document
// order.
//
// Safety rules (a wrong line merged in is worse than a missing one):
// - Fuzzy dedup applies only to lines of length ≥ 4 after
//   normalisation. Shorter lines dedup on exact equality only — a
//   1-char difference in a 2-digit fragment is a different value, not
//   an OCR confusion.
// - A kept line is never edited: the union keeps the winning variant's
//   original line text verbatim (normalisation is for COMPARISON only),
//   so no digit or letter is ever fabricated by the merge.
// - No confidence is invented: the union parse reuses the winner's
//   confidence, and every field it fills is flagged needsReview.
import { normalizeArabicDigits, stripBidiMarks } from './egyptianId.ts';

export interface UnionVariant {
  text: string;
  /** Whole-page confidence of this variant (0–100). */
  confidence: number;
}

export interface UnionMergeResult {
  /** Merged text: one line per surviving line, first-seen order. */
  text: string;
  /** Lines in the union (after dedup). */
  lines: string[];
  /** Lines dropped as near-duplicates of a kept line. */
  droppedDuplicates: number;
  /** Variants that contributed at least one line. */
  variantsUsed: number;
}

/** Comparison form of a line: trimmed, single-spaced, bidi-stripped, digits normalised. */
export function unionNormaliseLine(line: string): string {
  return normalizeArabicDigits(stripBidiMarks(line))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Classic Levenshtein distance (small lines only — inputs are single OCR lines). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Two normalised lines are the same line read twice when they are
 * identical, or — for lines of length ≥ 4 — one edit apart (an OCR
 * confusion such as 0/O, 6/8, or a dropped diacritic).
 */
export function unionLinesDuplicate(aNorm: string, bNorm: string): boolean {
  if (!aNorm || !bNorm) return false;
  if (aNorm === bNorm) return true;
  const longest = Math.max(aNorm.length, bNorm.length);
  if (longest < 4) return false;
  return levenshtein(aNorm, bNorm) <= 1;
}

/**
 * Merge the lines of every tried variant. Each surviving line remembers
 * the confidence of the variant it came from; when a later variant's
 * line duplicates a kept line, the HIGHER-confidence copy wins (the
 * kept line is replaced in place, keeping first-seen order).
 */
export function unionMergeTexts(variants: UnionVariant[]): UnionMergeResult {
  const kept: Array<{ line: string; norm: string; conf: number }> = [];
  let droppedDuplicates = 0;
  const used = new Set<number>();
  variants.forEach((variant, vi) => {
    for (const rawLine of variant.text.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const norm = unionNormaliseLine(line);
      if (!norm) continue;
      let dupIdx = -1;
      for (let k = 0; k < kept.length; k++) {
        if (unionLinesDuplicate(kept[k].norm, norm)) {
          dupIdx = k;
          break;
        }
      }
      if (dupIdx === -1) {
        kept.push({ line, norm, conf: variant.confidence });
        used.add(vi);
      } else {
        droppedDuplicates++;
        if (variant.confidence > kept[dupIdx].conf) {
          kept[dupIdx] = { line, norm, conf: variant.confidence };
          used.add(vi);
        }
      }
    }
  });
  return {
    text: kept.map((k) => k.line).join('\n'),
    lines: kept.map((k) => k.line),
    droppedDuplicates,
    variantsUsed: used.size
  };
}
