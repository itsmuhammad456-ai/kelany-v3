// Tesseract digit ladder (OCR port track, 2026-12-04): a TypeScript port
// of V2's `nid_path._tess_digits` — the one mechanism V2 used to read a
// national number where v3's Tesseract never did.
//
// The ladder runs on the BOTTOM STRIP of the ORIGINAL photo
// (y 0.70–1.00, x 0.06–1.00 — the strip V2's `locate_nid_band` uses),
// independent of quad detection / template classification. Eight
// recognitions in order — PSM 7/8/13/6/4/11 with `eng` + a western
// digit whitelist, then PSM 7/8 with `ara+eng` + an Eastern digit
// whitelist — longest digit run wins, with an instant return on the
// first STRUCTURALLY VALID 14-digit number (same check as V2's
// `is_valid_nid`: [23] + real calendar date + assigned governorate).
// Paddle is only a fallback downstream (the merge order is
// reader > ladder > Paddle); the ladder never invents a number.
//
// Privacy: the result carries NO digit string except a structurally
// valid number (which the merge then vets again + DOB-vetoes). The
// longest-run length is evidence only — a 10–13 digit run is a partial
// real ID and is never stored, logged, or returned.
//
// Cost: the ladder runs ONLY when the v9 digit reader abstained (the
// merge ignores it otherwise), and exits at the first valid number.
import sharp from 'sharp';
import { getOcrPool } from './ocrWorkerPool.ts';
import { parseEgyptianNationalId, normalizeArabicDigits } from './egyptianId.ts';

export const DIGIT_LADDER_VERSION = 'v1';

const WESTERN_WHITELIST = '0123456789';
const EASTERN_WHITELIST = '٠١٢٣٤٥٦٧٨٩';

/**
 * Ladder rungs in V2's order: every `eng` PSM first (one language
 * switch per strip), then the two `ara+eng` PSMs for Eastern digits.
 */
const LADDER_RUNGS: Array<{
  psm: '7' | '8' | '13' | '6' | '4' | '11';
  langs: string[];
  whitelist: string;
}> = [
  { psm: '7', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '8', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '13', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '6', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '4', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '11', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '7', langs: ['ara', 'eng'], whitelist: EASTERN_WHITELIST },
  { psm: '8', langs: ['ara', 'eng'], whitelist: EASTERN_WHITELIST }
];

export interface DigitLadderAttempt {
  psm: string;
  langs: string;
  /** Length of the longest digit run this rung read (0 when it read none). */
  digitLen: number;
  ms: number;
}

export interface DigitLadderResult {
  /** Structurally valid 14-digit number, or null. Never a partial number. */
  number: string | null;
  /** Length of the longest digit run seen across rungs (evidence only). */
  bestLen: number;
  attempts: DigitLadderAttempt[];
  /** True when the 1x multi-scale pass ran (no valid number at 1600px). */
  multiscale1xRan: boolean;
  ms: number;
}

/**
 * Bottom strip of the ORIGINAL photo (V2's NID band): y 0.70–1.00,
 * x 0.06–1.00, EXIF-rotated, greyscale, capped at `maxWidth`
 * (lanczos3). Pass `maxWidth: null` for the native-resolution strip
 * (the 1x multi-scale pass — no resize at all).
 */
export async function cropBottomStripOriginal(photo: Buffer, maxWidth: number | null = 1600): Promise<Buffer> {
  const meta = await sharp(photo).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new Error('Could not read image dimensions');
  const left = Math.floor(w * 0.06);
  const top = Math.floor(h * 0.7);
  let pipeline = sharp(photo)
    .rotate()
    .extract({ left, top, width: w - left, height: h - top });
  if (maxWidth !== null) {
    pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true, kernel: 'lanczos3' });
  }
  // NOTE: sharp's .greyscale() alone does NOT drop channels on RGBA
  // input (verified 2026-12-04: still 4 channels, still sRGB) — a
  // true single-channel grey PNG needs removeAlpha + 'b-w'.
  return pipeline.removeAlpha().toColourspace('b-w').png().toBuffer();
}

function longestDigitRun(text: string): string {
  let best = '';
  for (const m of text.matchAll(/\d+/g)) {
    if (m[0].length > best.length) best = m[0];
  }
  return best;
}

/** First structurally valid 14-digit run in the text, or null. */
function structurallyValidNumber(text: string): string | null {
  for (const m of text.matchAll(/\d+/g)) {
    const run = m[0];
    if (run.length !== 14) continue;
    const parsed = parseEgyptianNationalId(run);
    if (parsed && parsed.structureOk) return run;
  }
  return null;
}

/**
 * Run the digit ladder on a bottom strip. Sequential rungs with early
 * exit at the first structurally valid number. When no rung finds a
 * valid number and a native-resolution strip (`strip1x`) is supplied,
 * one extra PSM 7 `eng` pass runs on it (multi-scale: an Arabic line
 * may read fully at 1x while absent at 1600px). A failed rung (timeout
 * / engine error) reads as empty and never aborts the ladder.
 */
export async function runDigitLadder(strip: Buffer, strip1x?: Buffer | null): Promise<DigitLadderResult> {
  const t0 = Date.now();
  const attempts: DigitLadderAttempt[] = [];
  let bestLen = 0;
  const pool = getOcrPool();

  const runRung = async (psm: '7' | '8' | '13' | '6' | '4' | '11', langs: string[], whitelist: string, buf: Buffer): Promise<string> => {
    const a0 = Date.now();
    let text = '';
    try {
      const r = await pool.recognize(buf, { languageSet: 'core', langs, psm, whitelist });
      text = r.text || '';
    } catch {
      text = '';
    }
    const normalized = normalizeArabicDigits(text);
    const longest = longestDigitRun(normalized);
    attempts.push({ psm, langs: langs.join('+'), digitLen: longest.length, ms: Date.now() - a0 });
    if (longest.length > bestLen) bestLen = longest.length;
    return normalized;
  };

  for (const rung of LADDER_RUNGS) {
    const normalized = await runRung(rung.psm, rung.langs, rung.whitelist, strip);
    const valid = structurallyValidNumber(normalized);
    if (valid) {
      return { number: valid, bestLen: 14, attempts, multiscale1xRan: false, ms: Date.now() - t0 };
    }
  }

  let multiscale1xRan = false;
  if (strip1x) {
    multiscale1xRan = true;
    const normalized = await runRung('7', ['eng'], WESTERN_WHITELIST, strip1x);
    const valid = structurallyValidNumber(normalized);
    if (valid) {
      return { number: valid, bestLen: 14, attempts, multiscale1xRan, ms: Date.now() - t0 };
    }
  }

  return { number: null, bestLen, attempts, multiscale1xRan, ms: Date.now() - t0 };
}

/** Ladder evidence for diagnostics (metrics only — never a number). */
export function digitLadderEvidence(r: DigitLadderResult | null): {
  attempted: boolean;
  found: boolean;
  bestLen: number;
  attempts: number;
  multiscale1xRan: boolean;
  ms: number;
} {
  return {
    attempted: r !== null,
    found: r !== null && r.number !== null,
    bestLen: r?.bestLen ?? 0,
    attempts: r?.attempts.length ?? 0,
    multiscale1xRan: r?.multiscale1xRan ?? false,
    ms: r?.ms ?? 0
  };
}
