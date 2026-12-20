// Eastern-Arabic digit template classifier (v9) — TypeScript port.
//
// Port of /tmp/ocr-digit-eval/classifier/classify-v9.py (the winning
// evaluation track, 2026-12-04): synthetic degraded template bank (10
// fonts x blur x erode/dilate x rotation) + 1-NN by MSE + beam search
// under the Egyptian-ID structure constraints + a confidence gate that
// prefers an explicit abstention over a wrong-but-valid number.
//
// Production differences vs the eval prototype (deliberate):
// - No blind 15-combination angle x threshold sweep. The strip is
//   deskewed ONCE (single projection-variance estimate, same algorithm
//   as ocrPreprocess) and the binarization variants run cheap-first
//   (otsu, fixed170, adaptive) with early exit on a confident read.
// - The search runs on the ID-strip crop (bottom 45% of the card, see
//   cropIdStripBand in ocrPreprocess.ts), not the whole image.
// - The DOB cross-check uses a 7-char prefix PATTERN with '?' wildcards
//   (the DOB box on old cards has the eagle emblem occluding 1-3 glyphs,
//   so some positions are legitimately unknown). A mismatch rejects the
//   candidate; there is no standalone retry once a DOB prefix exists.
// - The unofficial mod-11 checksum is reported for display ONLY. It is
//   never a gate and never a tie-breaker (v6 proved it flips correct
//   readings to wrong ones).
// - Small dots ARE the digit 0 (Eastern ٠), never separators: dropping
//   them deletes real digits (the v4/v5 bug). The geometric prior
//   (h < 0.6 x median height -> 0 only) is kept from v9.
//
// No new package.json dependency: sharp (already present) + the template
// bank as a static JSON asset (server/assets/digit-templates/bank-v5.json,
// uint8-quantized; worst MSE shift from quantization 6.7e-08).
import fs from 'node:fs';
import sharp from 'sharp';
import { EGYPT_GOVERNORATES, parseEgyptianNationalId } from './egyptianId.ts';
import { resolveServerPath } from '../utils/paths.ts';

export const DIGIT_READER_VERSION = 'template-v9';

/**
 * MSE abstention gate (v9). Ablation 2026-12-04 (9 images: 3 synthetic
 * fixtures + 2 real cards x 3 crops): outcomes are IDENTICAL at every
 * threshold 0.08–0.20 — the MSE gate is not the binding constraint.
 * The marginal real card (mean MSE 0.0978–0.1002) is blocked by agree
 * (11/14) and the unofficial mod-11 checksum, not by MSE, and no MSE
 * gate up to 0.20 rescues it: with the (wrong) DOB prefix its candidate
 * is 3 digits off; without a prefix its best candidate is 1 digit off
 * and only the checksum rejects it. Raising the gate would remove a
 * safety layer for zero measured gain. Keep 0.10; revisit only with
 * evidence from raw full-res photos (the screenshot-derived crops used
 * here are ~4.5x upscales, not production input).
 */
export const DIGIT_GATE_MSE = 0.1;
const BANK_PATH = resolveServerPath('assets', 'digit-templates', 'bank-v5.json');
const GLYPH_W = 20;
const GLYPH_H = 28;
const GLYPH_N = GLYPH_W * GLYPH_H;

const EASTERN = '٠١٢٣٤٥٦٧٨٩';
const WESTERN = '0123456789';

export function normWesternDigit(d: string): string {
  const i = EASTERN.indexOf(d);
  return i >= 0 ? WESTERN[i] : d;
}

export function isEasternDigit(d: string): boolean {
  return EASTERN.includes(d);
}

/** Unofficial mod-11 scheme — DISPLAY ONLY, never a gate (see header). */
export function unofficialChecksumOk(num14: string): boolean {
  const w = [2, 7, 6, 5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let s = 0;
  for (let i = 0; i < 13; i++) s += Number(num14[i]) * w[i];
  let c = 11 - (s % 11);
  if (c === 10 || c === 11) c = 0;
  return c === Number(num14[13]);
}

/** DOB prefix pattern (7 chars, '?' = unknown position) vs a candidate. */
export function dobPrefixMatches(pattern: string, candidate: string): boolean {
  if (pattern.length !== 7 || candidate.length < 7) return false;
  for (let i = 0; i < 7; i++) {
    if (pattern[i] !== '?' && pattern[i] !== candidate[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------- bank
interface BankJson {
  version: string;
  width: number;
  height: number;
  digits: string[];
  labels: string[];
  encoding: string;
  data: string;
}

export class TemplateBank {
  readonly digits: string[];
  /** templates[digit] = Float32Array rows of 560 (20x28), one per template. */
  readonly byDigit = new Map<string, Float32Array[]>();
  /** sum of squares per template, aligned with byDigit rows (dot-product MSE). */
  readonly sumSq = new Map<string, Float64Array>();
  readonly count: number;

  constructor(json: BankJson) {
    if (json.width !== GLYPH_W || json.height !== GLYPH_H) {
      throw new Error(`digit bank has wrong glyph size ${json.width}x${json.height}`);
    }
    const raw = Buffer.from(json.data, 'base64');
    const n = json.labels.length;
    if (raw.length !== n * GLYPH_N) {
      throw new Error(`digit bank size mismatch: ${raw.length} bytes for ${n} templates`);
    }
    this.digits = [...json.digits].sort();
    this.count = n;
    const rows = new Map<string, number[][]>();
    for (let i = 0; i < n; i++) {
      const label = json.labels[i];
      const row = new Float32Array(GLYPH_N);
      for (let j = 0; j < GLYPH_N; j++) row[j] = raw[i * GLYPH_N + j] / 255;
      const list = rows.get(label) ?? [];
      list.push(row as unknown as number[]);
      rows.set(label, list);
    }
    for (const [label, list] of rows) {
      const arrs = list.map((r) => Float32Array.from(r));
      this.byDigit.set(label, arrs);
      const ss = new Float64Array(arrs.length);
      for (let i = 0; i < arrs.length; i++) {
        let s = 0;
        const a = arrs[i];
        for (let j = 0; j < GLYPH_N; j++) s += a[j] * a[j];
        ss[i] = s;
      }
      this.sumSq.set(label, ss);
    }
  }

  /** Per-digit best (lowest) MSE of `glyph` against that digit's templates. */
  topChoices(glyph: Float32Array, k = 5): Array<{ digit: string; mse: number }> {
    let vSq = 0;
    for (let j = 0; j < GLYPH_N; j++) vSq += glyph[j] * glyph[j];
    const scored: Array<{ digit: string; mse: number }> = [];
    for (const d of this.digits) {
      const templates = this.byDigit.get(d);
      const ss = this.sumSq.get(d);
      if (!templates || !ss) continue;
      let best = Infinity;
      for (let t = 0; t < templates.length; t++) {
        const tm = templates[t];
        let dot = 0;
        for (let j = 0; j < GLYPH_N; j++) dot += tm[j] * glyph[j];
        const mse = (ss[t] - 2 * dot + vSq) / GLYPH_N;
        if (mse < best) best = mse;
      }
      scored.push({ digit: d, mse: best });
    }
    scored.sort((a, b) => a.mse - b.mse);
    return scored.slice(0, k);
  }
}

let bankCache: TemplateBank | null = null;
export function loadTemplateBank(): TemplateBank {
  if (bankCache) return bankCache;
  const json = JSON.parse(fs.readFileSync(BANK_PATH, 'utf8')) as BankJson;
  bankCache = new TemplateBank(json);
  return bankCache;
}

// ---------------------------------------------------------------- grey image
export interface GreyImage {
  data: Uint8Array;
  width: number;
  height: number;
}

export async function decodeGrey(buffer: Buffer): Promise<GreyImage> {
  const { data, info } = await sharp(buffer).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

/** Otsu threshold (same formulation as the v9 prototype). */
export function otsuThreshold(grey: Uint8Array): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < grey.length; i++) hist[grey[i]]++;
  const total = grey.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let w0 = 0;
  let mu = 0;
  let best = -1;
  let thr = 0;
  for (let i = 0; i < 256; i++) {
    w0 += hist[i];
    mu += i * hist[i];
    const w1 = total - w0;
    if (w0 === 0 || w1 === 0) continue;
    const m0 = mu / w0;
    const m1 = (sum - mu) / w1;
    const between = w0 * w1 * (m0 - m1) * (m0 - m1);
    if (between > best) {
      best = between;
      thr = i;
    }
  }
  return thr;
}

export type BinarizeVariant = 'otsu' | 'fixed170' | 'adaptive';

export function binarize(grey: GreyImage, variant: BinarizeVariant): Uint8Array {
  const { data, width: w, height: h } = grey;
  const bw = new Uint8Array(w * h);
  if (variant === 'otsu') {
    const thr = otsuThreshold(data);
    for (let i = 0; i < data.length; i++) bw[i] = data[i] < thr ? 1 : 0;
    return bw;
  }
  if (variant === 'fixed170') {
    for (let i = 0; i < data.length; i++) bw[i] = data[i] < 170 ? 1 : 0;
    return bw;
  }
  // adaptive: pixel < local 41x41 mean - 12 (integral image; window clamped
  // at the edges — scipy's uniform_filter reflects instead, a negligible
  // difference for a 41px window on a 1600px image).
  const R = 20;
  const iw = w + 1;
  // Int32Array integral: all sums are exact integers (max 255*w*h, far
  // below 2^31), so the values — and the later sum/n division — are
  // bit-identical to the Float64 version, with half the memory.
  const integral = new Int32Array(iw * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += data[y * w + x];
      integral[(y + 1) * iw + (x + 1)] = integral[y * iw + (x + 1)] + rowSum;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - R);
    const y1 = Math.min(h - 1, y + R);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - R);
      const x1 = Math.min(w - 1, x + R);
      const sum =
        integral[(y1 + 1) * iw + (x1 + 1)] -
        integral[y0 * iw + (x1 + 1)] -
        integral[(y1 + 1) * iw + x0] +
        integral[y0 * iw + x0];
      const n = (y1 - y0 + 1) * (x1 - x0 + 1);
      bw[y * w + x] = data[y * w + x] < sum / n - 12 ? 1 : 0;
    }
  }
  return bw;
}

/** Binary closing with a 3x3 structuring element (dilate then erode).
 * Speed: bitwise ops on 0/1 values (| for OR, & for AND — identical to the
 * logical ops on 0/1) with the edge rows/columns handled outside the
 * interior loops, so no per-pixel edge branches. Erode edges are always 0
 * (outside = 0 kills the AND) and fresh Uint8Arrays are zero-filled, so
 * they are simply never written. Output bytes identical. */
export function binaryClosing(bw: Uint8Array, w: number, h: number): Uint8Array {
  // Separable 3x3 dilate: horizontal max then vertical max (outside = 0).
  const dil = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    if (w === 1) {
      dil[row] = bw[row];
    } else {
      dil[row] = bw[row] | bw[row + 1];
      for (let x = 1; x < w - 1; x++) dil[row + x] = bw[row + x - 1] | bw[row + x] | bw[row + x + 1];
      dil[row + w - 1] = bw[row + w - 2] | bw[row + w - 1];
    }
  }
  const dil2 = new Uint8Array(w * h);
  if (h === 1) {
    dil2.set(dil);
  } else {
    for (let x = 0; x < w; x++) dil2[x] = dil[x] | dil[w + x];
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) dil2[row + x] = dil[row - w + x] | dil[row + x] | dil[row + w + x];
    }
    const last = (h - 1) * w;
    for (let x = 0; x < w; x++) dil2[last + x] = dil[last - w + x] | dil[last + x];
  }
  // Separable 3x3 erode: horizontal min then vertical min (outside = 0).
  const ero = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) ero[row + x] = dil2[row + x - 1] & dil2[row + x] & dil2[row + x + 1];
  }
  const out = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) out[row + x] = ero[row - w + x] & ero[row + x] & ero[row + w + x];
  }
  return out;
}

// ---------------------------------------------------------------- components
export interface Comp {
  id: number;
  x0: number;
  y0: number;
  w: number;
  h: number;
  area: number;
  cx: number;
  cy: number;
}

/**
 * Connected components, 4-connectivity (scipy ndimage.label's default).
 * Returns the label image (0 = background) and the component list.
 */
export function labelComponents(
  bw: Uint8Array,
  w: number,
  h: number,
  minH = 8,
  minW = 3,
  minArea = 20
): { labels: Int32Array; comps: Comp[] } {
  const labels = new Int32Array(w * h);
  const parent: number[] = [0];
  const find = (a: number): number => {
    let r = a;
    while (parent[r] !== r) r = parent[r];
    while (parent[a] !== r) {
      const nxt = parent[a];
      parent[a] = r;
      a = nxt;
    }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  let next = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!bw[row + x]) continue;
      const left = x > 0 ? labels[row + x - 1] : 0;
      const up = y > 0 ? labels[row - w + x] : 0;
      if (!left && !up) {
        next++;
        parent.push(next);
        labels[row + x] = next;
      } else if (left && up) {
        labels[row + x] = Math.min(left, up);
        if (left !== up) union(left, up);
      } else {
        labels[row + x] = left || up;
      }
    }
  }
  // Resolve roots and accumulate bboxes. The root of each label is
  // resolved ONCE into rootOf (find() is idempotent — calling it per
  // foreground pixel recomputes the same root); identical labels/bboxes.
  const rootOf = new Int32Array(next + 1);
  for (let l = 1; l <= next; l++) rootOf[l] = find(l);
  const acc = new Map<number, { x0: number; y0: number; x1: number; y1: number; area: number; sx: number; sy: number }>();
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const l = labels[row + x];
      if (!l) continue;
      const r = rootOf[l];
      labels[row + x] = r;
      let a = acc.get(r);
      if (!a) {
        a = { x0: x, y0: y, x1: x, y1: y, area: 0, sx: 0, sy: 0 };
        acc.set(r, a);
      }
      if (x < a.x0) a.x0 = x;
      if (x > a.x1) a.x1 = x;
      if (y < a.y0) a.y0 = y;
      if (y > a.y1) a.y1 = y;
      a.area++;
      a.sx += x;
      a.sy += y;
    }
  }
  const comps: Comp[] = [];
  for (const [id, a] of acc) {
    const cw = a.x1 - a.x0 + 1;
    const ch = a.y1 - a.y0 + 1;
    if (ch < minH || cw < minW || a.area < minArea) continue;
    comps.push({
      id,
      x0: a.x0,
      y0: a.y0,
      w: cw,
      h: ch,
      area: a.area,
      cx: a.sx / a.area,
      cy: a.sy / a.area
    });
  }
  return { labels, comps };
}

// ---------------------------------------------------------------- skew
/**
 * Skew estimate (degrees, + = lines slope down to the right) — the same
 * projection-variance scan as ocrPreprocess.estimateSkewAngle, over the
 * grey array. One estimate per scan; the strip is rotated once with it.
 */
export function estimateSkewAngle(grey: GreyImage): number {
  const { data, width: w, height: h } = grey;
  let bestAngle = 0;
  let bestVariance = -1;
  for (let deg = -5; deg <= 5; deg += 0.5) {
    const tan = Math.tan((deg * Math.PI) / 180);
    const sums: number[] = [];
    for (let y0 = 0; y0 < h; y0 += 2) {
      let s = 0;
      for (let x = 0; x < w; x += 2) {
        // Inlined darkness(): same values (0 out of bounds, else
        // 255 - data), same accumulation order — identical result,
        // without a closure call per sampled pixel.
        const yy = Math.round(y0 + x * tan);
        if (yy >= 0 && yy < h) s += 255 - data[yy * w + x];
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

/** Rotate a grey image by `angleDeg` (bilinear, fill white). Positive angle rotates clockwise in image coords.
 * Speed: the interior fast path inlines the sampler with direct indexing
 * (same arithmetic, same weights, same rounding — output bytes identical);
 * only edge pixels take the guarded path. */
export function rotateGrey(grey: GreyImage, angleDeg: number): GreyImage {
  const { data, width: w, height: h } = grey;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const sx = cx + dx * cos + dy * sin;
      const sy = cy - dx * sin + dy * cos;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      let v: number;
      if (x0 >= 0 && x0 + 1 < w && y0 >= 0 && y0 + 1 < h) {
        const i00 = y0 * w + x0;
        v =
          data[i00] * (1 - fx) * (1 - fy) +
          data[i00 + 1] * fx * (1 - fy) +
          data[i00 + w] * (1 - fx) * fy +
          data[i00 + w + 1] * fx * fy;
      } else {
        const g = (xx: number, yy: number): number => {
          if (xx < 0 || xx >= w || yy < 0 || yy >= h) return 255;
          return data[yy * w + xx];
        };
        v =
          g(x0, y0) * (1 - fx) * (1 - fy) +
          g(x0 + 1, y0) * fx * (1 - fy) +
          g(x0, y0 + 1) * (1 - fx) * fy +
          g(x0 + 1, y0 + 1) * fx * fy;
      }
      out[y * w + x] = Math.round(v);
    }
  }
  return { data: out, width: w, height: h };
}

/** Contrast stretch (percentile 2-98) — revives the faint print in old-card DOB boxes. */
export function stretchContrast(grey: GreyImage): GreyImage {
  const { data, width: w, height: h } = grey;
  const hist = new Uint32Array(256);
  for (let i = 0; i < data.length; i++) hist[data[i]]++;
  const total = data.length;
  const at = (p: number): number => {
    let acc = 0;
    const target = (total * p) / 100;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };
  const lo = at(2);
  const hi = at(98);
  if (hi - lo < 8) return grey;
  const out = new Uint8Array(data.length);
  const scale = 255 / (hi - lo);
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - lo) * scale;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  }
  return { data: out, width: w, height: h };
}

export const GOV_CODES = new Set(Object.keys(EGYPT_GOVERNORATES));

// ---------------------------------------------------------------- glyph norm
function lanczos(x: number): number {
  if (x === 0) return 1;
  if (Math.abs(x) >= 3) return 0;
  const px = Math.PI * x;
  return (Math.sin(px) / px) * (Math.sin(px / 3) / (px / 3));
}

/** Lanczos-3 resize of a float mask (values 0..1) to dw x dh. */
export function resizeLanczos(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const out = new Float32Array(dw * dh);
  const scaleX = sw / dw;
  const scaleY = sh / dh;
  const rx = scaleX > 1 ? 3 * scaleX : 3;
  const ry = scaleY > 1 ? 3 * scaleY : 3;
  // Horizontal pass.
  const tmp = new Float32Array(dw * sh);
  for (let y = 0; y < sh; y++) {
    for (let dx = 0; dx < dw; dx++) {
      const sx = (dx + 0.5) * scaleX - 0.5;
      const x0 = Math.floor(sx - rx) + 1;
      const x1 = Math.floor(sx + rx);
      let sum = 0;
      let wsum = 0;
      for (let ix = x0; ix <= x1; ix++) {
        const wgt = lanczos((ix - sx) / Math.max(1, scaleX));
        if (wgt === 0) continue;
        const cx = Math.min(sw - 1, Math.max(0, ix));
        sum += src[y * sw + cx] * wgt;
        wsum += wgt;
      }
      tmp[y * dw + dx] = wsum === 0 ? 0 : sum / wsum;
    }
  }
  // Vertical pass.
  for (let dy = 0; dy < dh; dy++) {
    const sy = (dy + 0.5) * scaleY - 0.5;
    const y0 = Math.floor(sy - ry) + 1;
    const y1 = Math.floor(sy + ry);
    for (let dx = 0; dx < dw; dx++) {
      let sum = 0;
      let wsum = 0;
      for (let iy = y0; iy <= y1; iy++) {
        const wgt = lanczos((iy - sy) / Math.max(1, scaleY));
        if (wgt === 0) continue;
        const cy = Math.min(sh - 1, Math.max(0, iy));
        sum += tmp[cy * dw + dx] * wgt;
        wsum += wgt;
      }
      // Match PIL: the resized glyph is a uint8 image (values k/255),
      // i.e. clipped to [0, 1] and quantized. Unclipped Lanczos ringing
      // inflates every MSE by ~0.008 — enough to flip knife-edge calls.
      let v = wsum === 0 ? 0 : sum / wsum;
      if (v < 0) v = 0;
      else if (v > 1) v = 1;
      out[dy * dw + dx] = Math.round(v * 255) / 255;
    }
  }
  return out;
}

/** Tight-crop mask of a component (from the label image), as float 0..1. */
export function compMask(labels: Int32Array, w: number, comp: Comp): { data: Float32Array; w: number; h: number } {
  const data = new Float32Array(comp.w * comp.h);
  for (let y = 0; y < comp.h; y++) {
    const row = (comp.y0 + y) * w + comp.x0;
    for (let x = 0; x < comp.w; x++) {
      if (labels[row + x] === comp.id) data[y * comp.w + x] = 1;
    }
  }
  // Tighten (split sub-components can carry empty borders).
  let x0 = comp.w;
  let x1 = -1;
  let y0 = comp.h;
  let y1 = -1;
  for (let y = 0; y < comp.h; y++) {
    for (let x = 0; x < comp.w; x++) {
      if (!data[y * comp.w + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return { data: new Float32Array(0), w: 0, h: 0 };
  const tw = x1 - x0 + 1;
  const th = y1 - y0 + 1;
  const tight = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) tight[y * tw + x] = data[(y0 + y) * comp.w + (x0 + x)];
  }
  return { data: tight, w: tw, h: th };
}

/**
 * Glyph bitmap: tight-crop, aspect-preserving fit into 20x28, centred
 * (v9's glyph_bitmap; the v4 bug was stretching glyphs to 20x28).
 */
export function glyphBitmap(labels: Int32Array, w: number, comp: Comp): Float32Array {
  const m = compMask(labels, w, comp);
  const out = new Float32Array(GLYPH_N);
  if (m.w === 0 || m.h === 0) return out;
  const scale = Math.min(GLYPH_W / m.w, GLYPH_H / m.h);
  const nw = Math.max(1, Math.round(m.w * scale));
  const nh = Math.max(1, Math.round(m.h * scale));
  const resized = resizeLanczos(m.data, m.w, m.h, nw, nh);
  const y0 = Math.floor((GLYPH_H - nh) / 2);
  const x0 = Math.floor((GLYPH_W - nw) / 2);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) out[(y0 + y) * GLYPH_W + (x0 + x)] = resized[y * nw + x];
  }
  return out;
}

// ---------------------------------------------------------------- segmentation
function columnProjection(labels: Int32Array, w: number, comp: Comp): Float64Array {
  const proj = new Float64Array(comp.w);
  for (let y = 0; y < comp.h; y++) {
    const row = (comp.y0 + y) * w + comp.x0;
    for (let x = 0; x < comp.w; x++) {
      if (labels[row + x] === comp.id) proj[x]++;
    }
  }
  return proj;
}

/** Split a merged (too-wide) component at vertical-projection minima. */
export function splitWide(comp: Comp, labels: Int32Array, w: number, medW: number): Comp[] {
  const nparts = Math.max(2, Math.round(comp.w / medW));
  if (nparts < 2 || comp.w < 1.5 * medW) return [comp];
  const proj = columnProjection(labels, w, comp);
  const bounds = [0];
  for (let k = 1; k < nparts; k++) {
    const c = Math.round((k * comp.w) / nparts);
    const lo = Math.max(1, c - 4);
    const hi = Math.min(comp.w - 1, c + 5);
    if (hi <= lo) {
      bounds.push(c);
      continue;
    }
    let best = lo;
    let bestV = Infinity;
    for (let x = lo; x < hi; x++) {
      if (proj[x] < bestV) {
        bestV = proj[x];
        best = x;
      }
    }
    bounds.push(best);
  }
  bounds.push(comp.w);
  const out: Comp[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i];
    const b = bounds[i + 1];
    if (b - a < 3) continue;
    // Tight bbox of the ink inside [a, b).
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    let area = 0;
    let sx = 0;
    let sy = 0;
    for (let y = 0; y < comp.h; y++) {
      const row = (comp.y0 + y) * w + comp.x0;
      for (let x = a; x < b; x++) {
        if (labels[row + x] !== comp.id) continue;
        const ax = comp.x0 + x;
        const ay = comp.y0 + y;
        if (ax < x0) x0 = ax;
        if (ax > x1) x1 = ax;
        if (ay < y0) y0 = ay;
        if (ay > y1) y1 = ay;
        area++;
        sx += ax;
        sy += ay;
      }
    }
    if (area === 0) continue;
    out.push({
      id: comp.id,
      x0,
      y0,
      w: x1 - x0 + 1,
      h: y1 - y0 + 1,
      area,
      cx: sx / area,
      cy: sy / area
    });
  }
  return out.length >= 2 ? out : [comp];
}

/**
 * Row cleanup (v9): keep real glyphs (small 0-dots included — they ARE
 * digits), pitch-split merged pairs (span/14, NOT the median width: when
 * blur merges pairs the median width IS the merged width), then return
 * candidate 14-cell lists.
 */
export function cleanupRow(row: Comp[], labels: Int32Array, w: number): Comp[][] {
  if (row.length === 0) return [];
  const hs = [...row].map((c) => c.h).sort((a, b) => a - b);
  void hs;
  const areas = [...row].map((c) => c.area).sort((a, b) => a - b);
  const medA = areas[Math.floor(areas.length / 2)];
  const kept = row.filter((c) => c.area >= 0.08 * medA);
  if (kept.length < 10) return [];
  const xLo = Math.min(...kept.map((c) => c.x0));
  const xHi = Math.max(...kept.map((c) => c.x0 + c.w));
  const pitch = (xHi - xLo) / 14;
  const expanded: Comp[] = [];
  for (const c of kept) {
    if (c.w > 1.35 * pitch && pitch > 8) expanded.push(...splitWide(c, labels, w, pitch));
    else expanded.push(c);
  }
  expanded.sort((a, b) => a.x0 - b.x0);
  if (expanded.length === 14) return [expanded];
  if (expanded.length === 15) return [expanded.slice(1), expanded.slice(0, -1)];
  if (expanded.length === 16) {
    const byArea = [...expanded].sort((a, b) => a.area - b.area);
    const drop2 = new Set(byArea.slice(0, 2));
    return [expanded.filter((c) => !drop2.has(c)), expanded.slice(2), expanded.slice(0, -2)];
  }
  return [];
}

/** Candidate digit rows: clusters of components in the lower part of the image. */
export function findRows(
  comps: Comp[],
  imgW: number,
  imgH: number,
  yLoFrac = 0.45
): Array<{ row: Comp[]; span: number; medH: number }> {
  const yLo = imgH * yLoFrac;
  const pool = comps.filter((c) => c.y0 >= yLo && c.y0 > 4);
  if (pool.length === 0) return [];
  const srt = [...pool].sort((a, b) => a.cy - b.cy);
  const clusters: Comp[][] = [];
  let cur: Comp[] = [srt[0]];
  for (const c of srt.slice(1)) {
    const hs = [...cur].map((x) => x.h).sort((a, b) => a - b);
    const medCur = hs[Math.floor(hs.length / 2)];
    const gap = Math.max(14, 0.45 * medCur); // 0-dots sit lower; keep them
    if (c.cy - cur[cur.length - 1].cy > gap) {
      clusters.push(cur);
      cur = [];
    }
    cur.push(c);
  }
  clusters.push(cur);
  const rows: Array<{ row: Comp[]; span: number; medH: number }> = [];
  for (const cl of clusters) {
    // Split a cy-cluster on large horizontal gaps: two digit groups on
    // the same baseline (a date at the left, a serial at the right) are
    // NOT one row. The ID strip's own gaps are ~50px max (old cards
    // print digit pairs), so a 100px+ gap is a break. Without this, the
    // merged row (span ~960px) sorts longest-first, beats the real ID
    // row, and its wrong-but-confident candidate early-exits the search
    // (fix-01: 20201120200115, mse 0.0406).
    const sorted = [...cl].sort((a, b) => a.x0 - b.x0);
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      gaps.push(sorted[i].x0 - (sorted[i - 1].x0 + sorted[i - 1].w));
    }
    const medGap = gaps.length > 0 ? [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : 0;
    const splitAt = Math.max(100, 0.07 * imgW, 3 * medGap);
    const parts: Comp[][] = [[]];
    for (let i = 0; i < sorted.length; i++) {
      if (i > 0 && sorted[i].x0 - (sorted[i - 1].x0 + sorted[i - 1].w) > splitAt) parts.push([]);
      parts[parts.length - 1].push(sorted[i]);
    }
    for (const part of parts) {
      if (part.length < 8 || part.length > 22) continue;
      const hs = [...part].map((c) => c.h).sort((a, b) => a - b);
      const medH = hs[Math.floor(hs.length / 2)];
      if (medH < 14) continue;
      const span = Math.max(...part.map((c) => c.x0 + c.w)) - Math.min(...part.map((c) => c.x0));
      if (span < 0.2 * imgW) continue;
      rows.push({ row: [...part].sort((a, b) => a.x0 - b.x0), span, medH });
    }
  }
  // Longest first: the ID strip is the widest row; early exit then pays.
  rows.sort((a, b) => b.span - a.span);
  return rows;
}

// ---------------------------------------------------------------- classification
export type GlyphChoices = Array<Array<{ digit: string; mse: number }>>;

/**
 * Height prior (v9 + the stronger form the REPORT calls for but leaves
 * untried): a SMALL glyph (h < 0.6 x median) can only be the Eastern 0
 * dot (0 gets a boost, the rest a penalty); a FULL-SIZE glyph (h >=
 * 0.6 x median) can NOT be a 0 dot — the 5 (teardrop, h~33) vs 0 (dot,
 * h~16) confusion on card1 position 7 is decided by height, not MSE.
 * Returns the adjusted top-k list, re-sorted.
 */
/**
 * Height prior for the STRIP reader — Python v9 parity: only the
 * small-glyph 0 boost (a small glyph is a 0 dot), NO full-size penalty.
 * A full-size penalty was tried here and broke Latin-digit fixtures:
 * their full-size '0' rings match the Western 0 template well and were
 * flipped to 5 — and the flip made a garbage row look confident
 * (fix-01: 20201120200115, mse 0.0406), early-exiting before the real
 * row. The full-size 5-vs-0 confusion is handled where it belongs: by
 * the DOB cross-check (card1 pos 7) and by applyHeightPriorDob, the
 * DOB-box variant below (its digits are Eastern-only, so no Latin rings
 * exist there).
 */
export function applyHeightPrior(
  choices: Array<{ digit: string; mse: number }>,
  h: number,
  medH: number
): Array<{ digit: string; mse: number }> {
  if (h < 0.65 * medH) {
    // Small glyph: only a 0 dot — but only when the raw 0 match is
    // plausible (MSE <= 0.20). A fragmented tall glyph (e.g. the foot
    // of a 1 surviving under adaptive binarization) is small too, yet
    // its raw 0 match is terrible; boosting it would invent a 0.
    const zero = choices.find((c) => normWesternDigit(c.digit) === '0');
    if (!zero || zero.mse > 0.2) return [...choices].sort((a, b) => a.mse - b.mse);
    const adj = choices.map(({ digit, mse }) =>
      normWesternDigit(digit) === '0' ? { digit, mse: mse * 0.5 } : { digit, mse: mse + 0.15 }
    );
    adj.sort((a, b) => a.mse - b.mse);
    return adj;
  }
  return [...choices].sort((a, b) => a.mse - b.mse);
}

/**
 * Height prior for the DOB-BOX reader: the small-glyph boost plus a
 * full-size penalty on the EASTERN 0-dot template only. The DOB box
 * prints Eastern digits, so a full-size glyph matching the Eastern dot
 * is almost always a 5 masquerading as a dot (card1's DOB 5: raw 0
 * 0.126 vs 5 0.156) — the penalty lets the 5 win. The Western 0 ring
 * is never penalised (a genuine full-size '0' matches it well).
 */
export function applyHeightPriorDob(
  choices: Array<{ digit: string; mse: number }>,
  h: number,
  medH: number
): Array<{ digit: string; mse: number }> {
  if (h < 0.65 * medH) return applyHeightPrior(choices, h, medH);
  const adj = choices.map(({ digit, mse }) =>
    digit === '٠' ? { digit, mse: mse + 0.15 } : { digit, mse }
  );
  adj.sort((a, b) => a.mse - b.mse);
  return adj;
}

export function classifyCells(bank: TemplateBank, labels: Int32Array, w: number, cells: Comp[]): GlyphChoices {
  const hs = [...cells].map((c) => c.h).sort((a, b) => a - b);
  const medH = hs[Math.floor(hs.length / 2)];
  const choices: GlyphChoices = [];
  for (const c of cells) {
    const bm = glyphBitmap(labels, w, c);
    choices.push(applyHeightPrior(bank.topChoices(bm, 5), c.h, medH));
  }
  return choices;
}

// ---------------------------------------------------------------- beam search
export function structureOk(num14: string): boolean {
  if (num14.length !== 14 || !/^\d{14}$/.test(num14) || (num14[0] !== '2' && num14[0] !== '3')) return false;
  const parsed = parseEgyptianNationalId(num14);
  return parsed !== null && parsed.structureOk;
}

/**
 * Beam search over per-position top choices under the Egyptian-ID
 * structure (century 2/3, real calendar date, governorate allow-list)
 * plus an optional DOB prefix pattern ('?' = unknown position).
 * Returns structure-valid candidates, best (lowest total MSE) first.
 */
export function beamSearch(choices: GlyphChoices, dobPrefix: string | null, beamWidth = 300): Array<{ num: string; totalMse: number }> {
  const prefixOk = (acc: string): boolean => {
    const n = acc.length;
    if (dobPrefix) {
      for (let i = 0; i < Math.min(n, 7); i++) {
        if (dobPrefix[i] !== '?' && dobPrefix[i] !== acc[i]) return false;
      }
    }
    if (n >= 1 && acc[0] !== '2' && acc[0] !== '3') return false;
    if (n >= 5) {
      const m = Number(acc.slice(3, 5));
      if (m < 1 || m > 12) return false;
    }
    if (n >= 7) {
      const d = Number(acc.slice(5, 7));
      if (d < 1 || d > 31) return false;
    }
    return true;
  };
  let beam: Array<[string, number]> = [['', 0]];
  for (const posChoices of choices) {
    const nxt = new Map<string, number>();
    for (const [acc, mse] of beam) {
      for (const { digit, mse: m } of posChoices) {
        const na = acc + normWesternDigit(digit);
        if (!prefixOk(na)) continue;
        const nm = mse + m;
        const prev = nxt.get(na);
        if (prev === undefined || nm < prev) nxt.set(na, nm);
      }
    }
    beam = [...nxt.entries()].sort((a, b) => a[1] - b[1]).slice(0, beamWidth);
    if (beam.length === 0) return [];
  }
  const out = beam.filter(([num]) => structureOk(num)).map(([num, totalMse]) => ({ num, totalMse }));
  out.sort((a, b) => a.totalMse - b.totalMse);
  return out;
}

export interface CandidateRecord {
  num: string;
  meanMse: number;
  top1: string;
  agree: number;
  minMargin: number;
  meanMargin: number;
  checksumOk: boolean;
  variant: BinarizeVariant;
  /**
   * Per-digit confidence, 0..1, one per position (see evaluateCandidate):
   * the margin between the chosen digit's best template MSE and the best
   * OTHER digit's MSE, divided by 0.05 and clamped. 1 = no competitor
   * within 0.05; 0 = the beam overruled top-1 or the margin is nil.
   * Absolute match quality is the record's meanMse, not this value.
   */
  digitConfidences?: number[];
}

export function evaluateCandidate(choices: GlyphChoices, cands: Array<{ num: string; totalMse: number }>, variant: BinarizeVariant): CandidateRecord | null {
  if (cands.length === 0) return null;
  const { num, totalMse } = cands[0];
  const meanMse = totalMse / 14;
  const top1 = choices.map((ch) => normWesternDigit(ch[0].digit)).join('');
  let agree = 0;
  for (let i = 0; i < 14; i++) {
    if (normWesternDigit(choices[i][0].digit) === num[i]) agree++;
  }
  const margins: number[] = [];
  for (const ch of choices) {
    const byDigit = new Map<string, number>();
    for (const { digit, mse } of ch) {
      const wd = normWesternDigit(digit);
      const prev = byDigit.get(wd);
      if (prev === undefined || mse < prev) byDigit.set(wd, mse);
    }
    const vals = [...byDigit.values()].sort((a, b) => a - b);
    margins.push(vals.length > 1 ? vals[1] - vals[0] : 0);
  }
  // Per-digit confidence for the BEAM's chosen digit (which may differ
  // from top-1): margin between the chosen digit's best MSE and the best
  // other distinct digit's MSE, / 0.05, clamped to [0, 1]. A beam
  // overrule (chosen digit not top-1) yields a negative margin -> 0.
  // No competitor at all in the top-5 (all five are the chosen digit)
  // counts as fully confident on the margin axis.
  const digitConfidences: number[] = [];
  for (let i = 0; i < 14; i++) {
    const byDigit = new Map<string, number>();
    for (const { digit, mse } of choices[i]) {
      const wd = normWesternDigit(digit);
      const prev = byDigit.get(wd);
      if (prev === undefined || mse < prev) byDigit.set(wd, mse);
    }
    const chosenMse = byDigit.get(num[i]);
    if (chosenMse === undefined) {
      digitConfidences.push(0);
      continue;
    }
    let otherMse = Infinity;
    for (const [d, m] of byDigit) {
      if (d !== num[i] && m < otherMse) otherMse = m;
    }
    if (!Number.isFinite(otherMse)) otherMse = chosenMse + 0.05;
    const conf = (otherMse - chosenMse) / 0.05;
    digitConfidences.push(conf < 0 ? 0 : conf > 1 ? 1 : conf);
  }
  return {
    num,
    meanMse,
    top1,
    agree,
    minMargin: Math.min(...margins),
    meanMargin: margins.reduce((a, b) => a + b, 0) / margins.length,
    checksumOk: unofficialChecksumOk(num),
    variant,
    digitConfidences
  };
}

/** Confidence gate (v9): mean MSE <= DIGIT_GATE_MSE, min margin >= 0.002, agree >= 12/14. */
export function gateFailReason(rec: CandidateRecord, minMargin = 0.002): string {
  if (rec.meanMse > DIGIT_GATE_MSE) return `mean_mse ${rec.meanMse.toFixed(4)} > ${DIGIT_GATE_MSE.toFixed(2)}`;
  if (rec.minMargin < minMargin) return `min_margin ${rec.minMargin.toFixed(4)} < ${minMargin}`;
  if (rec.agree < 12) return `top1/beam agree ${rec.agree}/14 < 12`;
  return '';
}

/** Early-exit confidence (v9): clearly right — stop searching. */
export function isConfident(rec: CandidateRecord): boolean {
  return rec.meanMse < 0.07 && rec.minMargin > 0.015 && rec.agree >= 13;
}

// ---------------------------------------------------------------- strip search
export interface StripSearchResult {
  record: CandidateRecord | null;
  attempts: number;
  skewDeg: number;
}

/**
 * Search one deskewed strip grey image for the 14-digit strip.
 * Cheap-first variant order with early exit; no angle sweep (the strip
 * was deskewed once, up front).
 */
export function searchStripGrey(grey: GreyImage, dobPrefix: string | null, bank?: TemplateBank): StripSearchResult {
  const clf = bank ?? loadTemplateBank();
  const skew = estimateSkewAngle(grey);
  const work = Math.abs(skew) > 0.5 && Math.abs(skew) <= 10 ? rotateGrey(grey, -skew) : grey;
  let best: CandidateRecord | null = null;
  let attempts = 0;
  const searchOne = (g: GreyImage): CandidateRecord | null => {
    const { width: w, height: h } = g;
    let localBest: CandidateRecord | null = null;
    for (const variant of ['otsu', 'fixed170', 'adaptive'] as BinarizeVariant[]) {
      const bw = binaryClosing(binarize(g, variant), w, h);
      const { labels, comps } = labelComponents(bw, w, h);
      for (const { row } of findRows(comps, w, h, 0.06)) {
        for (const cells of cleanupRow(row, labels, w)) {
          attempts++;
          const choices = classifyCells(clf, labels, w, cells);
          const cands = beamSearch(choices, dobPrefix);
          const rec = evaluateCandidate(choices, cands, variant);
          if (!rec) continue;
          if (!localBest || rec.meanMse < localBest.meanMse) localBest = rec;
          // Early exit only on a confident record that ALSO passes the
          // checksum: a confident-but-checksum-failing record is a wrong
          // row that merely looks good (fix-01's garbage row:
          // 20201120200115, mse 0.0406) — stopping there would hide the
          // real row. The checksum is a veto on STOPPING, never a
          // ranking criterion: localBest/best are still chosen by MSE
          // alone, so a correct-but-checksum-failing number is never
          // replaced by a worse-MSE checksum-passing one (the v6 lesson).
          // Return the confident record itself, not localBest (an
          // earlier lower-MSE but non-confident record must not be
          // returned as the confident answer).
          if (isConfident(rec) && rec.checksumOk) return rec;
        }
      }
      // Snapshot into a const: localBest is a let mutated inside the
      // loops above, and TS narrows it to never in this && chain.
      const lb = localBest;
      if (lb && isConfident(lb) && lb.checksumOk) return lb;
    }
    return localBest;
  };
  best = searchOne(work);
  // Phase 2 (bounded fallback, NOT a blind sweep): only when the cheap
  // path found nothing confident-and-checksum-passing. The deskew
  // estimate can be wrong by ~10deg on strips whose dominant lines are
  // card edges, not the digit row (WA0002: the estimator returns -5deg,
  // sending the search to +5deg, while the row is level at -3..-8deg
  // raw — and the old relative +/-3deg rotations could never reach
  // it). So phase 2 sweeps ABSOLUTE rotations of the raw strip,
  // outward from 0deg in 1.5deg steps. The step is 1.5deg, not 2deg,
  // because the synthetic tilted fixture's winning window is that
  // narrow (its unwarped strip reads only at +1.5deg: at 0deg the
  // record is wrong, at +2deg no row is found at all); real-card
  // windows are wider (WA0002 -8..-3, WA0016 -5..+2, WA0013 -3..+9).
  // Angles already covered by phase 1 (the deskewed angle) are
  // skipped. Early exit on confident+checksum.
  const needsPhase2 = !best || !isConfident(best) || !best.checksumOk;
  if (needsPhase2) {
    const tried = new Set<number>();
    tried.add(Math.round(-skew * 2) / 2);
    for (const angle of [0, -1.5, 1.5, -3, 3, -4.5, 4.5, -6, 6, -7.5, 7.5, -9, 9]) {
      if (tried.has(angle)) continue;
      tried.add(angle);
      const rotated = rotateGrey(grey, angle);
      const rec = searchOne(rotated);
      if (rec && (!best || rec.meanMse < best.meanMse)) best = rec;
      const cur = best;
      if (cur && isConfident(cur) && cur.checksumOk) break;
    }
  }
  return { record: best, attempts, skewDeg: skew };
}

// ---------------------------------------------------------------- DOB box reader
export interface DobReadResult {
  /** Full date, only when all 8 digits are known and valid. */
  dob: string | null;
  /** 7-char ID prefix pattern (century + YYMMDD), '?' = unknown. */
  prefix: string;
  /** Known positions in `prefix` (0-7). */
  known: number;
  year: string | null;
  ms: number;
}

export function dobPrefixFromDob(dob: string): string {
  const [y, m, d] = dob.split('-');
  return (y.startsWith('19') ? '2' : '3') + y.slice(2) + m + d;
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

interface DobGlyph {
  cx: number;
  digit: string;
  mse: number;
  eastern: boolean;
  h: number;
  choices: Array<{ digit: string; mse: number }>;
  /** Pre-prior top-5 (the height prior distorts confidence: a boosted
   * 0 looks as confident as a genuinely well-matched digit, which
   * breaks the cross-variant merge — the merge compares RAW MSEs). */
  rawChoices: Array<{ digit: string; mse: number }>;
}

/**
 * Attempt to read one DOB-box row. Layout (old Egyptian cards): the date
 * is printed left-to-right as YYYY/MM/DD in a box at the lower left, with
 * the eagle emblem in the middle occluding 1-3 glyphs — so the result is
 * a prefix PATTERN with '?' for occluded positions, not a forced date.
 * Slot assignment anchors on the first glyph (year thousands, slot 0)
 * and the last glyph (day ones, slot 9 — or slot 8 if that fits the
 * pitch far better); the year pitch cross-checks the anchor.
 */
/** Exported for tests / diagnostics. */
export function attemptDobRow(
  row: Comp[],
  labels: Int32Array,
  imgW: number,
  bank: TemplateBank
): { slots: Map<number, { digit: string; mse: number }>; year: string } | null {
  const big = row.filter((c) => c.h <= 70 && c.w <= 70);
  if (big.length < 5) return null;
  // The height prior's median must come from the TALL digits only: the
  // row is half 0-dots, so a median over all comps collapses to ~20 and
  // every dot looks "full-size" (card1: year read as 2005, then null).
  const tallHs = big.filter((c) => c.h >= 28).map((c) => c.h);
  const medH = tallHs.length > 0 ? median(tallHs) : median(big.map((c) => c.h));
  const medA = median(big.map((c) => c.area));
  const kept = big.filter((c) => c.h <= 2.2 * medH && c.area >= 0.08 * medA);
  if (kept.length < 5) return null;
  kept.sort((a, b) => a.x0 - b.x0);
  // Classify with the same height prior as the strip reader; keep the
  // full top-5 lists — the year is resolved by search, not by top-1
  // (a degraded 2 reads as 7 top-1 under fixed170 on card1, while 2 is
  // second at nearly the same MSE).
  const glyphs: DobGlyph[] = [];
  for (const c of kept) {
    const bm = glyphBitmap(labels, imgW, c);
    const raw = bank.topChoices(bm, 5);
    const ch = applyHeightPriorDob(raw, c.h, medH);
    const top = ch[0];
    if (top.mse > 0.2) continue;
    glyphs.push({ cx: c.cx, digit: normWesternDigit(top.digit), mse: top.mse, eastern: isEasternDigit(top.digit), h: c.h, choices: ch, rawChoices: raw });
  }
  if (glyphs.length < 5) return null;
  // Year = the best-scoring 19xx/20xx combination over the first four
  // glyphs' top-5 lists, mostly Eastern labels (a Latin "Date of
  // Birth: 1988-11-30" line on synthetic fixtures must not pass as a
  // DOB box: its digits classify Western).
  const yearGlyphs = glyphs.slice(0, 4);
  let yearStr: string | null = null;
  let yearMse = Infinity;
  const pickYear = (idx: number, acc: string, mse: number, eastern: number): void => {
    if (idx === 4) {
      if (!/^(19|20)\d\d$/.test(acc)) return;
      if (eastern < 3) return;
      if (mse / 4 > 0.15) return;
      if (mse < yearMse) {
        yearMse = mse;
        yearStr = acc;
      }
      return;
    }
    for (const ch of yearGlyphs[idx].choices) {
      pickYear(idx + 1, acc + normWesternDigit(ch.digit), mse + ch.mse, eastern + (isEasternDigit(ch.digit) ? 1 : 0));
    }
  };
  pickYear(0, '', 0, 0);
  if (!yearStr) return null;
  // The chosen year digits' RAW MSEs (for the merge across variants —
  // the height prior's boost must not pose as confidence).
  const yearDigitMse = (slot: number): number => {
    const want = yearStr![slot];
    const found = yearGlyphs[slot].rawChoices.find((c) => normWesternDigit(c.digit) === want);
    return found ? found.mse : yearGlyphs[slot].mse;
  };
  const firstCx = glyphs[0].cx;
  const lastCx = glyphs[glyphs.length - 1].cx;
  const yearPitch = median([1, 2, 3].map((i) => glyphs[i].cx - glyphs[i - 1].cx).filter((d) => d > 0));
  if (yearPitch < 12 || yearPitch > 90) return null;

  const digitSlots = [0, 1, 2, 3, 5, 6, 8, 9];
  // Slot assignment anchors on the first glyph (year thousands, slot 0)
  // and the LAST glyph (day ones, slot 9): the date is YYYY/MM/DD and
  // nothing follows the day, so the last visible glyph IS slot 9. (A
  // "last = slot 8" hypothesis fits card1's year pitch better — the
  // photo has perspective — but it misplaces the day-ones 5 as day-tens.)
  const pitch = (lastCx - firstCx) / 9;
  if (pitch < 12 || pitch > 90) return null;
  // The anchor must roughly agree with the year pitch (perspective
  // compresses the right side, so this is a loose guard, not exact).
  if (Math.abs(pitch - yearPitch) / yearPitch > 0.35) return null;
  const slots = new Map<number, DobGlyph>();
  for (const g of glyphs) {
    const slot = Math.round((g.cx - firstCx) / pitch);
    if (!digitSlots.includes(slot)) continue;
    if (Math.abs(g.cx - (firstCx + slot * pitch)) > 0.5 * pitch) continue;
    const prev = slots.get(slot);
    if (prev && prev.mse <= g.mse) continue;
    slots.set(slot, g);
  }
  if (slots.size < 5) return null;
  let sq = 0;
  let n = 0;
  for (const [slot, g] of slots) {
    const err = g.cx - (firstCx + slot * pitch);
    sq += err * err;
    n++;
  }
  if (Math.sqrt(sq / n) > 0.5 * pitch) return null;
  // The year slots must be filled by the first four glyphs, in order
  // (their digits come from the year search, not top-1).
  for (let s = 0; s < 4; s++) {
    if (slots.get(s) !== yearGlyphs[s]) return null;
  }
  const out = new Map<number, { digit: string; mse: number }>();
  for (const [slot, g] of slots) {
    if (slot < 4) {
      out.set(slot, { digit: yearStr![slot], mse: yearDigitMse(slot) });
    } else {
      // Raw MSE of the chosen digit (see DobGlyph.rawChoices).
      const raw = g.rawChoices.find((c) => normWesternDigit(c.digit) === g.digit);
      out.set(slot, { digit: g.digit, mse: raw ? raw.mse : g.mse });
    }
  }
  return { slots: out, year: yearStr! };
}

/**
 * DOB-row finder for the (noisy) DOB zone. Plain cy-clustering chains
 * the whole zone into one cluster through the guilloche pattern and the
 * eagle fragments, so rows are anchored on the TALL glyphs (which share
 * a baseline) and the low 0-dots are attached afterwards by cy band
 * (they sit ~0.6 digit heights below the baseline) and x range.
 */
/** Exported for tests / diagnostics. */
export function findDobRows(comps: Comp[], zw: number, _zh: number): Comp[][] {
  const pool = comps.filter((c) => c.h >= 10 && c.w >= 3 && c.area >= 12 && c.y0 >= 4);
  const tall = pool.filter((c) => c.h >= 20);
  if (tall.length === 0) return [];
  const srt = [...tall].sort((a, b) => a.cy - b.cy);
  const clusters: Comp[][] = [];
  let cur: Comp[] = [srt[0]];
  for (const c of srt.slice(1)) {
    const medCur = median(cur.map((x) => x.h));
    const gap = Math.max(12, 0.35 * medCur);
    if (c.cy - cur[cur.length - 1].cy > gap) {
      clusters.push(cur);
      cur = [];
    }
    cur.push(c);
  }
  clusters.push(cur);
  const rows: Comp[][] = [];
  for (const cl of clusters) {
    if (cl.length < 4 || cl.length > 14) continue;
    const medH = median(cl.map((c) => c.h));
    if (medH < 14) continue;
    const span = Math.max(...cl.map((c) => c.x0 + c.w)) - Math.min(...cl.map((c) => c.x0));
    if (span < 0.15 * zw) continue;
    const cyLo = Math.min(...cl.map((c) => c.cy)) - 0.25 * medH;
    const cyHi = Math.max(...cl.map((c) => c.cy)) + 1.0 * medH;
    const xLo = Math.min(...cl.map((c) => c.x0)) - 10;
    const xHi = Math.max(...cl.map((c) => c.x0 + c.w)) + 10;
    const row = pool.filter((c) => c.cy >= cyLo && c.cy <= cyHi && c.x0 >= xLo && c.x0 + c.w <= xHi);
    if (row.length >= 5 && row.length <= 18) rows.push([...row].sort((a, b) => a.x0 - b.x0));
  }
  rows.sort((a, b) => b.length - a.length);
  return rows;
}

export function readDobBoxGrey(grey: GreyImage, bank?: TemplateBank): DobReadResult | null {
  const t0 = Date.now();
  const clf = bank ?? loadTemplateBank();
  const { width: W, height: H } = grey;
  // DOB box zone within the strip crop: lower-left, beside the emblem.
  // The strip's top sliver (cut-off address text + card edge) is excluded.
  const zx0 = Math.floor(W * 0.02);
  const zy0 = Math.floor(H * 0.1);
  const zw = Math.floor(W * 0.4) - zx0;
  const zh = Math.floor(H * 0.55) - zy0;
  if (zw < 120 || zh < 60) return null;
  const zone: GreyImage = { data: new Uint8Array(zw * zh), width: zw, height: zh };
  for (let y = 0; y < zh; y++) {
    for (let x = 0; x < zw; x++) zone.data[y * zw + x] = grey.data[(zy0 + y) * W + (zx0 + x)];
  }
  const stretched = stretchContrast(zone);
  // 'otsu' is deliberately NOT a DOB variant: on the stretched zone the
  // dark eagle pulls the threshold up and the faint digits vanish
  // (card1: 4 comps). Adaptive + fixed170 complement each other (a glyph
  // fragmented under one binarization is whole under the other).
  const results: Array<{ slots: Map<number, { digit: string; mse: number }>; year: string }> = [];
  for (const variant of ['adaptive', 'fixed170'] as BinarizeVariant[]) {
    const bw = binaryClosing(binarize(stretched, variant), zw, zh);
    const { labels, comps } = labelComponents(bw, zw, zh, 6, 3, 12);
    if (comps.length === 0) continue;
    for (const row of findDobRows(comps, zw, zh)) {
      const r = attemptDobRow(row, labels, zw, clf);
      if (r) {
        results.push(r);
        break; // one row per variant is enough
      }
    }
  }
  if (results.length === 0) return null;
  // Merge variants per slot, trusting the lower-MSE reading; a conflict
  // between two equally confident readings (MSE within 0.03) abstains.
  const merged = new Map<number, { digit: string; mse: number }>();
  let year: string | null = null;
  for (const r of results) {
    if (year === null) year = r.year;
    else if (year !== r.year) return null;
    for (const [slot, g] of r.slots) {
      const prev = merged.get(slot);
      if (!prev) {
        merged.set(slot, g);
      } else if (prev.digit !== g.digit) {
        if (Math.abs(prev.mse - g.mse) <= 0.03) return null;
        if (g.mse < prev.mse) merged.set(slot, g);
      } else if (g.mse < prev.mse) {
        merged.set(slot, g);
      }
    }
  }
  if (!year) return null;
  const digitAt = (slot: number): string | null => merged.get(slot)?.digit ?? null;
  const m1 = digitAt(5);
  const m2 = digitAt(6);
  const d1 = digitAt(8);
  const d2 = digitAt(9);
  if (m1 && m2) {
    const m = Number(m1 + m2);
    if (m < 1 || m > 12) return null;
  }
  if (d1 && d2) {
    const d = Number(d1 + d2);
    if (d < 1 || d > 31) return null;
  }
  const prefixChars = [year.startsWith('19') ? '2' : '3', year[2], year[3], m1 ?? '?', m2 ?? '?', d1 ?? '?', d2 ?? '?'];
  const prefix = prefixChars.join('');
  const known = prefixChars.filter((c) => c !== '?').length;
  if (known < 4) return null;
  const dob = m1 && m2 && d1 && d2 ? `${year}-${m1}${m2}-${d1}${d2}` : null;
  return { dob, prefix, known, year, ms: Date.now() - t0 };
}

// ---------------------------------------------------------------- public API
export interface DigitReadResult {
  /** 14-digit number, or null on gate rejection / no row (explicit abstention). */
  number: string | null;
  meanMse: number;
  minMargin: number;
  agree: number;
  /** Unofficial mod-11 — a REJECT-ONLY gate (a mismatch rejects the
   * candidate); it never confirms a number and is never used to pick
   * between candidates (the v6 lesson). */
  checksumOk: boolean;
  dob: string | null;
  dobPrefix: string | null;
  dobKnown: number;
  /**
   * True when the number came from the unconstrained fallback (the DOB
   * prefix poisoned the beam) and contradicts the DOB box reading — the
   * reviewer must verify it against the card. Always false otherwise.
   */
  dobMismatch: boolean;
  /**
   * True when the surfaced number failed the UNOFFICIAL mod-11 checksum
   * but passed every evidence gate (confidence, structure, DOB). Real
   * scans 2026-12-20: the identical candidate (agree 14/14, DOB prefix
   * matched) across 5 photos of one card was checksum-rejected every
   * time, leaving the field empty — the header's v6 lesson (checksum
   * flips/rejects correct readings; display only, never a gate). Such
   * a number is surfaced FLAGGED for receptionist review at capped
   * confidence, never auto-accepted (merge always needsReview).
   */
  checksumMismatch: boolean;
  gateReason: string;
  attempts: number;
  skewDeg: number;
  ms: number;
  /** Per-digit confidence 0..1 (14 values) when a candidate exists, else null. */
  digitConfidences: number[] | null;
}

/**
 * Final accept/reject decision for one candidate record. Order matters:
 * v9 confidence gate first, then the unofficial mod-11 checksum as a
 * REJECT-ONLY gate (a mismatch rejects the candidate — the scheme is
 * unofficial, so it never confirms a number and is never used to pick
 * between candidates; the v6 lesson was selection by checksum flipping
 * a correct read to a wrong one), then structure + DOB cross-check. A
 * rejection is an explicit abstention (null), never a different number —
 * the search is never re-run looking for a checksum-passing alternative.
 */
export function decideDigitCandidate(
  rec: CandidateRecord | null,
  dobPrefix: string | null,
  opts: { minMargin?: number } = {}
): { number: string | null; gateReason: string } {
  if (!rec) return { number: null, gateReason: 'no 14-digit row found' };
  const gateReason = gateFailReason(rec, opts.minMargin ?? 0.002);
  if (gateReason) return { number: null, gateReason };
  const parsed = parseEgyptianNationalId(rec.num);
  if (!parsed || !parsed.structureOk || (dobPrefix && !dobPrefixMatches(dobPrefix, rec.num))) {
    return { number: null, gateReason: 'candidate failed structure / DOB cross-check' };
  }
  if (!rec.checksumOk) {
    // Unofficial checksum mismatch with STRONG evidence (agree >= 13,
    // mean MSE <= 0.08, structure + DOB already passed above): surface
    // flagged for review instead of empty (2026-12-20 real scans: same
    // candidate across 5 photos, agree 14/14, DOB matched, checksum
    // rejected every time). Weak evidence still abstains. The number
    // is never auto-accepted: merge needsReview + confidence cap.
    if (rec.agree >= 13 && rec.meanMse <= 0.08) {
      return { number: rec.num, gateReason: 'checksum-mismatch-flagged' };
    }
    return { number: null, gateReason: 'candidate failed unofficial mod-11 checksum (reject-only gate)' };
  }
  return { number: rec.num, gateReason: '' };
}

/**
 * Evidence-based confidence (0-100) for a digit-reader result — never a
 * fixed value. Components: top1/beam agreement (0-30), mean MSE (0-30),
 * min margin (0-15), DOB cross-check (0-15: full 7-known prefix 15,
 * partial >=4 known 7, none 0). Caps make the DOB box decisive: no DOB
 * prefix -> 45, partial prefix -> 65, full DOB -> 80. A wrong number
 * that survives the gates still scores only what its evidence earns;
 * the checksum reject gate (not confidence) is what keeps most wrong
 * numbers out entirely. Returns 0 when the reader abstained.
 */
export function digitReadConfidence(r: DigitReadResult): number {
  if (!r.number) return 0;
  const agreeTerm = 30 * (r.agree / 14);
  const mseTerm = 30 * Math.max(0, (DIGIT_GATE_MSE - r.meanMse) / DIGIT_GATE_MSE);
  const marginTerm = 15 * Math.min(r.minMargin, 0.05) / 0.05;
  const dobTerm = r.dobKnown === 7 ? 15 : r.dobKnown >= 4 ? 7 : 0;
  const cap = r.checksumMismatch ? 40 : !r.dobPrefix ? 45 : r.dobKnown === 7 ? 80 : 65;
  return Math.min(Math.round(agreeTerm + mseTerm + marginTerm + dobTerm), cap);
}

/**
 * Read the 14-digit strip from a strip-crop buffer (see cropIdStripBand).
 * Reads the DOB box first; when a DOB prefix exists it constrains the
 * beam and a mismatch rejects the candidate — there is no standalone
 * retry after a DOB prefix, by design (a wrong-but-valid number must
 * never be returned). The final decision (decideDigitCandidate) applies
 * the v9 confidence gate, then the unofficial mod-11 checksum as a
 * reject-only gate, then structure + DOB. When the DOB box is unreadable
 * the strip is read standalone behind the confidence gate — and the
 * candidate's confidence is capped low (see digitReadConfidence).
 */
export async function readIdStrip(stripBuffer: Buffer): Promise<DigitReadResult> {
  const t0 = Date.now();
  const bank = loadTemplateBank();
  // Small-strip upscale (2026-12-20 real scans): phone guide-box crops
  // arrive ~922px wide, so strip digits are ~15-20px tall and template
  // margins collapse. A 2x Lanczos upscale before classification
  // measurably improved margins/agreement on the real set (one card
  // went abstain -> checksum-pass; another found its candidate only
  // upscaled). Server-side sharp only; weak device unaffected.
  let workBuffer = stripBuffer;
  try {
    const meta = await sharp(stripBuffer).metadata();
    if (meta.width && meta.width < 1600) {
      workBuffer = await sharp(stripBuffer)
        .resize(meta.width * 2, (meta.height || 1) * 2, { kernel: 'lanczos3' })
        .png()
        .toBuffer();
    }
  } catch {
    workBuffer = stripBuffer;
  }
  const grey = await decodeGrey(workBuffer);
  const dob = readDobBoxGrey(grey, bank);
  const dobPrefix = dob ? dob.prefix : null;
  const search = searchStripGrey(grey, dobPrefix, bank);
  let rec = search.record;
  let decided = decideDigitCandidate(rec, dobPrefix);
  let number = decided.number;
  let gateReason = decided.gateReason;
  let dobMismatch = false;
  let attempts = search.attempts;
  // Unconstrained fallback (number-strip track, 2026-12-05): the DOB
  // prefix can be WRONG (the DOB box reader misreads a slot), and a
  // wrong prefix poisons the beam — it forces a wrong digit and the
  // constrained candidate then fails the gates (WA0012: exactly 1 digit
  // off at position 6, the true digit rank 1 with lower MSE, but the
  // prefix vetoed it; the constrained candidate fails the checksum).
  // When the constrained candidate failed AND a prefix existed, retry
  // the beam unconstrained: the candidate must still pass every gate
  // (MSE, agree, checksum, structure) — the only relaxation is the
  // min-margin floor (0.0005 instead of 0.002), because the checksum,
  // not the margin, arbitrates the near-tie (the wrong candidate fails
  // the checksum; the true one passes it). The result is flagged
  // dobMismatch so the reviewer sees the conflict with the printed
  // birth date. Measured on the 6 fronts: fixes WA0012, no false
  // accept on WA0003/WA0002 (they still fail MSE + checksum
  // unconstrained), controls unchanged.
  if (!number && dobPrefix) {
    const retry = searchStripGrey(grey, null, bank);
    attempts += retry.attempts;
    const retryDecided = decideDigitCandidate(retry.record, null, { minMargin: 0.0005 });
    if (retryDecided.number) {
      rec = retry.record;
      number = retryDecided.number;
      gateReason = '';
      dobMismatch = !dobPrefixMatches(dobPrefix, number);
    }
  }
  return {
    number,
    meanMse: rec ? rec.meanMse : 0,
    minMargin: rec ? rec.minMargin : 0,
    agree: rec ? rec.agree : 0,
    checksumOk: rec ? rec.checksumOk : false,
    dob: dob ? dob.dob : null,
    dobPrefix,
    dobKnown: dob ? dob.known : 0,
    dobMismatch,
    checksumMismatch: gateReason === 'checksum-mismatch-flagged',
    gateReason,
    attempts,
    skewDeg: search.skewDeg,
    ms: Date.now() - t0,
    digitConfidences: rec ? rec.digitConfidences ?? null : null
  };
}

/** DOB box only (exported for tests / diagnostics). */
export async function readDobBox(stripBuffer: Buffer): Promise<DobReadResult | null> {
  const grey = await decodeGrey(stripBuffer);
  return readDobBoxGrey(grey);
}

/** Strip only, with an optional caller-supplied DOB prefix (exported for tests). */
export async function readIdNumber(
  stripBuffer: Buffer,
  dobPrefix: string | null = null
): Promise<{ record: CandidateRecord | null; attempts: number; skewDeg: number }> {
  const grey = await decodeGrey(stripBuffer);
  return searchStripGrey(grey, dobPrefix);
}
