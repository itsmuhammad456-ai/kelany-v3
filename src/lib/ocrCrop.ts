/**
 * ocrCrop — pure crop geometry + the canvas crop, dependency-free.
 *
 * Kept in a plain `.ts` module (no JSX, no React) so the geometry is
 * unit-testable under plain `node --test` (tests/ocr-crop.test.ts) and
 * reusable by OcrCropper.tsx, which is only a thin pointer-event shell.
 *
 * No automatic edge detection lives here: it was judged not reliable
 * enough for real card photos (glare, tilted cards, busy desk
 * backgrounds), and a wrong auto-box is worse than a manual one.
 */

export interface CropRect {
  /** Natural-image pixels (not displayed pixels). */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Smallest side a crop rectangle may have, in natural pixels. */
export const CROP_MIN_SIZE = 40;
/** Longest side of the cropped image sent to the server. */
export const CROP_MAX_LONG_SIDE = 1600;
/** JPEG quality of the cropped image. */
export const CROP_JPEG_QUALITY = 0.9;
/** Standard ID-card aspect (ISO/IEC 7810 ID-1: 85.6 × 53.98 mm). */
export const ID_CARD_RATIO = 85.6 / 53.98;

export function clampCropRect(r: CropRect, imgW: number, imgH: number, min = CROP_MIN_SIZE): CropRect {
  const w = Math.min(Math.max(r.w, min), imgW);
  const h = Math.min(Math.max(r.h, min), imgH);
  const x = Math.min(Math.max(r.x, 0), Math.max(0, imgW - w));
  const y = Math.min(Math.max(r.y, 0), Math.max(0, imgH - h));
  return { x, y, w, h };
}

export function moveCropRect(r: CropRect, dx: number, dy: number, imgW: number, imgH: number): CropRect {
  return clampCropRect({ ...r, x: r.x + dx, y: r.y + dy }, imgW, imgH);
}

export type CropHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export function resizeCropRect(
  r: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  imgW: number,
  imgH: number,
  ratio: number | null
): CropRect {
  let { x, y, w, h } = r;
  if (handle.includes('e')) w += dx;
  if (handle.includes('s')) h += dy;
  if (handle.includes('w')) { x += dx; w -= dx; }
  if (handle.includes('n')) { y += dy; h -= dy; }
  if (ratio) {
    if (handle === 'e' || handle === 'w') {
      h = w / ratio;
      y = r.y + (r.h - h) / 2; // keep vertical centre
    } else if (handle === 'n' || handle === 's') {
      w = h * ratio;
      x = r.x + (r.w - w) / 2; // keep horizontal centre
    } else {
      h = w / ratio; // corner: width drives
    }
    if (handle.includes('w')) x = r.x + r.w - w; // west edge stays put
    if (handle.includes('n')) y = r.y + r.h - h; // north edge stays put
  }
  return clampCropRect({ x, y, w, h }, imgW, imgH);
}

/** Output pixel size for a crop rectangle, capped at a max long side, never upscaled. */
export function computeCropOutputSize(rect: CropRect, maxLongSide = CROP_MAX_LONG_SIDE): { width: number; height: number } {
  const scale = Math.min(1, maxLongSide / Math.max(rect.w, rect.h));
  return {
    width: Math.max(1, Math.round(rect.w * scale)),
    height: Math.max(1, Math.round(rect.h * scale))
  };
}

/**
 * Crop `source` to `rect` on a canvas and return a JPEG blob.
 * Synchronous canvas work, but the image is at most 1600px on its long
 * side, so it stays well under a frame budget on weak devices.
 */
export async function cropImageBlob(
  source: Blob,
  rect: CropRect,
  maxLongSide = CROP_MAX_LONG_SIDE,
  quality = CROP_JPEG_QUALITY
): Promise<{ blob: Blob; width: number; height: number }> {
  const bmp = await createImageBitmap(source);
  try {
    const r = clampCropRect(rect, bmp.width, bmp.height);
    const { width, height } = computeCropOutputSize(r, maxLongSide);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas unavailable');
    ctx.drawImage(bmp, r.x, r.y, r.w, r.h, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob) throw new Error('crop encode failed');
    return { blob, width, height };
  } finally {
    bmp.close();
  }
}
