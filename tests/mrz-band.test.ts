// MRZ band location tests (mrzBand.ts).
// Synthetic passport pages generated in-test with sharp from SVG
// (same fixture geometry as tests/ocr-live.test.ts: 1800x1000 page,
// two 44-char monospace MRZ lines, baselines y=760 and y=860).
// No real person's document, no network — the only model touched is
// the bundled det-v3.onnx already on disk (detection-only call).
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { locateMrzBand, findMrzBandRect } from '../server/services/mrzBand.ts';
import { shutdownPaddleEngine, type Quad } from '../server/services/paddleOcrEngine.ts';

const PAGE_W = 1800;
const PAGE_H = 1000;
const TD3_L1 = 'P<EGYMANSOUR<<AHMED<<<<<<<<<<<<<<<<<<<<<<<<<';
const TD3_L2 = 'A123456784EGY8501020M3012316<<<<<<<<<<<<<<06';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

async function makePage(opts: { tiltDeg?: number; withMrz?: boolean } = {}): Promise<Buffer> {
  const { tiltDeg = 0, withMrz = true } = opts;
  const mrz = withMrz
    ? `<text x="80" y="760" font-family="monospace" font-size="54" fill="black">${esc(TD3_L1)}</text>
<text x="80" y="860" font-family="monospace" font-size="54" fill="black">${esc(TD3_L2)}</text>`
    : `<text x="80" y="760" font-family="monospace" font-size="54" fill="black">SIGNATURE</text>`;
  const inner = `<rect width="100%" height="100%" fill="white"/>
<text x="80" y="120" font-family="monospace" font-size="42" fill="black">PASSPORT - TEST DOCUMENT</text>
<text x="80" y="220" font-family="monospace" font-size="42" fill="black">MANSOUR AHMED</text>
${mrz}`;
  const body =
    tiltDeg === 0
      ? inner
      : `<g transform="rotate(${tiltDeg} 900 810)">${inner}</g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_W}" height="${PAGE_H}">${body}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test.after(async () => {
  await shutdownPaddleEngine();
});

test('det: two MRZ lines at the bottom -> method det, band hugs both lines', async () => {
  const image = await makePage();
  const { crop, method, bandTopFrac } = await locateMrzBand(image);
  assert.equal(method, 'det', `expected detection, got ${method} (bandTopFrac=${bandTopFrac})`);
  // Ground truth: line glyphs span roughly y 706-865 (baselines 760/860,
  // font-size 54); the band is that union + ~12% margin, so its top
  // lands near 0.69 of the page height — far above the geometric 0.65
  // is NOT the point; the point is the band is tight around the strip
  // instead of the whole bottom 35%.
  assert.ok(bandTopFrac > 0.6 && bandTopFrac < 0.78, `bandTopFrac ${bandTopFrac} should hug the strip (~0.69)`);
  const meta = await sharp(crop).metadata();
  assert.ok(meta.format === 'png', 'crop should be PNG');
  // Greyscale content: sharp writes the greyscale pipeline as an
  // RGBA PNG (same as cropMrzBand), so check R==G==B channel means
  // instead of the channel count.
  const { channels } = await sharp(crop).stats();
  assert.ok(
    Math.abs(channels[0].mean - channels[1].mean) < 0.5 && Math.abs(channels[1].mean - channels[2].mean) < 0.5,
    `crop should be greyscale content (channel means ${channels.map((c) => c.mean.toFixed(1)).join(', ')})`
  );
  // Band height: strip ~160 px + margins ~ 190-230 px, i.e. ~20% of the
  // page — much tighter than the geometric 350 px (35%).
  assert.ok(
    (meta.height || 0) > 100 && (meta.height || 0) < 300,
    `crop height ${meta.height} should cover both lines and little else`
  );
  // Band width: the MRZ lines span ~1430 px + margins, so the crop is
  // wide (no upscale past the source width 1800).
  assert.ok((meta.width || 0) > 1400 && (meta.width || 0) <= 1800, `crop width ${meta.width} should span the lines`);
  // The crop must actually contain both lines: its bottom edge must
  // reach past the second line (y ~865) and its top must start above
  // the first line (y ~706).
  const topPx = bandTopFrac * PAGE_H;
  assert.ok(topPx < 720, `band top ${topPx} should start above the first MRZ line`);
  assert.ok(topPx + (meta.height || 0) > 860, 'band bottom should reach past the second MRZ line');
});

test('geometric: page with no long lines -> method geometric, bottom 35%', async () => {
  const image = await makePage({ withMrz: false });
  const { crop, method, bandTopFrac } = await locateMrzBand(image);
  assert.equal(method, 'geometric', `expected geometric fallback, got ${method}`);
  assert.equal(bandTopFrac, 0.65, 'geometric band top must be 0.65');
  const meta = await sharp(crop).metadata();
  assert.equal(meta.width, 1800, 'geometric crop keeps full width');
  assert.equal(meta.height, 350, 'geometric crop is the bottom 35% (350 px)');
});

test('det: MRZ strip tilted ~5 deg -> still found by detection', async () => {
  const image = await makePage({ tiltDeg: 5 });
  const { crop, method, bandTopFrac } = await locateMrzBand(image);
  assert.equal(method, 'det', `expected detection on tilted strip, got ${method} (bandTopFrac=${bandTopFrac})`);
  const meta = await sharp(crop).metadata();
  // Tilted union is taller (the strip's AABB grows by width*sin(5deg)
  // ~ 125 px), so the band is wider than the straight case but must
  // still be a tight band around the strip, not the whole bottom 35%.
  assert.ok(bandTopFrac > 0.55 && bandTopFrac < 0.8, `bandTopFrac ${bandTopFrac} should still hug the strip`);
  assert.ok((meta.height || 0) > 100 && (meta.height || 0) < 450, `crop height ${meta.height} should stay a band`);
  assert.ok((meta.width || 0) > 1400, `crop width ${meta.width} should span the lines`);
});

// Pure-geometry checks (no ONNX engine): pin the selection rules
// against hand-built quads.
const quad = (x0: number, y0: number, x1: number, y1: number): Quad => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1]
];

test('findMrzBandRect: two long lines in the bottom 45% -> union + 12% margin', () => {
  const rect = findMrzBandRect(
    [
      quad(80, 706, 1510, 760), // line 1
      quad(80, 806, 1510, 860), // line 2
      quad(80, 100, 500, 140) // short header line (top, ignored)
    ],
    PAGE_W,
    PAGE_H
  );
  assert.ok(rect, 'expected a rect');
  // Union 80..1510 x 706..860, margin 12% of 1430w / 154h -> left 0
  // (clamped), top ~688, width 1682, height ~191.
  assert.equal(rect.left, 0);
  assert.ok(rect.top >= 680 && rect.top <= 700, `top ${rect.top} should be ~688`);
  assert.ok(rect.height >= 180 && rect.height <= 200, `height ${rect.height} should be ~191`);
  assert.ok(rect.width > 1600, `width ${rect.width} should span both lines + margin`);
});

test('findMrzBandRect: split line segments merge into one qualifying line', () => {
  const rect = findMrzBandRect(
    [
      quad(80, 706, 800, 760), // line 1, left half
      quad(810, 706, 1510, 760), // line 1, right half
      quad(80, 806, 1510, 860) // line 2
    ],
    PAGE_W,
    PAGE_H
  );
  assert.ok(rect, 'split segments of one line should still qualify');
  assert.ok(rect.top >= 680 && rect.top <= 700, `top ${rect.top} should be ~688`);
});

test('findMrzBandRect: tilted quads qualify via edge lengths, not AABB', () => {
  // A 5-deg tilted MRZ line: AABB aspect is only ~8 (still > 6) but a
  // steeper 8-deg tilt drops the AABB aspect below 6 while the quad
  // edge aspect stays ~26 — the band must still be found.
  const tilt = (cx: number, cy: number, w: number, h: number, deg: number): Quad => {
    const a = (deg * Math.PI) / 180;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const rot = (x: number, y: number): [number, number] => {
      const dx = x - cx;
      const dy = y - cy;
      return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
    };
    const hw = w / 2;
    const hh = h / 2;
    return [rot(cx - hw, cy - hh), rot(cx + hw, cy - hh), rot(cx + hw, cy + hh), rot(cx - hw, cy + hh)];
  };
  const rect = findMrzBandRect(
    [tilt(795, 733, 1430, 54, 8), tilt(795, 833, 1430, 54, 8)],
    PAGE_W,
    PAGE_H
  );
  assert.ok(rect, 'tilted lines must qualify via edge aspect, not AABB aspect');
  assert.ok(rect.height > 150, 'tilted union AABB is taller than the straight case');
});

test('findMrzBandRect: no qualifying boxes -> null (caller falls back)', () => {
  assert.equal(findMrzBandRect([], PAGE_W, PAGE_H), null);
  assert.equal(findMrzBandRect([quad(80, 760, 300, 800)], PAGE_W, PAGE_H), null, 'short line must not qualify');
  assert.equal(
    findMrzBandRect([quad(80, 100, 1510, 154)], PAGE_W, PAGE_H),
    null,
    'long line in the TOP half must not qualify'
  );
});
