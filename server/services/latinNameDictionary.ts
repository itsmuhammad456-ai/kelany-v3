// Latin-name dictionary correction for the OCR passport name field (Kelany v3).
//
// Passport names are printed in Latin script. The MRZ is the PRIMARY source
// for a passport name (its lines carry check digits) and is NEVER corrected
// here — this module corrects ONLY the VISUAL name (label-parsed "Name:"
// line on the passport page), which the engines misread with the usual
// Latin OCR confusions (I/l, O/Q, U/V). The dictionary
// (server/assets/latin-names.json) is transliteration-aware: it holds the
// common Latin spellings of Arabic names (MOHAMED / MOHAMMED / MUHAMMAD,
// AHMED / AHMAD, ...) plus common international names — NOT generic
// English names, which would never match a passport's Arabic-derived name.
//
// THE SAME STRICT RULE as the Arabic dictionary (nameDictionary.ts):
// correction happens only when the OCR text is close to EXACTLY ONE
// dictionary entry; two near entries (two spellings of the same name at
// equal distance, e.g. a misread equidistant from MOHAMED and MOHAMMED)
// means NO correction — the original text goes back flagged for review.
// A spelling variant that IS in the dictionary is never "corrected" to
// another variant: the printed spelling is the truth. A wrong
// auto-accepted passport name is worse than a flagged field.

import fs from 'node:fs';
import { TrigramIndex, levenshteinWeighted, substitutionCostFromGroups, type NameIndexEntry } from './nameIndex.ts';
import { resolveServerPath } from '../utils/paths.ts';

export interface LatinNameCorrection {
  corrected: string;
  confidence: number;
  distance: number;
}

export interface CorrectedLatinNameField {
  value: string;
  confidence: number;
  source: 'dictionary' | 'ocr';
  needsReview: boolean;
}

export interface LatinDictionaryStats {
  male: number;
  female: number;
  family: number;
  total: number;
}

// ---------------------------------------------------------------------------
// Dictionary loading (lazy, cached; degrades to empty on missing/corrupt file)
// ---------------------------------------------------------------------------

interface RawLatinDictionary {
  male: string[];
  female: string[];
  family: string[];
}

const LATIN_DICTIONARY_PATH = resolveServerPath('assets', 'latin-names.json');

let cachedRaw: RawLatinDictionary | null = null;
let cachedIndex: NameIndexEntry[] | null = null;
let cachedNameIndex: TrigramIndex | null = null;

function loadRawDictionary(): RawLatinDictionary {
  if (cachedRaw) return cachedRaw;
  try {
    const parsed = JSON.parse(fs.readFileSync(LATIN_DICTIONARY_PATH, 'utf8')) as RawLatinDictionary;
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
function dictionaryIndex(): NameIndexEntry[] {
  if (cachedIndex) return cachedIndex;
  const raw = loadRawDictionary();
  const seen = new Set<string>();
  const index: NameIndexEntry[] = [];
  for (const name of [...raw.male, ...raw.female, ...raw.family]) {
    const norm = normalizeLatin(name);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    index.push({ norm, canonical: name.trim().toUpperCase() });
  }
  cachedIndex = index;
  return index;
}

function nameIndex(): TrigramIndex {
  if (!cachedNameIndex) {
    cachedNameIndex = new TrigramIndex(dictionaryIndex(), weightedEditDistanceLatin);
  }
  return cachedNameIndex;
}

export function getLatinDictionaryStats(): LatinDictionaryStats {
  const raw = loadRawDictionary();
  const male = new Set(raw.male).size;
  const female = new Set(raw.female).size;
  const family = new Set(raw.family).size;
  return { male, female, family, total: dictionaryIndex().length };
}

/** The lookup index as entries (exported for tests/diagnostics). */
export function getLatinDictionaryEntries(): NameIndexEntry[] {
  return dictionaryIndex().map((e) => ({ norm: e.norm, canonical: e.canonical }));
}

// ---------------------------------------------------------------------------
// Normalization + weighted edit distance (Latin OCR confusions)
// ---------------------------------------------------------------------------

/**
 * Normalize Latin text for name matching: strip accents (NFKD), uppercase,
 * keep A-Z and spaces only, collapse whitespace. The canonical dictionary
 * spelling (uppercase) is what gets returned — normalization is for
 * matching only.
 */
export function normalizeLatin(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Letter pairs Latin OCR engines routinely confuse (I/l, O/Q, U/V). */
const LATIN_CONFUSION_GROUPS: string[][] = [
  ['I', 'L'],
  ['O', 'Q'],
  ['U', 'V']
];

const LATIN_SUBSTITUTION_COST = substitutionCostFromGroups(LATIN_CONFUSION_GROUPS);

/** Levenshtein with 0.5-cost confusable substitutions; insert/delete cost 1. */
export function weightedEditDistanceLatin(a: string, b: string): number {
  return levenshteinWeighted(a, b, LATIN_SUBSTITUTION_COST);
}

/** Largest weighted distance still correctable for a word of this length. */
function maxCorrectableDistance(wordLength: number): number {
  if (wordLength <= 2) return 0.5; // one dot/shape confusion at most
  if (wordLength <= 4) return 1;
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
// Single-word lookup (strict ambiguity guard — see module header)
// ---------------------------------------------------------------------------

interface LatinWordMatch {
  canonical: string;
  distance: number;
  confidence: number;
}

function matchWord(word: string): LatinWordMatch | null {
  const index = dictionaryIndex();
  if (index.length === 0 || word.length < 2) return null;
  const allowed = maxCorrectableDistance(word.length);
  let best: { norm: string; canonical: string; distance: number } | null = null;
  let secondDistance = Infinity;
  for (const { entry, distance: d } of nameIndex().query(word, allowed)) {
    if (d > allowed) continue;
    if (!best || d < best.distance) {
      if (best) secondDistance = Math.min(secondDistance, best.distance);
      best = { norm: entry.norm, canonical: entry.canonical, distance: d };
    } else if (d < secondDistance) {
      secondDistance = d;
    }
  }
  if (!best) return null;
  // Ambiguity guard: if another DIFFERENT name is (near-)equally close, refuse.
  if (secondDistance - best.distance < 0.5) return null;
  return {
    canonical: best.canonical,
    distance: best.distance,
    confidence: round2(clamp01(1 - best.distance / (word.length + 2)))
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Closest dictionary name for OCR text (one word, or a multi-word full
 * name corrected word by word). Returns null when the text is too far
 * from every dictionary entry or ambiguous between two names — the
 * caller must then send the field to manual review instead of guessing.
 */
export function findClosestLatinName(ocrText: string): LatinNameCorrection | null {
  const normalized = normalizeLatin(ocrText);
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
 * Is this text a plausible Latin-script name? Every word must be an exact
 * dictionary word or within the small correctable distance of exactly one
 * dictionary word; 1–5 words; Latin letters only.
 */
export function isPlausibleLatinName(text: string): boolean {
  if (typeof text !== 'string') return false;
  if (/[0-9٠-٩]/.test(text)) return false;
  const normalized = normalizeLatin(text);
  if (!normalized) return false;
  const words = normalized.split(' ');
  if (words.length < 1 || words.length > 5) return false;
  return words.every((word) => word.length >= 2 && matchWord(word) !== null);
}

/**
 * Correct one OCR Latin name field. Mirrors correctNameField (Arabic):
 * every word exact/near in the dictionary -> corrected canonical value,
 * source 'dictionary'; any word unresolvable, ambiguous, or weakly matched
 * (confidence < 0.8) -> the ORIGINAL OCR text back, source 'ocr',
 * needsReview true. Empty input -> empty value, needsReview true.
 * Note: passport names stay needsReview in the scan path unless the MRZ
 * checks all pass AND the visual text agrees (ocrService.ts) — this
 * function only decides the VALUE, never the trust flag.
 */
export function correctLatinNameField(ocrText: string, ocrConfidence: number): CorrectedLatinNameField {
  const conf = typeof ocrConfidence === 'number' && Number.isFinite(ocrConfidence)
    ? clamp01(ocrConfidence)
    : 0;
  const normalized = normalizeLatin(ocrText ?? '');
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
      return { value: normalized, confidence: conf, source: 'ocr', needsReview: true };
    }
    correctedWords.push(match.canonical);
    if (match.distance > 0) anyCorrection = true;
    minWordConfidence = Math.min(minWordConfidence, match.confidence);
  }
  const exact = !anyCorrection;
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
