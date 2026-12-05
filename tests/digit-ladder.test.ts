// Tesseract digit ladder (OCR port track, 2026-12-04).
//
// V2's digit-ladder mechanism ported to v3: 8 PSM/language rungs on the
// bottom strip of the original photo, longest run wins, instant return
// on a structurally valid 14-digit number. The live ladder test renders
// a synthetic number as big digits (SVG -> PNG, same pattern as
// tests/card-detect.test.ts) and runs the real Tesseract pool against
// it — no fixture photo, no real person's data. The fixture number
// below is synthetic test data (same as tests/ocr-zones.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { cropBottomStripOriginal, runDigitLadder, digitLadderEvidence, runLazyNidPath, cropPhotoNidBand, cropExtentBottomStrip, detectTextExtent, foldTextAngleDeg, lazyNidEvidence } from '../server/services/digitLadder.ts';
import { mergeNumberField, type DigitReadSummary } from '../server/services/ocrZones.ts';

// Synthetic test number (fixture-01 truth): 1992-05-15, Cairo (01).
const FIXTURE_ID = '29205150102316';
const OTHER_VALID_ID = '28503011234567'; // structurally valid, different DOB prefix

const NO_READER: DigitReadSummary | null = null;

async function syntheticCardWithNumber(number: string): Promise<Buffer> {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">` +
    `<rect width="1200" height="800" fill="white"/>` +
    `<text x="60" y="200" font-family="sans-serif" font-size="72" fill="black">TEST NAME</text>` +
    `<text x="60" y="680" font-family="monospace" font-size="96" fill="black" letter-spacing="8">${number}</text>` +
    `</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function blankCard(): Promise<Buffer> {
  return sharp({
    create: { width: 1200, height: 800, channels: 3, background: { r: 255, g: 255, b: 255 } }
  }).png().toBuffer();
}

test('cropBottomStripOriginal: V2 NID band (y 0.70-1.00, x 0.06-1.00), capped at 1600px', async () => {
  const card = await syntheticCardWithNumber(FIXTURE_ID);
  const strip = await cropBottomStripOriginal(card);
  const meta = await sharp(strip).metadata();
  assert.equal(meta.width, 1128); // (1200 - 72) capped: 1128 < 1600, no resize
  assert.equal(meta.height, 240); // 800 * 0.30
  assert.equal(meta.channels, 1); // greyscale
});

test('cropBottomStripOriginal: a wide photo is capped at 1600px', async () => {
  const wide = await sharp({
    create: { width: 3200, height: 2000, channels: 3, background: { r: 255, g: 255, b: 255 } }
  }).png().toBuffer();
  const strip = await cropBottomStripOriginal(wide);
  const meta = await sharp(strip).metadata();
  assert.equal(meta.width, 1600);
});

test('runDigitLadder: clean rendered digits return the structurally valid number', async () => {
  const card = await syntheticCardWithNumber(FIXTURE_ID);
  const strip = await cropBottomStripOriginal(card);
  const res = await runDigitLadder(strip);
  assert.equal(res.number, FIXTURE_ID);
  assert.equal(res.bestLen, 14);
  assert.ok(res.attempts.length >= 1 && res.attempts.length <= 8, 'early exit, no 1x pass');
  assert.equal(res.multiscale1xRan, false);
});

test('runDigitLadder: blank strip returns null, bestLen 0, all 8 rungs tried', async () => {
  const card = await blankCard();
  const strip = await cropBottomStripOriginal(card);
  const res = await runDigitLadder(strip);
  assert.equal(res.number, null);
  assert.equal(res.bestLen, 0);
  assert.equal(res.attempts.length, 8);
  assert.equal(res.multiscale1xRan, false);
});

test('runDigitLadder: 1x multi-scale pass runs only when the 1600px ladder found nothing', async () => {
  const card = await blankCard();
  const strip = await cropBottomStripOriginal(card);
  const strip1x = await cropBottomStripOriginal(card, null);
  const res = await runDigitLadder(strip, strip1x);
  assert.equal(res.number, null);
  assert.equal(res.attempts.length, 9);
  assert.equal(res.multiscale1xRan, true);
});

test('digitLadderEvidence: metrics only, never a number', () => {
  assert.deepEqual(digitLadderEvidence(null), {
    attempted: false,
    found: false,
    bestLen: 0,
    attempts: 0,
    multiscale1xRan: false,
    ms: 0
  });
  const ev = digitLadderEvidence({ number: FIXTURE_ID, bestLen: 14, attempts: [{ psm: '7', langs: 'eng', digitLen: 14, ms: 1 }], multiscale1xRan: false, ms: 5 });
  assert.equal(ev.found, true);
  assert.equal(ev.attempted, true);
  assert.ok(!JSON.stringify(ev).includes(FIXTURE_ID), 'evidence must never contain the number');
});

// ---------------------------------------------------------------------------
// Merge order: reader > ladder > Paddle (production primary).
// ---------------------------------------------------------------------------

test('mergeNumberField: reader abstains, ladder valid -> ladder at conf 45 without DOB, needsReview', () => {
  const m = mergeNumberField(NO_READER, null, null, { ladderNum: FIXTURE_ID });
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.source, 'digit-ladder');
  assert.equal(m.confidence, 45);
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'single');
});

test('mergeNumberField: ladder valid + DOB prefix -> conf 50', () => {
  const m = mergeNumberField(NO_READER, null, null, { ladderNum: FIXTURE_ID, dobPrefix: FIXTURE_ID.slice(0, 7) });
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.confidence, 50);
});

test('mergeNumberField: ladder agrees with Paddle -> agree; Paddle differs -> ladder kept, disagree', () => {
  const agree = mergeNumberField(NO_READER, FIXTURE_ID, null, { ladderNum: FIXTURE_ID });
  assert.equal(agree.engineAgreement, 'agree');
  assert.equal(agree.value, FIXTURE_ID);
  const disagree = mergeNumberField(NO_READER, OTHER_VALID_ID, null, { ladderNum: FIXTURE_ID });
  assert.equal(disagree.value, FIXTURE_ID);
  assert.equal(disagree.engineAgreement, 'disagree');
});

test('mergeNumberField: ladder number failing the DOB veto is never taken', () => {
  const m = mergeNumberField(NO_READER, null, null, { ladderNum: FIXTURE_ID, dobPrefix: '2800101' });
  assert.equal(m.value, '');
  // The veto applies to the ladder only here: Paddle's number matches
  // ITS OWN DOB prefix, so it is still taken when the ladder is vetoed.
  const withPaddle = mergeNumberField(NO_READER, OTHER_VALID_ID, null, { ladderNum: FIXTURE_ID, dobPrefix: OTHER_VALID_ID.slice(0, 7) });
  assert.equal(withPaddle.value, OTHER_VALID_ID);
  assert.equal(withPaddle.source, 'paddle');
});

test('mergeNumberField: ladder number failing structure is never taken', () => {
  // Month 13: not a real calendar date, so structureOk is false.
  const m = mergeNumberField(NO_READER, null, null, { ladderNum: '29213010102316' });
  assert.equal(m.value, '');
});

test('mergeNumberField: reader number beats the ladder (ladder never overrides the reader)', () => {  const reader: DigitReadSummary = {
    number: OTHER_VALID_ID,
    confidence: 75,
    dobPrefix: OTHER_VALID_ID.slice(0, 7),
    dobKnown: 7,
    dobMismatch: false,
    meanMse: 0.05,
    agree: 14,
    gateReason: ''
  };
  const m = mergeNumberField(reader, null, null, { ladderNum: FIXTURE_ID });
  assert.equal(m.value, OTHER_VALID_ID);
  assert.equal(m.source, 'digit-reader');
});

// ---------------------------------------------------------------------------
// Extent angle fold (number-strip track, 2026-12-05): the text hull's
// longest edge can be near-vertical on tall/frame-filling hulls — a
// degenerate case, not a text-line direction. Folding into [-45, 45]
// un-breaks the extent strip crop for WA0003 (87.1°) and WA0016
// (86.5°); small angles are untouched.
// ---------------------------------------------------------------------------

test('foldTextAngleDeg: near-vertical hull angles fold to the line tilt, small angles unchanged', () => {
  const approx = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
  approx(foldTextAngleDeg(87.1), -2.9);
  approx(foldTextAngleDeg(86.5), -3.5);
  approx(foldTextAngleDeg(-87), 3);
  assert.equal(foldTextAngleDeg(45), 45);
  assert.equal(foldTextAngleDeg(-45), -45);
  assert.equal(foldTextAngleDeg(0), 0);
  assert.equal(foldTextAngleDeg(30), 30);
  assert.equal(foldTextAngleDeg(-7.2), -7.2);
});

// ---------------------------------------------------------------------------
// Lazy NID path (card-detection track, 2026-12-05): detection-independent
// strips on the original photo — extent-bottom band + V2 photo bands.
// ---------------------------------------------------------------------------

test('cropPhotoNidBand: V2 band y68-95/x05 geometry', async () => {
  const card = await syntheticCardWithNumber(FIXTURE_ID);
  const band = await cropPhotoNidBand(card, 0.68, 0.95, 0.05);
  const meta = await sharp(band).metadata();
  assert.equal(meta.width, 1140); // 1200 - 60
  assert.equal(meta.height, 216); // 800 * 0.27
  assert.equal(meta.channels, 1);
});

test('runLazyNidPath: frame-filling card finds the number (extent strip)', async () => {
  const card = await syntheticCardWithNumber(FIXTURE_ID);
  const res = await runLazyNidPath(card);
  assert.equal(res.number, FIXTURE_ID);
  assert.equal(res.bestLen, 14);
  assert.equal(res.stripFound, 'extent-bottom');
  assert.ok(res.stripsAttempted >= 1);
});

test('runLazyNidPath: small card in a big frame finds the number where the photo-bottom strip cannot', async () => {
  // The card occupies the upper half of a portrait photo; the
  // incumbent photo-bottom strip (y70-100% of the PHOTO) is pure
  // background there, so the ladder on it finds nothing. The lazy
  // path's extent-bottom strip targets the card's own text span.
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1600">` +
    `<rect width="1200" height="1600" fill="#5b6470"/>` +
    `<rect x="100" y="200" width="1000" height="700" fill="white"/>` +
    `<text x="160" y="330" font-family="sans-serif" font-size="64" fill="black">TEST NAME</text>` +
    `<text x="160" y="430" font-family="sans-serif" font-size="48" fill="black">SOME ADDRESS LINE</text>` +
    `<text x="160" y="820" font-family="monospace" font-size="72" fill="black" letter-spacing="6">${FIXTURE_ID}</text>` +
    `</svg>`;
  const photo = await sharp(Buffer.from(svg)).png().toBuffer();
  // Sanity: the incumbent strip really is background here.
  const incumbent = await runDigitLadder(await cropBottomStripOriginal(photo));
  assert.equal(incumbent.number, null);
  assert.ok(incumbent.bestLen < 6, `incumbent bestLen ${incumbent.bestLen}`);
  const res = await runLazyNidPath(photo);
  assert.equal(res.number, FIXTURE_ID);
  assert.equal(res.stripFound, 'extent-bottom');
});

test('runLazyNidPath: blank photo returns null, bestLen 0', async () => {
  const card = await blankCard();
  const res = await runLazyNidPath(card);
  assert.equal(res.number, null);
  assert.equal(res.bestLen, 0);
  assert.equal(res.stripFound, null);
  assert.ok(res.stripsAttempted >= 1);
});

test('detectTextExtent + cropExtentBottomStrip: extent covers the card text', async () => {
  const card = await syntheticCardWithNumber(FIXTURE_ID);
  const ext = await detectTextExtent(card);
  assert.ok(ext !== null, 'extent detected');
  assert.ok(ext!.extent.x1 - ext!.extent.x0 > 0.5, 'extent spans the card width');
  assert.ok(ext!.extent.y1 - ext!.extent.y0 > 0.4, 'extent spans the card height');
  const strip = await cropExtentBottomStrip(card, ext!.extent, ext!.angleDeg);
  const meta = await sharp(strip).metadata();
  assert.ok((meta.width || 0) > 500, 'strip is wide');
  assert.ok((meta.height || 0) > 50, 'strip is tall enough for the number row');
});

test('lazyNidEvidence: metrics only, never a number', () => {
  assert.deepEqual(lazyNidEvidence(null), {
    attempted: false,
    found: false,
    bestLen: 0,
    attempts: 0,
    stripsAttempted: 0,
    stripFound: null,
    ms: 0
  });
  const ev = lazyNidEvidence({ number: FIXTURE_ID, bestLen: 14, attempts: [{ psm: '7', langs: 'eng', digitLen: 14, ms: 1 }], stripsAttempted: 1, stripFound: 'extent-bottom', ms: 5 });
  assert.equal(ev.found, true);
  assert.ok(!JSON.stringify(ev).includes(FIXTURE_ID), 'evidence must never contain the number');
});
