// Image preprocessing for OCR (sharp-based, server-side only).
// Pipeline: auto-orient (EXIF) -> deskew (guarded: only on a clear
// variance peak, see estimateSkewAngle) -> resize (long edge 1600 fast /
// 2400 accurate, Lanczos, never upscale a low-res source) -> grayscale ->
// contrast normalise (LOW-CONTRAST images only, see below) -> despeckle
// (median 3x3) -> adaptive threshold (accurate mode) -> white 20px
// border. Every step is switchable and the applied steps are reported
// so the team can measure what helps.
// preprocessMinimal() is the light alternative used to A/B each step:
// EXIF rotate + resize + greyscale only (no normalise, no median, no
// deskew, no threshold, no border). A step is kept only if it beats the
// minimal variant on measured OCR output. preprocessImage() also takes
// opt-outs ({ skipMedian, skipNormalise }) so a variant run can disable
// one step at a time; the opt-out is recorded in stepsApplied.
// preprocessedLooksBlank() flags a degenerate (blank/white) output so
// the caller can fall back to the near-original instead of scanning
// an image the pipeline erased.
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

export interface PreprocessOptions {
  /** Skip the median(3x3) despeckle — recorded as `median-skipped(opt-out)` in stepsApplied. */
  skipMedian?: boolean;
  /** Skip the contrast normalise even when the probe says the image is
   *  low-contrast — recorded as `normalise-skipped(opt-out)` in stepsApplied. */
  skipNormalise?: boolean;
}

/** Degenerate-output detector (pure function): the pipeline erased the
 *  image when the final greyscale stats are (almost) flat. `stddev < 2`
 *  is flat at any brightness; `mean > 250 && stddev < 5` is a
 *  near-white page with only faint noise left. A healthy card photo has
 *  stddev ~25–70, far from both thresholds. */
export function preprocessedLooksBlank(stats: { mean: number; stddev: number }): boolean {
  return stats.stddev < 2 || (stats.mean > 250 && stats.stddev < 5);
}

export class PreprocessError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export const MIN_LONG_EDGE = 600; // 2026-12-20: 650px real card read fine flagged; attempt beats reject

/**
 * Input-size bound (speed/DoS track 2026-12-23). A 634 KB white JPEG at
 * 12000x9000 (108 MP) took 61.7 s and 737 MB peak RSS through the full
 * pipeline (measured locally, synthetic); a 20000x200 strip took 71.9 s.
 * Nothing downstream reads more than a 2400 px long edge (accurate mode;
 * fast mode 1600, classification 1600, sharpness caps at 4000), so an
 * oversized upload is downscaled ONCE, up front, instead of being
 * decoded at full size by sharpness + card detection + Paddle's raw
 * decode. Above MAX_INPUT_PIXELS the image is rejected outright with a
 * clear Arabic message: the client crop sends ~2000 px, and a >64 MP
 * original is a decompression bomb or a scanner dump, never a reception
 * photo. libvips shrink-on-load makes the JPEG downscale cheap; the
 * pixel cap is what bounds the PNG case.
 */
export const MAX_INPUT_PIXELS = 64_000_000;
export const BOUND_LONG_EDGE = 4000;

/**
 * Dimensions from the file header alone (PNG IHDR / JPEG SOF / WebP
 * VP8*), without decoding a single pixel. A 45-byte PNG header claiming
 * 20000x20000 must be rejected as too large before sharp is asked to
 * touch it — sharp's own metadata() refuses such a file as merely
 * "unreadable", which hides the real reason. Returns null when the
 * header shape is not recognised (sharp metadata then decides).
 */
export function sniffImageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!buf || buf.length < 24) return null;
  // PNG: 8-byte signature, IHDR length+type, then width/height BE.
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width && height ? { width, height } : null;
  }
  // JPEG: walk markers to a start-of-frame (C0-CF except C4/C8/CC).
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = buf.readUInt16BE(i + 5);
        const width = buf.readUInt16BE(i + 7);
        return width && height ? { width, height } : null;
      }
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) return null;
      i += 2 + segLen;
    }
    return null;
  }
  // WebP: RIFF....WEBP + VP8X (24-bit LE dims-1 at 24/27) or VP8L/VP8.
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width, height };
    }
    if (kind === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width, height };
    }
    if (kind === 'VP8 ' && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width && height ? { width, height } : null;
    }
  }
  return null;
}

export interface BoundedInput {
  buffer: Buffer;
  width: number;
  height: number;
  /** True when the upload was downscaled to BOUND_LONG_EDGE. */
  resized: boolean;
}

/**
 * Validate dimensions and downscale an oversized upload before any
 * engine or JS pixel loop touches it. Throws PreprocessError with an
 * Arabic message for a too-small / too-thin / absurdly large image.
 * A metadata failure is UNREADABLE_IMAGE (same contract as the rest of
 * this module) — a header-garbage file must fail here, fast, not inside
 * an engine worker.
 */
export async function boundOcrInputSize(input: Buffer): Promise<BoundedInput> {
  const sniffed = sniffImageDimensions(input);
  if (sniffed && sniffed.width * sniffed.height > MAX_INPUT_PIXELS) {
    throw new PreprocessError(
      'IMAGE_TOO_LARGE',
      `الصورة ضخمة جدًا (${sniffed.width}x${sniffed.height}) — صوّر البطاقة بالكاميرا أو قصّها قبل الرفع.`
    );
  }
  let meta;
  try {
    // Header-only read (no pixel decode), so no limitInputPixels here:
    // with the limit set, metadata() itself throws on a >64 MP header
    // and the caller would see UNREADABLE instead of IMAGE_TOO_LARGE.
    meta = await sharp(input).metadata();
  } catch {
    throw new PreprocessError(
      'UNREADABLE_IMAGE',
      'تعذّرت قراءة ملف الصورة — قد يكون تالفًا. صوّر البطاقة من جديد.'
    );
  }
  const width = meta.width || 0;
  const height = meta.height || 0;
  if (!width || !height) {
    throw new PreprocessError('UNREADABLE_IMAGE', 'تعذّرت قراءة أبعاد الصورة — صوّر البطاقة من جديد.');
  }
  if (width * height > MAX_INPUT_PIXELS) {
    throw new PreprocessError(
      'IMAGE_TOO_LARGE',
      `الصورة ضخمة جدًا (${width}x${height}) — صوّر البطاقة بالكاميرا أو قصّها قبل الرفع.`
    );
  }
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);
  if (longEdge < MIN_LONG_EDGE) {
    throw new PreprocessError(
      'LOW_RESOLUTION_IMAGE',
      `الصورة صغيرة جدًا (${width}x${height}) — قرّب الكاميرا من البطاقة وصوّر من جديد.`
    );
  }
  if (shortEdge < 40) {
    throw new PreprocessError(
      'LOW_RESOLUTION_IMAGE',
      `أبعاد الصورة غير صالحة (${width}x${height}) — صوّر البطاقة كاملة داخل الإطار.`
    );
  }
  if (longEdge <= BOUND_LONG_EDGE) return { buffer: input, width, height, resized: false };
  try {
    const buffer = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize({ width: BOUND_LONG_EDGE, height: BOUND_LONG_EDGE, fit: 'inside', kernel: 'lanczos3' })
      .jpeg({ quality: 90 })
      .toBuffer();
    const outMeta = await sharp(buffer).metadata();
    return { buffer, width: outMeta.width || BOUND_LONG_EDGE, height: outMeta.height || height, resized: true };
  } catch {
    throw new PreprocessError('UNREADABLE_IMAGE', 'تعذّرت قراءة ملف الصورة — قد يكون تالفًا. صوّر البطاقة من جديد.');
  }
}

/**
 * Blank-image probe (2026-12-23): a solid white/black frame burned
 * 16.7-17.7 s of full pipeline locally to return 0% — every engine
 * dutifully read nothing. A 400 px greyscale probe with stddev < 2.5
 * is a blank/solid frame by construction (a real card, even dark or
 * washed out, probes at stddev >= ~19 — see NORMALISE calibration
 * above); the caller returns an honest empty result immediately
 * instead of running five recognitions on nothing. Never throws: a
 * probe failure means "not proven blank", the full pipeline decides.
 */
export async function probeBlankImage(
  input: Buffer
): Promise<{ blank: boolean; mean: number; stddev: number }> {
  try {
    const { data } = await sharp(input)
      .rotate()
      .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (!data.length) return { blank: false, mean: 0, stddev: 0 };
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i];
    const mean = sum / data.length;
    let va = 0;
    for (let i = 0; i < data.length; i++) va += (data[i] - mean) * (data[i] - mean);
    const stddev = Math.sqrt(va / data.length);
    return { blank: stddev < 2.5, mean: Math.round(mean * 10) / 10, stddev: Math.round(stddev * 10) / 10 };
  } catch {
    return { blank: false, mean: 0, stddev: 0 };
  }
}

/** Estimate text-line skew (degrees, + = lines slope down to the right).
 * Returns the full evidence, not just the argmax: the caller must decide
 * whether the peak is real (see the guard in preprocessImageInner).
 * On a straight card the curve peaks sharply at 0 deg (ratio 1.00); on a
 * genuinely skewed card the peak is ~2.5x the 0-deg variance (fixture 03
 * +3 deg: 2.49, fixture 04 -5 deg: 2.60); on a blank / no-signal image
 * every variance is 0 and the argmax is arbitrary (00-blank.png peaked
 * at -5 deg, which used to produce a phantom 5 deg correction). */
function estimateSkewAngle(
  grey: Buffer,
  width: number,
  height: number
): { angle: number; peakVariance: number; zeroVariance: number; minAngle: number } {
  const darkness = (x: number, y: number): number => {
    if (x < 0 || x >= width || y < 0 || y >= height) return 0;
    return 255 - grey[y * width + x];
  };
  let bestAngle = 0;
  let bestVariance = -1;
  let zeroVariance = 0;
  let minAngle = -5;
  let minVariance = Infinity;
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
    if (deg === 0) zeroVariance = variance;
    if (variance > bestVariance) {
      bestVariance = variance;
      bestAngle = deg;
    }
    if (variance < minVariance) {
      minVariance = variance;
      minAngle = deg;
    }
  }
  return { angle: bestAngle, peakVariance: bestVariance, zeroVariance, minAngle };
}

/**
 * Skew guard, calibrated 2026-12-04 on the variance curves of fixtures
 * 00-06, 13 + the two real cards (see ~/workspace/ocr/skew-curve-probe.mjs):
 * a straight card peaks at 0 deg (peak/zero = 1.00), a real skew peaks at
 * 2.49-2.60x, a blank image peaks at 0. A 1.25x prominence requirement
 * sits far from both sides, and the absolute floor kills the no-signal
 * case outright (weakest real signal: fixture 03, peak 5.3M).
 *
 * PHANTOM-PEAK guard (added 2026-12-04, real-20 depth-2 track): on real
 * phone photos the ratio/floor guards above are NOT enough. The variance
 * curve is U-shaped — minimum at (or within 0.5 deg of) 0 deg, rising to
 * BOTH edges — because the probe is dominated by non-text structure
 * (wood grain, card edges, shadows, the golden guilloche), not by text
 * lines. The argmax then lands exactly on the ±5 deg search boundary
 * with a ratio that can exceed even a genuine skew (WA0018: 3.13x,
 * WA0019-1105: 18.44x, vs genuine 2.49-2.60x), and rotating by that
 * phantom ±5 deg erases ALL text (0 chars in 15/20 first passes;
 * forcing ±5 deg on the straight Japan control also reads 0 chars).
 * A genuine skew curve is unimodal — it rises to ONE peak and falls
 * after it, so its MINIMUM sits at a search edge (fixture 03: min +5,
 * fixture 04 whole-photo: min -5, straight cards: min at an edge).
 * A phantom curve's minimum sits INTERIOR (|min| <= 0.5 deg on all 16
 * phantom photos). So a peak is trusted only when the curve minimum is
 * at (within one 0.5-deg step of) a search edge: |minAngle| >= 4.5.
 * Measured on all 20 real photos: old rule deskews 16/20 (15 of them
 * to 0 chars), new rule deskews 0/20; fixtures 03/04 still deskew.
 */
const SKEW_MIN_PEAK_RATIO = 1.25;
const SKEW_MIN_PEAK_VARIANCE = 10_000;
const SKEW_MIN_EDGE_DEG = 4.5;

/**
 * normalise() is applied ONLY to low-contrast images, decided from the
 * stddev of the same 600 px grey probe used for the deskew estimate.
 * Calibrated 2026-12-04 (probe stddev): washed-out photos that NEED the
 * stretch are 19-22 (fixtures 03, 04 — greyscale alone collapses fixture
 * 03 from 6/6 fields to 3/6, normalise restores 5/6); healthy cards are
 * 30-77 (nearest healthy: real card 2 at 30.2). On a healthy card the
 * golden guilloche background gets stretched into noise and text is
 * destroyed (real card 2: conf 53 -> 45, garbage chars 134 -> 169).
 * The >5 floor keeps a near-blank image from having its noise amplified.
 */
const NORMALISE_MAX_STDDEV = 25;
const NORMALISE_MIN_STDDEV = 5;

function greyStddev(grey: Buffer): number {
  let mean = 0;
  for (let i = 0; i < grey.length; i++) mean += grey[i];
  mean /= grey.length;
  let va = 0;
  for (let i = 0; i < grey.length; i++) va += (grey[i] - mean) * (grey[i] - mean);
  return Math.sqrt(va / grey.length);
}

export async function preprocessImage(
  input: Buffer,
  mode: PreprocessMode = 'fast',
  opts: PreprocessOptions = {}
): Promise<PreprocessResult> {
  // DoS guard (WP-1): magic bytes before sharp touches the buffer — a
  // non-image must never reach the decoder or Tesseract. Also converts
  // sharp's raw errors (which leak libvips internals) into typed 400s.
  if (!detectImageFormat(input)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
    );
  }
  try {
    return await preprocessImageInner(input, mode, opts);
  } catch (err) {
    if (err instanceof PreprocessError) throw err;
    throw new PreprocessError(
      'UNREADABLE_IMAGE',
      'تعذّرت قراءة ملف الصورة — قد يكون تالفًا. صوّر البطاقة من جديد.'
    );
  }
}

async function preprocessImageInner(
  input: Buffer,
  mode: PreprocessMode = 'fast',
  opts: PreprocessOptions = {}
): Promise<PreprocessResult> {
  const meta = await sharp(input).metadata();
  const originalWidth = meta.width || 0;
  const originalHeight = meta.height || 0;
  if (!originalWidth || !originalHeight) {
    throw new PreprocessError('UNREADABLE_IMAGE', 'تعذّرت قراءة أبعاد الصورة — صوّر البطاقة من جديد.');
  }
  const longEdge = Math.max(originalWidth, originalHeight);
  if (longEdge < MIN_LONG_EDGE) {
    throw new PreprocessError(
      'LOW_RESOLUTION_IMAGE',
      `الصورة صغيرة جدًا (${originalWidth}x${originalHeight}) — قرّب الكاميرا من البطاقة وصوّر من جديد.`
    );
  }
  const steps: string[] = [];
  const lowResolution = longEdge < 1200;

  // 1. Auto-orient + downscale a grey copy for the deskew estimate and
  // the contrast check (one probe image serves both decisions).
  const greySmall = await sharp(input)
    .rotate()
    .resize({ width: 600, withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const skew = estimateSkewAngle(greySmall.data, greySmall.info.width, greySmall.info.height);
  // Correct ONLY on a clear peak: a straight card's argmax is 0 deg
  // (ratio 1.00) and a blank image's argmax is noise (peak 0) — both
  // used to produce phantom corrections up to 5 deg, and rotating a
  // straight card blurs its text (fixture 01: name + issue/expiry lost
  // at +5 deg). A real skew peaks at ~2.5x the 0-deg variance.
  const peakIsClear =
    skew.peakVariance > SKEW_MIN_PEAK_VARIANCE &&
    skew.peakVariance > skew.zeroVariance * SKEW_MIN_PEAK_RATIO &&
    Math.abs(skew.minAngle) >= SKEW_MIN_EDGE_DEG;
  const angleCorrected =
    peakIsClear && Math.abs(skew.angle) > 0.5 && Math.abs(skew.angle) <= 10 ? -skew.angle : 0;
  if (angleCorrected !== 0) steps.push(`deskew(${(-angleCorrected).toFixed(1)}deg)`);
  // Observability: when the ratio/floor guards passed but the peak was
  // rejected as a U-shaped phantom, say so in the steps — otherwise a
  // "0% on a perfect photo" looks identical to "no skew detected".
  // The condition repeats the old guards exactly, so this step fires
  // ONLY when the min-edge condition is the sole blocker.
  else if (
    skew.peakVariance > SKEW_MIN_PEAK_VARIANCE &&
    skew.peakVariance > skew.zeroVariance * SKEW_MIN_PEAK_RATIO &&
    Math.abs(skew.angle) > 0.5
  ) {
    steps.push('deskew-skipped(u-shaped-curve)');
  }
  // normalise() only for low-contrast probe images (see
  // NORMALISE_MAX_STDDEV): on a healthy card it destroys text.
  const probeStddev = greyStddev(greySmall.data);
  // Opt-outs (variant runs): a skipped step is recorded, never silent.
  // Default (no opts) is unchanged: normalise by probe, median always.
  const applyNormalise =
    !opts.skipNormalise && probeStddev > NORMALISE_MIN_STDDEV && probeStddev < NORMALISE_MAX_STDDEV;
  const applyMedian = !opts.skipMedian;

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
    .greyscale();
  if (applyNormalise) pipeline = pipeline.normalise();
  if (applyMedian) pipeline = pipeline.median(3);
  steps.push(
    'grayscale',
    `resize(long-edge<=${targetLongEdge})`,
    ...(applyNormalise
      ? ['normalise']
      : opts.skipNormalise
        ? ['normalise-skipped(opt-out)']
        : [`normalise-skipped(stddev=${probeStddev.toFixed(1)})`]),
    ...(applyMedian ? ['median(3x3)'] : ['median-skipped(opt-out)'])
  );
  if (mode === 'accurate') {
    pipeline = pipeline.sharpen();
    steps.push('sharpen');
  }
  // 3. White border so edge-touching text is not clipped. Fast mode
  // folds the extend into the main pipeline (2026-12-23): the old shape
  // PNG-encoded the full image, decoded it again, extended, and
  // PNG-encoded a second time — a full extra encode/decode round-trip
  // per scan for identical pixels. Accurate mode still borders AFTER
  // the adaptive threshold (the threshold must not see the border),
  // but in the same encode as the threshold output.
  if (mode !== 'accurate') {
    pipeline = pipeline.extend({ top: 20, bottom: 20, left: 20, right: 20, background: '#ffffff' });
  }

  let out = await pipeline.png().toBuffer();
  const outMeta = await sharp(out).metadata();

  // 4. Adaptive threshold (accurate mode): pixel > local background - 15.
  // Background estimated with a wide blur; computed in JS over raw pixels.
  if (mode === 'accurate') {
    const { data: grey, info } = await sharp(out).greyscale().raw().toBuffer({ resolveWithObject: true });
    const { data: bg } = await sharp(out).greyscale().blur(12).raw().toBuffer({ resolveWithObject: true });
    const bin = Buffer.alloc(grey.length);
    for (let i = 0; i < grey.length; i++) bin[i] = grey[i] > bg[i] - 15 ? 255 : 0;
    out = await sharp(bin, { raw: { width: info.width, height: info.height, channels: 1 } })
      .extend({ top: 20, bottom: 20, left: 20, right: 20, background: '#ffffff' })
      .png()
      .toBuffer();
    steps.push('adaptive-threshold(blur12,C15)');
  }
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
 * Minimal variant for A/B-ing the full pipeline (see header): EXIF
 * auto-orient + resize to the same target long edge + greyscale ONLY —
 * no deskew, no normalise, no median, no sharpen/threshold, no border.
 * If a step in preprocessImage() does not beat this variant on measured
 * OCR output, the step is dropped. Same validation/error contract as
 * preprocessImage()/resizeOnlyImage().
 */
export async function preprocessMinimal(input: Buffer, mode: PreprocessMode = 'fast'): Promise<Buffer> {
  if (!detectImageFormat(input)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
    );
  }
  try {
    const targetLongEdge = mode === 'accurate' ? 2400 : 1600;
    return await sharp(input)
      .rotate()
      .resize({ width: targetLongEdge, height: targetLongEdge, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
      .greyscale()
      .png()
      .toBuffer();
  } catch (err) {
    if (err instanceof PreprocessError) throw err;
    throw new PreprocessError('UNREADABLE_IMAGE', 'تعذّرت قراءة ملف الصورة — قد يكون تالفًا. صوّر البطاقة من جديد.');
  }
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
      'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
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
    throw new PreprocessError('UNREADABLE_IMAGE', 'تعذّرت قراءة ملف الصورة — قد يكون تالفًا. صوّر البطاقة من جديد.');
  }
}

/** Crop the MRZ band (bottom 25% of the image) for a tight second pass. */
export async function cropMrzBand(input: Buffer): Promise<Buffer> {
  if (!detectImageFormat(input)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
    );
  }
  try {
    return await cropMrzBandInner(input);
  } catch (err) {
    if (err instanceof PreprocessError) throw err;
    throw new PreprocessError(
      'UNREADABLE_IMAGE',
      'تعذّرت قراءة ملف الصورة — قد يكون تالفًا. صوّر البطاقة من جديد.'
    );
  }
}

async function cropMrzBandInner(input: Buffer): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new PreprocessError('UNREADABLE_IMAGE', 'تعذّرت قراءة أبعاد الصورة — صوّر البطاقة من جديد.');
  const bandTop = Math.floor(h * 0.65);
  return await sharp(input)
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
      'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
    );
  }
  try {
    const meta = await sharp(input).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (!w || !h) throw new PreprocessError('UNREADABLE_IMAGE', 'تعذّرت قراءة أبعاد الصورة — صوّر البطاقة من جديد.');
    const bandTop = Math.floor(h * 0.55);
    // NOTE: no .normalise() here, unlike cropMrzBand. The v9 evaluation
    // ran on raw grey crops; normalising darkens the card's guilloche
    // background into extra components that merge into the digit row
    // (17 comps instead of 14 on card2). The DOB-box reader stretches
    // contrast internally, where it is needed.
    return await sharp(input)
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
      'تعذّرت قراءة ملف الصورة — قد يكون تالفًا. صوّر البطاقة من جديد.'
    );
  }
}
