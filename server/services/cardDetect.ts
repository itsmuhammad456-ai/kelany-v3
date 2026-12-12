// Card/document detection + perspective flattening for OCR scans.
//
// Problem: `runDocumentOcr` (ocrService.ts) reads the full photo plus
// relative zones measured on a card that fills the frame. In real phone
// photos the card is small inside a big frame and tilted, so the zones
// land on the header/address instead of the name (real-20 test: name
// 0/8). Fix: find the card rectangle first (from the DBNet text boxes
// the Paddle engine already produces), warp it straight, and let the
// zones run on the flattened card.
//
// Pipeline (detectDocumentQuads):
//   detectBoxes -> drop tiny/noise boxes -> gap-cluster boxes into
//   documents -> per cluster: convexHull -> minAreaRect -> expand by a
//   ~10% margin -> clamp to the frame -> validate -> sort by area desc.
//   PLUS a union quad from ALL kept boxes (2026-12-05 fix): the
//   per-cluster quads fragment one card when its lines are spaced
//   wider than the clustering gap, so the union — the card's own text
//   span — is prepended when it is a document shape and strictly
//   bigger than the largest cluster quad.
//
// Coordinate convention: detectBoxes returns boxes in ORIGINAL pixel
// coordinates (decodeToRgb does NOT apply EXIF rotation, and neither do
// we — flattenQuad decodes the same way, so quad and pixels agree).
// DetectedQuad.quad is relative (0..1), [tl, tr, br, bl].
//
// Never throws: detectDocumentQuads / detectAndFlatten return [] / the
// original image on any failure (engine busy, bad image, no text).
// flattenQuad throws on an invalid quad (same contract as
// perspectiveService.applyPerspectiveToFile) — callers that must not
// throw should use detectAndFlatten.
import sharp from 'sharp';
import {
  getPaddleEngine,
  convexHull,
  minAreaRect,
  type Point,
  type Quad
} from './paddleOcrEngine.ts';
import {
  validateRelativeQuad,
  relativeToAbsolute,
  quadOutputSize,
  warpPerspectiveRgb,
  type WarpPoint
} from '../../src/lib/perspectiveWarp.ts';

export interface DetectedQuad {
  /** Corners in relative (0..1) coords, [top-left, top-right, bottom-right, bottom-left]. */
  quad: Quad;
  /** Fraction of the image area the (expanded, clamped) quad covers. */
  areaFrac: number;
  /** 0..1 confidence: text-line count and how much of the quad the text fills. */
  score: number;
  /** Number of detected text boxes inside this document. */
  boxCount: number;
}

/** Drop text boxes smaller than this fraction of the image area (specks / noise). */
const MIN_BOX_AREA_FRAC = 0.0005;
/** Two boxes belong to the same document when the gap between their
 *  axis-aligned bounds is at most this fraction of the shorter image side.
 *  Calibrated on the 20 real guest photos: 0.05 finds a quad in 16/20
 *  (0.08 merges neighbouring documents and drops to 13/20; 0.03
 *  fragments sparse cards). */
const CLUSTER_GAP_FRAC = 0.05;
/** Margin added around the text hull, as a fraction of the rect's short side. */
const EXPAND_MARGIN_FRAC = 0.1;
/** A candidate quad must cover at least this fraction of the image. */
const MIN_QUAD_AREA_FRAC = 0.03;
/** Aspect-ratio window (long/short side) a document quad must fit. */
const MIN_ASPECT = 1.15;
const MAX_ASPECT = 2.2;
/**
 * Aspect floor for the UNION quad only (see below). Passport text
 * regions can be nearly square (real-20 WA0008: union aspect 1.08,
 * WA0004-back: 1.13) while a text-block cluster below 1.15 is usually
 * a fragment, so the union gets the wider floor.
 */
const UNION_MIN_ASPECT = 1.0;
/** The union quad must beat the largest cluster quad by this factor
 *  to replace it — when a cluster already covers the card the union
 *  is the same hull, and prepending a duplicate would double-count
 *  the document in the multi-card warning. */
const UNION_BEAT_FACTOR = 1.15;
/** A cluster needs at least this many text boxes to be a document. */
const MIN_BOX_COUNT = 3;
/** detectAndFlatten skips the warp when the quad already covers this
 *  much of the frame — the card fills the frame, zones already fit. */
const FRAME_FILLING_FRAC = 0.92;
/**
 * detectAndFlatten ALSO skips the warp when the detected TEXT already
 * spans this much of the frame, even if no single quad is frame-filling.
 * The zones were measured on frame-filling cards, so when the text
 * spans ~80%+ of the frame the whole-photo path is already the right
 * geometry and cropping can only remove text. Proven by fixture 24
 * (dark frame-filling front): the text fragmented into per-line
 * clusters (line spacing > the 50px clustering gap), the only valid
 * quad was the RIGHT THIRD of the card (area 0.34), and flattening it
 * truncated the name (fields 3/8, conf 24). The text extent there is
 * 0.86; the highest real phone photo that must NOT be skipped is 0.77,
 * so 0.80 sits between them. The failure mode of this guard is benign:
 * skipping flattening is the old whole-photo behaviour, never a crop.
 * The extent is the AABB of the kept boxes; background text can inflate
 * it, so at most a few real photos lose flattening, never a wrong one.
 */
const FRAME_FILLING_EXTENT_FRAC = 0.8;

function polyArea(q: Quad): number {
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const [x1, y1] = q[i];
    const [x2, y2] = q[(i + 1) % 4];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

interface Aabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function aabbOf(q: Quad): Aabb {
  const xs = q.map((p) => p[0]);
  const ys = q.map((p) => p[1]);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/** Gap between two axis-aligned bounds (0 when they overlap/touch). */
function aabbGap(a: Aabb, b: Aabb): number {
  const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  return Math.hypot(dx, dy);
}

function aspectOf(box: Quad): number {
  const w = Math.hypot(box[1][0] - box[0][0], box[1][1] - box[0][1]);
  const h = Math.hypot(box[3][0] - box[0][0], box[3][1] - box[0][1]);
  return Math.max(w, h) / (Math.min(w, h) || 1);
}

/**
 * Expand a rectangle outward by `m` pixels on every side, keeping its
 * orientation. Corners are recomputed from the centre along the rect's
 * two edge directions, so the result is still a rectangle.
 */
function expandRect(box: Quad, m: number): Quad {
  const cx = (box[0][0] + box[2][0]) / 2;
  const cy = (box[0][1] + box[2][1]) / 2;
  const topLen = Math.hypot(box[1][0] - box[0][0], box[1][1] - box[0][1]) || 1;
  const leftLen = Math.hypot(box[3][0] - box[0][0], box[3][1] - box[0][1]) || 1;
  const ux = (box[1][0] - box[0][0]) / topLen;
  const uy = (box[1][1] - box[0][1]) / topLen;
  const vx = (box[3][0] - box[0][0]) / leftLen;
  const vy = (box[3][1] - box[0][1]) / leftLen;
  const hw = topLen / 2 + m;
  const hh = leftLen / 2 + m;
  const corner = (su: number, sv: number): Point => [
    cx + su * hw * ux + sv * hh * vx,
    cy + su * hw * uy + sv * hh * vy
  ];
  return [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
}

/**
 * Re-order 4 cyclic corners into true screen [tl, tr, br, bl].
 * minAreaRect orders by x, which for a card tilted past ~45 degrees
 * puts a side vertex first — the warp would still straighten the card
 * but rotated 90 degrees, which breaks the zone layout. The
 * sum/difference rule recovers the screen orientation for any tilt.
 */
function orderCorners(box: Quad): Quad {
  const sum = (p: Point) => p[0] + p[1];
  const diff = (p: Point) => p[0] - p[1];
  const tl = box.reduce((a, b) => (sum(b) < sum(a) ? b : a));
  const br = box.reduce((a, b) => (sum(b) > sum(a) ? b : a));
  const tr = box.reduce((a, b) => (diff(b) > diff(a) ? b : a));
  const bl = box.reduce((a, b) => (diff(b) < diff(a) ? b : a));
  return [tl, tr, br, bl];
}

/** Convexity check (same cross-sign rule as validateRelativeQuad). */
function isConvex(q: Quad): boolean {
  const cross = (o: Point, a: Point, b: Point): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const signs = [0, 1, 2, 3].map((i) => Math.sign(cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4])));
  if (signs.includes(0)) return false;
  return signs.every((s) => s > 0) || signs.every((s) => s < 0);
}

/**
 * Find document rectangles in an image, from the Paddle DBNet text
 * boxes. Returns [] on any failure (bad image, engine busy, no text) —
 * never throws. Quads are sorted by area, largest first.
 */
export async function detectDocumentQuads(image: Buffer): Promise<DetectedQuad[]> {
  return (await detectDocumentQuadsInternal(image)).quads;
}

/**
 * Internal detection: the quads plus the text extent (AABB of the kept
 * boxes as a fraction of the image area). detectAndFlatten needs the
 * extent for the frame-filling guard; detectDocumentQuads keeps the
 * plain array return its tests pin.
 */
async function detectDocumentQuadsInternal(image: Buffer): Promise<{ quads: DetectedQuad[]; extentFrac: number }> {
  try {
    const meta = await sharp(image).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (!w || !h) return { quads: [], extentFrac: 0 };
    const imgArea = w * h;
    const boxes = await getPaddleEngine().detectBoxes(image);
    const kept = boxes.filter((b) => polyArea(b) / imgArea >= MIN_BOX_AREA_FRAC);
    // Text extent: the bounding box of all kept text, as a fraction of
    // the frame. A frame-filling document has an extent near 1 (fixture
    // 24: 0.86); a small card in a big phone photo has a small one.
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const b of kept) {
      for (const [x, y] of b) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    const extentFrac = kept.length > 0 ? ((maxX - minX) * (maxY - minY)) / imgArea : 0;
    if (kept.length < MIN_BOX_COUNT) return { quads: [], extentFrac };

    // Single-linkage clustering on the AABB gap (union-find).
    const boxesAabb = kept.map(aabbOf);
    const parent = kept.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const gapPx = CLUSTER_GAP_FRAC * Math.min(w, h);
    for (let i = 0; i < kept.length; i++) {
      for (let j = i + 1; j < kept.length; j++) {
        if (aabbGap(boxesAabb[i], boxesAabb[j]) <= gapPx) {
          const ri = find(i);
          const rj = find(j);
          if (ri !== rj) parent[ri] = rj;
        }
      }
    }
    const groups = new Map<number, number[]>();
    kept.forEach((_, i) => {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r)!.push(i);
    });

    const out: DetectedQuad[] = [];
    for (const idxs of groups.values()) {
      if (idxs.length < MIN_BOX_COUNT) continue;
      const pts: Point[] = [];
      let boxesArea = 0;
      for (const i of idxs) {
        pts.push(...kept[i]);
        boxesArea += polyArea(kept[i]);
      }
      const hull = convexHull(pts);
      if (hull.length < 3) continue;
      const { box, shortSide } = minAreaRect(hull);
      if (shortSide <= 0) continue;
      const expanded = expandRect(box, EXPAND_MARGIN_FRAC * shortSide);
      const clamped: Quad = orderCorners(expanded).map(([x, y]) => [
        Math.min(Math.max(x, 0), w),
        Math.min(Math.max(y, 0), h)
      ] as Point) as Quad;
      if (!isConvex(clamped)) continue;
      const areaFrac = polyArea(clamped) / imgArea;
      if (areaFrac < MIN_QUAD_AREA_FRAC) continue;
      const aspect = aspectOf(clamped);
      if (aspect < MIN_ASPECT || aspect > MAX_ASPECT) continue;
      const fill = Math.min(1, boxesArea / (polyArea(clamped) || 1));
      const score =
        0.5 * Math.min(1, idxs.length / 10) + 0.5 * Math.min(1, fill / 0.2);
      out.push({
        quad: clamped.map(([x, y]) => [x / w, y / h] as Point) as Quad,
        areaFrac,
        score,
        boxCount: idxs.length
      });
    }
    // Union quad (card-detection fix, 2026-12-05): the per-cluster
    // quads above fragment ONE card whenever its text lines are
    // spaced wider than the clustering gap — on the 20 real guest
    // photos the largest cluster quad covers only 5–12% of the frame
    // while the card's own text spans 30–45% (the number row sits in
    // a different cluster, or in a 1–2 box group below MIN_BOX_COUNT,
    // so the flattened "card" never contains it). The union of ALL
    // kept boxes approximates the physical card: its text spans the
    // card almost edge to edge (header at the top, number row at the
    // bottom), so hull + the same 10% margin lands on the card, not
    // on a text block. It is prepended only when it is a real
    // document shape (aspect window, wider floor than clusters) and
    // strictly bigger than the largest cluster quad — when a cluster
    // already covers the card the union is the same hull and must not
    // double-count. Two genuinely separate cards keep their cluster
    // quads: their union is far too wide (aspect > 2.2) and is
    // rejected here, so the multi-card behaviour is unchanged.
    const sortedClusters = out.sort((a, b) => b.areaFrac - a.areaFrac);
    if (kept.length >= MIN_BOX_COUNT) {
      const allPts: Point[] = [];
      let unionBoxesArea = 0;
      for (const b of kept) {
        allPts.push(...b);
        unionBoxesArea += polyArea(b);
      }
      const uhull = convexHull(allPts);
      if (uhull.length >= 3) {
        const { box: ubox, shortSide: ushort } = minAreaRect(uhull);
        if (ushort > 0) {
          const uexpanded = expandRect(ubox, EXPAND_MARGIN_FRAC * ushort);
          const uclamped: Quad = orderCorners(uexpanded).map(([x, y]) => [
            Math.min(Math.max(x, 0), w),
            Math.min(Math.max(y, 0), h)
          ] as Point) as Quad;
          if (isConvex(uclamped)) {
            const uareaFrac = polyArea(uclamped) / imgArea;
            const uaspect = aspectOf(uclamped);
            const largestCluster = sortedClusters[0]?.areaFrac ?? 0;
            if (
              uareaFrac >= MIN_QUAD_AREA_FRAC &&
              uaspect >= UNION_MIN_ASPECT &&
              uaspect <= MAX_ASPECT &&
              (sortedClusters.length === 0 || uareaFrac > largestCluster * UNION_BEAT_FACTOR)
            ) {
              const ufill = Math.min(1, unionBoxesArea / (polyArea(uclamped) || 1));
              sortedClusters.unshift({
                quad: uclamped.map(([x, y]) => [x / w, y / h] as Point) as Quad,
                areaFrac: uareaFrac,
                score:
                  0.5 * Math.min(1, kept.length / 10) + 0.5 * Math.min(1, ufill / 0.2),
                boxCount: kept.length
              });
            }
          }
        }
      }
    }
    return { quads: sortedClusters, extentFrac };
  } catch {
    return { quads: [], extentFrac: 0 };
  }
}

/**
 * Warp a relative quad to a straight rectangle and return it as a JPEG
 * (quality 90) buffer. Same warp math as perspectiveService, but
 * buffer-in / buffer-out with no files. The quad must be in the same
 * coordinate space detectBoxes uses (stored orientation — no EXIF
 * rotation is applied here, matching decodeToRgb). Throws on an invalid
 * quad or an undecodable image.
 */
export async function flattenQuad(image: Buffer, quadRelative: Quad): Promise<Buffer> {
  const corners: WarpPoint[] = quadRelative.map(([x, y]) => ({ x, y }));
  const badQuad = validateRelativeQuad(corners);
  if (badQuad) throw new Error(`cardDetect: invalid quad — ${badQuad}`);
  const { data, info } = await sharp(image)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const quad = relativeToAbsolute(corners, info.width, info.height);
  const { width, height } = quadOutputSize(quad);
  const warped = warpPerspectiveRgb(data, info.width, info.height, quad, width, height);
  return await sharp(Buffer.from(warped), { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/**
 * Detect the largest document quad and flatten it. `applied` is false
 * (and `buffer` is the original image) when no quad is found, when the
 * quad already covers >=92% of the frame, when the detected TEXT spans
 * >=80% of the frame (the document already fills it — the zones were
 * measured for that geometry, and a partial quad there would crop text
 * away; fixture 24), or when the warp itself fails. When the extent
 * guard fires the quads are reported as [] — the scan used the whole
 * photo, not the largest quad, so callers must not warn about "the
 * other documents". Never throws.
 */
export async function detectAndFlatten(image: Buffer): Promise<{
  buffer: Buffer;
  quad: DetectedQuad | null;
  quads: DetectedQuad[];
  applied: boolean;
}> {
  const { quads, extentFrac } = await detectDocumentQuadsInternal(image);
  const quad = quads[0] ?? null;
  if (!quad || quad.areaFrac >= FRAME_FILLING_FRAC) {
    return { buffer: image, quad, quads, applied: false };
  }
  if (extentFrac >= FRAME_FILLING_EXTENT_FRAC) {
    // The quads are untrustworthy partial slices of a frame-filling
    // document — report no quads at all, so callers treat this as
    // "whole photo, no detection" (and never warn about "the other
    // documents" when the whole photo was scanned, not the largest).
    return { buffer: image, quad: null, quads: [], applied: false };
  }
  try {
    const buffer = await flattenQuad(image, quad.quad);
    return { buffer, quad, quads, applied: true };
  } catch {
    return { buffer: image, quad, quads, applied: false };
  }
}
