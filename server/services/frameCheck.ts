// Frame check for live camera capture (auto-capture track, 2026-12-07).
//
// A camera snapshot is judged BEFORE the expensive OCR run: the card
// must be found, lit, straight, unclipped and big enough that its
// digits are readable. The check is advisory for the receptionist —
// the verdict names the specific problem so the retake fixes it —
// never a hard block (the modal always offers "use this photo anyway").
//
// The classifier is pure (unit-testable); checkFrame runs the Paddle
// text-box detection (already trusted by the scan path) plus a cheap
// brightness read inside the detected card region. No Tesseract, no DB
// write, nothing is stored — the caller deletes the uploaded snapshot.
//
// Thresholds, calibrated 2026-12-07 on the 6 scored real fronts +
// synthetic bad variants (far / tilted 25 deg / clipped / dark / blur):
//   fronts:      area 0.21-0.95, |angle| <= 4.1 deg, aspect 1.21-1.62,
//                digit height 29-88px at a 1280px snapshot, card mean 181
//   far (50%):   area 0.101, digit height ~20px -> TOO_FAR
//   tilted 25:   angle 20.7 deg, area 0.079 -> TILTED
//   clipped 20%: aspect 1.10, score 0.53 -> CLIPPED (a 10% clip at
//                aspect 1.26 is NOT caught — accepted limitation: the
//                name still reads and the number comes back missing,
//                never wrong)
//   dark (0.45): card mean 82, area 0.038 -> TOO_DARK
//   blur sigma3: still detected (area 0.375, score 0.82) — mild blur
//                is left to the client-side sharpness hint, not a verdict
//   corner-at-frame-edge alone is NOT a clip signal: the detector's
//   10% margin expansion clamps 4/6 good fronts to the frame edge.
//   A clip needs BOTH an edge-touching corner AND a narrow aspect.
import sharp from 'sharp';
import { detectDocumentQuads, type DetectedQuad } from './cardDetect.ts';

export type FrameVerdict = 'GOOD' | 'NO_CARD' | 'TOO_DARK' | 'TILTED' | 'TOO_FAR' | 'CLIPPED';

export interface FrameCheckResult {
  verdict: FrameVerdict;
  /** Largest detected quad (relative 0..1 corners) or null. */
  quad: DetectedQuad | null;
  /** How many document quads the detector found (fragments included). */
  quads: number;
  areaFrac: number | null;
  score: number | null;
  boxCount: number;
  /** Top-edge tilt in degrees (0 = level). */
  angleDeg: number | null;
  /** Quad aspect (long/short edge). */
  aspect: number | null;
  /** Estimated national-number digit height, as a fraction of the
   *  image's LONG side. */
  digitHeightFrac: number | null;
  /** Mean luminance (0..255) inside the detected card region. */
  cardBrightness: number | null;
  ms: number;
  /** Arabic reason when the snapshot itself is unusable (corrupt /
   *  absurd dimensions) — QA 2026-12-26: never a silent NO_CARD. */
  messageAr?: string;
}

/** Calibrated thresholds (see the header comment for the measurements). */
export const FRAME_CHECK = {
  /** A card tilted more than this is a retake, not a flatten job. */
  maxTiltDeg: 15,
  /** Digits below ~22px at a 1280px snapshot (WA0003's 15px digits
   *  never read) — expressed as a fraction of the image's LONG side
   *  so the check is independent of snapshot size AND orientation:
   *  a portrait snapshot is 899px wide but 1599px tall, and dividing
   *  by the width there would let a 20px-digit "far" card pass. */
  minDigitHeightFrac: 22 / 1280,
  /** Mean luminance inside the card region below this is too dark. */
  minCardBrightness: 100,
  /** A quad narrower than this (with an edge-touching corner) is cut. */
  minClippedAspect: 1.15,
  /** A corner this close to the frame border counts as touching it. */
  edgeEps: 0.005,
  /** National-number digits are ~3.5mm tall on the 54mm card side. */
  digitHeightRatio: 3.5 / 54,
} as const;

export interface ClassifyFrameInput {
  quad: DetectedQuad | null;
  quads: number;
  /** Mean luminance inside the card region (null when no quad). */
  cardBrightness: number | null;
  /** Snapshot width in pixels. */
  imageWidth: number;
  /** Snapshot height in pixels (vertical edges scale by it; digit
   *  height is normalised by the long side). */
  imageHeight: number;
}

function quadGeometry(quad: DetectedQuad, imageWidth: number, imageHeight: number) {
  const [tl, tr, br, bl] = quad.quad;
  const edge = (a: [number, number], b: [number, number]) =>
    Math.hypot((b[0] - a[0]) * imageWidth, (b[1] - a[1]) * imageHeight);
  const top = edge(tl, tr);
  const right = edge(tr, br);
  const bottom = edge(br, bl);
  const left = edge(bl, tl);
  const wPx = (top + bottom) / 2;
  const hPx = (left + right) / 2;
  const aspect = Math.max(wPx, hPx) / (Math.min(wPx, hPx) || 1);
  const angleDeg = (Math.atan2(tr[1] - tl[1], tr[0] - tl[0]) * 180) / Math.PI;
  // Digit height scales with the card's SHORT side (54mm): a card
  // photographed sideways still has its digits on the short side.
  // Normalised by the LONG side (a portrait snapshot is 899px wide
  // but 1599px tall — dividing by the width would let a 20px-digit
  // "far" card pass, measured 2026-12-07).
  const shortSidePx = Math.min(wPx, hPx);
  const digitHeightFrac = (shortSidePx * FRAME_CHECK.digitHeightRatio) / Math.max(imageWidth, imageHeight);
  const touchesEdge = quad.quad.some(
    ([x, y]) => x < FRAME_CHECK.edgeEps || x > 1 - FRAME_CHECK.edgeEps || y < FRAME_CHECK.edgeEps || y > 1 - FRAME_CHECK.edgeEps
  );
  return { aspect, angleDeg, digitHeightFrac, touchesEdge };
}

/**
 * Pure verdict from detection geometry. Order is deliberate: darkness
 * explains a tiny quad, tilt explains a small tilted quad, and a clip
 * explains a narrow one — each earlier verdict is the truer cause of
 * the later symptoms.
 */
export function classifyFrame(input: ClassifyFrameInput): Omit<FrameCheckResult, 'ms'> {
  const { quad, quads, cardBrightness, imageWidth, imageHeight } = input;
  const base = {
    quad,
    quads,
    areaFrac: quad?.areaFrac ?? null,
    score: quad?.score ?? null,
    boxCount: quad?.boxCount ?? 0,
    angleDeg: null as number | null,
    aspect: null as number | null,
    digitHeightFrac: null as number | null,
    cardBrightness,
  };
  if (!quad) return { ...base, verdict: 'NO_CARD' };
  const g = quadGeometry(quad, imageWidth, imageHeight);
  const out = { ...base, angleDeg: g.angleDeg, aspect: g.aspect, digitHeightFrac: g.digitHeightFrac };
  if (cardBrightness !== null && cardBrightness < FRAME_CHECK.minCardBrightness) {
    return { ...out, verdict: 'TOO_DARK' };
  }
  if (Math.abs(g.angleDeg) > FRAME_CHECK.maxTiltDeg) return { ...out, verdict: 'TILTED' };
  if (g.touchesEdge && g.aspect < FRAME_CHECK.minClippedAspect) return { ...out, verdict: 'CLIPPED' };
  if (g.digitHeightFrac < FRAME_CHECK.minDigitHeightFrac) return { ...out, verdict: 'TOO_FAR' };
  return { ...out, verdict: 'GOOD' };
}

/**
 * Run the frame check on a snapshot buffer. Never throws: an
 * undecodable image or a detection failure is NO_CARD, not an error.
 */
export async function checkFrame(image: Buffer): Promise<FrameCheckResult> {
  const t0 = Date.now();
  const fail = (verdict: FrameVerdict, messageAr?: string): FrameCheckResult => ({
    ...(messageAr ? { messageAr } : {}),
    verdict,
    quad: null,
    quads: 0,
    areaFrac: null,
    score: null,
    boxCount: 0,
    angleDeg: null,
    aspect: null,
    digitHeightFrac: null,
    cardBrightness: null,
    ms: Date.now() - t0,
  });
  try {
    const meta = await sharp(image).metadata();
    let W = meta.width || 0;
    let H = meta.height || 0;
    if (!W || !H) return fail('NO_CARD', 'الصورة تالفة أو غير مقروءة — صوّر البطاقة من جديد بصيغة JPEG أو PNG.');
    // Size bound (2026-12-23): a 12000x9000 snapshot took 11.2 s and
    // 511 MB here (synthetic measurement) — the route's 8 s timeout
    // fires but the work keeps burning behind it. Detection geometry
    // is relative, so downscale oversized snapshots once; absurd pixel
    // counts are NO_CARD, never a decode bomb.
    if (W * H > 64_000_000) return fail('NO_CARD', 'أبعاد الصورة ضخمة جدًا — صوّر البطاقة بدقة عادية وحاول تاني.');
    if (Math.max(W, H) > 2000) {
      image = await sharp(image)
        .rotate()
        .resize({ width: 2000, height: 2000, fit: 'inside', kernel: 'lanczos3' })
        .jpeg({ quality: 90 })
        .toBuffer();
      const m2 = await sharp(image).metadata();
      W = m2.width || W;
      H = m2.height || H;
    }
    const quads = await detectDocumentQuads(image);
    const quad = quads[0] ?? null;
    let cardBrightness: number | null = null;
    if (quad) {
      // Mean luminance inside the card region (AABB of the quad).
      // A dark background with a bright card still passes: only the
      // card's own light matters.
      const xs = quad.quad.map((p) => p[0]);
      const ys = quad.quad.map((p) => p[1]);
      const left = Math.max(0, Math.floor(Math.min(...xs) * W));
      const top = Math.max(0, Math.floor(Math.min(...ys) * H));
      const right = Math.min(W, Math.ceil(Math.max(...xs) * W));
      const bottom = Math.min(H, Math.ceil(Math.max(...ys) * H));
      if (right > left && bottom > top) {
        const stats = await sharp(image)
          .extract({ left, top, width: right - left, height: bottom - top })
          .greyscale()
          .stats();
        cardBrightness = stats.channels[0]?.mean ?? null;
      }
    }
    const verdict = classifyFrame({ quad, quads: quads.length, cardBrightness, imageWidth: W, imageHeight: H });
    return { ...verdict, ms: Date.now() - t0 };
  } catch {
    return fail('NO_CARD', 'الصورة تالفة أو غير مقروءة — صوّر البطاقة من جديد بصيغة JPEG أو PNG.');
  }
}
