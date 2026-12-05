// Digit reader on the UNWARPED strip (OCR depth-2 track, 2026-12-04).
//
// The v9 digit reader abstains on the flattened strip of tilted phone
// photos — the perspective warp's resampling blurs glyphs past the
// template MSE gate (coordinator diagnostic: flattened+upscaled MSE
// 0.1215 vs the 0.10 gate). A rotation is a rigid transform: cropping
// the strip from the ORIGINAL photo (inverse-mapped through the quad)
// and straightening it with one rotation preserves glyph shape, so
// the same reader passes where the warped strip abstains.
//
// The 0.10 gate is UNCHANGED (ablation 2026-12-04: identical outcomes
// at 0.08–0.20) and every acceptance gate (MSE, mod-11 reject-only
// checksum, structure, DOB cross-check) still applies — a number the
// reader returns here is still UNVERIFIED until reception review.
//
// Fixture 01 is synthetic (its truth lives in its .truth.json); the
// tilted photo is built in-process from it and deleted afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { detectAndFlatten } from '../server/services/cardDetect.ts';
import { cropIdStripBand } from '../server/services/ocrPreprocess.ts';
import { readIdStrip } from '../server/services/digitReader.ts';
import {
  stripQuadInOriginal,
  stripTopEdgeAngleDeg,
  cropUnwarpedStrip,
  pickBetterDigitRead
} from '../server/services/unwarpedStrip.ts';
import { runDocumentOcr } from '../server/services/ocrService.ts';
import type { DigitReadSummary } from '../server/services/ocrZones.ts';

const HERE = path.dirname(new URL(import.meta.url).pathname);
// Committed synthetic fixture (same file the track's staging tree read
// from ~/workspace/ocr/fixtures/): the staging tree sat one level deeper,
// so its '../../../ocr/fixtures' path resolves outside the repo here.
// tests/fixtures is the repo convention (see ocr-dual-engine.test.ts)
// and survives git pull on any machine.
const FIXTURE_01 = path.join(HERE, 'fixtures/01-egypt-id-front-clean.png');
const TRUTH_NUMBER = '29205150102316'; // synthetic fixture truth (01 .truth.json)

// ---------------------------------------------------------------- geometry
test('stripQuadInOriginal: axis-aligned full-frame quad maps the bottom 45%', () => {
  const quad = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1]
  ] as [[number, number], [number, number], [number, number], [number, number]];
  const strip = stripQuadInOriginal(quad, 1000, 1000, 1600, 1600, 1000, 1000);
  const expected: Array<[number, number]> = [
    [0, 550],
    [1000, 550],
    [1000, 1000],
    [0, 1000]
  ];
  for (let i = 0; i < 4; i++) {
    assert.ok(Math.abs(strip[i][0] - expected[i][0]) < 2, `corner ${i} x: got ${strip[i][0]}, want ${expected[i][0]}`);
    assert.ok(Math.abs(strip[i][1] - expected[i][1]) < 2, `corner ${i} y: got ${strip[i][1]}, want ${expected[i][1]}`);
  }
});

test('stripQuadInOriginal: right-half quad maps into the right half of the photo', () => {
  const quad = [
    [0.5, 0],
    [1, 0],
    [1, 1],
    [0.5, 1]
  ] as [[number, number], [number, number], [number, number], [number, number]];
  const strip = stripQuadInOriginal(quad, 1000, 1000, 1600, 1600, 1000, 1000);
  // Strip = bottom 45% of the right-half card: x 500..1000, y 550..1000.
  assert.ok(Math.abs(strip[0][0] - 500) < 2 && Math.abs(strip[0][1] - 550) < 2, `tl ${strip[0]}`);
  assert.ok(Math.abs(strip[2][0] - 1000) < 2 && Math.abs(strip[2][1] - 1000) < 2, `br ${strip[2]}`);
});

test('stripTopEdgeAngleDeg: level edge is 0, tilted edge reports its angle', () => {
  const level = [
    [0, 100],
    [100, 100],
    [100, 200],
    [0, 200]
  ] as [[number, number], [number, number], [number, number], [number, number]];
  assert.ok(Math.abs(stripTopEdgeAngleDeg(level)) < 0.01);
  const tilted = [
    [0, 100],
    [100, 117.6],
    [100, 217.6],
    [0, 200]
  ] as [[number, number], [number, number], [number, number], [number, number]];
  assert.ok(Math.abs(stripTopEdgeAngleDeg(tilted) - 10) < 0.1, `got ${stripTopEdgeAngleDeg(tilted)}`);
});

// ------------------------------------------------------------------- picker
function summary(partial: Partial<DigitReadSummary>): DigitReadSummary {
  return {
    number: null,
    confidence: 0,
    dobPrefix: null,
    dobKnown: 0,
    dobMismatch: false,
    meanMse: 0,
    agree: 0,
    gateReason: '',
    ...partial
  };
}

test('pickBetterDigitRead: a passing read beats an abstention, either side', () => {
  const passing = summary({ number: TRUTH_NUMBER, meanMse: 0.05, agree: 14 });
  const abstain = summary({ number: null, meanMse: 0.19, agree: 11, gateReason: 'mean_mse 0.19 > 0.10' });
  assert.deepEqual(pickBetterDigitRead(abstain, passing), { read: passing, source: 'unwarped' });
  assert.deepEqual(pickBetterDigitRead(passing, abstain), { read: passing, source: 'flattened' });
});

test('pickBetterDigitRead: both passing, the lower mean MSE wins; tie goes to flattened', () => {
  const flat = summary({ number: TRUTH_NUMBER, meanMse: 0.04, agree: 14 });
  const unwarped = summary({ number: TRUTH_NUMBER, meanMse: 0.06, agree: 14 });
  assert.equal(pickBetterDigitRead(flat, unwarped).source, 'flattened');
  assert.equal(pickBetterDigitRead(unwarped, flat).source, 'unwarped');
  assert.equal(pickBetterDigitRead(flat, summary({ ...flat })).source, 'flattened');
});

test('pickBetterDigitRead: neither passing keeps the flattened (incumbent) read', () => {
  const flat = summary({ number: null, meanMse: 0.19, agree: 11, gateReason: 'mean_mse 0.19 > 0.10' });
  const unwarped = summary({ number: null, meanMse: 0, agree: 0, gateReason: 'no 14-digit row found' });
  assert.deepEqual(pickBetterDigitRead(flat, unwarped), { read: flat, source: 'flattened' });
  assert.deepEqual(pickBetterDigitRead(flat, null), { read: flat, source: 'flattened' });
  assert.deepEqual(pickBetterDigitRead(null, null), { read: null, source: 'flattened' });
});

// ------------------------------------------------------- tilted synthetic
// Calibration (runs/calibrate-tilt.mts, deterministic across two runs):
// fixture 01 at scale 0.45, rotated 10 deg, centred on a 1200x1600
// grey-216 frame, JPEG q92 — the flattened strip ABSTAINS
// (min_margin 0.0012 < 0.002; MSE 0.0462, agree 13/14) while the
// unwarped strip READS the true number (MSE 0.0598, agree 14/14).
async function buildTiltedPhoto(filePath: string): Promise<Buffer> {
  const card = await sharp(FIXTURE_01).resize(Math.round(1600 * 0.45)).png().toBuffer();
  const rotated = await sharp(card)
    .rotate(10, { background: { r: 255, g: 255, b: 255, alpha: 0 } })
    .png()
    .toBuffer();
  const rmeta = await sharp(rotated).metadata();
  const photo = await sharp({
    create: { width: 1200, height: 1600, channels: 3, background: { r: 216, g: 216, b: 216 } }
  })
    .composite([
      {
        input: rotated,
        top: Math.floor((1600 - (rmeta.height ?? 1000)) / 2),
        left: Math.floor((1200 - (rmeta.width ?? 1600)) / 2)
      }
    ])
    .jpeg({ quality: 92 })
    .toBuffer();
  await sharp(photo).png().toFile(filePath);
  return photo;
}

test('Live: unwarped strip reads the tilted card the flattened strip abstains on', async () => {
  const imgPath = path.resolve('./data/test-tilted-digit-strip.png');
  try {
    const photo = await buildTiltedPhoto(imgPath);
    const detected = await detectAndFlatten(photo);
    assert.equal(detected.applied, true, 'tilted card must be detected and flattened');
    assert.ok(detected.quad, 'quad must be present');
    const flatMeta = await sharp(detected.buffer).metadata();
    const flatW0 = flatMeta.width || 0;
    const flatH0 = flatMeta.height || 0;
    const upBuf = await sharp(detected.buffer)
      .resize({ width: 1600, height: 1600, fit: 'inside', kernel: 'lanczos3' })
      .jpeg({ quality: 90 })
      .toBuffer();
    const upMeta = await sharp(upBuf).metadata();
    // Flattened strip: must abstain (the calibration's near-miss).
    const flatRead = await readIdStrip(await cropIdStripBand(upBuf));
    assert.equal(flatRead.number, null, `flattened strip must abstain, got ${flatRead.number}`);
    // Unwarped strip: same quad, no perspective warp — must read.
    const unwarped = await cropUnwarpedStrip(photo, detected.quad.quad, flatW0, flatH0, upMeta.width || 0, upMeta.height || 0);
    const umeta = await sharp(unwarped).metadata();
    // Native AABB width (766px at this scale — withoutEnlargement keeps
    // it; the reader normalizes glyph scale, so no 1600 upscale is
    // needed). The band must be a real strip, not a sliver.
    assert.ok((umeta.width || 0) >= 500, `unwarped strip width ${umeta.width} too small`);
    assert.ok((umeta.height || 0) > 100, 'unwarped strip is a real band, not a sliver');
    const unwarpedRead = await readIdStrip(unwarped);
    assert.equal(unwarpedRead.number, TRUTH_NUMBER, `unwarped strip must read the true number (mse ${unwarpedRead.meanMse})`);
    assert.ok(unwarpedRead.meanMse < 0.1, `unwarped MSE ${unwarpedRead.meanMse} must pass the 0.10 gate`);
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});

test('Live end-to-end: tilted fixture reads its number via the unwarped strip', async () => {
  const imgPath = path.resolve('./data/test-tilted-digit-strip-e2e.png');
  try {
    await buildTiltedPhoto(imgPath);
    const res = await runDocumentOcr(imgPath, { mode: 'fast' });
    assert.equal(res.diagnostics?.cardDetect.applied, true, 'tilted card must be detected and flattened');
    assert.equal(res.fields.idNumber.value, TRUTH_NUMBER, `idNumber must be the true number, got ${res.fields.idNumber.value}`);
    assert.equal(res.diagnostics?.digitStrip?.source, 'unwarped', `digit strip source must be unwarped, got ${JSON.stringify(res.diagnostics?.digitStrip)}`);
    assert.equal(res.diagnostics?.digitStrip?.flat.hasNumber, false, 'flattened strip must have abstained');
    assert.equal(res.diagnostics?.digitStrip?.unwarped?.hasNumber, true, 'unwarped strip must have read');
    assert.equal(res.fields.idNumber.needsReview, true, 'the number stays UNVERIFIED until reception review');
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});

test('Live end-to-end (no regression): frame-filling fixture 01 still reads via the flattened strip', async () => {
  const res = await runDocumentOcr(FIXTURE_01, { mode: 'fast' });
  assert.equal(res.fields.idNumber.value, TRUTH_NUMBER);
  assert.equal(res.diagnostics?.digitStrip?.source, 'flattened', `frame-filling card must keep the flattened strip, got ${JSON.stringify(res.diagnostics?.digitStrip)}`);
});
