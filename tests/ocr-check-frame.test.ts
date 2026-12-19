// Frame-check tests (auto-capture track, 2026-12-07): the pre-flight
// verdict on a camera snapshot — GOOD / NO_CARD / TOO_DARK / TILTED /
// TOO_FAR / CLIPPED — before the expensive OCR run.
//
// The classifier is pure (hand-built quads, no engine). The integration
// tests use the SYNTHETIC fixture 01 only — never real documents —
// built into the same bad variants the thresholds were calibrated on
// (far / tilted 25 deg / clipped / dark / blank).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { checkFrame, classifyFrame, FRAME_CHECK } from '../server/services/frameCheck.ts';
import { type DetectedQuad } from '../server/services/cardDetect.ts';
import { shutdownPaddleEngine } from '../server/services/paddleOcrEngine.ts';
import {
  CAMERA_GATE,
  captureCropRect,
  displayToStreamRect,
  frameDiff,
  guideAspectForTemplate,
  guideRect,
  liveHint,
  regionBrightness,
  regionSharpness,
} from '../src/lib/ocrCameraCheck.ts';

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FRONT_01 = `${FIXTURE_DIR}/01-egypt-id-front-clean.png`;

test.after(async () => {
  await shutdownPaddleEngine();
});

function quad(corners: Array<[number, number]>, areaFrac = 0.4, score = 0.9, boxCount = 8): DetectedQuad {
  return { quad: corners as DetectedQuad['quad'], areaFrac, score, boxCount };
}
// Landscape card filling the frame: top 1024px, sides 576px at 1280x960.
const GOOD_QUAD = quad([[0.1, 0.2], [0.9, 0.2], [0.9, 0.8], [0.1, 0.8]]);

test('classifyFrame: GOOD on a well-framed card', () => {
  const r = classifyFrame({ quad: GOOD_QUAD, quads: 1, cardBrightness: 190, imageWidth: 1280, imageHeight: 960 });
  assert.equal(r.verdict, 'GOOD');
  assert.ok(r.digitHeightFrac !== null && r.digitHeightFrac > FRAME_CHECK.minDigitHeightFrac);
});

test('classifyFrame: NO_CARD when nothing is detected', () => {
  const r = classifyFrame({ quad: null, quads: 0, cardBrightness: null, imageWidth: 1280, imageHeight: 960 });
  assert.equal(r.verdict, 'NO_CARD');
});

test('classifyFrame: TOO_DARK beats the size symptom', () => {
  // Same small quad as the far case, but dark: darkness is the cause.
  const small = quad([[0.3, 0.35], [0.7, 0.35], [0.7, 0.65], [0.3, 0.65]], 0.1, 0.65, 6);
  const r = classifyFrame({ quad: small, quads: 1, cardBrightness: 82, imageWidth: 1280, imageHeight: 960 });
  assert.equal(r.verdict, 'TOO_DARK');
});

test('classifyFrame: TILTED beats the size symptom', () => {
  // Top edge slope 0.25/0.8 -> ~17 deg, small quad.
  const tilted = quad([[0.2, 0.3], [0.7, 0.55], [0.7, 0.7], [0.2, 0.45]], 0.08, 0.7, 4);
  const r = classifyFrame({ quad: tilted, quads: 1, cardBrightness: 190, imageWidth: 1280, imageHeight: 960 });
  assert.equal(r.verdict, 'TILTED');
  assert.ok(r.angleDeg !== null && Math.abs(r.angleDeg) > FRAME_CHECK.maxTiltDeg);
});

test('classifyFrame: TOO_FAR on a small card', () => {
  const small = quad([[0.3, 0.35], [0.7, 0.35], [0.7, 0.65], [0.3, 0.65]], 0.1, 0.65, 6);
  const r = classifyFrame({ quad: small, quads: 1, cardBrightness: 190, imageWidth: 1280, imageHeight: 960 });
  assert.equal(r.verdict, 'TOO_FAR');
});

test('classifyFrame: CLIPPED needs an edge-touching corner AND a narrow aspect', () => {
  // Nearly-square quad touching the right edge (card cut ~30%).
  const clipped = quad([[0.6, 0.25], [1.0, 0.25], [1.0, 0.75], [0.6, 0.75]], 0.2, 0.53, 6);
  const r = classifyFrame({ quad: clipped, quads: 1, cardBrightness: 190, imageWidth: 1280, imageHeight: 960 });
  assert.equal(r.verdict, 'CLIPPED');
  // Same narrow quad NOT touching the edge is not a clip — and big
  // enough to read (digits ~31px), so GOOD: edge contact is required
  // for the CLIPPED verdict, and a readable photo is never blocked.
  const notTouching = quad([[0.55, 0.25], [0.95, 0.25], [0.95, 0.75], [0.55, 0.75]], 0.2, 0.9, 6);
  assert.equal(classifyFrame({ quad: notTouching, quads: 1, cardBrightness: 190, imageWidth: 1280, imageHeight: 960 }).verdict, 'GOOD');
  // Wide quad touching the edge (close-up card, margin-clamped) is GOOD.
  const closeUp = quad([[0.0, 0.1], [1.0, 0.1], [1.0, 0.9], [0.0, 0.9]], 0.8, 0.95, 12);
  assert.equal(classifyFrame({ quad: closeUp, quads: 1, cardBrightness: 190, imageWidth: 1280, imageHeight: 960 }).verdict, 'GOOD');
});

// ---- integration: synthetic fixture variants through checkFrame() ----
const BG = { r: 207, g: 200, b: 189 };
async function composite(cardBuf: Buffer, canvasW = 1400, canvasH = 1800): Promise<Buffer> {
  const meta = await sharp(cardBuf).metadata();
  return sharp({ create: { width: canvasW, height: canvasH, channels: 3, background: BG } })
    .composite([{ input: cardBuf, left: Math.round((canvasW - (meta.width || 1100)) / 2), top: Math.round((canvasH - (meta.height || 688)) / 2) }])
    .jpeg({ quality: 90 })
    .toBuffer();
}

test('checkFrame: good full-photo composite is GOOD', async () => {
  const card = await sharp(FRONT_01).resize({ width: 1100 }).rotate(6, { background: BG }).toBuffer();
  const photo = await composite(card);
  const r = await checkFrame(photo);
  assert.equal(r.verdict, 'GOOD', JSON.stringify({ area: r.areaFrac, aspect: r.aspect, digitH: r.digitHeightFrac, angle: r.angleDeg }));
  assert.ok(r.ms > 0);
});

test('checkFrame: far card (25% of frame width) is TOO_FAR', async () => {
  // Card 400px wide on a 1400px canvas (~29% of the frame width):
  // detected digit height ~18px at 1280px — below the 22px floor.
  // (A 550px card lands at ~25px, inside the 20-29px calibration gap.)
  const card = await sharp(FRONT_01).resize({ width: 400 }).toBuffer();
  const photo = await composite(card);
  const r = await checkFrame(photo);
  assert.equal(r.verdict, 'TOO_FAR', JSON.stringify({ area: r.areaFrac, digitH: r.digitHeightFrac }));
});

test('checkFrame: 25-degree tilt is TILTED', async () => {
  const card = await sharp(FRONT_01).resize({ width: 1100 }).rotate(25, { background: BG }).toBuffer();
  const photo = await composite(card);
  const r = await checkFrame(photo);
  assert.equal(r.verdict, 'TILTED', JSON.stringify({ angle: r.angleDeg, area: r.areaFrac }));
});

test('checkFrame: 35%-clipped card is CLIPPED', async () => {
  // The synthetic card is wider (aspect 1.6) than a real card's text
  // span (1.41), so a 20% cut leaves aspect ~1.28 — the test cuts 35%
  // to exercise the same edge + narrow-aspect mechanism.
  const card = await sharp(FRONT_01).resize({ width: 1200 }).rotate(6, { background: BG }).toBuffer();
  const photo = await composite(card);
  const meta = await sharp(photo).metadata();
  const cut = await sharp(photo).extract({ left: 0, top: 0, width: Math.round((meta.width || 1400) * 0.65), height: meta.height || 1800 }).jpeg({ quality: 90 }).toBuffer();
  const r = await checkFrame(cut);
  assert.equal(r.verdict, 'CLIPPED', JSON.stringify({ aspect: r.aspect, area: r.areaFrac }));
});

test('checkFrame: dark photo (0.45x) is TOO_DARK', async () => {
  const card = await sharp(FRONT_01).resize({ width: 1100 }).rotate(6, { background: BG }).toBuffer();
  const photo = await composite(card);
  const dark = await sharp(photo).modulate({ brightness: 0.45 }).jpeg({ quality: 90 }).toBuffer();
  const r = await checkFrame(dark);
  assert.equal(r.verdict, 'TOO_DARK', JSON.stringify({ brightness: r.cardBrightness, area: r.areaFrac }));
});

test('checkFrame: blank canvas is NO_CARD', async () => {
  const blank = await sharp({ create: { width: 1280, height: 960, channels: 3, background: BG } })
    .jpeg({ quality: 90 })
    .toBuffer();
  const r = await checkFrame(blank);
  assert.equal(r.verdict, 'NO_CARD');
});

// ---- client-side metrics (pure, DOM-free) ----
test('ocrCameraCheck: guide rect is centered at ID aspect', () => {
  const aspect = guideAspectForTemplate('EGY_ID_FRONT');
  assert.ok(Math.abs(aspect - 85.6 / 54) < 0.001);
  assert.ok(Math.abs(guideAspectForTemplate('PASSPORT') - 125 / 88) < 0.001);
  assert.ok(guideAspectForTemplate('MARRIAGE_CERT') < 1, 'marriage cert guide is portrait');
  const g = guideRect(160, 90, aspect);
  assert.ok(Math.abs(g.x + g.w / 2 - 80) < 0.01, 'horizontally centered');
  assert.ok(Math.abs(g.y + g.h / 2 - 45) < 0.01, 'vertically centered');
  assert.ok(Math.abs(g.w / g.h - aspect) < 0.01, 'keeps the card aspect');
});

test('ocrCameraCheck: brightness / sharpness / diff on synthetic frames', () => {
  const w = 16, h = 16;
  const flat = new Uint8Array(w * h).fill(180);
  assert.equal(regionBrightness(flat, w, h), 180);
  assert.equal(regionSharpness(flat, w, h), 0);
  assert.equal(frameDiff(flat, flat, w, h), 0);
  // Checkerboard: high sharpness, and a one-pixel shift reads as motion.
  const check = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) check[y * w + x] = (x + y) % 2 === 0 ? 0 : 255;
  assert.ok(regionSharpness(check, w, h) > 1000, 'checkerboard is sharp');
  const shifted = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) shifted[y * w + x] = check[y * w + Math.min(w - 1, x + 1)];
  assert.ok(frameDiff(check, shifted, w, h) > CAMERA_GATE.maxDiff, 'a 1px shift is motion');
});

test('ocrCameraCheck: liveHint order — dark, then soft, then steady', () => {
  assert.equal(liveHint(50, 200, 0.5, 5), 'dark');
  assert.equal(liveHint(180, 30, 0.5, 5), 'soft');
  assert.equal(liveHint(180, 200, 5.0, 0), 'align');
  assert.equal(liveHint(180, 200, 0.5, 2), 'steady');
  assert.equal(liveHint(180, 200, 0.5, CAMERA_GATE.stableTicks), 'capturing');
});

// ---- capture crop (2026-12-19: photo held everything around the card) ----
test('captureCropRect: landscape stream crops exactly the guide box', () => {
  const aspect = guideAspectForTemplate('EGY_ID_FRONT');
  const c = captureCropRect(1920, 1080, aspect);
  // Guide fills 86% of height first here: h=928.8, w=h*aspect.
  assert.ok(Math.abs(c.h - 1080 * 0.86) <= 1, `h=${c.h}`);
  assert.ok(Math.abs(c.w / c.h - aspect) < 0.01, 'keeps card aspect');
  assert.ok(Math.abs(c.x + c.w / 2 - 960) <= 1, 'horizontally centered');
  assert.ok(Math.abs(c.y + c.h / 2 - 540) <= 1, 'vertically centered');
  assert.ok(c.x > 0 && c.y > 0 && c.x + c.w < 1920 && c.y + c.h < 1080, 'strictly inside the frame');
});

test('captureCropRect: portrait phone stream crops the guide box at full width', () => {
  const aspect = guideAspectForTemplate('EGY_ID_FRONT');
  const c = captureCropRect(1080, 1920, aspect);
  assert.ok(Math.abs(c.w - 1080 * 0.86) <= 1, `w=${c.w}`);
  assert.ok(Math.abs(c.w / c.h - aspect) < 0.01);
  assert.ok(Math.abs(c.x + c.w / 2 - 540) <= 1);
  assert.ok(Math.abs(c.y + c.h / 2 - 960) <= 1);
});

test('captureCropRect: portrait document (marriage cert) in landscape stream', () => {
  const aspect = guideAspectForTemplate('MARRIAGE_CERT');
  const c = captureCropRect(1920, 1080, aspect);
  assert.ok(Math.abs(c.h - 1080 * 0.86) <= 1);
  assert.ok(Math.abs(c.w / c.h - aspect) < 0.01);
});

test('displayToStreamRect: cover-fit offsets when display and stream aspects differ', () => {
  // Stream 1920x1080 shown in a square 400x400 box with object-fit:cover:
  // scale=400/1080, horizontal overflow cropped symmetrically, so the
  // visible stream window is x in [420,1500]. A guide rect at display
  // (40,100,320,200) must map to stream x=420+40/scale=528, w=864.
  const r = displayToStreamRect(400, 400, 1920, 1080, { x: 40, y: 100, w: 320, h: 200 });
  assert.equal(r.x, 528);
  assert.equal(r.w, 864);
  assert.equal(r.y, 270);
  assert.equal(r.h, 540);
  // Portrait stream in a landscape box: vertical overflow cropped.
  const p = displayToStreamRect(800, 400, 1080, 1920, { x: 80, y: 40, w: 640, h: 320 });
  assert.equal(p.x, 108);
  assert.equal(p.w, 864);
  assert.ok(p.y > 0 && p.y + p.h < 1920, 'inside the stream');
});

test('captureCropRect: display size does not change the stream crop', () => {
  const aspect = guideAspectForTemplate('EGY_ID_FRONT');
  const native = captureCropRect(1920, 1080, aspect);
  const shown = captureCropRect(1920, 1080, aspect, 640, 360);
  assert.deepEqual(shown, native);
});
