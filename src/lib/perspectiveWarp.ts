/**
 * perspectiveWarp — pure perspective (homography) warp, dependency-free.
 *
 * Shared by the client (OcrCropper preview math is relative coords only)
 * and the server (server/services/perspectiveService.ts decodes with
 * sharp, warps the raw RGB buffer with this module, re-encodes JPEG).
 * Kept in a plain `.ts` module (no JSX, no React, no Node APIs) so it is
 * unit-testable under plain `node --test` (tests/ocr-perspective.test.ts).
 *
 * Why server-side: a full warp is ~1.6M bilinear samples for a
 * 1600×1000 output — trivial for the server (which then spends seconds
 * in Tesseract anyway) but a needless jank risk on the weak reception
 * PC. The client only drags 4 corner dots and sends relative coords.
 *
 * Convention: quad order is [top-left, top-right, bottom-right,
 * bottom-left] in the SOURCE image. The warp maps the quad to a
 * straight rectangle of `quadOutputSize(quad)` — i.e. the flattened card.
 */

export interface WarpPoint {
  x: number;
  y: number;
}

/** Solve H (3×3, h33 = 1) mapping dst points -> src points (DLT, 8×8 Gaussian elimination). Returns null when singular. */
export function solveHomography(src: WarpPoint[], dst: WarpPoint[]): number[] | null {
  // Unknowns h11 h12 h13 h21 h22 h23 h31 h32. For each correspondence:
  //   x*(h31*u + h32*v + 1) = h11*u + h12*v + h13
  //   y*(h31*u + h32*v + 1) = h21*u + h22*v + h23
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const { x: u, y: v } = dst[i];
    const { x, y } = src[i];
    A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -y * u, -y * v]); b.push(y);
  }
  // Gaussian elimination with partial pivoting.
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r;
    }
    if (Math.abs(A[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      [A[pivot], A[col]] = [A[col], A[pivot]];
      [b[pivot], b[col]] = [b[col], b[pivot]];
    }
    for (let r = col + 1; r < n; r++) {
      const f = A[r][col] / A[col][col];
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const h = new Array<number>(9).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let c = r + 1; c < n; c++) s -= A[r][c] * h[c];
    h[r] = s / A[r][r];
  }
  h[8] = 1;
  return h;
}

export function applyHomography(h: number[], u: number, v: number): WarpPoint {
  const w = h[6] * u + h[7] * v + h[8];
  return {
    x: (h[0] * u + h[1] * v + h[2]) / w,
    y: (h[3] * u + h[4] * v + h[5]) / w
  };
}

const edgeLen = (a: WarpPoint, b: WarpPoint): number => Math.hypot(b.x - a.x, b.y - a.y);

/**
 * Straight-rectangle size for a quad: width = mean of top/bottom edges,
 * height = mean of left/right edges, scaled so the long side is at most
 * `maxLongSide` (never upscaled).
 */
export function quadOutputSize(quad: WarpPoint[], maxLongSide = 1600): { width: number; height: number } {
  const w = (edgeLen(quad[0], quad[1]) + edgeLen(quad[3], quad[2])) / 2;
  const h = (edgeLen(quad[0], quad[3]) + edgeLen(quad[1], quad[2])) / 2;
  const scale = Math.min(1, maxLongSide / Math.max(w, h, 1));
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale))
  };
}

/** Signed doubled area (shoelace); sign tells winding, magnitude tells size. */
export function quadSignedArea2(quad: WarpPoint[]): number {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    s += a.x * b.y - b.x * a.y;
  }
  return s;
}

function cross(o: WarpPoint, a: WarpPoint, b: WarpPoint): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/**
 * Validate a quad given in RELATIVE coords (0–1). Returns an error
 * message, or null when the quad is usable: 4 finite in-range points,
 * convex, non-degenerate (area ≥ 1% of the image, no edge < 2% of the
 * smaller image side). A bow-tie (self-intersecting) quad fails the
 * convexity check — warping it would fold the card.
 */
export function validateRelativeQuad(pts: unknown): string | null {
  if (!Array.isArray(pts) || pts.length !== 4) return 'perspective: expected exactly 4 corner points';
  for (const p of pts as Array<Record<string, unknown>>) {
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      return 'perspective: every corner needs numeric x and y';
    }
    if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return 'perspective: corner coordinates must be between 0 and 1';
  }
  const quad = pts as WarpPoint[];
  // Convexity first: a bow-tie has zero shoelace area (its triangles
  // cancel), so the area check would mask the real problem.
  const signs = [0, 1, 2, 3].map((i) => Math.sign(cross(quad[i], quad[(i + 1) % 4], quad[(i + 2) % 4])));
  if (signs.includes(0)) return 'perspective: corners must not be collinear — drag them onto the card corners';
  if (!(signs.every((s) => s > 0) || signs.every((s) => s < 0))) {
    return 'perspective: corners must form a convex quadrilateral (no crossed / bow-tie shape)';
  }
  const area = Math.abs(quadSignedArea2(quad)) / 2;
  if (area < 0.01) return 'perspective: the four corners enclose too small an area — drag them onto the card corners';
  for (let i = 0; i < 4; i++) {
    if (edgeLen(quad[i], quad[(i + 1) % 4]) < 0.02) {
      return 'perspective: two corners are too close together — spread them onto the card corners';
    }
  }
  return null;
}

/** Relative (0–1) corners → absolute pixels for an image of w×h. */
export function relativeToAbsolute(pts: WarpPoint[], imgW: number, imgH: number): WarpPoint[] {
  return pts.map((p) => ({ x: p.x * imgW, y: p.y * imgH }));
}

/**
 * Default perspective corners: the four corners of the WHOLE photo
 * (crop-fix track, 2026-12-06). Same reasoning as the rectangle
 * crop's full-frame default: the old inset quad (0.18/0.15–0.82/0.85)
 * sat far inside a frame-filling card, so the receptionist had to drag
 * all four dots outward before the warp covered the card — and an
 * unnoticed inset quad warps a clipped card. The full-image quad
 * cannot clip anything; when the card is small inside a big background
 * the dots are dragged inward onto its corners.
 * Order: [top-left, top-right, bottom-right, bottom-left].
 */
export function defaultPerspectiveCorners(): WarpPoint[] {
  return [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 }
  ];
}

/**
 * Inverse-map warp: for each destination pixel, sample the source with
 * bilinear interpolation. `src` is RGB (3 bytes/px, row-major). Pixels
 * mapping outside the source are filled with `fill` (white — the OCR
 * pipeline expects a light background, never black corners).
 * Returns a new RGB buffer of dstW*dstH*3.
 */
export function warpPerspectiveRgb(
  src: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  quad: WarpPoint[],
  dstW: number,
  dstH: number,
  fill: [number, number, number] = [255, 255, 255]
): Uint8ClampedArray {
  const dstCorners: WarpPoint[] = [
    { x: 0, y: 0 },
    { x: dstW, y: 0 },
    { x: dstW, y: dstH },
    { x: 0, y: dstH }
  ];
  const h = solveHomography(quad, dstCorners);
  const out = new Uint8ClampedArray(dstW * dstH * 3);
  if (!h) {
    for (let i = 0; i < dstW * dstH; i++) {
      out[i * 3] = fill[0]; out[i * 3 + 1] = fill[1]; out[i * 3 + 2] = fill[2];
    }
    return out;
  }
  for (let v = 0; v < dstH; v++) {
    for (let u = 0; u < dstW; u++) {
      const p = applyHomography(h, u + 0.5, v + 0.5);
      const oi = (v * dstW + u) * 3;
      const sx = p.x - 0.5;
      const sy = p.y - 0.5;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      // Edge pixels (x0 = srcW-1 with fx = 0) need no neighbour to the
      // right — clamp the +1 tap instead of discarding the pixel.
      if (x0 < 0 || y0 < 0 || x0 >= srcW || y0 >= srcH) {
        out[oi] = fill[0]; out[oi + 1] = fill[1]; out[oi + 2] = fill[2];
        continue;
      }
      const x1 = Math.min(x0 + 1, srcW - 1);
      const y1 = Math.min(y0 + 1, srcH - 1);
      for (let c = 0; c < 3; c++) {
        const s00 = src[(y0 * srcW + x0) * 3 + c];
        const s10 = src[(y0 * srcW + x1) * 3 + c];
        const s01 = src[(y1 * srcW + x0) * 3 + c];
        const s11 = src[(y1 * srcW + x1) * 3 + c];
        out[oi + c] = Math.round(
          s00 * (1 - fx) * (1 - fy) + s10 * fx * (1 - fy) + s01 * (1 - fx) * fy + s11 * fx * fy
        );
      }
    }
  }
  return out;
}
