// Unit tests for the perspective warp (src/lib/perspectiveWarp.ts) and
// the server-side file warp (server/services/perspectiveService.ts).
// Pure pixel math — no Tesseract, no browser. The end-to-end proof
// (tilted real card -> flattened -> OCR) is the Playwright verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  solveHomography,
  applyHomography,
  warpPerspectiveRgb,
  quadOutputSize,
  validateRelativeQuad,
  relativeToAbsolute,
  defaultPerspectiveCorners,
  type WarpPoint
} from '../src/lib/perspectiveWarp.ts';
import { applyPerspectiveToFile, PerspectiveError } from '../server/services/perspectiveService.ts';

/** Gradient test image: R = x, G = y, B = 128 (linear, so bilinear sampling is exact). */
function gradient(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      buf[i] = x; buf[i + 1] = y; buf[i + 2] = 128;
    }
  }
  return buf;
}

const px = (buf: Uint8ClampedArray, w: number, x: number, y: number): [number, number, number] => {
  const i = (y * w + x) * 3;
  return [buf[i], buf[i + 1], buf[i + 2]];
};

test('warp: identity quad reproduces the source pixel-for-pixel', () => {
  const src = gradient(8, 6);
  const quad: WarpPoint[] = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 6 }, { x: 0, y: 6 }];
  const out = warpPerspectiveRgb(src, 8, 6, quad, 8, 6);
  for (let i = 0; i < src.length; i++) assert.ok(Math.abs(out[i] - src[i]) <= 1, `pixel ${i}: ${out[i]} vs ${src[i]}`);
});

test('warp: affine quad (translated + scaled rectangle) matches hand-computed mapping', () => {
  // Src 8x6, quad is the rectangle (2,1)-(6,4): an affine map, so
  // dst (u,v) -> src (2 + (u+0.5)/2, 1 + (v+0.5)/2) exactly.
  const src = gradient(8, 6);
  const quad: WarpPoint[] = [{ x: 2, y: 1 }, { x: 6, y: 1 }, { x: 6, y: 4 }, { x: 2, y: 4 }];
  const out = warpPerspectiveRgb(src, 8, 6, quad, 8, 6);
  for (const [u, v] of [[0, 0], [4, 2], [7, 5], [1, 4]] as Array<[number, number]>) {
    const expX = 2 + (u + 0.5) / 2;
    const expY = 1 + (v + 0.5) / 2;
    const [r, g] = px(out, 8, u, v);
    assert.ok(Math.abs(r - expX) <= 1.5, `(${u},${v}) R=${r} expected ~${expX.toFixed(2)}`);
    assert.ok(Math.abs(g - expY) <= 1.5, `(${u},${v}) G=${g} expected ~${expY.toFixed(2)}`);
  }
});

test('homography: trapezoid maps the rectangle diagonal-crossing to the quad diagonal-crossing', () => {
  // Projective invariant, checked by hand: dst rect diagonals cross at
  // (4,3); src quad diagonals (2,0)-(8,6) and (6,0)-(0,6) cross at
  // (4,2). A bilinear/affine-only warp would put it at (4,3) instead.
  const quad: WarpPoint[] = [{ x: 2, y: 0 }, { x: 6, y: 0 }, { x: 8, y: 6 }, { x: 0, y: 6 }];
  const dst: WarpPoint[] = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 6 }, { x: 0, y: 6 }];
  const h = solveHomography(quad, dst);
  assert.ok(h);
  const c = applyHomography(h as number[], 4, 3);
  assert.ok(Math.abs(c.x - 4) < 1e-6, `cross x=${c.x}`);
  assert.ok(Math.abs(c.y - 2) < 1e-6, `cross y=${c.y}`);
  // Corners map exactly.
  for (let i = 0; i < 4; i++) {
    const p = applyHomography(h as number[], dst[i].x, dst[i].y);
    assert.ok(Math.abs(p.x - quad[i].x) < 1e-6 && Math.abs(p.y - quad[i].y) < 1e-6);
  }
});

test('warp: pixels mapping outside the source are filled white, not black', () => {
  // Quad extends beyond the source on the right — the overhang must be white (OCR-safe).
  const src = gradient(8, 6);
  const quad: WarpPoint[] = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 6 }, { x: 0, y: 6 }];
  const out = warpPerspectiveRgb(src, 8, 6, quad, 8, 6);
  const [r, g, b] = px(out, 8, 7, 3);
  assert.deepEqual([r, g, b], [255, 255, 255]);
});

test('solveHomography: collinear source points are singular (null, never NaN)', () => {
  const src: WarpPoint[] = [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }];
  const dst: WarpPoint[] = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 6 }, { x: 0, y: 6 }];
  assert.equal(solveHomography(src, dst), null);
});

test('quadOutputSize: mean edge lengths, long side capped at 1600, never upscaled', () => {
  assert.deepEqual(quadOutputSize([{ x: 0, y: 0 }, { x: 1600, y: 0 }, { x: 1600, y: 1000 }, { x: 0, y: 1000 }]), { width: 1600, height: 1000 });
  // Trapezoid: top 800, bottom 1200 -> width 1000; slanted sides
  // sqrt(100^2+500^2)=509.9 and sqrt(300^2+500^2)=583.1 -> height ~546.
  assert.deepEqual(quadOutputSize([{ x: 100, y: 0 }, { x: 900, y: 0 }, { x: 1200, y: 500 }, { x: 0, y: 500 }]), { width: 1000, height: 546 });
  // Huge quad scales down to a 1600 long side, aspect kept.
  const big = quadOutputSize([{ x: 0, y: 0 }, { x: 3200, y: 0 }, { x: 3200, y: 2000 }, { x: 0, y: 2000 }]);
  assert.deepEqual(big, { width: 1600, height: 1000 });
  // Small quad is never upscaled.
  assert.deepEqual(quadOutputSize([{ x: 0, y: 0 }, { x: 700, y: 0 }, { x: 700, y: 440 }, { x: 0, y: 440 }]), { width: 700, height: 440 });
});

test('relativeToAbsolute scales 0–1 corners to pixels', () => {
  assert.deepEqual(
    relativeToAbsolute([{ x: 0.5, y: 0.25 }, { x: 1, y: 1 }], 1600, 1200),
    [{ x: 800, y: 300 }, { x: 1600, y: 1200 }]
  );
});

test('validateRelativeQuad: accepts a normal card quad', () => {
  assert.equal(validateRelativeQuad([
    { x: 0.2, y: 0.15 }, { x: 0.8, y: 0.12 }, { x: 0.82, y: 0.85 }, { x: 0.18, y: 0.88 }
  ]), null);
});

test('validateRelativeQuad: rejects wrong count, out-of-range, bow-tie, tiny and duplicate corners', () => {
  assert.match(validateRelativeQuad([{ x: 0.2, y: 0.2 }]) || '', /exactly 4/);
  assert.match(validateRelativeQuad([
    { x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 1.2, y: 0.8 }
  ]) || '', /between 0 and 1/);
  // Bow-tie: TL->BR->TR->BL crosses itself.
  assert.match(validateRelativeQuad([
    { x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.8, y: 0.2 }, { x: 0.2, y: 0.8 }
  ]) || '', /convex/);
  // Tiny area.
  assert.match(validateRelativeQuad([
    { x: 0.5, y: 0.5 }, { x: 0.51, y: 0.5 }, { x: 0.51, y: 0.51 }, { x: 0.5, y: 0.51 }
  ]) || '', /too small/);
  // Duplicate corners.
  assert.match(validateRelativeQuad([
    { x: 0.2, y: 0.2 }, { x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.2, y: 0.8 }
  ]) || '', /too close|collinear/);
  assert.match(validateRelativeQuad('not-an-array') || '', /exactly 4/);
});

test('server warp: identity-ish quad rewrites the file as a JPEG of the right size', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persp-'));
  try {
    const file = path.join(dir, 'in.png');
    const png = await sharp({
      create: { width: 200, height: 120, channels: 3, background: { r: 200, g: 100, b: 50 } }
    }).png().toBuffer();
    fs.writeFileSync(file, png);
    const out = await applyPerspectiveToFile(file, [
      { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }
    ]);
    assert.deepEqual(out, { width: 200, height: 120 });
    const bytes = fs.readFileSync(file);
    assert.equal(bytes[0], 0xff); // JPEG magic
    assert.equal(bytes[1], 0xd8);
    const meta = await sharp(file).metadata();
    assert.equal(meta.width, 200);
    assert.equal(meta.height, 120);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server warp: a bow-tie quad is a 400-style PerspectiveError, file untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persp-'));
  try {
    const file = path.join(dir, 'in.png');
    const png = await sharp({
      create: { width: 200, height: 120, channels: 3, background: { r: 10, g: 20, b: 30 } }
    }).png().toBuffer();
    fs.writeFileSync(file, png);
    await assert.rejects(
      applyPerspectiveToFile(file, [
        { x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }, { x: 0.8, y: 0.2 }, { x: 0.2, y: 0.8 }
      ]),
      (e: unknown) => e instanceof PerspectiveError && (e as PerspectiveError).code === 'INVALID_PERSPECTIVE'
    );
    // File still the original PNG.
    assert.equal(fs.readFileSync(file)[0], 0x89);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Crop-fix track (2026-12-06): the default perspective quad is the WHOLE
// photo — the old inset quad (0.18/0.15–0.82/0.85) sat far inside a
// frame-filling card and warped a clipped card when the receptionist did
// not drag all four dots outward first.
test('default perspective corners: the whole photo, TL/TR/BR/BL order', () => {
  const corners = defaultPerspectiveCorners();
  assert.deepEqual(corners, [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 }
  ]);
  // The default quad is valid (convex, non-degenerate).
  assert.equal(validateRelativeQuad(corners), null);
});
