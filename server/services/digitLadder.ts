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
//
// Lazy NID path (card-detection track, 2026-12-05): when the reader
// AND the ladder both abstain, `runLazyNidPath` tries detection-
// independent strips on the ORIGINAL photo — the bottom band of the
// DBNet text extent (deskewed by the text hull's angle; the number
// row is the last text of the card, wherever the card sits in the
// frame) plus the two remaining V2 photo bands y68–95/x05 and
// y72–100/x03 (the y70–100/x06 band is the incumbent ladder's own
// strip). Five rungs on the extent strip, three per photo band, early
// exit at the first structurally valid 14. Same gates downstream: a lazy number is taken only when
// structurally valid AND it passes the DOB veto (validEngineNumber),
// always needsReview — it can never confirm a number, only surface
// one for the reviewer.
import sharp from 'sharp';
import { getOcrPool } from './ocrWorkerPool.ts';
import { getPaddleEngine, convexHull, minAreaRect, type Quad } from './paddleOcrEngine.ts';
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
  return await pipeline.removeAlpha().toColourspace('b-w').png().toBuffer();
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
  const state: RungState = { attempts: [], bestLen: 0 };
  let multiscale1xRan = false;

  for (const rung of LADDER_RUNGS) {
    const normalized = await runOneRung(strip, rung.psm, rung.langs, rung.whitelist, state);
    const valid = structurallyValidNumber(normalized);
    if (valid) {
      return { number: valid, bestLen: 14, attempts: state.attempts, multiscale1xRan: false, ms: Date.now() - t0 };
    }
  }

  if (strip1x) {
    multiscale1xRan = true;
    const normalized = await runOneRung(strip1x, '7', ['eng'], WESTERN_WHITELIST, state);
    const valid = structurallyValidNumber(normalized);
    if (valid) {
      return { number: valid, bestLen: 14, attempts: state.attempts, multiscale1xRan, ms: Date.now() - t0 };
    }
  }

  return { number: null, bestLen: state.bestLen, attempts: state.attempts, multiscale1xRan, ms: Date.now() - t0 };
}

/** Shared rung state across the ladder and the lazy path. */
interface RungState {
  attempts: DigitLadderAttempt[];
  bestLen: number;
}

/** One Tesseract rung on a strip buffer. A failed rung reads as empty
 *  and never throws. Returns the Eastern-normalised text. */
async function runOneRung(
  buf: Buffer,
  psm: '7' | '8' | '13' | '6' | '4' | '11',
  langs: string[],
  whitelist: string,
  state: RungState
): Promise<string> {
  const pool = getOcrPool();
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
  state.attempts.push({ psm, langs: langs.join('+'), digitLen: longest.length, ms: Date.now() - a0 });
  if (longest.length > state.bestLen) state.bestLen = longest.length;
  return normalized;
}

// ---------------------------------------------------------------------------
// Lazy NID path (card-detection track, 2026-12-05)
// ---------------------------------------------------------------------------

/** Lazy path rungs: the two most effective `eng` single-line modes
 *  plus the Eastern-digit mode — 3 recognitions per strip. The extent
 *  strip (the strip most likely to hold the number row) additionally
 *  tries PSM 6/11: on a multi-line strip PSM 7/8 read nothing while
 *  the sparse-text modes read digit fragments (measured on the real
 *  fronts: extent-strip bestLen 0–1 at 3 rungs, 7–9 at 8 rungs). */
const LAZY_RUNGS: Array<{
  psm: '7' | '8';
  langs: string[];
  whitelist: string;
}> = [
  { psm: '7', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '8', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '7', langs: ['ara', 'eng'], whitelist: EASTERN_WHITELIST }
];

const LAZY_EXTENT_RUNGS: Array<{
  psm: '7' | '8' | '6' | '11';
  langs: string[];
  whitelist: string;
}> = [
  { psm: '7', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '8', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '6', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '11', langs: ['eng'], whitelist: WESTERN_WHITELIST },
  { psm: '7', langs: ['ara', 'eng'], whitelist: EASTERN_WHITELIST }
];

/** V2's remaining photo bands (the y70–100/x06 band is the incumbent
 *  ladder's strip and is not repeated here). */
const LAZY_PHOTO_BANDS: Array<{ name: string; y0: number; y1: number; x0: number }> = [
  { name: 'photo-y68-95-x05', y0: 0.68, y1: 0.95, x0: 0.05 },
  { name: 'photo-y72-100-x03', y0: 0.72, y1: 1.0, x0: 0.03 }
];

export interface LazyNidResult {
  /** Structurally valid 14-digit number, or null. Never a partial number. */
  number: string | null;
  /** Length of the longest digit run seen across strips/rungs (evidence only). */
  bestLen: number;
  attempts: DigitLadderAttempt[];
  /** Number of strips actually tried (early exit stops the rest). */
  stripsAttempted: number;
  /** Name of the strip that yielded the number, or null (names only — never a number). */
  stripFound: string | null;
  ms: number;
}

/**
 * One photo band crop (V2's NID bands): y/y0–y1, x/x0–1.00 of the
 * ORIGINAL photo, EXIF-rotated, greyscale, capped at `maxWidth`
 * (lanczos3). Same crop convention as cropBottomStripOriginal.
 */
export async function cropPhotoNidBand(
  photo: Buffer,
  y0Frac: number,
  y1Frac: number,
  x0Frac: number,
  maxWidth: number | null = 1600
): Promise<Buffer> {
  const meta = await sharp(photo).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new Error('Could not read image dimensions');
  const left = Math.floor(w * x0Frac);
  const top = Math.floor(h * y0Frac);
  const height = Math.max(1, Math.floor(h * y1Frac) - top);
  let pipeline = sharp(photo)
    .rotate()
    .extract({ left, top, width: w - left, height });
  if (maxWidth !== null) {
    pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true, kernel: 'lanczos3' });
  }
  return await pipeline.removeAlpha().toColourspace('b-w').png().toBuffer();
}

/** Angle (degrees, folded to [-90, 90)) of the longest edge of a quad
 *  — the text lines' tilt, used to deskew the extent strip. */
function longestEdgeAngleDeg(box: Quad): number {
  let bestLen = 0;
  let bestAng = 0;
  for (let i = 0; i < 4; i++) {
    const [x1, y1] = box[i];
    const [x2, y2] = box[(i + 1) % 4];
    const len = Math.hypot(x2 - x1, y2 - y1);
    let ang = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
    if (ang > 90) ang -= 180;
    if (ang <= -90) ang += 180;
    if (len > bestLen) {
      bestLen = len;
      bestAng = ang;
    }
  }
  return bestAng;
}

/**
 * Fold a hull longest-edge angle into [-45, 45] (number-strip track,
 * 2026-12-05): the hull's longest edge can be near-vertical when the
 * hull is tall or frame-filling — a degenerate case, not a text-line
 * direction. That angle (e.g. 87°) makes the extent strip crop fail
 * ("bad extract area") and kills the lazy path's best strip. Text
 * lines are horizontal, so the near-vertical edge is the short
 * direction; folding by ±90° recovers the line tilt (87.1° -> -2.9°).
 * Measured on the 6 fronts: un-breaks the extent strip for
 * WA0003/WA0016, no change elsewhere (|angle| <= 45).
 */
export function foldTextAngleDeg(angleDeg: number): number {
  if (angleDeg > 45) return angleDeg - 90;
  if (angleDeg < -45) return angleDeg + 90;
  return angleDeg;
}

/**
 * The DBNet text extent on the original photo (AABB of the kept
 * boxes, relative 0..1) plus the text hull's tilt angle. The number
 * row is the card's last text, so the extent's bottom band is where
 * it lives wherever the card sits in the frame — no quad needed.
 * Returns null when too little text was detected.
 */
export async function detectTextExtent(photo: Buffer): Promise<{
  extent: { x0: number; y0: number; x1: number; y1: number };
  angleDeg: number;
} | null> {
  const meta = await sharp(photo).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) return null;
  const imgArea = w * h;
  const boxes = await getPaddleEngine().detectBoxes(photo);
  const polyArea = (q: Quad): number => {
    let a = 0;
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = q[i];
      const [x2, y2] = q[(i + 1) % 4];
      a += x1 * y2 - x2 * y1;
    }
    return Math.abs(a) / 2;
  };
  const kept = boxes.filter((b) => polyArea(b) / imgArea >= 0.0005);
  // One kept box is enough: a sparse card may carry only a name line
  // and the number row (the synthetic frame-filling fixture has two
  // text elements). A bogus extent strip only costs one failed lazy
  // attempt — it can never invent a number.
  if (kept.length < 1) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const pts: Array<[number, number]> = [];
  for (const b of kept) {
    for (const [x, y] of b) {
      pts.push([x, y]);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  const hull = convexHull(pts);
  let angleDeg = 0;
  if (hull.length >= 3) {
    const { box } = minAreaRect(hull);
    angleDeg = foldTextAngleDeg(longestEdgeAngleDeg(box));
  }
  return {
    extent: { x0: minX / w, y0: minY / h, x1: maxX / w, y1: maxY / h },
    angleDeg
  };
}

/**
 * Bottom band of the text extent on the ORIGINAL photo: the bottom
 * 30% of the extent, expanded 12% of the extent height downward (the
 * number row can sit just below the last detected box), deskewed by
 * the text tilt. Greyscale, capped at 1600px — the same presentation
 * as the incumbent ladder strip.
 */
export async function cropExtentBottomStrip(
  photo: Buffer,
  extent: { x0: number; y0: number; x1: number; y1: number },
  angleDeg: number
): Promise<Buffer> {
  const meta = await sharp(photo).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new Error('Could not read image dimensions');
  const ex0 = extent.x0 * w;
  const ex1 = extent.x1 * w;
  const ey1 = extent.y1 * h;
  const eh = (extent.y1 - extent.y0) * h;
  const top = Math.max(0, Math.floor(ey1 - 0.3 * eh));
  const bottom = Math.min(h, Math.ceil(ey1 + 0.12 * eh));
  const left = Math.max(0, Math.floor(ex0));
  const right = Math.min(w, Math.ceil(ex1));
  if (right - left < 10 || bottom - top < 10) {
    throw new Error('extent bottom strip too small');
  }
  let pipeline = sharp(photo)
    .rotate()
    .extract({ left, top, width: right - left, height: bottom - top });
  if (Math.abs(angleDeg) >= 0.5) {
    pipeline = pipeline.rotate(-angleDeg, { background: '#ffffff' });
  }
  return await pipeline
    .resize({ width: 1600, withoutEnlargement: true, kernel: 'lanczos3' })
    .removeAlpha()
    .toColourspace('b-w')
    .png()
    .toBuffer();
}

/**
 * Lazy NID path: detection-independent number hunt on the ORIGINAL
 * photo. Tries, in order, the extent-bottom strip (deskewed, 5 rungs)
 * and the two V2 photo bands (3 rungs each), early exit at the first
 * structurally valid 14-digit number. Never throws: any failure reads
 * as "no number" (the incumbent behaviour stands). The result carries
 * NO digit string except a structurally valid number (which the
 * caller vets again + DOB-vetoes); bestLen is evidence only.
 */
export async function runLazyNidPath(photo: Buffer): Promise<LazyNidResult> {
  const t0 = Date.now();
  const state: RungState = { attempts: [], bestLen: 0 };
  let stripsAttempted = 0;

  const tryStrip = async (
    name: string,
    buf: Buffer,
    rungs: Array<{ psm: '7' | '8' | '6' | '11'; langs: string[]; whitelist: string }> = LAZY_RUNGS
  ): Promise<string | null> => {
    stripsAttempted++;
    for (const rung of rungs) {
      const normalized = await runOneRung(buf, rung.psm, rung.langs, rung.whitelist, state);
      const valid = structurallyValidNumber(normalized);
      if (valid) return valid;
    }
    return null;
  };

  try {
    const ext = await detectTextExtent(photo);
    if (ext) {
      try {
        const strip = await cropExtentBottomStrip(photo, ext.extent, ext.angleDeg);
        const found = await tryStrip('extent-bottom', strip, LAZY_EXTENT_RUNGS);
        if (found) {
          return { number: found, bestLen: 14, attempts: state.attempts, stripsAttempted, stripFound: 'extent-bottom', ms: Date.now() - t0 };
        }
      } catch {
        // Extent strip failure never aborts the lazy path.
      }
    }
    for (const band of LAZY_PHOTO_BANDS) {
      try {
        const strip = await cropPhotoNidBand(photo, band.y0, band.y1, band.x0);
        const found = await tryStrip(band.name, strip);
        if (found) {
          return { number: found, bestLen: 14, attempts: state.attempts, stripsAttempted, stripFound: band.name, ms: Date.now() - t0 };
        }
      } catch {
        // A failed band never aborts the lazy path.
      }
    }
  } catch {
    // Detection failure never fails the scan — no number, incumbent stands.
  }
  return { number: null, bestLen: state.bestLen, attempts: state.attempts, stripsAttempted, stripFound: null, ms: Date.now() - t0 };
}

/** Lazy-path evidence for diagnostics (metrics only — never a number). */
export function lazyNidEvidence(r: LazyNidResult | null): {
  attempted: boolean;
  found: boolean;
  bestLen: number;
  attempts: number;
  stripsAttempted: number;
  stripFound: string | null;
  ms: number;
} {
  return {
    attempted: r !== null,
    found: r !== null && r.number !== null,
    bestLen: r?.bestLen ?? 0,
    attempts: r?.attempts.length ?? 0,
    stripsAttempted: r?.stripsAttempted ?? 0,
    stripFound: r?.stripFound ?? null,
    ms: r?.ms ?? 0
  };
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
