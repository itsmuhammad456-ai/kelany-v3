// Image preprocessing for OCR (sharp-based, server-side only).
// Pipeline: auto-orient (EXIF) -> deskew -> resize (long edge 1600 fast /
// 2400 accurate, Lanczos, never upscale a low-res source) -> grayscale ->
// contrast normalise -> despeckle (median 3x3) -> adaptive threshold
// (accurate mode) -> white 20px border. Every step is switchable and the
// applied steps are reported so the team can measure what helps.
// HEIC: sharp (libvips) cannot decode HEIC without extra plugins in this
// build, so HEIC uploads are rejected with a clear message at the route.
import sharp from 'sharp';
import { detectImageFormat } from './ocrUploadValidation.ts';

export type PreprocessMode = 'fast' | 'accurate';

export interface PreprocessResult {
  buffer: Buffer;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  stepsApplied: string[];
  angleCorrected: number;
  /** Source long edge < 1200 px: upscaling cannot invent detail — retake. */
  lowResolution: boolean;
  /** Greyscale stats of the final image (0–255). A healthy card photo
   *  has mean ~150–230 and stddev ~25–70; a blank/degenerate output
   *  (mean ~255, stddev ~0) means preprocessing destroyed the image —
   *  the scan diagnostics log this so a "0% on a perfect photo" can be
   *  traced to the image the engine actually saw, not the upload. */
  stats: { mean: number; stddev: number };
}

export class PreprocessError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export const MIN_LONG_EDGE = 800;

/** Estimate text-line skew (degrees, + = lines slope down to the right). */
function estimateSkewAngle(grey: Buffer, width: number, height: number): number {
  const darkness = (x: number, y: number): number => {
    if (x < 0 || x >= width || y < 0 || y >= height) return 0;
    return 255 - grey[y * width + x];
  };
  let bestAngle = 0;
  let bestVariance = -1;
  for (let deg = -5; deg <= 5; deg += 0.5) {
    const tan = Math.tan((deg * Math.PI) / 180);
    const sums: number[] = [];
    for (let y0 = 0; y0 < height; y0 += 2) {
      let s = 0;
      for (let x = 0; x < width; x += 2) {
        s += darkness(x, Math.round(y0 + x * tan));
      }
      sums.push(s);
    }
    const mean = sums.reduce((a, b) => a + b, 0) / sums.length;
    const variance = sums.reduce((a, b) => a + (b - mean) * (b - mean), 0) / sums.length;
    if (variance > bestVariance) {
      bestVariance = variance;
      bestAngle = deg;
    }
  }
  return bestAngle;
}

export async function preprocessImage(input: Buffer, mode: PreprocessMode = 'fast'): Promise<PreprocessResult> {
  // DoS guard (WP-1): magic bytes before sharp touches the buffer — a
  // non-image must never reach the decoder or Tesseract. Also converts
  // sharp's raw errors (which leak libvips internals) into typed 400s.
  if (!detectImageFormat(input)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'Only JPEG, PNG or WebP images are accepted. HEIC (iPhone) photos are not supported — please retake as JPEG/PNG.'
    );
  }
  try {
    return await preprocessImageInner(input, mode);
  } catch (err) {
    if (err instanceof PreprocessError) throw err;
    throw new PreprocessError(
      'UNREADABLE_IMAGE',
      'Could not read this image file — it may be corrupt. Please retake the photo.'
    );
  }
}

async function preprocessImageInner(input: Buffer, mode: PreprocessMode = 'fast'): Promise<PreprocessResult> {
  const meta = await sharp(input).metadata();
  const originalWidth = meta.width || 0;
  const originalHeight = meta.height || 0;
  if (!originalWidth || !originalHeight) {
    throw new PreprocessError('UNREADABLE_IMAGE', 'Could not read image dimensions');
  }
  const longEdge = Math.max(originalWidth, originalHeight);
  if (longEdge < MIN_LONG_EDGE) {
    throw new PreprocessError(
      'LOW_RESOLUTION_IMAGE',
      `Image is ${originalWidth}x${originalHeight} — too small to read reliably. Please retake the photo closer to the document.`
    );
  }
  const steps: string[] = [];
  const lowResolution = longEdge < 1200;

  // 1. Auto-orient + downscale a grey copy for the deskew estimate.
  const greySmall = await sharp(input)
    .rotate()
    .resize({ width: 600, withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const skew = estimateSkewAngle(greySmall.data, greySmall.info.width, greySmall.info.height);
  const angleCorrected = Math.abs(skew) > 0.5 && Math.abs(skew) <= 10 ? -skew : 0;
  if (angleCorrected !== 0) steps.push(`deskew(${(-angleCorrected).toFixed(1)}deg)`);

  // 2. Main pipeline.
  const targetLongEdge = mode === 'accurate' ? 2400 : 1600;
  let pipeline = sharp(input).rotate();
  // Deskew rotation MUST fill the new corners with white: sharp's default
  // rotate() background is transparent, which becomes BLACK in the
  // greyscale pipeline — a tilted phone photo then reads as ~40 chars
  // (conf ~46) instead of ~390 (conf ~76). Proven 2026-12-04 on
  // fixture 03 (rotated +3°): raw 427 chars/conf 87, after pipeline
  // with black corners 41 chars/conf 46, with white corners 387/conf 76.
  if (angleCorrected !== 0) pipeline = pipeline.rotate(angleCorrected, { background: '#ffffff' });
  pipeline = pipeline
    .resize({ width: targetLongEdge, height: targetLongEdge, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
    .greyscale()
    .normalise()
    .median(3);
  steps.push('grayscale', `resize(long-edge<=${targetLongEdge})`, 'normalise', 'median(3x3)');
  if (mode === 'accurate') {
    pipeline = pipeline.sharpen();
    steps.push('sharpen');
  }

  let out = await pipeline.png().toBuffer();
  const outMeta = await sharp(out).metadata();

  // 3. Adaptive threshold (accurate mode): pixel > local background - 15.
  // Background estimated with a wide blur; computed in JS over raw pixels.
  if (mode === 'accurate') {
    const { data: grey, info } = await sharp(out).greyscale().raw().toBuffer({ resolveWithObject: true });
    const { data: bg } = await sharp(out).greyscale().blur(12).raw().toBuffer({ resolveWithObject: true });
    const bin = Buffer.alloc(grey.length);
    for (let i = 0; i < grey.length; i++) bin[i] = grey[i] > bg[i] - 15 ? 255 : 0;
    out = await sharp(bin, { raw: { width: info.width, height: info.height, channels: 1 } })
      .png()
      .toBuffer();
    steps.push('adaptive-threshold(blur12,C15)');
  }

  // 4. White border so edge-touching text is not clipped.
  out = await sharp(out)
    .extend({ top: 20, bottom: 20, left: 20, right: 20, background: '#ffffff' })
    .png()
    .toBuffer();
  steps.push('border(20px)');
  const finalMeta = await sharp(out).metadata();
  const { channels } = await sharp(out).stats();
  const ch0 = channels[0] || { mean: 0, stdev: 0 };

  return {
    buffer: out,
    width: finalMeta.width || outMeta.width || 0,
    height: finalMeta.height || outMeta.height || 0,
    originalWidth,
    originalHeight,
    stepsApplied: steps,
    angleCorrected,
    lowResolution,
    stats: { mean: Math.round(ch0.mean * 10) / 10, stddev: Math.round(ch0.stdev * 10) / 10 }
  };
}

/**
 * Fallback image for the empty-first-pass retry (ocrService): EXIF
 * auto-orient + resize to the same target long edge, NOTHING else — no
 * greyscale, no normalise, no median, no deskew. If the full pipeline
 * ever produces a degenerate image on some machine (a blank/white
 * output reads as ~0 chars), the retry scans the near-original instead
 * of returning a 0% result. Cheap (runs only when the first pass
 * returns almost no text) and strictly additive.
 */
export async function resizeOnlyImage(input: Buffer, mode: PreprocessMode = 'fast'): Promise<Buffer> {
  if (!detectImageFormat(input)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'Only JPEG, PNG or WebP images are accepted. HEIC (iPhone) photos are not supported — please retake as JPEG/PNG.'
    );
  }
  try {
    const targetLongEdge = mode === 'accurate' ? 2400 : 1600;
    return await sharp(input)
      .rotate()
      .resize({ width: targetLongEdge, height: targetLongEdge, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
      .png()
      .toBuffer();
  } catch (err) {
    if (err instanceof PreprocessError) throw err;
    throw new PreprocessError('UNREADABLE_IMAGE', 'Could not read this image file — it may be corrupt. Please retake the photo.');
  }
}

/** Crop the MRZ band (bottom 25% of the image) for a tight second pass. */
export async function cropMrzBand(input: Buffer): Promise<Buffer> {
  if (!detectImageFormat(input)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'Only JPEG, PNG or WebP images are accepted. HEIC (iPhone) photos are not supported — please retake as JPEG/PNG.'
    );
  }
  try {
    return await cropMrzBandInner(input);
  } catch (err) {
    if (err instanceof PreprocessError) throw err;
    throw new PreprocessError(
      'UNREADABLE_IMAGE',
      'Could not read this image file — it may be corrupt. Please retake the photo.'
    );
  }
}

async function cropMrzBandInner(input: Buffer): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new PreprocessError('UNREADABLE_IMAGE', 'Could not read image dimensions');
  const bandTop = Math.floor(h * 0.65);
  return sharp(input)
    .rotate()
    .extract({ left: 0, top: bandTop, width: w, height: h - bandTop })
    .resize({ width: 2200, withoutEnlargement: true, kernel: 'lanczos3' })
    .greyscale()
    .normalise()
    .png()
    .toBuffer();
}

/**
 * Crop the national-ID number strip (bottom 45% of the card) for the
 * template digit reader (server/services/digitReader.ts). Same pattern
 * as cropMrzBand: EXIF auto-orient + greyscale + normalise. The bottom
 * 45% holds BOTH the 14-digit strip (right, ~68-80% of card height on
 * old cards, ~88% on the synthetic fixtures) and the date-of-birth box
 * (lower left, ~59-80%), so one crop feeds the strip reader and the
 * DOB-box cross-check.
 */
export async function cropIdStripBand(input: Buffer): Promise<Buffer> {
  if (!detectImageFormat(input)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'Only JPEG, PNG or WebP images are accepted. HEIC (iPhone) photos are not supported — please retake as JPEG/PNG.'
    );
  }
  try {
    const meta = await sharp(input).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (!w || !h) throw new PreprocessError('UNREADABLE_IMAGE', 'Could not read image dimensions');
    const bandTop = Math.floor(h * 0.55);
    // NOTE: no .normalise() here, unlike cropMrzBand. The v9 evaluation
    // ran on raw grey crops; normalising darkens the card's guilloche
    // background into extra components that merge into the digit row
    // (17 comps instead of 14 on card2). The DOB-box reader stretches
    // contrast internally, where it is needed.
    return sharp(input)
      .rotate()
      .extract({ left: 0, top: bandTop, width: w, height: h - bandTop })
      .resize({ width: 1600, withoutEnlargement: true, kernel: 'lanczos3' })
      .greyscale()
      .png()
      .toBuffer();
  } catch (err) {
    if (err instanceof PreprocessError) throw err;
    throw new PreprocessError(
      'UNREADABLE_IMAGE',
      'Could not read this image file — it may be corrupt. Please retake the photo.'
    );
  }
}
