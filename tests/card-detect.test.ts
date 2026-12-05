// Tests for server/services/cardDetect.ts — card/document detection +
// perspective flattening before OCR.
//
// All images are synthetic (sharp SVG: dark background + white tilted
// rectangle = the card, with generic Latin text lines inside). No real
// personal data, no network. Detection goes through the real Paddle
// DBNet engine (detectBoxes), so these tests exercise the clustering,
// hull, min-area-rect, expansion and validation end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  detectDocumentQuads,
  detectAndFlatten,
  flattenQuad,
  type DetectedQuad
} from '../server/services/cardDetect.ts';

const FONT = 'DejaVu Sans, sans-serif';

/** One text line inside a rotated card group. */
function textLine(x: number, y: number, text: string, size = 32): string {
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" fill="#222222">${text}</text>`;
}

/**
 * Render a scene: dark background + one or more white cards, each a
 * <g> rotated around its centre with text lines inside. Returns a JPEG
 * buffer. Lines are long on purpose: they span most of the card width
 * and height, so the text hull approximates the card itself.
 */
async function renderScene(
  width: number,
  height: number,
  cards: Array<{
    cx: number;
    cy: number;
    w: number;
    h: number;
    angle: number;
    lines: string[];
    fontSize?: number;
    lineGap?: number;
  }>
): Promise<Buffer> {
  const groups = cards
    .map((c) => {
      const size = c.fontSize ?? 32;
      const gap = c.lineGap ?? 58;
      const x0 = c.cx - c.w / 2;
      const y0 = c.cy - c.h / 2;
      const lines = c.lines
        .map((t, i) => textLine(x0 + 36, y0 + 62 + i * gap, t, size))
        .join('\n');
      return `<g transform="rotate(${c.angle} ${c.cx} ${c.cy})">
        <rect x="${x0}" y="${y0}" width="${c.w}" height="${c.h}" fill="#ffffff" stroke="#888888" stroke-width="2"/>
        ${lines}
      </g>`;
    })
    .join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="${width}" height="${height}" fill="#5b6470"/>
    ${groups}
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

// Seven long lines: ~33 chars each, so the text block spans most of a
// 760x480 card and the detected quad approximates the card (ratio 1.583).
const LINES = [
  'SURNAME  EXAMPLESON  1234567890',
  'GIVEN NAMES  JOHN DOE  1234567',
  'CARD NUMBER  1234567890123456',
  'DATE OF BIRTH  01 JAN 1990 CAIRO',
  'ADDRESS  12 EXAMPLE STREET APT 4',
  'ISSUED  01 JAN 2020  EXPIRES 2030',
  'REPUBLIC OF EXAMPLE  IDENTITY 01'
];

test('single tilted card: one quad covering it, flatten restores the card ratio', async () => {
  const img = await renderScene(1200, 900, [
    { cx: 600, cy: 450, w: 760, h: 480, angle: -12, lines: LINES }
  ]);
  const quads = await detectDocumentQuads(img);
  assert.equal(quads.length, 1, `expected 1 quad, got ${quads.length}`);
  const q = quads[0];
  assert.ok(q.areaFrac > 0.15 && q.areaFrac < 0.6, `areaFrac ${q.areaFrac}`);
  assert.ok(q.boxCount >= 3, `boxCount ${q.boxCount}`);
  assert.ok(q.score > 0 && q.score <= 1, `score ${q.score}`);
  for (const [x, y] of q.quad) {
    assert.ok(x >= 0 && x <= 1 && y >= 0 && y <= 1, 'quad corners are relative');
  }

  const flat = await detectAndFlatten(img);
  assert.equal(flat.applied, true);
  assert.equal(flat.quads.length, 1);
  const meta = await sharp(flat.buffer).metadata();
  assert.equal(meta.format, 'jpeg');
  const ratio = (meta.width || 0) / (meta.height || 1);
  // Card ratio is 760/480 = 1.583; the flattened output should be close.
  assert.ok(Math.abs(ratio - 1.583) < 0.3, `flattened ratio ${ratio.toFixed(2)}`);
});

test('two separated cards: two quads, largest first', async () => {
  const img = await renderScene(1600, 900, [
    { cx: 400, cy: 450, w: 700, h: 440, angle: 10, lines: LINES, fontSize: 30 },
    { cx: 1200, cy: 450, w: 700, h: 440, angle: -8, lines: LINES, fontSize: 30 }
  ]);
  const quads: DetectedQuad[] = await detectDocumentQuads(img);
  assert.equal(quads.length, 2, `expected 2 quads, got ${quads.length}`);
  assert.ok(quads[0].areaFrac >= quads[1].areaFrac, 'sorted by area desc');
  const flat = await detectAndFlatten(img);
  assert.equal(flat.applied, true);
  assert.equal(flat.quads.length, 2);
});

test('image with no text: [] and applied=false', async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900">
    <rect width="1200" height="900" fill="#5b6470"/>
    <rect x="300" y="250" width="600" height="400" fill="#ffffff"/>
    <circle cx="600" cy="450" r="120" fill="#3a7bd5"/>
  </svg>`;
  const img = await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
  assert.deepEqual(await detectDocumentQuads(img), []);
  const flat = await detectAndFlatten(img);
  assert.equal(flat.applied, false);
  assert.equal(flat.quad, null);
  assert.deepEqual(flat.buffer, img);
});

test('card filling the frame: applied=false (zones already fit)', async () => {
  // Card covers ~96% of the frame and the text lines span it almost
  // fully (long lines, top to bottom), so the detected quad covers
  // >=92% of the frame and no warp is applied.
  const manyLines = Array.from(
    { length: 12 },
    (_, i) => `DOCUMENT LINE NUMBER ${String(i + 1).padStart(2, '0')} ABCDEFGHIJKLMNOPQRSTUVWXYZ 1234567890`
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900">
    <rect width="1200" height="900" fill="#5b6470"/>
    <g transform="rotate(2 600 450)">
      <rect x="30" y="25" width="1140" height="850" fill="#ffffff"/>
      ${manyLines.map((t, i) => textLine(50, 85 + i * 68, t, 30)).join('\n')}
    </g>
  </svg>`;
  const img = await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
  const quads = await detectDocumentQuads(img);
  assert.ok(quads.length >= 1, 'frame-filling card is still detected');
  assert.ok(quads[0].areaFrac >= 0.92, `areaFrac ${quads[0].areaFrac}`);
  const flat = await detectAndFlatten(img);
  assert.equal(flat.applied, false);
  assert.deepEqual(flat.buffer, img);
});

test('flattenQuad returns a valid JPEG of the straightened card', async () => {
  const img = await renderScene(1200, 900, [
    { cx: 600, cy: 450, w: 760, h: 480, angle: 15, lines: LINES }
  ]);
  const quads = await detectDocumentQuads(img);
  assert.equal(quads.length, 1);
  const out = await flattenQuad(img, quads[0].quad);
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok((meta.width || 0) > 100 && (meta.height || 0) > 100);
  const ratio = (meta.width || 0) / (meta.height || 1);
  assert.ok(Math.abs(ratio - 1.583) < 0.3, `flattened ratio ${ratio.toFixed(2)}`);
});

test('never throws: garbage input returns [] / original image', async () => {
  assert.deepEqual(await detectDocumentQuads(Buffer.from('not an image')), []);
  assert.deepEqual(await detectDocumentQuads(Buffer.alloc(0)), []);
  const flat = await detectAndFlatten(Buffer.from('not an image'));
  assert.equal(flat.applied, false);
  assert.equal(flat.quad, null);
  await assert.rejects(flattenQuad(Buffer.from('not an image'), [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]));
});

test('frame-filling dark card: union quad covers the card but is NOT flattened (extent guard)', async () => {
  // Regression (structural fix, 2026-12-04): fixture 24 is a dark
  // frame-filling Egyptian ID front. Its text fragmented into per-line
  // clusters (line spacing > the 50px clustering gap), so the only
  // valid quad was the RIGHT THIRD of the card (area ~0.34) — and
  // flattening it truncated the name (the ocr-dual-engine "live front
  // dark" test failed with a partial name). The text extent there is
  // 0.86 of the frame, so the extent guard must refuse the warp: the
  // zones were measured for frame-filling cards, and the whole-photo
  // path reads this fixture fine.
  // Card-detection fix (2026-12-05): the union quad now covers the
  // whole card (area ~1.0, clamped to the frame) instead of the
  // partial third — detection is fixed, but the flatten is STILL
  // refused by the extent guard, which is the correct outcome for a
  // frame-filling card.
  const fs = await import('node:fs');
  const dark = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', '24-egypt-id-front-p7-dark.png')
  );
  const quads = await detectDocumentQuads(dark);
  assert.ok(quads.length >= 1, 'the union quad is detected');
  assert.ok(quads[0].areaFrac > 0.6, `union quad covers the card, areaFrac ${quads[0].areaFrac}`);
  const flat = await detectAndFlatten(dark);
  assert.equal(flat.applied, false, 'a frame-filling card must not be flattened');
  assert.deepEqual(flat.buffer, dark);
  // The union quad is frame-filling (area 1.0 >= 0.92), so the
  // frame-filling branch reports it with applied=false — the flatten
  // is still refused, which is the behaviour this test pins.
  assert.ok(flat.quads.length >= 1, 'the frame-filling quad is reported, not flattened');
});

test('fragmented single card: widely spaced lines still yield one union quad covering the card', async () => {
  // Card-detection fix (2026-12-05): on real phone photos the card's
  // text lines are spaced wider than the clustering gap, so each line
  // becomes its own 1-box cluster (below MIN_BOX_COUNT) and NO
  // cluster quad exists at all — the old code returned [] and scanned
  // the whole photo with zones landing on the header. The union of
  // all kept boxes is the card itself here.
  const img = await renderScene(1200, 900, [
    { cx: 600, cy: 450, w: 760, h: 560, angle: -8, lines: LINES.slice(0, 4), lineGap: 120 }
  ]);
  const quads = await detectDocumentQuads(img);
  assert.ok(quads.length >= 1, `expected a union quad, got ${quads.length}`);
  const q = quads[0];
  // The union hull covers the text span (~0.29 of the frame: the 4
  // lines span most of the card) — an order of magnitude above the
  // ~0.05 one-line fragment the old code returned, and it is the only
  // quad (no cluster quad exists when every line is its own cluster).
  assert.ok(q.areaFrac > 0.25, `union quad must cover the card text, areaFrac ${q.areaFrac}`);
  assert.ok(q.boxCount >= 3, `boxCount ${q.boxCount}`);
  const flat = await detectAndFlatten(img);
  assert.equal(flat.applied, true);
  const meta = await sharp(flat.buffer).metadata();
  const ratio = (meta.width || 0) / (meta.height || 1);
  // Card ratio is 760/560 = 1.357; the flattened output should be close.
  assert.ok(Math.abs(ratio - 1.357) < 0.3, `flattened ratio ${ratio.toFixed(2)}`);
});

test('union quad does not merge two cards at different tilts into one document', async () => {
  // The two-card scene from the test above has the cards far apart
  // (union aspect ~3.4 > MAX_ASPECT), so the union is rejected and
  // the two cluster quads stand — the multi-card behaviour is
  // unchanged by the union fix.
  const img = await renderScene(1600, 900, [
    { cx: 400, cy: 450, w: 700, h: 440, angle: 10, lines: LINES, fontSize: 30 },
    { cx: 1200, cy: 450, w: 700, h: 440, angle: -8, lines: LINES, fontSize: 30 }
  ]);
  const quads: DetectedQuad[] = await detectDocumentQuads(img);
  assert.equal(quads.length, 2, `expected 2 quads, got ${quads.length}`);
  for (const q of quads) {
    assert.ok(q.areaFrac < 0.6, `no merged mega-quad, areaFrac ${q.areaFrac}`);
  }
});
