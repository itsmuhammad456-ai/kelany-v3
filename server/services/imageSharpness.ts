// Image sharpness diagnostic — a TypeScript port of V2's
// `image_sharpness_score` (nid_path.py): Laplacian variance < 25.0, or
// min(width, height) < 600, means the photo is too soft.
//
// Diagnostic ONLY: a soft photo never fails or blocks a scan. The
// caller surfaces a 'retake the photo' hint in the scan response
// (warnings + diagnostics); the user still gets whatever the engines
// could read.
//
// No OpenCV in this codebase: sharp supplies the greyscale pixels and
// the Laplacian is computed in plain JS over the raw buffer — the same
// population variance cv2.Laplacian(CV_64F).var() computes. The long
// edge is capped at 4000 px (a <1% scale change on the largest
// realistic phone photos) to bound the JS loop.
import sharp from 'sharp';

export interface ImageSharpness {
  /** False when the image could not be decoded at all. */
  ok: boolean;
  /** Laplacian variance (V2's `laplacian_var`). */
  laplacianVar: number;
  width: number;
  height: number;
  /** laplacianVar < 25.0, or min(width, height) < 600 (V2's rule). */
  tooSoft: boolean;
}

/** V2's soft threshold, tuned for ID cards (prior Owner FAIL ~7-12). */
export const SHARPNESS_LAPLACIAN_MIN = 25.0;
/** V2's minimum-dimension rule. */
export const SHARPNESS_MIN_DIMENSION = 600;
/** Long-edge cap for the JS Laplacian loop (see header note). */
const SHARPNESS_MAX_LONG_EDGE = 4000;

export async function imageSharpnessScore(image: Buffer): Promise<ImageSharpness> {
  try {
    const { data, info } = await sharp(image)
      .rotate()
      .resize({
        width: SHARPNESS_MAX_LONG_EDGE,
        height: SHARPNESS_MAX_LONG_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
        kernel: 'lanczos3'
      })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const w = info.width;
    const h = info.height;
    if (!w || !h || data.length < w * h) {
      return { ok: false, laplacianVar: 0, width: w || 0, height: h || 0, tooSoft: true };
    }
    // 3x3 Laplacian (up + down + left + right - 4 * centre), interior
    // pixels only; population variance of the result.
    let sum = 0;
    let sumSq = 0;
    let n = 0;
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        const lap = data[i - w] + data[i + w] + data[i - 1] + data[i + 1] - 4 * data[i];
        sum += lap;
        sumSq += lap * lap;
        n++;
      }
    }
    if (!n) return { ok: false, laplacianVar: 0, width: w, height: h, tooSoft: true };
    const mean = sum / n;
    const variance = Math.max(0, sumSq / n - mean * mean);
    const tooSoft =
      variance < SHARPNESS_LAPLACIAN_MIN || Math.min(w, h) < SHARPNESS_MIN_DIMENSION;
    return {
      ok: true,
      laplacianVar: Math.round(variance * 100) / 100,
      width: w,
      height: h,
      tooSoft
    };
  } catch {
    return { ok: false, laplacianVar: 0, width: 0, height: 0, tooSoft: true };
  }
}
