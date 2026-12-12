// Unwarped number-strip crop for the v9 digit reader (OCR depth-2 track, 2026-12-04).
//
// Problem: on tilted phone photos the digit reader abstains on the
// FLATTENED strip — the perspective warp's bilinear resampling blurs
// the glyphs just past the template MSE gate (coordinator diagnostic
// on a synthetic phone photo: flattened+upscaled MSE 0.1215 vs the
// 0.10 gate, 12/14 agree — a near miss, safely abstained, never wrong).
// A rotation is a rigid transform: it preserves glyph shape, while a
// perspective warp stretches it anisotropically (foreshortening), so
// the same glyphs match their templates better unwarped.
//
// Fix: after cardDetect returns the quad, inverse-map the strip zone
// (bottom 45% of the card — the exact zone cropIdStripBand implements)
// through the quad into ORIGINAL photo coordinates, crop it from the
// original photo with NO perspective warp, straighten it with a single
// rigid rotation, and run the digit reader on that crop. The flattened
// strip stays as the fallback: both reads are compared and the better
// one wins (see pickBetterDigitRead). The 0.10 MSE gate is UNCHANGED
// (ablation 2026-12-04: outcomes identical at 0.08–0.20 — the gate is
// not the binding constraint, and no gate change is made here).
//
// Coordinate convention (same as cardDetect/flattenQuad): the quad is
// in STORED orientation (no EXIF rotation — detectBoxes and
// flattenQuad both decode without it), so the crop here also works on
// stored pixels (no .rotate() before extract).
//
// cropUnwarpedStrip throws on bad geometry (like flattenQuad) — the
// caller treats a failure as "no unwarped strip" and the flattened
// path stands, exactly as a detection failure does.
import sharp from 'sharp';
import {
  solveHomography,
  applyHomography,
  relativeToAbsolute,
  type WarpPoint
} from '../../src/lib/perspectiveWarp.ts';
import type { Quad } from './paddleOcrEngine.ts';
import type { DigitReadSummary } from './ocrZones.ts';

/** The strip zone, in card fractions — identical to cropIdStripBand (bottom 45%). */
export const STRIP_TOP_FRAC = 0.55;

/** Convert a relative quad ([tl, tr, br, bl] tuples, 0..1) to WarpPoints. */
function quadToWarpPoints(quad: Quad): WarpPoint[] {
  return quad.map(([x, y]) => ({ x, y }));
}

/**
 * Inverse-map the number-strip rectangle (bottom 45% of the card) from
 * flattened-card coordinates back into ORIGINAL photo pixel coords.
 *
 * The flattened card the pipeline works on is the warp output (flatW0 x
 * flatH0, from quadOutputSize) upscaled to (upW x upH) with fit-inside
 * at the pipeline's working long edge (1600 fast / 2400 accurate).
 * The strip rect is (0, 0.55*upH)..(upW, upH) in upscaled coords; it is
 * downscaled by the upscale factor, then mapped through the homography
 * that the warp used (flat coords -> original photo coords).
 * Returns the 4 strip corners in original-photo pixels, [tl, tr, br, bl].
 */
export function stripQuadInOriginal(
  quadRelative: Quad,
  flatW0: number,
  flatH0: number,
  upW: number,
  upH: number,
  origW: number,
  origH: number
): Quad {
  if (flatW0 <= 0 || flatH0 <= 0 || upW <= 0 || upH <= 0 || origW <= 0 || origH <= 0) {
    throw new Error('unwarpedStrip: bad dimensions for strip mapping');
  }
  const s = upW / flatW0;
  const quadAbs = relativeToAbsolute(quadToWarpPoints(quadRelative), origW, origH);
  const dst: WarpPoint[] = [
    { x: 0, y: 0 },
    { x: flatW0, y: 0 },
    { x: flatW0, y: flatH0 },
    { x: 0, y: flatH0 }
  ];
  const h = solveHomography(quadAbs, dst);
  if (!h) throw new Error('unwarpedStrip: singular homography for strip mapping');
  const rect: WarpPoint[] = [
    { x: 0, y: STRIP_TOP_FRAC * upH },
    { x: upW, y: STRIP_TOP_FRAC * upH },
    { x: upW, y: upH },
    { x: 0, y: upH }
  ];
  return rect.map((p) => {
    const q = applyHomography(h, p.x / s, p.y / s);
    return [q.x, q.y] as [number, number];
  }) as Quad;
}

/** Top-edge angle of a quad, in degrees (+ = slopes down to the right, y-down coords). */
export function stripTopEdgeAngleDeg(corners: Quad): number {
  const [tl, tr] = corners;
  return (Math.atan2(tr[1] - tl[1], tr[0] - tl[0]) * 180) / Math.PI;
}

/**
 * Crop the number strip from the ORIGINAL photo without perspective
 * flattening: axis-aligned bounding box of the inverse-mapped strip
 * quad (a pure pixel crop — no resampling), straightened with ONE
 * rigid rotation by the strip's top-edge angle, then greyscale PNG
 * (same as cropIdStripBand, except the width is the native AABB width
 * capped at 1600 — the reader normalizes glyph scale, and upscaling
 * a 766px strip to 1600 would add no information).
 * Throws on bad geometry / undecodable image (caller falls back to
 * the flattened strip).
 */
export async function cropUnwarpedStrip(
  photo: Buffer,
  quadRelative: Quad,
  flatW0: number,
  flatH0: number,
  upW: number,
  upH: number
): Promise<Buffer> {
  const meta = await sharp(photo).metadata();
  const origW = meta.width || 0;
  const origH = meta.height || 0;
  if (!origW || !origH) throw new Error('unwarpedStrip: could not read image dimensions');
  const corners = stripQuadInOriginal(quadRelative, flatW0, flatH0, upW, upH, origW, origH);
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const x1 = Math.min(origW, Math.ceil(Math.max(...xs)));
  const y1 = Math.min(origH, Math.ceil(Math.max(...ys)));
  const aabbW = x1 - x0;
  const aabbH = y1 - y0;
  if (aabbW < 10 || aabbH < 10) throw new Error('unwarpedStrip: strip region too small');
  const aabb = await sharp(photo)
    .extract({ left: x0, top: y0, width: aabbW, height: aabbH })
    .png()
    .toBuffer();
  const angleDeg = stripTopEdgeAngleDeg(corners);
  // A straight strip needs no rotation (and no pointless resample).
  if (Math.abs(angleDeg) < 0.25) {
    return await sharp(aabb)
      .resize({ width: 1600, withoutEnlargement: true, kernel: 'lanczos3' })
      .greyscale()
      .png()
      .toBuffer();
  }
  // Rigid rotation by -angle (sharp rotate: + = clockwise visually).
  // Rotate first, then read the ACTUAL output size — the mapping from
  // original to rotated coords is about the two centres, and a 1px
  // rounding difference in the predicted size must not clip the strip.
  const rotated = await sharp(aabb).rotate(-angleDeg, { background: '#ffffff' }).png().toBuffer();
  const rmeta = await sharp(rotated).metadata();
  const newW = rmeta.width || 0;
  const newH = rmeta.height || 0;
  if (!newW || !newH) throw new Error('unwarpedStrip: could not read rotated image dimensions');
  const a = (-angleDeg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const cx = aabbW / 2;
  const cy = aabbH / 2;
  const ncx = newW / 2;
  const ncy = newH / 2;
  const mapped = corners.map(([px, py]) => {
    const dx = px - x0 - cx;
    const dy = py - y0 - cy;
    return { x: ncx + dx * cos - dy * sin, y: ncy + dx * sin + dy * cos };
  });
  const mx0 = Math.max(0, Math.floor(Math.min(...mapped.map((p) => p.x)) - 2));
  const my0 = Math.max(0, Math.floor(Math.min(...mapped.map((p) => p.y)) - 2));
  const mx1 = Math.min(newW, Math.ceil(Math.max(...mapped.map((p) => p.x)) + 2));
  const my1 = Math.min(newH, Math.ceil(Math.max(...mapped.map((p) => p.y)) + 2));
  if (mx1 - mx0 < 10 || my1 - my0 < 10) throw new Error('unwarpedStrip: rotated strip region too small');
  return await sharp(rotated)
    .extract({ left: mx0, top: my0, width: mx1 - mx0, height: my1 - my0 })
    .resize({ width: 1600, withoutEnlargement: true, kernel: 'lanczos3' })
    .greyscale()
    .png()
    .toBuffer();
}

/**
 * Pick the better of the flattened-strip and unwarped-strip digit
 * reads. Both reads already passed (or failed) the full v9 decision
 * inside readIdStrip — gate 0.10, unofficial mod-11 checksum as a
 * reject-only gate, structure + DOB cross-check — so this choice can
 * never admit a number the reader itself rejected; it only chooses
 * between two fully-gated reads.
 * - A passing read beats an abstention (either side).
 * - Both passing: the lower mean template MSE wins (tie -> flattened,
 *   the incumbent path).
 * - Neither passing: flattened (the incumbent behaviour; the merge may
 *   still fall back to the Paddle strip reading, and the diagnostics
 *   record both abstentions).
 */
export function pickBetterDigitRead(
  flat: DigitReadSummary | null,
  unwarped: DigitReadSummary | null
): { read: DigitReadSummary | null; source: 'flattened' | 'unwarped' } {
  const flatPass = flat !== null && flat.number !== null;
  const unwarpedPass = unwarped !== null && unwarped.number !== null;
  if (unwarpedPass && !flatPass) return { read: unwarped, source: 'unwarped' };
  if (flatPass && !unwarpedPass) return { read: flat, source: 'flattened' };
  if (flatPass && unwarpedPass) {
    if (unwarped!.meanMse < flat!.meanMse) return { read: unwarped, source: 'unwarped' };
    return { read: flat, source: 'flattened' };
  }
  return { read: flat, source: 'flattened' };
}
