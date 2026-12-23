// PaddleOCR-ONNX engine — a direct Node port of RapidOCR's pipeline
// (det DBNet + cls LCNet + rec CRNN), running on onnxruntime-node.
// No Python anywhere in production: the server only needs Node + the
// bundled ONNX models in server/assets/onnx/.
//
// Why a direct port instead of an npm wrapper: the two wrappers found
// (npm `paddleocr` 1.2.1, `ppu-paddle-ocr` 6.8.0) ship PP-OCRv5/v6
// presets only and were never validated with the v3 models this project
// evaluated (RapidOCR + det-v3 + rec-ar-v3, measured 2026-12-04). This
// file reproduces RapidOCR's exact pipeline — same preprocessing,
// same DB post-process parameters (thresh 0.3 / box_thresh 0.5 /
// unclip 1.6 / dilation 2x2 / score_mode fast), same rec/cls
// resize-norm and CTC decode — so the evaluated numbers transfer.
//
// Pipeline (mirrors rapidocr_onnxruntime/main.py + ch_ppocr_*):
//   decode -> global preprocess (max side 2000, min side 30, letterbox
//   for very short/wide images) -> det (limit_type 'min', side 736,
//   rounded to /32, BGR, (x/255-0.5)/0.5) -> DB post-process ->
//   sort boxes (top-to-bottom, left-to-right) -> perspective crop
//   (rot90 when h/w >= 1.5) -> cls (48x192, rotate 180 when the
//   classifier says so with score > 0.9) -> rec (48px high, batch 6,
//   CTC greedy) -> drop lines with score < 0.5 -> fix RTL line order.
// The engine returns plain text + per-word confidences in the same
// shape as the Tesseract pool (OcrJobResult), so ocrService can route
// a call to either engine without changing its orchestration.
//
// Known model limits (by design, not bugs):
// - The Arabic rec dict has no CJK characters and no '<': CJK documents
//   and the MRZ band are routed to the Tesseract pool by ocrService
//   (see recognizeWithEngine there) — the MRZ filler '<' is invisible
//   to this rec model, and MRZ check digits need it.
// - The cls model only corrects 180-degree flips (labels '0'/'180');
//   small skew is already handled by the deskew step in ocrPreprocess.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import * as ort from 'onnxruntime-node';
import { OcrEngineError, type OcrJobResult, type RecognizeOptions } from './ocrWorkerPool.ts';
import { resolveServerPath } from '../utils/paths.ts';

/** Models bundled with the repo (like server/assets/tessdata/fast/). */
export function onnxModelDir(): string {
  return resolveServerPath('assets', 'onnx');
}

/** Pinned on-disk sizes (bytes). A size mismatch means the file on disk
 *  is NOT the shipped model — fail loudly instead of running OCR on a
 *  corrupt/truncated model and returning garbage with no error. */
export const ONNX_MODEL_SIZES: Record<string, number> = {
  'det-v3.onnx': 2429873,
  'rec-ar.onnx': 8978664,
  'dict-ar.txt': 405,
  'cls-mobile-v2.onnx': 585532
};

const DET_FILE = 'det-v3.onnx';
const REC_FILE = 'rec-ar.onnx';
const CLS_FILE = 'cls-mobile-v2.onnx';
const DICT_FILE = 'dict-ar.txt';

export const PADDLE_ENGINE_NAME = 'paddleocr-onnx/det-v3+rec-ar-v3+cls-v2';
export const PADDLE_ENGINE_NAME_NO_CLS = 'paddleocr-onnx/det-v3+rec-ar-v3';

// RapidOCR config.yaml values (the evaluated configuration).
const DET_LIMIT_SIDE_LEN = 736;
const DET_THRESH = 0.3;
const DET_BOX_THRESH = 0.5;
const DET_MAX_CANDIDATES = 1000;
const DET_UNCLIP_RATIO = 1.6;
const DET_MIN_SIZE = 3;
const TEXT_SCORE = 0.5;
const MAX_SIDE_LEN = 2000;
const MIN_SIDE_LEN = 30;
const MIN_HEIGHT = 30;
const WIDTH_HEIGHT_RATIO = 8;
const REC_BATCH_NUM = 6;
const REC_IMG_H = 48;
const REC_IMG_W = 320;
const CLS_BATCH_NUM = 6;
const CLS_IMG_H = 48;
const CLS_IMG_W = 192;
const CLS_THRESH = 0.9;

const JOB_TIMEOUT_MS = Number(process.env.OCR_JOB_TIMEOUT_MS || 30_000);
const QUEUE_MAX = Math.max(1, Number(process.env.OCR_WORKER_QUEUE_MAX || 10));

export interface OnnxModelFileInfo {
  lang: string;
  size: number;
  ok: boolean;
}

/** Diagnostics twin of describeLangPath, for the ONNX models. */
export function describeOnnxModels(): { source: 'bundled'; langPath: string; files: OnnxModelFileInfo[] } {
  const dir = onnxModelDir();
  const files = (Object.keys(ONNX_MODEL_SIZES) as Array<keyof typeof ONNX_MODEL_SIZES>).map((name) => {
    const f = path.join(dir, name);
    const size = fs.existsSync(f) ? fs.statSync(f).size : 0;
    return { lang: name.replace(/\.onnx$/, '').replace(/\.txt$/, ''), size, ok: size === ONNX_MODEL_SIZES[name] };
  });
  return { source: 'bundled', langPath: dir, files };
}

function verifyModels(): void {
  const dir = onnxModelDir();
  for (const [name, size] of Object.entries(ONNX_MODEL_SIZES)) {
    // The cls model is optional: the engine runs without it (angle
    // classification off) and says so in the log. det/rec/dict are not.
    if (name === CLS_FILE) continue;
    const f = path.join(dir, name);
    if (!fs.existsSync(f) || fs.statSync(f).size !== size) {
      throw new OcrEngineError(
        'OCR_ENGINE_FAILED',
        `PaddleOCR model ${name} missing or wrong size in ${dir} (expected ${size} bytes) — re-pull the repo`
      );
    }
  }
}

function readDict(): string[] {
  const text = fs.readFileSync(path.join(onnxModelDir(), DICT_FILE), 'utf-8');
  // Mirror CTCLabelDecode.read_character_file: strip the trailing
  // newline only (a ' ' line, if present, stays a space).
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  // CTCLabelDecode: append ' ' at the end, insert 'blank' at 0.
  // Total 163 = rec output classes.
  return ['blank', ...lines, ' '];
}

// ---------------------------------------------------------------------------
// RTL line fix (RapidOCR returns Arabic in VISUAL order)
// ---------------------------------------------------------------------------

/** Arabic-script letter (Lo/Lm): the dict's 61 Arabic letters. Eastern
 *  digits (Nd) and diacritics (Mn) are NOT letters — a digit run reads
 *  left-to-right even inside an RTL line and must never be reversed. */
function isArabicLetter(ch: string): boolean {
  return /\p{Script=Arabic}/u.test(ch) && /\p{L}/u.test(ch);
}

function isLatinLetter(ch: string): boolean {
  return /\p{Script=Latin}/u.test(ch) && /\p{L}/u.test(ch);
}

function isDigit(ch: string): boolean {
  return /\p{Nd}/u.test(ch);
}

/**
 * Recover logical order from a CRNN line. The recogniser reads glyphs
 * left-to-right as they appear on the page; for an RTL paragraph that
 * is the reverse of logical order — but only the Arabic-letter runs are
 * reversed, and the runs themselves sit in reverse order. Digit/Latin
 * runs (factory numbers, Latin dates, '1992-05-15') keep their internal
 * order and are NOT reversed, only repositioned by the run-order flip.
 *
 * Applied ONLY to Arabic-dominant lines (Arabic letters outnumber
 * Latin letters + digits): a factory-number or date line is left
 * exactly as read. Examples (verified on fixture 01):
 *   'ةيبرعلا رصم ةيروهمج' -> 'جمهورية مصر العربية'
 *   'لايح رابتخالاعراش ٢١' -> '٢١ شارع الاختبار الحي'
 *   'Date of Birth: 1992-05-15' -> unchanged
 *   '29205150102316' -> unchanged
 */
export function fixRtlLine(line: string): string {
  const chars = Array.from(line);
  let arabic = 0;
  let latinDigits = 0;
  for (const ch of chars) {
    if (isArabicLetter(ch)) arabic++;
    else if (isLatinLetter(ch) || isDigit(ch)) latinDigits++;
  }
  if (arabic === 0 || arabic <= latinDigits) return line;
  // Split into runs of three classes: Arabic letters (A), strong LTR
  // (Latin letters + digits, S), and neutrals (space/punctuation, N).
  // A neutral run merges into its neighbours ONLY when flanked by the
  // same strong class on both sides (a hyphen between two digits is
  // part of the date '1992-05-15'; a comma after a number is not part
  // of it). Without this, a space merges with an adjacent digit run
  // (' ٢١' as one run) and lands on the wrong side after the flip
  // (proven on fixture 01: ' ٢١شارعالاختبار حيال').
  type RunClass = 'A' | 'S' | 'N';
  const clsOf = (ch: string): RunClass => (isArabicLetter(ch) ? 'A' : isLatinLetter(ch) || isDigit(ch) ? 'S' : 'N');
  const runs: Array<{ text: string; cls: RunClass }> = [];
  for (const ch of chars) {
    const c = clsOf(ch);
    const last = runs[runs.length - 1];
    if (last && last.cls === c) last.text += ch;
    else runs.push({ text: ch, cls: c });
  }
  // Merge neutral runs flanked by the same strong class on both sides.
  const merged: Array<{ text: string; cls: RunClass }> = [];
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.cls === 'N' && merged.length > 0 && i + 1 < runs.length) {
      const prev = merged[merged.length - 1];
      const next = runs[i + 1];
      if ((prev.cls === 'A' || prev.cls === 'S') && prev.cls === next.cls) {
        prev.text += r.text + next.text;
        i++;
        continue;
      }
    }
    merged.push({ ...r });
  }
  merged.reverse();
  return merged.map((r) => (r.cls === 'A' ? Array.from(r.text).reverse().join('') : r.text)).join('');
}

// ---------------------------------------------------------------------------
// Small pure image/geometry helpers (no OpenCV in Node)
// ---------------------------------------------------------------------------

export interface RgbImage {
  data: Uint8Array; // RGB, row-major
  width: number;
  height: number;
}

/** Bilinear resize (cv2 INTER_LINEAR equivalent for our purposes). */
export function bilinearResize(src: RgbImage, dw: number, dh: number): RgbImage {
  const { data, width: sw, height: sh } = src;
  const out = new Uint8Array(dw * dh * 3);
  const sx = sw / dw;
  const sy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const gy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(gy)));
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, gy - y0));
    for (let x = 0; x < dw; x++) {
      const gx = (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(gx)));
      const x1 = Math.max(0, Math.min(sw - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, gx - x0));
      const o = (y * dw + x) * 3;
      for (let c = 0; c < 3; c++) {
        const p00 = data[(y0 * sw + x0) * 3 + c];
        const p10 = data[(y0 * sw + x1) * 3 + c];
        const p01 = data[(y1 * sw + x0) * 3 + c];
        const p11 = data[(y1 * sw + x1) * 3 + c];
        out[o + c] = Math.round(
          p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy
        );
      }
    }
  }
  return { data: out, width: dw, height: dh };
}

/** Rotate an image 180 degrees (cls '180' correction, cv2.rotate 1). */
export function rotate180(src: RgbImage): RgbImage {
  const { data, width: w, height: h } = src;
  const out = new Uint8Array(data.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 3;
      const d = ((h - 1 - y) * w + (w - 1 - x)) * 3;
      out[d] = data[s];
      out[d + 1] = data[s + 1];
      out[d + 2] = data[s + 2];
    }
  }
  return { data: out, width: w, height: h };
}

/** np.rot90 (counter-clockwise): tall text crops are laid horizontal. */
export function rot90ccw(src: RgbImage): RgbImage {
  const { data, width: w, height: h } = src;
  const out = new Uint8Array(data.length);
  // dst has shape (w, h); dst[i][j] = src[j][w-1-i]... in (row, col):
  // new row i (0..w-1), new col j (0..h-1): value = src row j, col (w-1-i).
  for (let i = 0; i < w; i++) {
    for (let j = 0; j < h; j++) {
      const s = (j * w + (w - 1 - i)) * 3;
      const d = (i * h + j) * 3;
      out[d] = data[s];
      out[d + 1] = data[s + 1];
      out[d + 2] = data[s + 2];
    }
  }
  return { data: out, width: h, height: w };
}

export type Point = [number, number];
export type Quad = [Point, Point, Point, Point]; // tl, tr, br, bl

function polygonArea(pts: Point[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

/** Convex hull (monotone chain) of a point set. */
export function convexHull(points: Point[]): Point[] {
  const pts = [...points].sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
  if (pts.length <= 1) return pts;
  const cross = (o: Point, a: Point, b: Point): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Point[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Minimum-area enclosing rectangle (rotating calipers over the hull —
 * the same rectangle cv2.minAreaRect returns). Returns the 4 corners
 * ordered like DBPostProcess.get_mini_boxes: sorted by x, then the two
 * leftmost ordered by y (top first), the two rightmost by y.
 */
export function minAreaRect(points: Point[]): { box: Quad; shortSide: number } {
  const hull = convexHull(points);
  if (hull.length === 0) return { box: [[0, 0], [0, 0], [0, 0], [0, 0]], shortSide: 0 };
  if (hull.length === 1) {
    const [x, y] = hull[0];
    return { box: [[x, y], [x, y], [x, y], [x, y]], shortSide: 0 };
  }
  if (hull.length === 2) {
    const [a, b] = hull;
    return { box: [a, b, b, a], shortSide: 0 };
  }
  let best: { area: number; corners: Point[]; w: number; h: number } | null = null;
  for (let i = 0; i < hull.length; i++) {
    const p1 = hull[i];
    const p2 = hull[(i + 1) % hull.length];
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const vx = -uy;
    const vy = ux;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy;
      const v = x * vx + y * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) {
      const corners: Point[] = [
        [minU * ux + minV * vx, minU * uy + minV * vy],
        [maxU * ux + minV * vx, maxU * uy + minV * vy],
        [maxU * ux + maxV * vx, maxU * uy + maxV * vy],
        [minU * ux + maxV * vx, minU * uy + maxV * vy]
      ];
      best = { area, corners, w: maxU - minU, h: maxV - minV };
    }
  }
  const pts = [...(best as NonNullable<typeof best>).corners].sort((a, b) => a[0] - b[0]);
  let i1 = 0;
  let i4 = 1;
  let i2 = 2;
  let i3 = 3;
  if (pts[1][1] > pts[0][1]) {
    i1 = 0;
    i4 = 1;
  } else {
    i1 = 1;
    i4 = 0;
  }
  if (pts[3][1] > pts[2][1]) {
    i2 = 2;
    i3 = 3;
  } else {
    i2 = 3;
    i3 = 2;
  }
  const box: Quad = [pts[i1], pts[i2], pts[i3], pts[i4]];
  const { w, h } = best as NonNullable<typeof best>;
  return { box, shortSide: Math.min(w, h) };
}

/**
 * Unclip a convex quad by distance d = area * ratio / perimeter
 * (pyclipper offset, JT_ROUND). For a convex quad the exact offset is:
 * move each edge outward along its normal by d, intersect adjacent
 * offset lines. The outward normal is picked away from the centroid,
 * so the orientation of the input never matters. The rounded corners
 * pyclipper adds do not change the min-area rectangle of the result
 * (the arc's extreme points are the sharp corner's), so the sharp
 * offset is equivalent for the pipeline's next step.
 */
export function unclipQuad(box: Quad, ratio: number): Quad {
  const area = Math.abs(polygonArea(box));
  let per = 0;
  for (let i = 0; i < 4; i++) {
    per += Math.hypot(box[(i + 1) % 4][0] - box[i][0], box[(i + 1) % 4][1] - box[i][1]);
  }
  const d = per > 0 ? (area * ratio) / per : 0;
  if (d === 0) return box;
  const cx = (box[0][0] + box[1][0] + box[2][0] + box[3][0]) / 4;
  const cy = (box[0][1] + box[1][1] + box[2][1] + box[3][1]) / 4;
  // Offset line for each edge: point + normal * d.
  const lines: Array<{ px: number; py: number; dx: number; dy: number }> = [];
  for (let i = 0; i < 4; i++) {
    const [x1, y1] = box[i];
    const [x2, y2] = box[(i + 1) % 4];
    const ex = x2 - x1;
    const ey = y2 - y1;
    const len = Math.hypot(ex, ey) || 1;
    // Candidate normals (both sides); keep the one pointing away from
    // the centroid: dot(normal, midpoint - centroid) must be positive.
    // (The first version tested the dot of (midpoint+normal-centroid)
    // with (midpoint-centroid), which is positive for a normal pointing
    // INWARD too — it shrank every box and collapsed thin text lines.)
    let nx = -ey / len;
    let ny = ex / len;
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    if (nx * (mx - cx) + ny * (my - cy) < 0) {
      nx = -nx;
      ny = -ny;
    }
    lines.push({ px: mx + nx * d, py: my + ny * d, dx: ex / len, dy: ey / len });
  }
  const intersect = (
    a: { px: number; py: number; dx: number; dy: number },
    b: { px: number; py: number; dx: number; dy: number }
  ): Point => {
    const den = a.dx * b.dy - a.dy * b.dx;
    if (Math.abs(den) < 1e-9) return [a.px, a.py];
    const t = ((b.px - a.px) * b.dy - (b.py - a.py) * b.dx) / den;
    return [a.px + a.dx * t, a.py + a.dy * t];
  };
  return [
    intersect(lines[3], lines[0]),
    intersect(lines[0], lines[1]),
    intersect(lines[1], lines[2]),
    intersect(lines[2], lines[3])
  ];
}

/** Mean of the probability map inside a quad (box_score_fast). */
export function boxScoreFast(prob: Float32Array, pw: number, ph: number, box: Quad): number {
  const xs = box.map((p) => p[0]);
  const ys = box.map((p) => p[1]);
  const xmin = Math.max(0, Math.floor(Math.min(...xs)));
  const xmax = Math.min(pw - 1, Math.ceil(Math.max(...xs)));
  const ymin = Math.max(0, Math.floor(Math.min(...ys)));
  const ymax = Math.min(ph - 1, Math.ceil(Math.max(...ys)));
  if (xmax < xmin || ymax < ymin) return 0;
  let sum = 0;
  let n = 0;
  for (let y = ymin; y <= ymax; y++) {
    // Scanline intersections of the quad with this row.
    const inter: number[] = [];
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = box[i];
      const [x2, y2] = box[(i + 1) % 4];
      if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
        inter.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
      }
    }
    if (inter.length < 2) continue;
    const xa = Math.max(xmin, Math.floor(Math.min(...inter)));
    const xb = Math.min(xmax, Math.ceil(Math.max(...inter)));
    for (let x = xa; x <= xb; x++) {
      sum += prob[y * pw + x];
      n++;
    }
  }
  return n > 0 ? sum / n : 0;
}

/**
 * Connected components of a binary mask (cv2.findContours RETR_LIST
 * equivalent for our purpose: minAreaRect only needs the component's
 * boundary points, and the hull of the boundary is the hull of the
 * whole component). Returns the boundary pixels of each component.
 */
export function findComponents(mask: Uint8Array, w: number, h: number): Point[][] {
  const seen = new Uint8Array(w * h);
  const out: Point[][] = [];
  const stack: number[] = [];
  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || seen[start]) continue;
    const boundary: Point[] = [];
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length > 0) {
      const cur = stack.pop() as number;
      const cx = cur % w;
      const cy = Math.floor(cur / w);
      // Boundary pixel: any 4-neighbour is background / outside.
      if (
        cx === 0 ||
        cx === w - 1 ||
        cy === 0 ||
        cy === h - 1 ||
        !mask[cur - 1] ||
        !mask[cur + 1] ||
        !mask[cur - w] ||
        !mask[cur + w]
      ) {
        boundary.push([cx, cy]);
      }
      if (cx > 0 && mask[cur - 1] && !seen[cur - 1]) {
        seen[cur - 1] = 1;
        stack.push(cur - 1);
      }
      if (cx < w - 1 && mask[cur + 1] && !seen[cur + 1]) {
        seen[cur + 1] = 1;
        stack.push(cur + 1);
      }
      if (cy > 0 && mask[cur - w] && !seen[cur - w]) {
        seen[cur - w] = 1;
        stack.push(cur - w);
      }
      if (cy < h - 1 && mask[cur + w] && !seen[cur + w]) {
        seen[cur + w] = 1;
        stack.push(cur + w);
      }
    }
    if (boundary.length > 0) out.push(boundary);
  }
  return out;
}

/**
 * DB post-process (DBPostProcess): threshold the probability map,
 * dilate 2x2, take each component's min-area box, score it, unclip it.
 * `prob` is the det output [1, H, W] flattened; boxes come back in
 * destination-image coordinates.
 */
export function dbPostProcess(
  prob: Float32Array,
  pw: number,
  ph: number,
  destW: number,
  destH: number
): Quad[] {
  // segmentation = prob > thresh, then 2x2 dilation (anchor (1,1):
  // dst[y][x] |= src[y-1..y][x-1..x]).
  const mask = new Uint8Array(pw * ph);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const v = prob[y * pw + x] > DET_THRESH ? 1 : 0;
      if (!v) continue;
      mask[y * pw + x] = 1;
      if (x + 1 < pw) mask[y * pw + x + 1] = 1;
      if (y + 1 < ph) mask[(y + 1) * pw + x] = 1;
      if (x + 1 < pw && y + 1 < ph) mask[(y + 1) * pw + x + 1] = 1;
    }
  }
  const components = findComponents(mask, pw, ph);
  const boxes: Quad[] = [];
  const count = Math.min(components.length, DET_MAX_CANDIDATES);
  for (let i = 0; i < count; i++) {
    const { box, shortSide } = minAreaRect(components[i]);
    if (shortSide < DET_MIN_SIZE) continue;
    if (boxScoreFast(prob, pw, ph, box) < DET_BOX_THRESH) continue;
    const expanded = unclipQuad(box, DET_UNCLIP_RATIO);
    const second = minAreaRect(expanded);
    if (second.shortSide < DET_MIN_SIZE + 2) continue;
    const scaled: Quad = second.box.map(([x, y]) => [
      Math.min(Math.max(Math.round((x / pw) * destW), 0), destW),
      Math.min(Math.max(Math.round((y / ph) * destH), 0), destH)
    ]) as Quad;
    // filter_tag_det_res: drop boxes whose width or height is <= 3.
    const wTop = Math.hypot(scaled[1][0] - scaled[0][0], scaled[1][1] - scaled[0][1]);
    const hLeft = Math.hypot(scaled[3][0] - scaled[0][0], scaled[3][1] - scaled[0][1]);
    if (wTop <= 3 || hLeft <= 3) continue;
    boxes.push(scaled);
  }
  return boxes;
}

/** RapidOCR sorted_boxes: top-to-bottom, left-to-right within 10px. */
export function sortBoxes(boxes: Quad[]): Quad[] {
  const sorted = [...boxes].sort((a, b) => (a[0][1] === b[0][1] ? a[0][0] - b[0][0] : a[0][1] - b[0][1]));
  for (let i = 0; i < sorted.length - 1; i++) {
    for (let j = i; j >= 0; j--) {
      if (Math.abs(sorted[j + 1][0][1] - sorted[j][0][1]) < 10 && sorted[j + 1][0][0] < sorted[j][0][0]) {
        const t = sorted[j];
        sorted[j] = sorted[j + 1];
        sorted[j + 1] = t;
      } else break;
    }
  }
  return sorted;
}

function solveLinear8(a: number[][], b: number[]): number[] {
  // Gaussian elimination with partial pivoting (8x8, perspective).
  const n = 8;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
    if (Math.abs(m[piv][col]) < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0];
    [m[col], m[piv]] = [m[piv], m[col]];
    for (let r = col + 1; r < n; r++) {
      const f = m[r][col] / m[col][col];
      for (let c = col; c <= n; c++) m[r][c] -= f * m[col][c];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = m[r][n];
    for (let c = r + 1; c < n; c++) s -= m[r][c] * x[c];
    x[r] = s / m[r][r];
  }
  return x;
}

/**
 * Perspective crop of a quad to a straight rectangle
 * (get_rotate_crop_image: warpPerspective INTER_CUBIC + BORDER_REPLICATE;
 * bilinear sampling here — the difference on text crops is negligible
 * and the recogniser is robust to it). A tall crop (h/w >= 1.5) is
 * rotated 90 degrees CCW, exactly like RapidOCR.
 */
export function warpCropImage(img: RgbImage, box: Quad): RgbImage {
  const cropW = Math.max(
    1,
    Math.round(
      Math.max(
        Math.hypot(box[0][0] - box[1][0], box[0][1] - box[1][1]),
        Math.hypot(box[2][0] - box[3][0], box[2][1] - box[3][1])
      )
    )
  );
  const cropH = Math.max(
    1,
    Math.round(
      Math.max(
        Math.hypot(box[0][0] - box[3][0], box[0][1] - box[3][1]),
        Math.hypot(box[1][0] - box[2][0], box[1][1] - box[2][1])
      )
    )
  );
  const src: Point[] = [box[0], box[1], box[2], box[3]];
  const dst: Point[] = [
    [0, 0],
    [cropW, 0],
    [cropW, cropH],
    [0, cropH]
  ];
  // Solve for the homography mapping dst -> src (inverse warp).
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [xd, yd] = dst[i];
    const [xs, ys] = src[i];
    a.push([xd, yd, 1, 0, 0, 0, -xs * xd, -xs * yd]);
    b.push(xs);
    a.push([0, 0, 0, xd, yd, 1, -ys * xd, -ys * yd]);
    b.push(ys);
  }
  const [h0, h1, h2, h3, h4, h5, h6, h7] = solveLinear8(a, b);
  const out = new Uint8Array(cropW * cropH * 3);
  const { data, width: sw, height: sh } = img;
  // Bilinear sample with BORDER_REPLICATE (clamped edges).
  const sample = (fx: number, fy: number, c: number): number => {
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const dx = Math.max(0, Math.min(1, fx - x0));
    const dy = Math.max(0, Math.min(1, fy - y0));
    const xa = Math.max(0, Math.min(sw - 1, x0));
    const xb = Math.max(0, Math.min(sw - 1, x0 + 1));
    const ya = Math.max(0, Math.min(sh - 1, y0));
    const yb = Math.max(0, Math.min(sh - 1, y0 + 1));
    const p00 = data[(ya * sw + xa) * 3 + c];
    const p10 = data[(ya * sw + xb) * 3 + c];
    const p01 = data[(yb * sw + xa) * 3 + c];
    const p11 = data[(yb * sw + xb) * 3 + c];
    return p00 * (1 - dx) * (1 - dy) + p10 * dx * (1 - dy) + p01 * (1 - dx) * dy + p11 * dx * dy;
  };
  for (let y = 0; y < cropH; y++) {
    for (let x = 0; x < cropW; x++) {
      const w = h6 * x + h7 * y + 1;
      const sx = (h0 * x + h1 * y + h2) / w;
      const sy = (h3 * x + h4 * y + h5) / w;
      const o = (y * cropW + x) * 3;
      for (let c = 0; c < 3; c++) out[o + c] = Math.round(sample(sx, sy, c));
    }
  }
  const cropped: RgbImage = { data: out, width: cropW, height: cropH };
  if (cropH / cropW >= 1.5) return rot90ccw(cropped);
  return cropped;
}

/**
 * CTC greedy decode (CTCLabelDecode): argmax per timestep, collapse
 * consecutive duplicates, drop the blank (index 0); the line score is
 * the mean of the kept timesteps' max values — exactly RapidOCR's
 * confidence, so it stays comparable with the Tesseract numbers.
 */
export function ctcDecode(logits: Float32Array, steps: number, classes: number, chars: string[]): { text: string; score: number } {
  let text = '';
  const kept: number[] = [];
  let prev = -1;
  for (let t = 0; t < steps; t++) {
    let best = 0;
    let bestVal = -Infinity;
    for (let c = 0; c < classes; c++) {
      const v = logits[t * classes + c];
      if (v > bestVal) {
        bestVal = v;
        best = c;
      }
    }
    if (best !== prev && best !== 0) {
      text += chars[best] ?? '';
      kept.push(bestVal);
    }
    prev = best;
  }
  const score = kept.length > 0 ? kept.reduce((a, b) => a + b, 0) / kept.length : 0;
  return { text, score };
}

/** Resize + normalise one crop to (3, H, W) with zero padding — the
 *  shared resize_norm_img of the rec (H=48, W=48*maxWhRatio) and cls
 *  (H=48, W=192) stages. Returns CHW float32 (BGR order: the models
 *  were trained on cv2 BGR images, so channels are reversed here). */
function resizeNormImg(img: RgbImage, imgH: number, imgW: number, maxWhRatio: number): Float32Array {
  const targetW = Math.round(imgH * maxWhRatio);
  const ratio = img.width / img.height;
  let resizedW = Math.ceil(imgH * ratio);
  if (resizedW > targetW) resizedW = targetW;
  const resized = bilinearResize(img, Math.max(1, resizedW), imgH);
  const out = new Float32Array(3 * imgH * targetW);
  for (let y = 0; y < imgH; y++) {
    for (let x = 0; x < resizedW; x++) {
      const s = (y * resizedW + x) * 3;
      // BGR: channel 0 = blue = RGB channel 2.
      out[(0 * imgH + y) * targetW + x] = (resized.data[s + 2] / 255 - 0.5) / 0.5;
      out[(1 * imgH + y) * targetW + x] = (resized.data[s + 1] / 255 - 0.5) / 0.5;
      out[(2 * imgH + y) * targetW + x] = (resized.data[s] / 255 - 0.5) / 0.5;
    }
  }
  return out;
}

interface LoadedSessions {
  det: ort.InferenceSession;
  rec: ort.InferenceSession;
  cls: ort.InferenceSession | null;
  chars: string[];
  clsActive: boolean;
}

/** Decode a PNG/JPEG/WebP buffer to raw RGB (EXIF already applied by
 *  the caller pipeline; channels forced to 3). */
async function decodeToRgb(input: Buffer): Promise<RgbImage> {
  const { data, info } = await sharp(input)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  if (channels === 3) return { data, width, height };
  const out = new Uint8Array(width * height * 3);
  if (channels === 1) {
    for (let i = 0; i < width * height; i++) {
      out[i * 3] = data[i];
      out[i * 3 + 1] = data[i];
      out[i * 3 + 2] = data[i];
    }
  } else {
    // 4 channels (RGBA): drop alpha.
    for (let i = 0; i < width * height; i++) {
      out[i * 3] = data[i * channels];
      out[i * 3 + 1] = data[i * channels + 1];
      out[i * 3 + 2] = data[i * channels + 2];
    }
  }
  return { data: out, width, height };
}

export class PaddleOcrEngine {
  private sessions: LoadedSessions | null = null;
  private loading: Promise<LoadedSessions> | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private shuttingDown = false;

  get queueDepth(): number {
    return this.pending;
  }

  private async loadSessions(): Promise<LoadedSessions> {
    if (this.sessions) return this.sessions;
    if (!this.loading) {
      this.loading = (async () => {
        verifyModels();
        const dir = onnxModelDir();
        const t0 = Date.now();
        const opts: Parameters<typeof ort.InferenceSession.create>[1] = {
          // Same as RapidOCR's OrtInferSession: no CPU memory arena
          // (keeps peak RSS down on the weak reception machine), full
          // graph optimisation. Threading is left at the ORT default.
          enableCpuMemArena: false,
          graphOptimizationLevel: 'all'
        };
        const det = await ort.InferenceSession.create(path.join(dir, DET_FILE), opts);
        const rec = await ort.InferenceSession.create(path.join(dir, REC_FILE), opts);
        const clsPath = path.join(dir, CLS_FILE);
        let cls: ort.InferenceSession | null = null;
        // OCR_PADDLE_NO_CLS=1 disables angle classification (test/ops
        // escape hatch — the A/B that decides whether cls stays on).
        if (process.env.OCR_PADDLE_NO_CLS !== '1' && fs.existsSync(clsPath) && fs.statSync(clsPath).size === ONNX_MODEL_SIZES[CLS_FILE]) {
          cls = await ort.InferenceSession.create(clsPath, opts);
        } else {
          console.warn('[ocr] cls model missing or disabled — angle classification off (upside-down lines will not self-correct)');
        }
        const chars = readDict();
        console.log(
          `[ocr] paddle sessions loaded in ${Date.now() - t0}ms (det-v3 + rec-ar-v3${cls ? ' + cls-v2' : ' (no cls)'}, dict ${chars.length} chars)`
        );
        this.sessions = { det, rec, cls, chars, clsActive: cls !== null };
        return this.sessions;
      })();
    }
    return this.loading;
  }

  /** Global preprocess (RapidOCR.__call__ preprocess + letterbox). */
  private async preprocessGlobal(input: Buffer): Promise<RgbImage> {
    let img = await decodeToRgb(input);
    const maxSide = Math.max(img.width, img.height);
    const minSide = Math.min(img.width, img.height);
    if (maxSide > MAX_SIDE_LEN || minSide < MIN_SIDE_LEN) {
      const ratio = maxSide > MAX_SIDE_LEN ? MAX_SIDE_LEN / maxSide : MIN_SIDE_LEN / minSide;
      const w = Math.max(32, Math.round(img.width * ratio));
      const h = Math.max(32, Math.round(img.height * ratio));
      img = bilinearResize(img, w, h);
    }
    // Letterbox (maybe_add_letterbox): pad black top/bottom when the
    // image is very short or very wide. Never triggers for card photos.
    if (img.height <= MIN_HEIGHT || img.width / img.height > WIDTH_HEIGHT_RATIO) {
      const newH = Math.max(Math.floor(img.width / WIDTH_HEIGHT_RATIO), MIN_HEIGHT) * 2;
      const padH = Math.floor(Math.abs(newH - img.height) / 2);
      if (padH > 0) {
        const out = new Uint8Array(img.width * (img.height + padH * 2) * 3);
        out.set(img.data, padH * img.width * 3);
        img = { data: out, width: img.width, height: img.height + padH * 2 };
      }
    }
    return img;
  }

  private async detect(img: RgbImage, s: LoadedSessions): Promise<Quad[]> {
    // DetPreProcess, limit_type 'min', limit_side_len 736.
    let ratio = 1;
    if (Math.min(img.width, img.height) < DET_LIMIT_SIDE_LEN) {
      ratio = DET_LIMIT_SIDE_LEN / Math.min(img.width, img.height);
    }
    let dw = Math.round(img.width * ratio);
    let dh = Math.round(img.height * ratio);
    // Det-input cap (speed track 2026-12-23): limit_type 'min' only ever
    // UPSCALES, so a wide zone crop explodes the det tensor — the number
    // strip (1600x450) became 2624x736 and a 1600x300 name crop 3920x736
    // (measured 5.2 s for that one recognition locally, slower than the
    // whole card). DBNet boxes are scaled back to image coordinates in
    // dbPostProcess, and zone text is tens of pixels tall, so capping
    // the det long side at 1600 keeps glyphs far above the model's
    // working size while bounding tensor area. OCR_PADDLE_DET_MAX_SIDE=0
    // restores the uncapped RapidOCR shape exactly.
    const detMaxSide = Number(process.env.OCR_PADDLE_DET_MAX_SIDE ?? 1600);
    // Aspect gate: only wide/tall zone crops get capped. Whole-card and
    // whole-photo detection keep the exact RapidOCR tensor shape — a
    // capped photo detection fragmented one synthetic card into 3 quads
    // (false multi-card warning), while zone crops (aspect >= ~2.9)
    // are where the tensor actually explodes.
    const detAspect = Math.max(dw, dh) / Math.max(1, Math.min(dw, dh));
    if (detMaxSide > 0 && detAspect > 2.2 && Math.max(dw, dh) > detMaxSide) {
      const capRatio = detMaxSide / Math.max(dw, dh);
      dw = Math.round(dw * capRatio);
      dh = Math.round(dh * capRatio);
    }
    dw = Math.max(32, Math.round(dw / 32) * 32);
    dh = Math.max(32, Math.round(dh / 32) * 32);
    if (dw <= 0 || dh <= 0) return [];
    const resized = bilinearResize(img, dw, dh);
    const input = new Float32Array(3 * dh * dw);
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const p = (y * dw + x) * 3;
        // BGR order (model trained on cv2 images).
        input[(0 * dh + y) * dw + x] = (resized.data[p + 2] / 255 - 0.5) / 0.5;
        input[(1 * dh + y) * dw + x] = (resized.data[p + 1] / 255 - 0.5) / 0.5;
        input[(2 * dh + y) * dw + x] = (resized.data[p] / 255 - 0.5) / 0.5;
      }
    }
    const tensor = new ort.Tensor('float32', input, [1, 3, dh, dw]);
    const out = await s.det.run({ [s.det.inputNames[0]]: tensor });
    const probTensor = out[s.det.outputNames[0]];
    const prob = probTensor.data as Float32Array;
    const [/* n */, /* c */, ph, pw] = probTensor.dims;
    return dbPostProcess(prob, pw, ph, img.width, img.height);
  }

  private async classify(crops: RgbImage[], s: LoadedSessions): Promise<RgbImage[]> {
    if (!s.cls || crops.length === 0) return crops;
    const out = [...crops];
    const order = crops.map((c, i) => i).sort((a, b) => crops[a].width / crops[a].height - crops[b].width / crops[b].height);
    for (let beg = 0; beg < crops.length; beg += CLS_BATCH_NUM) {
      const batchIdx = order.slice(beg, beg + CLS_BATCH_NUM);
      const batch = new Float32Array(batchIdx.length * 3 * CLS_IMG_H * CLS_IMG_W);
      batchIdx.forEach((ci, bi) => {
        batch.set(resizeNormImg(crops[ci], CLS_IMG_H, CLS_IMG_W, CLS_IMG_W / CLS_IMG_H), bi * 3 * CLS_IMG_H * CLS_IMG_W);
      });
      const tensor = new ort.Tensor('float32', batch, [batchIdx.length, 3, CLS_IMG_H, CLS_IMG_W]);
      const res = await s.cls.run({ [s.cls.inputNames[0]]: tensor });
      const probs = res[s.cls.outputNames[0]].data as Float32Array;
      batchIdx.forEach((ci, bi) => {
        const p0 = probs[bi * 2];
        const p1 = probs[bi * 2 + 1];
        // ClsPostProcess: raw model outputs (already probabilities),
        // label '180' + score > 0.9 rotates the crop 180 degrees.
        if (p1 > p0 && p1 > CLS_THRESH) out[ci] = rotate180(crops[ci]);
      });
    }
    return out;
  }

  private async recognizeLines(crops: RgbImage[], s: LoadedSessions): Promise<Array<{ text: string; score: number }>> {
    const results: Array<{ text: string; score: number }> = new Array(crops.length).fill({ text: '', score: 0 });
    if (crops.length === 0) return results;
    const order = crops.map((c, i) => i).sort((a, b) => crops[a].width / crops[a].height - crops[b].width / crops[b].height);
    const classes = s.chars.length;
    for (let beg = 0; beg < crops.length; beg += REC_BATCH_NUM) {
      const batchIdx = order.slice(beg, beg + REC_BATCH_NUM);
      let maxWhRatio = REC_IMG_W / REC_IMG_H;
      for (const ci of batchIdx) {
        maxWhRatio = Math.max(maxWhRatio, crops[ci].width / crops[ci].height);
      }
      const imgW = Math.round(REC_IMG_H * maxWhRatio);
      const batch = new Float32Array(batchIdx.length * 3 * REC_IMG_H * imgW);
      batchIdx.forEach((ci, bi) => {
        batch.set(resizeNormImg(crops[ci], REC_IMG_H, imgW, maxWhRatio), bi * 3 * REC_IMG_H * imgW);
      });
      const tensor = new ort.Tensor('float32', batch, [batchIdx.length, 3, REC_IMG_H, imgW]);
      const res = await s.rec.run({ [s.rec.inputNames[0]]: tensor });
      const logits = res[s.rec.outputNames[0]];
      const data = logits.data as Float32Array;
      const steps = logits.dims[1];
      batchIdx.forEach((ci, bi) => {
        const slice = data.subarray(bi * steps * classes, (bi + 1) * steps * classes);
        results[ci] = ctcDecode(slice, steps, classes, s.chars);
      });
    }
    return results;
  }

  private async runOnce(image: Buffer, opts: RecognizeOptions): Promise<OcrJobResult> {
    const started = Date.now();
    const s = await this.loadSessions();
    const img = await this.preprocessGlobal(image);
    const boxes = sortBoxes(await this.detect(img, s));
    let crops = boxes.map((b) => warpCropImage(img, b));
    crops = await this.classify(crops, s);
    const lines = await this.recognizeLines(crops, s);
    const kept: Array<{ text: string; score: number }> = [];
    for (const l of lines) {
      if (l.score < TEXT_SCORE) continue;
      const fixed = fixRtlLine(l.text);
      if (fixed.trim()) kept.push({ text: fixed, score: l.score });
    }
    const text = kept.map((l) => l.text).join('\n');
    const scores = kept.map((l) => l.score);
    const avg = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
    const wordConfidences: number[] = [];
    for (const l of kept) {
      const words = l.text.split(/\s+/).filter(Boolean);
      for (let i = 0; i < Math.max(1, words.length); i++) wordConfidences.push(Math.round(l.score * 100));
    }
    return {
      text,
      confidence: Math.round(Math.max(0, Math.min(1, avg)) * 100),
      wordConfidences,
      processingMs: Date.now() - started,
      languageSet: opts.languageSet,
      engine: s.clsActive ? PADDLE_ENGINE_NAME : PADDLE_ENGINE_NAME_NO_CLS
    };
  }

  /**
   * Same call shape as OcrWorkerPool.recognize (languageSet/langs/psm/
   * whitelist are accepted and ignored — the ONNX models are Arabic+
   * Latin only; CJK and the MRZ band are routed to the Tesseract pool
   * by ocrService). Serial execution (one run at a time) with a bounded
   * queue, mirroring the pool's OCR_BUSY / OCR_TIMEOUT semantics.
   */
  async recognize(image: Buffer, opts: RecognizeOptions): Promise<OcrJobResult> {
    if (this.shuttingDown) throw new OcrEngineError('OCR_SHUTDOWN', 'OCR engine is shutting down');
    if (this.pending >= QUEUE_MAX) {
      throw new OcrEngineError('OCR_BUSY', 'Too many scans in progress — please retry in a moment');
    }
    this.pending++;
    const run = this.tail.then(async () => {
      try {
        const timeoutMs = opts.timeoutMs ?? JOB_TIMEOUT_MS;
        const job = this.runOnce(image, opts);
        const timer = new Promise<never>((_resolve, reject) => {
          const t = setTimeout(() => reject(new OcrEngineError('OCR_TIMEOUT', `OCR timed out after ${timeoutMs}ms`)), timeoutMs);
          (t as unknown as { unref?: () => void }).unref?.();
        });
        return await Promise.race([job, timer]);
      } finally {
        this.pending--;
      }
    });
    // Keep the chain alive for the next job even if this one rejects.
    this.tail = run.catch(() => undefined);
    return run;
  }

  /**
   * Detection-only call: DBNet boxes in ORIGINAL image pixel
   * coordinates (scaled back from the preprocessed working size).
   * Used by card/document detection (cardDetect.ts) and MRZ band
   * location (mrzBand.ts) — recognition is not run, so this is
   * ~0.3-1s and carries no language model. Serialised through the
   * same tail as recognize(); returns [] when no text is found
   * (never throws for an empty result). Letterbox padding (only for
   * very short/wide images, never card photos) would shift y by the
   * pad amount — callers treat boxes as approximate.
   */
  async detectBoxes(image: Buffer): Promise<Quad[]> {
    if (this.shuttingDown) throw new OcrEngineError('OCR_SHUTDOWN', 'OCR engine is shutting down');
    if (this.pending >= QUEUE_MAX) {
      throw new OcrEngineError('OCR_BUSY', 'Too many scans in progress — please retry in a moment');
    }
    this.pending++;
    const run = this.tail.then(async () => {
      try {
        const timeoutMs = JOB_TIMEOUT_MS;
        const job = (async (): Promise<Quad[]> => {
          const s = await this.loadSessions();
          const meta = await sharp(image).metadata();
          const origW = meta.width || 0;
          const origH = meta.height || 0;
          if (!origW || !origH) return [];
          const img = await this.preprocessGlobal(image);
          const boxes = await this.detect(img, s);
          const sx = origW / img.width;
          const sy = origH / img.height;
          return boxes.map(
            (b) => b.map(([x, y]) => [Math.round(x * sx), Math.round(y * sy)]) as Quad
          );
        })();
        const timer = new Promise<never>((_resolve, reject) => {
          const t = setTimeout(() => reject(new OcrEngineError('OCR_TIMEOUT', `OCR timed out after ${timeoutMs}ms`)), timeoutMs);
          (t as unknown as { unref?: () => void }).unref?.();
        });
        return await Promise.race([job, timer]);
      } finally {
        this.pending--;
      }
    });
    // Keep the chain alive for the next job even if this one rejects.
    this.tail = run.catch(() => undefined);
    return run;
  }

  /**
   * Load the ONNX sessions now (warm-up): the first scan on a cold
   * instance otherwise pays model load inside the receptionist's wait.
   * Fire-and-forget from server startup; never throws to the caller.
   */
  async warmUp(): Promise<void> {
    try {
      await this.loadSessions();
    } catch (err) {
      console.warn(`[ocr] paddle warm-up failed (first scan will retry): ${(err as Error).message}`);
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.sessions = null;
    this.loading = null;
    this.shuttingDown = false;
  }
}

let engine: PaddleOcrEngine | null = null;

export function getPaddleEngine(): PaddleOcrEngine {
  if (!engine) engine = new PaddleOcrEngine();
  return engine;
}

export async function shutdownPaddleEngine(): Promise<void> {
  if (engine) {
    const e = engine;
    engine = null;
    await e.shutdown();
  }
}
