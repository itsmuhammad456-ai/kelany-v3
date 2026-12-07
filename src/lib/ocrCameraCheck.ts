// Cheap client-side frame metrics for live camera capture
// (auto-capture track, 2026-12-07).
//
// Runs on a ~160px grayscale thumbnail every ~200ms — no CV library,
// no heavy work on the weak reception device. The server's frame check
// is the authority on the snapshot; these metrics only decide WHEN to
// take it (card steady inside the guide frame, lit, not blurry).
//
// DOM-free pure math (importable from node tests): callers pass a
// grayscale Uint8 array + dimensions + the guide rect in the same
// coordinate space.
//
// Calibrated 2026-12-07 on one real front photo (160px gray):
//   brightness: sharp 181-191, dark (0.45x) 78-82  -> dark < 100
//   laplacian variance: sharp 261, blur sigma3 99, dark 42 -> soft < 70
//   frame diff (mean abs, 0-255): identical 0.00, 2px shift 1.21,
//   10px shift 4.29 -> stable < 2.0 sustained ~1s (5 ticks x 200ms)

export const ID_CARD_ASPECT = 85.6 / 54; // Egyptian national ID
export const PASSPORT_ASPECT = 125 / 88; // TD3 passport
export const MARRIAGE_CERT_ASPECT = 210 / 297; // A4 portrait

export type OcrCameraTemplate = 'EGY_ID_FRONT' | 'EGY_ID_BACK' | 'PASSPORT' | 'MARRIAGE_CERT' | 'GENERIC_ID';

/** Guide-frame aspect for the document template being scanned. */
export function guideAspectForTemplate(templateId: OcrCameraTemplate): number {
  switch (templateId) {
    case 'PASSPORT':
      return PASSPORT_ASPECT;
    case 'MARRIAGE_CERT':
      return MARRIAGE_CERT_ASPECT;
    default:
      return ID_CARD_ASPECT;
  }
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Centered guide rectangle for a document of the given aspect inside
 * a frame of (frameW x frameH). The frame fills 86% of the frame
 * width (or height for portrait documents), leaving a margin so the
 * card's edges never touch the photo's edges.
 */
export function guideRect(frameW: number, frameH: number, aspect: number): Rect {
  const FILL = 0.86;
  let w = frameW * FILL;
  let h = w / aspect;
  if (h > frameH * FILL) {
    h = frameH * FILL;
    w = h * aspect;
  }
  return { x: (frameW - w) / 2, y: (frameH - h) / 2, w, h };
}

/** Mean luminance (0..255) of the grayscale buffer inside rect (whole frame when omitted). */
export function regionBrightness(gray: Uint8Array, width: number, height: number, rect?: Rect): number {
  const r: Rect = rect ?? { x: 0, y: 0, w: width, h: height };
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(width, Math.ceil(r.x + r.w));
  const y1 = Math.min(height, Math.ceil(r.y + r.h));
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      sum += gray[y * width + x];
      n++;
    }
  }
  return n === 0 ? 0 : sum / n;
}

/**
 * Laplacian variance (sharpness) inside rect: high on crisp text,
 * low on motion blur / out-of-focus frames. 3x3 kernel
 * [[0,1,0],[1,-4,1],[0,1,0]] on the grayscale buffer.
 */
export function regionSharpness(gray: Uint8Array, width: number, height: number, rect?: Rect): number {
  const r: Rect = rect ?? { x: 0, y: 0, w: width, h: height };
  const x0 = Math.max(1, Math.floor(r.x));
  const y0 = Math.max(1, Math.floor(r.y));
  const x1 = Math.min(width - 1, Math.ceil(r.x + r.w));
  const y1 = Math.min(height - 1, Math.ceil(r.y + r.h));
  let sum = 0;
  let sq = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * width + x;
      const v = gray[i - width] + gray[i - 1] - 4 * gray[i] + gray[i + 1] + gray[i + width];
      sum += v;
      sq += v * v;
      n++;
    }
  }
  if (n === 0) return 0;
  const mean = sum / n;
  return Math.max(0, sq / n - mean * mean);
}

/** Mean absolute per-pixel difference between two grayscale frames (0..255) inside rect. */
export function frameDiff(prev: Uint8Array, curr: Uint8Array, width: number, height: number, rect?: Rect): number {
  const r: Rect = rect ?? { x: 0, y: 0, w: width, h: height };
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(width, Math.ceil(r.x + r.w));
  const y1 = Math.min(height, Math.ceil(r.y + r.h));
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      sum += Math.abs(curr[row + x] - prev[row + x]);
      n++;
    }
  }
  return n === 0 ? 0 : sum / n;
}

/** Live-capture gate thresholds (see the header comment). */
export const CAMERA_GATE = {
  /** Sampling tick for the stability loop. */
  tickMs: 200,
  /** Consecutive stable ticks (~1s) before auto-capture. */
  stableTicks: 5,
  /** Mean abs frame diff below this counts as "hand steady". */
  maxDiff: 2.0,
  /** Guide-region mean luminance below this is "too dark". */
  minBrightness: 100,
  /** Guide-region Laplacian variance below this is "too soft". */
  minSharpness: 70,
} as const;

export type LiveHint = 'align' | 'dark' | 'soft' | 'steady' | 'capturing';

/**
 * The live hint from one sampled frame: darkness and softness are
 * reported before steadiness, so the receptionist fixes the light
 * or the shake instead of waiting on a capture that will not come.
 */
export function liveHint(brightness: number, sharpness: number, diff: number, stableTicks: number): LiveHint {
  if (brightness < CAMERA_GATE.minBrightness) return 'dark';
  if (sharpness < CAMERA_GATE.minSharpness) return 'soft';
  if (stableTicks >= CAMERA_GATE.stableTicks) return 'capturing';
  if (diff < CAMERA_GATE.maxDiff) return 'steady';
  return 'align';
}
