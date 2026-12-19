// Egyptian-name dictionary correction for the OCR name field (Kelany v3).
//
// The name on an Egyptian national ID card is the highest-priority OCR field
// (with the 14-digit national number). OCR engines — PaddleOCR (primary for
// names in the old system) and Tesseract (cross-check) — both make the same
// class of near-miss errors on Arabic script: dot confusion (ب/ت/ث/ن/ي),
// shape confusion (س/ش، ص/ض، ج/ح/خ ...) and hamza/alef variants. This module
// corrects ONLY those near misses, using a dictionary of common Egyptian
// given + family names (server/assets/egyptian-names.json — generic public
// names, no real person's data).
//
// STRICT RULE (garbage prevention): a badly garbled string is NEVER "fixed"
// into a different real name. Correction happens only when the closest
// dictionary entry is a small weighted edit distance away AND uniquely
// better than every other entry. Anything else comes back unchanged with
// needsReview: true — a wrong auto-accepted name (e.g. سارة read as سازة
// and accepted) is worse than an empty field waiting for a human.
//
// The module is engine-agnostic: it corrects OCR text from either engine.
// It is intentionally standalone — ocrService.ts is NOT touched; integration
// (dual-engine cross-validation + review modal) is a later track.

import fs from 'node:fs';
import { TrigramIndex, levenshteinWeighted, substitutionCostFromGroups, type NameIndexEntry } from './nameIndex.ts';
import { resolveServerPath } from '../utils/paths.ts';

export interface NameCorrection {
  /** Canonical dictionary spelling (joined for multi-word names). */
  corrected: string;
  /** 0..1 — 1 = exact dictionary match. */
  confidence: number;
  /** Weighted edit distance from the OCR text (0.5 per dot/shape confusion). */
  distance: number;
}

export interface CorrectedNameField {
  value: string;
  confidence: number;
  source: 'dictionary' | 'ocr';
  needsReview: boolean;
}

export interface DictionaryStats {
  male: number;
  female: number;
  family: number;
  total: number;
}

// ---------------------------------------------------------------------------
// Dictionary loading (lazy, cached; degrades to empty on missing/corrupt file)
// ---------------------------------------------------------------------------

interface RawDictionary {
  male: string[];
  female: string[];
  family: string[];
}

const DICTIONARY_PATH = resolveServerPath('assets', 'egyptian-names.json');

let cachedRaw: RawDictionary | null = null;
let cachedIndex: Array<{ norm: string; canonical: string }> | null = null;

function loadRawDictionary(): RawDictionary {
  if (cachedRaw) return cachedRaw;
  try {
    const parsed = JSON.parse(fs.readFileSync(DICTIONARY_PATH, 'utf8')) as RawDictionary;
    cachedRaw = {
      male: Array.isArray(parsed.male) ? parsed.male : [],
      female: Array.isArray(parsed.female) ? parsed.female : [],
      family: Array.isArray(parsed.family) ? parsed.family : []
    };
  } catch {
    cachedRaw = { male: [], female: [], family: [] };
  }
  return cachedRaw;
}

/** Normalized lookup index, deduplicated by normalized form (first spelling wins). */
function dictionaryIndex(): Array<{ norm: string; canonical: string }> {
  if (cachedIndex) return cachedIndex;
  const raw = loadRawDictionary();
  const seen = new Set<string>();
  const index: Array<{ norm: string; canonical: string }> = [];
  for (const name of [...raw.male, ...raw.female, ...raw.family]) {
    const norm = normalizeName(name);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    index.push({ norm, canonical: name.trim() });
  }
  cachedIndex = index;
  return index;
}

export function getDictionaryStats(): DictionaryStats {
  const raw = loadRawDictionary();
  const male = new Set(raw.male).size;
  const female = new Set(raw.female).size;
  const family = new Set(raw.family).size;
  return { male, female, family, total: dictionaryIndex().length };
}

/** The lookup index as entries (exported for tests/diagnostics). */
export function getDictionaryEntries(): NameIndexEntry[] {
  return dictionaryIndex().map((e) => ({ norm: e.norm, canonical: e.canonical }));
}

// ---------------------------------------------------------------------------
// Trigram index (name-dictionary expansion 2026-12-05): the dictionary
// grew from ~600 to tens of thousands of entries, and the old linear
// scan in matchWord cost O(N) weighted edit distances per word. The
// trigram index (nameIndex.ts) returns the entries within the radius
// that share a trigram with the query — the caller's best/second
// selection below is unchanged, so results are identical to the
// brute-force scan on every word the index finds (1-edit corruptions
// always found; a multi-confusable-sub corruption of a short word is
// not corrected at all and goes to human review — see nameIndex.ts).
// A BK-tree was tried first and measured: at 19k entries it visited
// 20-50% of the dictionary per query (radius 1.5-2 is large vs how
// dense Egyptian names are), so it was replaced by the trigram index.
// ---------------------------------------------------------------------------

let cachedNameIndex: TrigramIndex | null = null;

function nameIndex(): TrigramIndex {
  if (!cachedNameIndex) {
    cachedNameIndex = new TrigramIndex(dictionaryIndex(), weightedEditDistance);
  }
  return cachedNameIndex;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

const DIACRITICS = /[\u064B-\u0652\u0670\u0640]/g;

/**
 * Normalize Arabic text for name matching:
 * strip diacritics + tatweel, unify alef forms (أإآٱ -> ا), teh marbuta
 * (ة -> ه), alef maksura (ى -> ي), waw/hamza (ؤ -> و) and yeh/hamza (ئ -> ي),
 * drop anything that is not an Arabic letter or space, collapse whitespace.
 * The canonical dictionary spelling (with أ/ة/ى) is what gets returned —
 * normalization is for matching only.
 */
export function normalizeName(text: string): string {
  return text
    .replace(DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[^\u0621-\u064A\u066E\u066F\u0671-\u06D3 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Weighted edit distance — confusable-letter substitutions cost half
// ---------------------------------------------------------------------------

/** Letter groups OCR engines (Paddle + Tesseract) routinely confuse. */
const CONFUSION_GROUPS: string[][] = [
  ['ب', 'ت', 'ث', 'ن', 'ي'],
  ['ج', 'ح', 'خ'],
  ['د', 'ذ'],
  ['ر', 'ز'],
  ['س', 'ش'],
  ['ص', 'ض'],
  ['ط', 'ظ'],
  ['ع', 'غ'],
  ['ف', 'ق'],
  ['ك', 'ک'],
  ['ه', 'ة']
];

const ARABIC_SUBSTITUTION_COST = substitutionCostFromGroups(CONFUSION_GROUPS);

/** Levenshtein with 0.5-cost confusable substitutions; insert/delete cost 1. */
export function weightedEditDistance(a: string, b: string): number {
  return levenshteinWeighted(a, b, ARABIC_SUBSTITUTION_COST);
}

/** Largest weighted distance still correctable for a word of this length. */
function maxCorrectableDistance(wordLength: number): number {
  if (wordLength <= 2) return 0.5; // one dot confusion at most
  if (wordLength <= 4) return 1; // e.g. سازة -> سارة (1 substitution)
  if (wordLength <= 6) return 1.5;
  return 2;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

// ---------------------------------------------------------------------------
// Single-word lookup
// ---------------------------------------------------------------------------

interface WordMatch {
  canonical: string;
  distance: number;
  /** 1 = exact dictionary match. */
  confidence: number;
}

/**
 * Best dictionary match for ONE normalized word, or null when there is none
 * close enough or when two different names tie (ambiguous — never guess).
 * Tries the word as-is and with a leading "ال" stripped (cards write both
 * حسن and الحسن); the better of the two wins.
 */
/** Two spellings of the same name modulo a leading "ال" (سيد/السيد، عزيز/العزيز). */
function sameNameModuloAl(a: string, b: string): boolean {
  const strip = (s: string) => (s.startsWith('ال') ? s.slice(2) : s);
  return strip(a) === strip(b);
}

function matchWord(word: string): WordMatch | null {
  const index = dictionaryIndex();
  if (index.length === 0 || word.length < 2) return null;
  const variants = [word];
  if (word.startsWith('ال') && word.length > 4) variants.push(word.slice(2));

  let best: { norm: string; canonical: string; distance: number } | null = null;
  let secondDistance = Infinity;
  for (const variant of variants) {
    const allowed = maxCorrectableDistance(variant.length);
    // Trigram-index candidates: the entries within the radius that
    // share a trigram with the query (with their exact distances — no
    // recomputation). The old linear scan's length pre-filter is
    // implied by the distance itself (distance >= length difference),
    // and the best/second selection below is unchanged — results are
    // identical to the brute-force scan on every word the index finds
    // (pinned by the consistency test).
    for (const { entry, distance: d } of nameIndex().query(variant, allowed)) {
      if (d > allowed) continue;
      if (!best || d < best.distance) {
        // Demote the old best to second place — unless it is the same name
        // modulo "ال" (e.g. عزيز vs العزيز both matching at distance 0).
        if (best && !sameNameModuloAl(best.norm, entry.norm)) {
          secondDistance = Math.min(secondDistance, best.distance);
        }
        best = { norm: entry.norm, canonical: entry.canonical, distance: d };
      } else if (d < secondDistance && !sameNameModuloAl(entry.norm, best.norm)) {
        secondDistance = d;
      }
    }
  }
  if (!best) return null;
  // Ambiguity guard: if another DIFFERENT name is (near-)equally close, refuse.
  if (secondDistance - best.distance < 0.5) return null;
  // Nisba / terminal-letter guard (2026-12-05): a real derived form must
  // never be "corrected" to its base. حسني is a different name from حسن,
  // عبده from عبد, بدري from بدر — the printed form is the truth, and
  // distance 1 (a single trailing ي/ه) is exactly how a derived form
  // differs from its base (a dictionary correction to the base made even
  // a correct engine reading wrong). When the word is the canonical + a
  // terminal ي/ه (with or without a leading ال), keep the word as-is
  // (exact, distance 0).
  // Theoretical counter-risk (an engine ADDING a terminal ي to a base
  // name) is not observed in the measured errors — deletion/garbling is
  // the dominant mode — and the value still passes the engine-agreement
  // merge before it can be auto-confirmed.
  const derivedForms = [word, word.startsWith('ال') ? word.slice(2) : ''];
  if (derivedForms.some((v) => v && (v === best.norm + 'ي' || v === best.norm + 'ه'))) {
    return { canonical: word, distance: 0, confidence: 1 };
  }
  return {
    canonical: best.canonical,
    distance: best.distance,
    confidence: round2(clamp01(1 - best.distance / (word.length + 2)))
  };
}

// ---------------------------------------------------------------------------
// Compound given names (joined form) — e.g. نورالدين، شمسالدين، عبدالله.
// ---------------------------------------------------------------------------
// Egyptian compound names are printed on the card either joined or split
// (نورالدين vs نور الدين); the two engines disagree on the split, and
// neither form is wrong. This map lists the standard closed family of
// عبد- / الدين- compounds (the عبد- family was already stored joined in
// the dictionary; the الدين- family was added alongside it — a principled
// dictionary completion, not a card-specific entry), keyed by the
// NORMALISED joined form, with the canonical joined spelling and the
// split parts. Used by:
//  - the merge's compound-join step (join a split pair only when a raw
//    engine text contains the joined token, allowing a correctable
//    misread — so a split reading never silently becomes a joined one),
//  - the zone-replacement guard's token comparison (a joined token counts
//    as its parts, so a joined zone name is not rejected against a split
//    whole-page name).
// ---------------------------------------------------------------------------

const COMPOUND_NAME_PARTS_RAW: Record<string, string[]> = {
  // الدين family
  نورالدين: ['نور', 'الدين'],
  شمسالدين: ['شمس', 'الدين'],
  عزالدين: ['عز', 'الدين'],
  جمالالدين: ['جمال', 'الدين'],
  صلاحالدين: ['صلاح', 'الدين'],
  فخرالدين: ['فخر', 'الدين'],
  بدرالدين: ['بدر', 'الدين'],
  نجمالدين: ['نجم', 'الدين'],
  سيفالدين: ['سيف', 'الدين'],
  تاجالدين: ['تاج', 'الدين'],
  علاءالدين: ['علاء', 'الدين'],
  كمالالدين: ['كمال', 'الدين'],
  جلالالدين: ['جلال', 'الدين'],
  بهاءالدين: ['بهاء', 'الدين'],
  ضياءالدين: ['ضياء', 'الدين'],
  حسامالدين: ['حسام', 'الدين'],
  عمادالدين: ['عماد', 'الدين'],
  زينالدين: ['زين', 'الدين'],
  شرفالدين: ['شرف', 'الدين'],
  // عبد family (already stored joined in the dictionary)
  عبدالله: ['عبد', 'الله'],
  عبدالرحمن: ['عبد', 'الرحمن'],
  عبدالعزيز: ['عبد', 'العزيز'],
  عبدالقادر: ['عبد', 'القادر']
};

/** Normalised joined form -> { canonical joined spelling, split parts }. */
const COMPOUND_NAME_PARTS = new Map<string, { canonical: string; parts: string[] }>();
for (const [joined, parts] of Object.entries(COMPOUND_NAME_PARTS_RAW)) {
  COMPOUND_NAME_PARTS.set(normalizeName(joined), { canonical: joined, parts });
}

/** The split parts of a joined compound name token, or null when the token is not a known compound. */
export function compoundPartsOf(token: string): string[] | null {
  const entry = COMPOUND_NAME_PARTS.get(normalizeName(token));
  return entry ? entry.parts : null;
}

/** True when the token is a known joined compound name (نورالدين، عبدالله …). */
export function isCompoundJoinedName(token: string): boolean {
  return COMPOUND_NAME_PARTS.has(normalizeName(token));
}

/** Canonical joined spelling of a compound (normalised joined form -> canonical), or null. */
export function compoundCanonicalOf(normalizedJoined: string): string | null {
  return COMPOUND_NAME_PARTS.get(normalizedJoined)?.canonical ?? null;
}

/**
 * True when the word matches a dictionary entry exactly (distance 0 after
 * normalisation). Used by the cross-engine composition rule: both candidate
 * first tokens must be REAL names, so a letter-drop that happens to form
 * another real name is distinguished from garbage. The dictionary index is
 * deduplicated by normalised form, so an exact match is never ambiguous.
 */
export function isExactDictionaryWord(word: string): boolean {
  const norm = normalizeName(word);
  if (!norm) return false;
  return matchWord(norm)?.distance === 0;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Closest dictionary name for OCR text (one word, or a multi-word full name
 * corrected word by word). Returns null when the text is too far from every
 * dictionary entry or ambiguous between two names — the caller must then
 * send the field to manual review instead of guessing.
 */
export function findClosestDictionaryName(ocrText: string): NameCorrection | null {
  const normalized = normalizeName(ocrText);
  if (!normalized) return null;
  const words = normalized.split(' ');
  const correctedWords: string[] = [];
  let totalDistance = 0;
  let minConfidence = 1;
  for (const word of words) {
    const match = matchWord(word);
    if (!match) return null;
    correctedWords.push(match.canonical);
    totalDistance += match.distance;
    minConfidence = Math.min(minConfidence, match.confidence);
  }
  const totalLength = words.reduce((sum, w) => sum + w.length, 0);
  return {
    corrected: correctedWords.join(' '),
    confidence:
      totalDistance === 0 ? 1 : round2(clamp01(Math.min(minConfidence, 1 - totalDistance / (totalLength + 2)))),
    distance: Math.round(totalDistance * 2) / 2
  };
}

/**
 * Is this text a plausible Egyptian name? Every word must be an exact
 * dictionary word or within the small correctable distance of exactly one
 * dictionary word; 1–5 words; no digits or Latin letters mixed in.
 */
export function isPlausibleName(text: string): boolean {
  if (typeof text !== 'string') return false;
  if (/[0-9٠-٩A-Za-z]/.test(text)) return false;
  const normalized = normalizeName(text);
  if (!normalized) return false;
  const words = normalized.split(' ');
  if (words.length < 1 || words.length > 5) return false;
  return words.every((word) => word.length >= 2 && matchWord(word) !== null);
}

/**
 * Greedy multi-way split of a glued name token using the dictionary.
 *
 * OCR engines (Paddle especially) sometimes return a whole name with
 * the spaces dropped ("احمدمحمدعلياختبار"). The front parser's
 * repairArabicName only splits a TWO-way glue; this peels off the
 * LONGEST dictionary word that is a prefix, repeatedly, until nothing
 * peels. Guards, all deliberate:
 * - a token that IS a dictionary word is never split (عبدالله،
 *   ابراهيم، علياء stay whole);
 * - a peel is allowed only when the remainder is empty or >= 3
 *   letters, so a real name is never stranded as a 1-2 letter tail
 *   (حسني is not split into حسن + ي, علياء is not split into علي + اء);
 * - the final remainder is kept as-is (it may be a real word the
 *   dictionary does not contain, e.g. اختبار).
 *
 * Segmentation is BACKTRACKING, not greedy longest-prefix. The greedy
 * version broke when the dictionary grew: 'عليا' (a real female name)
 * is a longer prefix of 'علياختبار' than 'علي', so greedy peeled
 * 'عليا' and left the garbage 'ختبار' instead of 'علي' + 'اختبار'
 * — and 'اميراحمد' split as 'أميرا' + 'حمد' instead of 'أمير' +
 * 'أحمد' (a real production case: علي أحمد / أمير أحمد glued by
 * Paddle). The backtracker tries every dictionary-word prefix
 * (shortest first) and scores a segmentation by (dictionary words
 * DESC, leftover length DESC), keeping the best and replacing it
 * only on a STRICT improvement — so on ties the SHORTEST prefix
 * wins, which is the conservative peel: it does not steal a letter
 * from the next word. 'علياءحسن' still segments as ['علياء','حسن']
 * (2 words beats 1), and 'علياحمد' as ['علي','أحمد'] (tie at 2
 * words, shortest first word wins). A genuine tie between two
 * fully-segmented readings (e.g. 'أميرا حسن' vs 'أمير أحسن') is
 * resolved toward the shorter first word; the merge's cross-engine
 * comparison and the review flag are the backstop.
 * Returns [token] unchanged when nothing splits.
 */
export function splitGluedNameWords(token: string): string[] {
  const normalized = normalizeName(token);
  if (!normalized || normalized.includes(' ')) return [token];
  const index = dictionaryIndex();
  // norm -> canonical (first spelling wins, same dedup as the index).
  const byNorm = new Map<string, string>();
  for (const e of index) if (!byNorm.has(e.norm)) byNorm.set(e.norm, e.canonical);
  if (byNorm.has(normalized)) return [token];
  interface Seg {
    pieces: string[];
    rest: string;
  }
  const memo = new Map<string, Seg>();
  const segment = (rest: string): Seg => {
    const hit = memo.get(rest);
    if (hit) return hit;
    // A rest that IS a dictionary word is one piece, never split.
    // It counts as a piece for scoring (so a full segmentation into
    // real names beats a partial one), but it is kept in its RAW
    // normalised form, not the canonical spelling — matching the old
    // greedy peel, which pushed the final remainder raw (the tests
    // pin 'الاحمر', not 'الأحمر', as the last piece). The merge
    // compares names after normalisation, so the hamza form here
    // does not affect matching.
    if (byNorm.has(rest)) {
      const seg: Seg = { pieces: [rest], rest: '' };
      memo.set(rest, seg);
      return seg;
    }
    // Single-name guard: a LONG dictionary word that is a prefix of
    // the rest but leaves only a 1-2 letter tail means the rest is a
    // single (unlisted) name that starts with a known name — e.g.
    // 'مهرانيل' starts with 'مهران' but is one name, not 'مهر' +
    // 'انيل'. Splitting it at a shorter boundary would be a false
    // split. Keep it whole (as leftover, unscored as a dictionary
    // word, so a genuine glued token still wins when it segments
    // cleanly). Only the top-level token reaches here with a real
    // name; a remainder inside a genuine glue is handled by the
    // same rule recursively.
    for (let k = rest.length - 2; k <= rest.length - 1; k++) {
      if (k < 4) continue;
      if (byNorm.has(rest.slice(0, k))) {
        const seg: Seg = { pieces: [], rest };
        memo.set(rest, seg);
        return seg;
      }
    }
    // Best segmentation: most dictionary words, then longest leftover
    // (conservative peel). Start with "no peel" (whole rest as leftover).
    let best: Seg = { pieces: [], rest };
    // Try every dictionary-word prefix, SHORTEST first; replace best
    // only on a strict improvement, so ties keep the shortest prefix.
    for (let k = 3; k < rest.length; k++) {
      const prefix = rest.slice(0, k);
      const canonical = byNorm.get(prefix);
      if (canonical === undefined) continue;
      const rem = rest.slice(k);
      if (rem.length !== 0 && rem.length < 3) continue;
      const sub = segment(rem);
      const candidate: Seg = { pieces: [canonical, ...sub.pieces], rest: sub.rest };
      const better =
        candidate.pieces.length > best.pieces.length ||
        (candidate.pieces.length === best.pieces.length && candidate.rest.length > best.rest.length);
      if (better) best = candidate;
    }
    memo.set(rest, best);
    return best;
  };
  const seg = segment(normalized);
  if (seg.pieces.length === 0) return [token];
  const out = [...seg.pieces];
  if (seg.rest) out.push(seg.rest);
  return out.length > 1 ? out : [token];
}

/**
 * Correct one OCR name field.
 *
 * - Every word exact/near in the dictionary -> corrected canonical value,
 *   source 'dictionary', needsReview false unless confidence < 0.8 or the
 *   OCR engine itself was unsure (< 0.5).
 * - Any word unresolvable, ambiguous, or only weakly matched
 *   (correction confidence < 0.8) -> the ORIGINAL OCR text back,
 *   source 'ocr', needsReview true. The value is never replaced by a
 *   different real name on a weak match.
 * - Empty input -> empty value, needsReview true.
 */
export function correctNameField(ocrText: string, ocrConfidence: number): CorrectedNameField {
  const conf = typeof ocrConfidence === 'number' && Number.isFinite(ocrConfidence)
    ? clamp01(ocrConfidence)
    : 0;
  const normalized = normalizeName(ocrText ?? '');
  if (!normalized) {
    return { value: '', confidence: 0, source: 'ocr', needsReview: true };
  }
  const words = normalized.split(' ');
  const correctedWords: string[] = [];
  let minWordConfidence = 1;
  let anyCorrection = false;
  for (const word of words) {
    const match = matchWord(word);
    if (!match) {
      // Strict rule: do not guess — return the original text for review.
      return { value: normalized, confidence: conf, source: 'ocr', needsReview: true };
    }
    correctedWords.push(match.canonical);
    if (match.distance > 0) anyCorrection = true;
    minWordConfidence = Math.min(minWordConfidence, match.confidence);
  }
  const exact = !anyCorrection;
  // Distance-based trust (how close the text is to a real name) and OCR
  // confidence are separate gates. A WEAK distance match is never presented
  // as a correction — original text back for review (e.g. هبهبه is 1.5 edits
  // from بهية, but that guess must never reach the record). A STRONG
  // distance match with a unsure engine is still shown corrected, but
  // flagged for review so a human confirms it.
  if (minWordConfidence < 0.8) {
    return { value: normalized, confidence: conf, source: 'ocr', needsReview: true };
  }
  const confidence = exact
    ? round2(Math.max(conf, 0.95))
    : round2(clamp01(Math.min(conf, minWordConfidence)));
  return {
    value: correctedWords.join(' '),
    confidence,
    source: 'dictionary',
    needsReview: confidence < 0.8 || conf < 0.5
  };
}
