// MRZ band location on a FLATTENED document page (mrzBand.ts).
//
// Problem: the MRZ second pass used to crop the bottom 35% of the FULL
// photo (`cropMrzBand` in ocrPreprocess.ts). On a tilted phone photo the
// passport is small and slanted inside the frame, so that band is not
// the MRZ band at all — the real-20 test detected MRZ in only 1/11
// passports. Once the page is flattened (perspectiveService) the page
// fills the frame, but the band still has to be located from the MRZ
// strip itself, not from a fixed fraction of the frame.
//
// Method 'det' (primary): run the Paddle DBNet detector
// (`getPaddleEngine().detectBoxes`, detection-only, no recognition)
// and look for long horizontal lines in the bottom 45% of the page:
// MRZ lines are wide (> 40% of the page width) and flat
// (width/height > 6), one or two of them at a close y. The union of
// those lines, expanded by a ~12% margin, is the band.
// Method 'geometric' (fallback): no qualifying boxes, or detection
// failed — reuse the existing `cropMrzBand` (bottom 35%) instead of
// re-implementing it. Detection failure never throws here; only a
// failure of the geometric fallback itself throws (the caller handles
// that as a scan failure).
//
// No network, no real-person data: the only model touched is the
// bundled det-v3.onnx already on disk.
import sharp from 'sharp';
import { getPaddleEngine, type Point, type Quad } from './paddleOcrEngine.ts';
import { cropMrzBand } from './ocrPreprocess.ts';

export type MrzBandMethod = 'det' | 'geometric';

export interface MrzBandResult {
  /** Greyscale + normalised PNG of the band, resized to width 2200
   *  (same post-processing as `cropMrzBand`). */
  crop: Buffer;
  method: MrzBandMethod;
  /** Top edge of the band as a fraction of the page height. */
  bandTopFrac: number;
}

/** Fraction of the page height that counts as "the bottom" for the
 *  detection search. The geometric fallback uses the bottom 35%. */
export const MRZ_DET_SEARCH_TOP_FRAC = 0.55;
/** Geometric fallback band top (bottom 35%) — mirrors `cropMrzBand`. */
export const MRZ_GEOMETRIC_TOP_FRAC = 0.65;
/** A qualifying MRZ line must be wider than this fraction of the page. */
const MIN_LINE_WIDTH_FRAC = 0.4;
/** A qualifying MRZ line must be flatter than this width/height ratio. */
const MIN_LINE_ASPECT = 6;
/** Lines whose centres are within this multiple of the line height
 *  belong to the same MRZ strip (1 or 2 lines). */
const LINE_GROUP_TOLERANCE = 1.5;
/** Margin added around the union of the qualifying lines (fraction
 *  of the union's own width / height per side). */
const BAND_MARGIN_FRAC = 0.12;
/** At most this many qualifying lines form the band (the MRZ strip
 *  is 1-2 lines; when more qualify, keep the bottom-most ones). */
const MAX_BAND_LINES = 2;

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface BoxGeom {
  /** Axis-aligned bounds (used for the final union rect only). */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Centre of the quad (mean of the four corners). */
  centerX: number;
  centerY: number;
  /** Rotation-invariant sizes: top-edge and left-edge lengths of the
   *  quad. A tilted line's AABB height is inflated by
   *  width x sin(angle) (~125 px for a 1430 px line at 5 deg), so the
   *  AABB must NOT be used for the aspect / line-height tests. */
  edgeWidth: number;
  edgeHeight: number;
}

function quadGeom(quad: Quad): BoxGeom {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of quad) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    cx += x;
    cy += y;
  }
  const [tl, tr, _br, bl] = quad;
  const dist = (a: Point, b: Point): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return {
    minX,
    minY,
    maxX,
    maxY,
    centerX: cx / 4,
    centerY: cy / 4,
    edgeWidth: dist(tl, tr),
    edgeHeight: dist(tl, bl)
  };
}

/**
 * Pure geometry: find the MRZ band rectangle from DBNet boxes, or
 * null when no qualifying MRZ lines exist. Exported so the geometry
 * can be unit-tested without loading the ONNX engine.
 *
 * A box is a candidate when its centre lies in the bottom 45% of the
 * page. Candidates are grouped into lines by centre-y (within
 * ~1.5x the median line height); a line qualifies when its merged
 * width is > 40% of the page width and its aspect is > 6. The band
 * is the union of the bottom-most one or two qualifying lines,
 * expanded by ~12% on every side and clamped inside the page.
 * AABB geometry is used only for the final union rect; the
 * aspect / line-height tests use the quad's rotation-invariant edge
 *  lengths, so a slightly tilted strip (~5 deg) still qualifies.
 */
export function findMrzBandRect(boxes: Quad[], pageWidth: number, pageHeight: number): CropRect | null {
  if (!boxes.length || !pageWidth || !pageHeight) return null;
  const searchTop = pageHeight * MRZ_DET_SEARCH_TOP_FRAC;
  const candidates = boxes
    .map(quadGeom)
    .filter((b) => b.centerY >= searchTop && b.edgeWidth > 0 && b.edgeHeight > 0);
  if (!candidates.length) return null;

  const heights = candidates.map((b) => b.edgeHeight).sort((a, b) => a - b);
  const medianHeight = heights[Math.floor(heights.length / 2)];
  const tolerance = Math.max(LINE_GROUP_TOLERANCE * medianHeight, 8);

  // Group into lines by centre-y (running mean of the line's centres).
  const sorted = [...candidates].sort((a, b) => a.centerY - b.centerY);
  const lines: { boxes: BoxGeom[]; meanY: number }[] = [];
  for (const box of sorted) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(box.centerY - line.meanY) <= tolerance) {
      line.boxes.push(box);
      line.meanY = line.boxes.reduce((s, b) => s + b.centerY, 0) / line.boxes.length;
    } else {
      lines.push({ boxes: [box], meanY: box.centerY });
    }
  }

  // A line qualifies when it is long and flat: its horizontal span
  // is > 40% of the page width and span / glyph height is > 6. The
  // span is the AABB span (a tilted line spans almost its full edge
  // width); the thickness is the quad edge height (tilt-invariant).
  const qualifying = lines
    .map((line) => {
      const minX = Math.min(...line.boxes.map((b) => b.minX));
      const minY = Math.min(...line.boxes.map((b) => b.minY));
      const maxX = Math.max(...line.boxes.map((b) => b.maxX));
      const maxY = Math.max(...line.boxes.map((b) => b.maxY));
      const span = maxX - minX;
      const thickness = Math.max(...line.boxes.map((b) => b.edgeHeight));
      return { minX, minY, maxX, maxY, centerY: line.meanY, span, thickness };
    })
    .filter((m) => m.span > MIN_LINE_WIDTH_FRAC * pageWidth && m.span / Math.max(m.thickness, 1) > MIN_LINE_ASPECT);
  if (!qualifying.length) return null;

  // Keep the bottom-most one or two qualifying lines (the MRZ strip
  // sits at the very bottom of the page).
  const bandLines = qualifying.sort((a, b) => b.centerY - a.centerY).slice(0, MAX_BAND_LINES);
  const union = {
    minX: Math.min(...bandLines.map((b) => b.minX)),
    minY: Math.min(...bandLines.map((b) => b.minY)),
    maxX: Math.max(...bandLines.map((b) => b.maxX)),
    maxY: Math.max(...bandLines.map((b) => b.maxY))
  };
  const unionW = union.maxX - union.minX;
  const unionH = union.maxY - union.minY;
  const left = Math.max(0, Math.floor(union.minX - BAND_MARGIN_FRAC * unionW));
  const top = Math.max(0, Math.floor(union.minY - BAND_MARGIN_FRAC * unionH));
  const right = Math.min(pageWidth, Math.ceil(union.maxX + BAND_MARGIN_FRAC * unionW));
  const bottom = Math.min(pageHeight, Math.ceil(union.maxY + BAND_MARGIN_FRAC * unionH));
  if (right - left < 1 || bottom - top < 1) return null;
  return { left, top, width: right - left, height: bottom - top };
}

/** Same post-processing as `cropMrzBand`: extract, resize to width
 *  2200 (no upscale), greyscale, normalise, PNG. */
async function cropAndEnhance(image: Buffer, rect: CropRect): Promise<Buffer> {
  return await sharp(image)
    .rotate()
    .extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })
    .resize({ width: 2200, withoutEnlargement: true, kernel: 'lanczos3' })
    .greyscale()
    .normalise()
    .png()
    .toBuffer();
}

/**
 * Locate the MRZ band on a flattened document page (the page fills
 * the frame). Detection failure never throws — it falls back to the
 * geometric bottom-35% band; only a failure of that fallback throws.
 *
 * NOTE: `detectBoxes` returns coordinates in original image pixel
 * coordinates, and the crop pipeline applies `.rotate()` (EXIF
 * auto-orient) exactly like `cropMrzBand` does — so callers must pass
 * an already-oriented page (the flattening step orients it), as the
 * existing MRZ pass already assumes.
 */
export async function locateMrzBand(image: Buffer): Promise<MrzBandResult> {
  const meta = await sharp(image).metadata();
  const pageWidth = meta.width || 0;
  const pageHeight = meta.height || 0;
  if (!pageWidth || !pageHeight) {
    throw new Error('locateMrzBand: could not read image dimensions');
  }

  try {
    const boxes = await getPaddleEngine().detectBoxes(image);
    const rect = findMrzBandRect(boxes, pageWidth, pageHeight);
    if (rect) {
      const crop = await cropAndEnhance(image, rect);
      return { crop, method: 'det', bandTopFrac: rect.top / pageHeight };
    }
  } catch {
    // Detection failure is not fatal — fall through to geometric.
  }

  // Geometric fallback (bottom 35%), reusing the existing cropper.
  const crop = await cropMrzBand(image);
  return { crop, method: 'geometric', bandTopFrac: MRZ_GEOMETRIC_TOP_FRAC };
}
