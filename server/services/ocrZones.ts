// Zone-directed OCR for the Egyptian national ID (Kelany v3, OCR focus track).
//
// The whole-page pass reads the card as one block; on real (old, worn,
// photographed) cards that loses the two priority fields — the NAME
// (split across TWO printed lines: first name + rest of name) and the
// 14-digit NUMBER (a thin digit strip the engines only fragment).
// This module crops the measured zones, runs BOTH engines on each zone,
// and merges the readings under a strict contract:
//
// - NAME: Paddle primary (the user's old system used both engines and
//   Paddle was best on name+card), dictionary correction, Tesseract
//   cross-check. Agreement -> high confidence; DISAGREEMENT -> the
//   Paddle value kept at half confidence with needsReview, NEVER
//   auto-accepted. A disagreement between two plausible real names
//   (e.g. حسن vs حسين) can never be resolved by the dictionary — only
//   the cross-check catches it, so it always routes to review.
// - NUMBER: the template digit reader (v9, gate DIGIT_GATE_MSE = 0.10)
//   is primary; Paddle's strip reading is the only engine cross-check.
//   TESSERACT NEVER VOTES ON THE NUMBER — the user's own evidence
//   (2026-12-04): on the weak reception device Tesseract sometimes
//   read the NAME but NEVER the national number, so a Tesseract
//   strip reading is not evidence for or against a number and must
//   not count as a 'disagreement' against the reader/Paddle. Reader
//   abstains + Paddle reads a valid 14-digit number -> a candidate
//   WITH needsReview (never auto-accepted). Engines disagree ->
//   no value is taken from them (the main-pass value stands,
//   flagged). The 'digit-reader' (both engines) and 'paddle' /
//   'tesseract' / 'agree-only' primaries exist only for MEASUREMENT.
// - BACK: the marital-status + husband-name zones feed
//   extractIdBackMaritalFields (Paddle primary, Tesseract cross-check).
//
// No false accepts by design: every merge path that is unsure returns
// an empty value or needsReview=true. Confidence is evidence-based
// (engine agreement, dictionary distance, digit-reader gates) — never
// a fixed high number.
//
// The `primary` option exists for MEASUREMENT (per-combination accuracy
// on the specimen set: paddle-primary / tesseract-primary /
// agree-only). Production always uses the defaults (Paddle primary for
// the name, digit-reader + Paddle cross-check for the number).
import sharp from 'sharp';
import { correctNameField, normalizeName, splitGluedNameWords } from './nameDictionary.ts';
import {
  extractIdBackMaritalFields,
  EGY_ID_BACK_ZONES,
  type MaritalStatusValue
} from './egyptianIdBack.ts';
import {
  parseEgyptianNationalId,
  stripBidiMarks,
  normalizeArabicDigits,
  repairArabicName,
  alefTolerantLabel,
  isAddressLine,
  stripNameLabel,
  dropLeadingDuplicateToken
} from './egyptianId.ts';
import { dobPrefixMatches } from './digitReader.ts';

export type ZoneFieldSource =
  | 'tesseract'
  | 'paddle'
  | 'dual-agree'
  | 'digit-reader'
  | 'digit-ladder'
  | 'dictionary'
  | 'manual';

/** One merged field under the dual-engine contract. Confidence is 0..100. */
export interface MergedField {
  value: string;
  confidence: number;
  source: ZoneFieldSource;
  needsReview: boolean;
  engineAgreement: 'agree' | 'disagree' | 'single';
}

/** Which engine's reading wins a disagreement (measurement variants). */
export type ZonePrimary = 'paddle' | 'tesseract' | 'agree-only';

/** One OCR engine's reading of one zone crop (confidence 0..100). */
export interface ZoneEngineText {
  text: string;
  confidence: number;
}

/** A crop zone on the RECTIFIED card, relative coordinates 0..1. */
export interface CardZone {
  x: number;
  y: number;
  width: number;
  height: number;
  /** What the zone covers and how it was determined. */
  notes: string;
}

/**
 * Front-of-card zones, measured 2026-12-04 from the Wikimedia blank
 * template "Egyptian National Id Card.png" (2792x3264, front over
 * back — front = top half) and cross-checked against the synthetic
 * fixture layout (generate-fixtures.py) and the two real-card modal
 * screenshots:
 *
 * - NAME: on the real old card the name prints as TWO lines on the
 *   right side — الاسم الاول (first name, 1 word) above باقي الاسم
 *   (rest of name, 3-5 words) — at y ~0.30-0.45, x ~0.45-0.98. On the
 *   synthetic fixtures the name is one right-aligned line at
 *   y 0.26-0.31. The zone (y 0.20-0.50, x 0.35-0.99) covers both
 *   layouts; the photo box (x < 0.33) is excluded, and the address /
 *   DOB lines that fall inside the zone are filtered out by the
 *   extractor (label lines, digit lines, address keywords).
 * - NUMBER strip: NOT cropped here — the digit reader is tuned to
 *   cropIdStripBand (bottom 45%, y 0.55-1.00) in ocrPreprocess.ts,
 *   which also holds the DOB box for the cross-check. Re-cropping it
 *   with different bounds would invalidate the reader's tuning, so
 *   the strip engines run on that exact crop.
 */
export const EGY_ID_FRONT_ZONES: Record<'name', CardZone> = {
  name: {
    x: 0.35,
    y: 0.2,
    width: 0.64,
    // Height was 0.30 (y 0.20-0.50) and the rest line was cut mid-glyph at
    // the bottom on a real card (2026-12-05): the zone read the rest line
    // as separate fragments and dropped a word entirely.
    // 0.35 (y 0.20-0.55) covers the rest line. The extra strip can pull
    // an address line in — the strengthened address filter (isAddressLine,
    // shared with the whole-page parser) must catch those, and the append
    // rule only fires on a short best line.
    height: 0.35,
    notes:
      'First-name + rest-of-name lines on the right side of the front card ' +
      '(real old card: two lines at y ~0.30-0.55; fixtures: one line at y 0.26-0.31). ' +
      'Photo box (x < 0.33) excluded; DOB/address lines inside the zone are filtered by the extractor.'
  }
};

/**
 * Top-card name band (name track, 2026-12-05): on a MULTI-CARD photo the
 * union quad stacks the cards vertically, so the standard name zone
 * (y 0.20-0.55 of the union image) lands on the top card's ADDRESS and
 * the bottom card's HEADER — it can never read a name. The top card's
 * own name lines sit at y ~0.05-0.30 of the union image (same x as the
 * name zone). This band is read ONLY when more than one document quad
 * was detected (multiCard), and its merged name is preferred only when
 * the standard zone name is empty or disputed (see mergeFrontZones).
 * Measured on a real two-card photo: Paddle reads card 1's full name
 * here while the standard zone reads the rest only. On a single card
 * the band is the header area and reads empty.
 */
export const EGY_ID_FRONT_TOP_NAME_ZONE: CardZone = {
  x: 0.35,
  y: 0.05,
  width: 0.64,
  height: 0.25,
  notes: 'Top card name band on a multi-card union image (y 0.05-0.30).'
};

/** The number-strip zone, for documentation: implemented by cropIdStripBand, not cropZone. */
export const EGY_ID_FRONT_STRIP_ZONE: CardZone = {
  x: 0,
  y: 0.55,
  width: 1,
  height: 0.45,
  notes:
    'Bottom 45% of the card (ID strip + DOB box). Implemented by cropIdStripBand in ocrPreprocess.ts — ' +
    'the v9 digit reader is tuned to that exact crop, so zone code must use it, never re-crop.'
};

/** Back zones live in egyptianIdBack.ts (measured from the same template); re-exported here for zone callers. */
export const EGY_ID_BACK_ZONE_MAP = EGY_ID_BACK_ZONES;

/**
 * Crop one zone from the original image (EXIF auto-orient, greyscale,
 * resized to width 1600 like the other OCR crops). Same sharp pattern
 * as cropMrzBand / cropIdStripBand.
 */
export async function cropZone(input: Buffer, zone: CardZone): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new Error('Could not read image dimensions');
  const left = Math.max(0, Math.floor(w * zone.x));
  const top = Math.max(0, Math.floor(h * zone.y));
  const width = Math.min(w - left, Math.max(1, Math.floor(w * zone.width)));
  const height = Math.min(h - top, Math.max(1, Math.floor(h * zone.height)));
  return sharp(input)
    .rotate()
    .extract({ left, top, width, height })
    .resize({ width: 1600, withoutEnlargement: true, kernel: 'lanczos3' })
    .greyscale()
    .png()
    .toBuffer();
}

// ---------------------------------------------------------------------------
// Name extraction from a zone text
// ---------------------------------------------------------------------------

/**
 * Printed labels that may appear inside the name zone (never a name).
 * Built with alefTolerantLabel (a plain alef may be read as any alef
 * form); multi-word labels come first so "الاسم الاول" is consumed
 * whole instead of matching "الاسم" and leaving "الاول" as a fake
 * name line. The lookahead (end / space / separator) replaces \b,
 * which never matches after Arabic letters in JS regexes.
 *
 * Two groups: NAME labels (الاسم / الاسم الاول / باقي الاسم) whose
 * REMAINDER is a name value ("الاسم: محمد" -> "محمد"), and OTHER labels
 * (header + field labels) whose whole line is dropped — stripping only
 * the label left "تحقيق الشخصية" (from "بطاقة تحقيق الشخصية") as a fake
 * 2-word name candidate on real-20 WA0002 (2026-12-05), and a field
 * value like "المهنة: مهندس" is not a name either.
 */
const NAME_ZONE_NAME_LABELS = ['الاسم الاول', 'باقي الاسم', 'الاسم', 'full name', 'name'];
const NAME_ZONE_OTHER_LABELS = [
  'محل الاقامة',
  'محل الإقامة',
  'تاريخ الميلاد',
  'الحالة الاجتماعية',
  'تاريخ الإصدار',
  'تاريخ الاصدار',
  'تاريخ الانتهاء',
  'رقم المصنع',
  'الصورة الشخصية',
  'العنوان',
  'المهنة',
  'النوع',
  'الديانة',
  'جمهورية',
  'بطاقة',
  'وزارة',
  'الداخلية'
];
const NAME_ZONE_NAME_LABEL_RE = new RegExp(
  `^(?:${NAME_ZONE_NAME_LABELS.map((l) => alefTolerantLabel(l)).join('|')})(?=$|[\\s:：\\-ـ])`,
  'i'
);
const NAME_ZONE_OTHER_LABEL_RE = new RegExp(
  `^(?:${NAME_ZONE_OTHER_LABELS.map((l) => alefTolerantLabel(l)).join('|')})(?=$|[\\s:：\\-ـ])`,
  'i'
);

function arabicWordCount(s: string): number {
  return s.split(/\s+/).filter((w) => /[\u0600-\u06FF]/.test(w)).length;
}

/**
 * Extract the printed name from one engine's name-zone text.
 *
 * - Label lines (bare, or `label: value` with the label stripped),
 *   digit lines and address lines are dropped; what is left are
 *   candidate name lines, in top-to-bottom order.
 * - The name is the highest-scoring candidate (words*10 + length).
 * - Real old cards print the name as TWO lines (first name above
 *   rest of name): the short line immediately BEFORE the best line
 *   (<=2 words) is prepended, and a following candidate line is
 *   appended when the best line is short (<4 words) — the address /
 *   label filters keep address lines out of both joins. On a
 *   fixture-style single-line name there is nothing to join.
 * - Returns '' when no candidate line survives.
 */
export function extractNameFromZoneText(rawText: string): string {
  const lines = stripBidiMarks(rawText.replace(/\r/g, '\n'))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const candidates: string[] = [];
  for (const line of lines) {
    // Header / field labels (بطاقة، جمهورية، المهنة، العنوان، ...) are
    // never name lines: the whole line is dropped, remainder included.
    if (NAME_ZONE_OTHER_LABEL_RE.test(line)) continue;
    // A name-label prefix on the same line ('الاسم: ...') is not part of
    // the name — only the remainder is a candidate.
    const unlabelled = line.replace(NAME_ZONE_NAME_LABEL_RE, '').replace(/^[:：\-ـ\s]+/, '').trim();
    const text = unlabelled || line;
    if (NAME_ZONE_NAME_LABEL_RE.test(text) && !unlabelled) continue;
    if (/\d/.test(text)) continue;
    // Garbage guard: a name line is printed Arabic text only. A line
    // containing ASCII symbols / Latin / quotes (| " « + ...) is a
    // misread watermark or address fragment, never a name — the taller
    // zone (y 0.20-0.55) pulls such lines in (Tesseract reads the
    // synthetic fixture's "TEST -- SYNTHETIC DOCUMENT --" watermark as
    // Arabic-looking glyphs), and the largest-block scoring would pick
    // the garbage line over the real name (fixture 01, 2026-12-05).
    // Arabic punctuation (، ؛ ؟ .) is allowed; anything outside the
    // Arabic block is not.
    if (/[^\u0600-\u06FF\s،؛؟.ـ]/.test(text)) continue;
    // Shared with the whole-page parser (egyptianId.ts): bare governorate
    // names and district markers ("أول قنا -قنا", "مركز نجع حمادي -قنا")
    // are address lines, not names.
    if (isAddressLine(text)) continue;
    if (arabicWordCount(text) < 1) continue;
    // A bare name label that survived the prefix strip (e.g. 'الاسم الاول'
    // alone on its line) is still a label, not a name.
    if (NAME_ZONE_NAME_LABEL_RE.test(text)) continue;
    // Paddle drops the spaces of a whole name line ("احمدمحمدعلياختبار"):
    // split long glued tokens greedily on dictionary words (a token
    // that IS a dictionary word is never split).
    const deglued = repairArabicName(text)
      .split(/\s+/)
      .flatMap((tok) => (tok.length >= 6 ? splitGluedNameWords(tok) : [tok]))
      .join(' ');
    candidates.push(deglued);
  }
  if (candidates.length === 0) return '';
  let bestIdx = 0;
  let bestScore = -1;
  candidates.forEach((c, i) => {
    const score = arabicWordCount(c) * 10 + c.length;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  });
  const parts: string[] = [];
  // Prepend: the short first-name line above the rest-of-name line.
  // Guarded: every word must be >= 3 Arabic letters — a one-letter
  // OCR fragment (Paddle reads a stray 'ع' in the zone) is never a
  // first name and must not be prepended.
  const prev = bestIdx > 0 ? candidates[bestIdx - 1] : null;
  let best = candidates[bestIdx];
  if (prev) {
    const prevWords = prev.split(/\s+/);
    if (
      prevWords.length <= 2 &&
      prevWords.every((w) => w.replace(/[^\u0600-\u06FF]/g, '').length >= 3)
    ) {
      parts.push(prev);
      const prevToks = prev.split(/\s+/).filter(Boolean);
      const edgeTok = prevToks[prevToks.length - 1];
      if (edgeTok) best = dropLeadingDuplicateToken(best, edgeTok);
    }
  }
  parts.push(best);
  // Append: a continuation line below, only when the best line is short
  // (a long rest-of-name split across two printed lines). Address lines
  // never reach `candidates`, so this cannot append an address.
  if (
    bestIdx + 1 < candidates.length &&
    arabicWordCount(candidates[bestIdx]) < 4 &&
    arabicWordCount(candidates[bestIdx + 1]) >= 2 &&
    candidates[bestIdx + 1].split(/\s+/).every((w) => w.replace(/[^\u0600-\u06FF]/g, '').length >= 3)
  ) {
    const bestToks = best.split(/\s+/).filter(Boolean);
    const lastTok = bestToks[bestToks.length - 1];
    parts.push(lastTok ? dropLeadingDuplicateToken(candidates[bestIdx + 1], lastTok) : candidates[bestIdx + 1]);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Number candidates from a zone (strip) text
// ---------------------------------------------------------------------------

/**
 * 14-digit national-ID candidates in one engine's strip text.
 * Structurally valid candidates first (real calendar date, assigned
 * governorate), then — only when none is valid — any 14-digit run
 * starting with 2/3. Also tries joining same-line digit fragments
 * ("2920 5150 1023 16" -> one candidate); the merge still requires
 * structure + DOB cross-check, so a joined fragment can never sneak
 * a wrong number past the gates.
 */
export function extractNumberCandidates(rawText: string): string[] {
  const normalized = normalizeArabicDigits(stripBidiMarks(rawText.replace(/\r/g, '\n')));
  const runs: string[] = [];
  for (const m of normalized.matchAll(/\b([23]\d{13})\b/g)) runs.push(m[1]);
  // Same-line fragment join: digit runs on one line that concatenate
  // to exactly 14 digits starting with 2/3.
  for (const line of normalized.split('\n')) {
    const frags = [...line.matchAll(/\d+/g)].map((m) => m[0]);
    if (frags.length > 1) {
      const joined = frags.join('');
      if (/^[23]\d{13}$/.test(joined)) runs.push(joined);
    }
  }
  const unique = [...new Set(runs)];
  const valid = unique.filter((n) => {
    const p = parseEgyptianNationalId(n);
    return p !== null && p.structureOk;
  });
  return valid.length > 0 ? valid : unique;
}

// ---------------------------------------------------------------------------
// Name merge (Paddle primary, dictionary correction, Tesseract cross-check)
// ---------------------------------------------------------------------------

function correctedSource(
  corrected: { source: 'dictionary' | 'ocr' },
  engine: 'paddle' | 'tesseract'
): ZoneFieldSource {
  return corrected.source === 'dictionary' ? 'dictionary' : engine;
}

/**
 * Merge the two engines' name-zone readings.
 *
 * - `primary: 'paddle'` (production): Paddle's dictionary-corrected
 *   value wins; Tesseract only confirms or disputes it.
 * - `primary: 'tesseract'`: the mirror image (measurement variant).
 * - `primary: 'agree-only'`: a value exists ONLY when both engines
 *   read the same (corrected) name; anything else is empty.
 * - Agreement -> confidence >= 90 (capped 98), source 'dual-agree',
 *   needsReview only when the dictionary itself flagged the reading.
 * - Disagreement -> primary value at half confidence, needsReview,
 *   engineAgreement 'disagree'. NEVER silently picks the secondary
 *   engine's different real name.
 * - One engine silent -> the other's value at a 0.7x penalty when it
 *   is the secondary (the primary missing a name is common), no
 *   penalty when it is the primary; needsReview from the dictionary.
 * - A single-word result is always flagged (a real card's name is
 *   split first+rest; one word means a line was missed), capped at 65.
 */
export function mergeNameField(
  paddle: ZoneEngineText,
  tesseract: ZoneEngineText,
  opts: { primary?: ZonePrimary } = {}
): MergedField {
  const primary = opts.primary ?? 'paddle';
  const pName = extractNameFromZoneText(paddle.text);
  const tName = extractNameFromZoneText(tesseract.text);
  const pCorr = pName ? correctNameField(pName, Math.max(0, Math.min(1, paddle.confidence / 100))) : null;
  const tCorr = tName ? correctNameField(tName, Math.max(0, Math.min(1, tesseract.confidence / 100))) : null;
  const primaryCorr = primary === 'tesseract' ? tCorr : pCorr;
  const secondaryCorr = primary === 'tesseract' ? pCorr : tCorr;
  const primaryRaw = primary === 'tesseract' ? tName : pName;
  const secondaryRaw = primary === 'tesseract' ? pName : tName;
  const primaryEngine: 'paddle' | 'tesseract' = primary === 'tesseract' ? 'tesseract' : 'paddle';
  const secondaryEngine: 'paddle' | 'tesseract' = primary === 'tesseract' ? 'paddle' : 'tesseract';
  /**
   * The value to show: the dictionary's canonical spelling when it
   * corrected the name; otherwise the RAW extracted name — the
   * dictionary returns a normalised spelling (أحمد -> احمد) for an
   * unresolvable word, but the reviewer should see what the engine
   * actually read, not a spelling the dictionary imposed. Agreement
   * is still compared on the corrected (normalised) forms below.
   */
  const resolvedValue = (corr: { value: string; source: 'dictionary' | 'ocr' }, raw: string): string =>
    corr.source === 'dictionary' ? corr.value : raw;

  const singleWordGuard = (f: MergedField): MergedField => {
    if (f.value && f.value.trim().split(/\s+/).length < 2) {
      return { ...f, confidence: Math.min(f.confidence, 65), needsReview: true };
    }
    return f;
  };

  if (!primaryCorr && !secondaryCorr) {
    return { value: '', confidence: 0, source: primaryEngine, needsReview: true, engineAgreement: 'single' };
  }
  // Primary silent, secondary read something: take it at a penalty.
  if (!primaryCorr && secondaryCorr) {
    return singleWordGuard({
      value: resolvedValue(secondaryCorr, secondaryRaw),
      confidence: Math.round(secondaryCorr.confidence * 100 * 0.7),
      source: correctedSource(secondaryCorr, secondaryEngine),
      needsReview: true,
      engineAgreement: 'single'
    });
  }
  // Secondary silent: the primary reading stands on its own evidence.
  if (primaryCorr && !secondaryCorr) {
    return singleWordGuard({
      value: resolvedValue(primaryCorr, primaryRaw),
      confidence: Math.round(primaryCorr.confidence * 100),
      source: correctedSource(primaryCorr, primaryEngine),
      needsReview: primaryCorr.needsReview,
      engineAgreement: 'single'
    });
  }
  // Both read something: compare the CORRECTED values, normalised
  // (alef/teh/yeh unified) so a hamza spelling is not a disagreement.
  const agree = normalizeName(primaryCorr!.value) === normalizeName(secondaryCorr!.value);
  if (agree) {
    return singleWordGuard({
      value: resolvedValue(primaryCorr!, primaryRaw),
      confidence: Math.min(98, Math.max(Math.round(primaryCorr!.confidence * 100), 90)),
      source: 'dual-agree',
      needsReview: primaryCorr!.needsReview,
      engineAgreement: 'agree'
    });
  }
  if (primary === 'agree-only') {
    return {
      value: '',
      confidence: 0,
      source: primaryEngine,
      needsReview: true,
      engineAgreement: 'disagree'
    };
  }
  // Containment (2026-12-05): when the engines disagree but the
  // SECONDARY's corrected name contains every token of the primary's
  // and has MORE tokens, the primary is a truncated reading of the same
  // name (Paddle drops the rest line in the zone crop on real-20
  // (a truncated primary "أحمد" vs a fuller secondary "أحمد محمد علي حسن"). Take
  // the fuller secondary — STILL flagged for review, at the secondary's
  // confidence, because the engines did disagree and the fuller reading
  // may itself carry a misread word. Without this the merge kept a
  // provably-incomplete name over a fuller one that agrees with it.
  // Token comparison is on the corrected (normalised) forms.
  const primaryTokens = normalizeName(primaryCorr!.value).split(/\s+/).filter(Boolean);
  const secondaryTokens = normalizeName(secondaryCorr!.value).split(/\s+/).filter(Boolean);
  const secondaryContainsPrimary =
    secondaryTokens.length > primaryTokens.length &&
    primaryTokens.every((t) => secondaryTokens.includes(t));
  if (secondaryContainsPrimary) {
    return singleWordGuard({
      value: resolvedValue(secondaryCorr!, secondaryRaw),
      confidence: Math.round(secondaryCorr!.confidence * 100),
      source: correctedSource(secondaryCorr!, secondaryEngine),
      needsReview: true,
      engineAgreement: 'disagree'
    });
  }
  return singleWordGuard({
    value: resolvedValue(primaryCorr!, primaryRaw),
    confidence: Math.round(primaryCorr!.confidence * 100 * 0.5),
    source: correctedSource(primaryCorr!, primaryEngine),
    needsReview: true,
    engineAgreement: 'disagree'
  });
}

/**
 * Majority tie-break for a DISPUTED zone name (production scan path).
 *
 * The zone merge has two readings (Paddle zone vs Tesseract zone).
 * The whole-page pass is a third reading (Tesseract again, but a
 * different crop + preprocessing — not the same evidence as the zone
 * reading). When the merge disagrees and the whole-page name EQUALS
 * the secondary engine's zone reading, that is 2-vs-1 against the
 * primary: keep the whole-page value (STILL flagged for review —
 * the dispute itself is never silently resolved). Otherwise the
 * zone primary stands. The secondary reading must be at least two
 * words: a one-word agreement is not evidence (a first name alone
 * can coincide by chance).
 *
 * Measured 2026-12-04: this flips exactly one case (dark fixture
 * 24: Paddle zone wrong, Tesseract zone + whole-page Tesseract both
 * right) and changes nothing else on the 15-front set — the two
 * cases where the whole-page name was wrong (02, 23) have the
 * secondary zone reading DIFFERENT from the whole-page name, so
 * the zone primary is kept there.
 */
export function resolveNameDispute(opts: {
  wholePage: string;
  merged: MergedField;
  secondary: string;
}): 'zone' | 'whole-page' {
  if (opts.merged.engineAgreement !== 'disagree') return 'zone';
  if (!opts.wholePage || !opts.secondary) return 'zone';
  if (opts.secondary.trim().split(/\s+/).length < 2) return 'zone';
  return normalizeName(opts.wholePage) === normalizeName(opts.secondary) ? 'whole-page' : 'zone';
}

// ---------------------------------------------------------------------------
// Number merge (digit reader primary, engines cross-check)
// ---------------------------------------------------------------------------

/** Evidence summary for the digit reader's result (see digitReader.ts). */
export interface DigitReadSummary {
  /** 14-digit number, or null on gate rejection / no row (abstention). */
  number: string | null;
  /** Evidence-based confidence 0..100 (digitReadConfidence). */
  confidence: number;
  dobPrefix: string | null;
  dobKnown: number;
  /**
   * True when the number came from the reader's unconstrained fallback
   * and contradicts the DOB box reading — the reviewer must verify it
   * against the card (number-strip track, 2026-12-05).
   */
  dobMismatch: boolean;
  /** Mean template MSE of the chosen candidate (warning provenance). */
  meanMse: number;
  /** Top-1/beam agreement out of 14. */
  agree: number;
  /** Why the reader abstained ('' when it read a number). */
  gateReason: string;
}

export type NumberPrimary =
  | 'digit-reader'
  | 'digit-reader-paddle'
  | 'digit-reader-only'
  | 'paddle'
  | 'tesseract'
  | 'agree-only';

function validEngineNumber(
  raw: string | null,
  dobPrefix: string | null | undefined
): string | null {
  if (!raw) return null;
  const parsed = parseEgyptianNationalId(raw);
  if (!parsed || !parsed.structureOk) return null;
  // DOB cross-check (تقاطع الميلاد): when the main pass knows the
  // birth date, an engine candidate must match its first-7 prefix.
  // A veto only ever produces an empty candidate (a safe miss), never
  // a different number.
  if (dobPrefix && !dobPrefixMatches(dobPrefix, raw)) return null;
  return raw;
}

/**
 * Merge the digit reader's number with the engines' strip readings.
 *
 * - `primary: 'digit-reader-paddle'` (PRODUCTION, since 2026-12-04):
 *   the reader's gated number wins. Agreement is reported against
 *   PADDLE only — Tesseract never votes on the number (it never
 *   read one on the reception device), so its silence or its
 *   fragment is neither agreement nor disagreement. needsReview is
 *   always true for a reader value — its own evidence-based
 *   confidence caps at 80 (45 without a DOB cross-check), and the
 *   workflow always reviews it. A reader number that differs from
 *   Paddle's full 14-digit reading is still the reader's (7/9 vs
 *   2/9 on the ablation set), flagged 'disagree' for the reviewer.
 * - Reader abstains + `digit-reader-paddle`: Paddle's valid number
 *   alone is a candidate (conf 50, needsReview, 'single'); Tesseract
 *   alone is NEVER taken. `digit-reader-only`: abstention is empty,
 *   no engine fallback at all.
 * - `primary: 'digit-reader'` (measurement): the old both-engines
 *   cross-check — reader abstains and the engines decide. Both
 *   agree on a valid 14-digit number -> candidate, needsReview,
 *   source 'dual-agree' (never auto-accepted). Both disagree -> NO
 *   value is taken from them (the caller keeps the main-pass value,
 *   flagged 'disagree'). One engine only -> its value at conf 50,
 *   needsReview, 'single'.
 * - `primary: 'paddle' | 'tesseract'` (measurement): ONLY the named
 *   engine's valid number is eligible — the other engine's reading
 *   is ignored entirely (a 'paddle' variant must never return a
 *   Tesseract number and vice versa). Disagreement between the two
 *   -> the named engine's value at conf 45. `agree-only`: a value
 *   exists only on full agreement of both engines.
 */
export function mergeNumberField(
  reader: DigitReadSummary | null,
  paddleNum: string | null,
  tessNum: string | null,
  opts: { primary?: NumberPrimary; dobPrefix?: string | null; ladderNum?: string | null } = {}
): MergedField {
  const primary = opts.primary ?? 'digit-reader-paddle';
  const pNum = validEngineNumber(paddleNum, opts.dobPrefix);
  const tNum = validEngineNumber(tessNum, opts.dobPrefix);
  const empty: MergedField = {
    value: '',
    confidence: 0,
    source: 'dual-agree',
    needsReview: true,
    engineAgreement: 'single'
  };

  // Reader primaries: the reader's gated number wins when it has one.
  const isReaderPrimary =
    primary === 'digit-reader' || primary === 'digit-reader-paddle' || primary === 'digit-reader-only';
  if (isReaderPrimary && reader?.number) {
    const r = reader.number;
    let agreement: MergedField['engineAgreement'];
    if (primary === 'digit-reader-only') {
      agreement = 'single';
    } else if (primary === 'digit-reader-paddle') {
      // Tesseract never votes on the number: agreement is Paddle-only.
      agreement = pNum === r ? 'agree' : pNum ? 'disagree' : 'single';
    } else {
      agreement = pNum === r || tNum === r ? 'agree' : pNum || tNum ? 'disagree' : 'single';
    }
    return {
      value: r,
      confidence: reader.confidence,
      source: 'digit-reader',
      needsReview: true,
      engineAgreement: agreement
    };
  }

  // Reader abstained (or an engines-only variant): the engines decide.
  if (primary === 'digit-reader-only') return empty;
  if (primary === 'digit-reader-paddle') {
    // Port track (2026-12-04): the Tesseract digit ladder sits between
    // the reader and Paddle. A ladder number is taken ONLY when it is
    // structurally valid AND passes the DOB cross-check veto
    // (validEngineNumber enforces both) — at conf 50 with a DOB prefix,
    // 45 without one (mirroring the reader's no-DOB cap), always
    // needsReview. This changes the old "Tesseract never votes on the
    // number" rule for the ladder only: the ladder's number is proven
    // by structure, not by a raw strip reading.
    const lNum = validEngineNumber(opts.ladderNum ?? null, opts.dobPrefix);
    if (lNum) {
      return {
        value: lNum,
        confidence: opts.dobPrefix ? 50 : 45,
        source: 'digit-ladder',
        needsReview: true,
        engineAgreement: pNum === lNum ? 'agree' : pNum ? 'disagree' : 'single'
      };
    }
    // Paddle only. A raw Tesseract strip reading is never taken for the number.
    if (pNum) {
      return { value: pNum, confidence: 50, source: 'paddle', needsReview: true, engineAgreement: 'single' };
    }
    return empty;
  }

  // 'digit-reader' (abstained), 'paddle', 'tesseract', 'agree-only'.
  // Both engines' readings count for AGREEMENT, but a named-engine
  // variant can only TAKE its own engine's number — a 'paddle'
  // variant must never return a Tesseract number and vice versa.
  if (pNum && tNum) {
    if (pNum === tNum) {
      return {
        value: pNum,
        confidence: 60,
        source: 'dual-agree',
        needsReview: true,
        engineAgreement: 'agree'
      };
    }
    if (primary === 'paddle') {
      return { value: pNum, confidence: 45, source: 'paddle', needsReview: true, engineAgreement: 'disagree' };
    }
    if (primary === 'tesseract') {
      return { value: tNum, confidence: 45, source: 'tesseract', needsReview: true, engineAgreement: 'disagree' };
    }
    return { ...empty, engineAgreement: 'disagree' };
  }
  const single = primary === 'tesseract' ? tNum : primary === 'paddle' ? pNum : pNum ?? tNum;
  if (single) {
    if (primary === 'agree-only') return empty;
    return {
      value: single,
      confidence: 50,
      source: primary === 'tesseract' ? 'tesseract' : primary === 'paddle' ? 'paddle' : pNum ? 'paddle' : 'tesseract',
      needsReview: true,
      engineAgreement: 'single'
    };
  }
  return empty;
}

// ---------------------------------------------------------------------------
// Back merge (marital status + husband name from the two zone texts)
// ---------------------------------------------------------------------------

function scoredToMerged(
  value: string | null,
  confidence01: number,
  needsReview: boolean,
  source: ZoneFieldSource,
  agreement: MergedField['engineAgreement']
): MergedField {
  return {
    value: value ?? '',
    confidence: Math.round(Math.max(0, Math.min(1, confidence01)) * 100),
    source,
    needsReview,
    engineAgreement: agreement
  };
}

/**
 * Merge the back-zone texts (Paddle primary, Tesseract cross-check)
 * through extractIdBackMaritalFields. Agreement is computed from the
 * two single-engine parses: both read the same value -> 'agree'
 * (source 'dual-agree'); one silent -> 'single' (source = the engine
 * that read it); both read different values -> 'disagree' (the merged
 * value is the primary's at half confidence, forced review — the
 * merge function already does that). An agreed ABSENCE of a husband
 * name (single man's card) is 'agree' with needsReview false.
 */
export function mergeBackMaritalFields(
  paddleText: string,
  tesseractText: string
): { maritalStatus: MergedField; husbandName: MergedField } {
  const merged = extractIdBackMaritalFields(paddleText, tesseractText);
  const singleP = extractIdBackMaritalFields(paddleText);
  const singleT = extractIdBackMaritalFields(tesseractText);

  const agreeFor = (
    a: { value: string | null; needsReview: boolean },
    b: { value: string | null; needsReview: boolean }
  ): MergedField['engineAgreement'] => {
    if (a.value !== null && b.value !== null) {
      if (a.value === b.value) return 'agree';
      return 'disagree';
    }
    if (a.value === null && b.value === null) {
      // Both silent. For the husband name an agreed absence (both
      // singles say "no husband belongs here", needsReview false) is
      // agreement; an unread value on both sides is 'single'.
      return !a.needsReview && !b.needsReview ? 'agree' : 'single';
    }
    return 'single';
  };
  const sourceFor = (
    agreement: MergedField['engineAgreement'],
    pValue: string | null,
    tValue: string | null
  ): ZoneFieldSource => {
    if (agreement === 'agree') return 'dual-agree';
    if (pValue !== null) return 'paddle';
    if (tValue !== null) return 'tesseract';
    return 'paddle';
  };

  const mAgree = agreeFor(singleP.maritalStatus, singleT.maritalStatus);
  const hAgree = agreeFor(singleP.husbandName, singleT.husbandName);
  return {
    maritalStatus: scoredToMerged(
      merged.maritalStatus.value as MaritalStatusValue | null,
      merged.maritalStatus.confidence,
      merged.maritalStatus.needsReview,
      sourceFor(mAgree, singleP.maritalStatus.value, singleT.maritalStatus.value),
      mAgree
    ),
    husbandName: scoredToMerged(
      merged.husbandName.value,
      merged.husbandName.confidence,
      merged.husbandName.needsReview,
      sourceFor(hAgree, singleP.husbandName.value, singleT.husbandName.value),
      hAgree
    )
  };
}
