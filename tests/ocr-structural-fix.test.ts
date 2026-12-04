// Structural OCR fix (2026-12-04) — integration tests.
// 1. Passport review flags: a passport name / MRZ number is trusted
//    only when the MRZ checks all pass AND the visual page text agrees
//    with the MRZ name AND confidence >= 90. A wrong UNFLAGGED name
//    (9/11 on the real-20 set) is worse than an empty field.
// 2. Card detection + flattening: a tilted synthetic card inside a
//    larger photo frame is detected, flattened, and still reads.
// 3. Multi-card photos: the largest card is scanned and the rest are
//    reported in a warning.
// Pure parse tests need no engine; the live tests generate synthetic
// Latin-text cards in-test (no real person's document).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { parseMrz } from '../server/services/mrzParser.ts';
import {
  parseArabicOrEnglishIdText,
  mrzNameAgreesWithVisual,
  runDocumentOcr,
  shutdownOcrPool,
  shutdownPaddleEngine
} from '../server/services/ocrService.ts';

// ICAO Doc 9303 worked example (TD3) — all check digits pass.
// UTO (fictional, from the ICAO example) replaced with DEU: no check
// digit covers the nationality code (or the issuing state), so the
// checks still pass — and DEU is a real dictionary code, so the
// "stays unflagged" test below is a genuinely fully-trusted case.
// (An unknown code like UTO is now flagged by the nationality rule;
// see tests/ocr-flags-all.test.ts.)
const TD3_L1 = 'P<DEUERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
const TD3_L2 = 'L898902C36DEU7408122F1204159ZE184226B<<<<<10';
const TD3_BROKEN_NUM = TD3_L2.replace('L898902C3', 'L898902D3');

const VISUAL_AGREEING = ['Surname', 'ERIKSSON', 'Given names', 'ANNA MARIA', 'Nationality', 'German'].join('\n');
const VISUAL_DISAGREEING = ['Surname', 'SMITH', 'Given names', 'JOHN DOE', 'Nationality', 'German'].join('\n');
const VISUAL_NONE = ['PASSPORT', 'Nationality', 'German'].join('\n');

const parse = (text: string, conf = 95) =>
  parseArabicOrEnglishIdText(text, [conf, conf, conf], conf, {});

test('mrzNameAgreesWithVisual: agrees when surname + a given name appear in the visual text', () => {
  const mrz = parseMrz([TD3_L1, TD3_L2])!;
  assert.equal(mrzNameAgreesWithVisual(mrz, `${TD3_L1}\n${TD3_L2}\n${VISUAL_AGREEING}`), true);
});

test('mrzNameAgreesWithVisual: the MRZ line itself must NOT count as agreement', () => {
  const mrz = parseMrz([TD3_L1, TD3_L2])!;
  // No visual name lines at all — the MRZ lines carry the name, but
  // they are removed before the check, so this must be false.
  assert.equal(mrzNameAgreesWithVisual(mrz, `${TD3_L1}\n${TD3_L2}\n${VISUAL_NONE}`), false);
});

test('mrzNameAgreesWithVisual: disagrees when the visual name differs', () => {
  const mrz = parseMrz([TD3_L1, TD3_L2])!;
  assert.equal(mrzNameAgreesWithVisual(mrz, `${TD3_L1}\n${TD3_L2}\n${VISUAL_DISAGREEING}`), false);
});

test('Passport flags: MRZ + agreeing visual + high confidence stays unflagged', () => {
  const r = parse(`${TD3_L1}\n${TD3_L2}\n${VISUAL_AGREEING}`);
  assert.equal(r.template, 'PASSPORT_MRZ');
  assert.equal(r.mrz?.allChecksOk, true);
  assert.equal(r.fields.fullName.value, 'ANNA MARIA ERIKSSON');
  assert.ok(!r.fields.fullName.needsReview, 'trusted passport name must not need review');
  assert.equal(r.fields.fullName.lowConfidence, false);
  assert.ok(!r.fields.idNumber.needsReview, 'trusted MRZ number must not need review');
  assert.equal(r.fields.idNumber.lowConfidence, false);
  assert.equal(r.requiresHumanReview, false);
});

test('Passport flags: visual name disagreeing flags the name (real-20 failure mode)', () => {
  const r = parse(`${TD3_L1}\n${TD3_L2}\n${VISUAL_DISAGREEING}`);
  assert.equal(r.fields.fullName.value, 'ANNA MARIA ERIKSSON');
  assert.equal(r.fields.fullName.needsReview, true, 'disagreeing visual name must be flagged');
  assert.equal(r.fields.fullName.lowConfidence, true);
  assert.equal(r.requiresHumanReview, true);
});

test('Passport flags: no visual name at all flags the name', () => {
  const r = parse(`${TD3_L1}\n${TD3_L2}\n${VISUAL_NONE}`);
  assert.equal(r.fields.fullName.needsReview, true);
  assert.equal(r.fields.fullName.lowConfidence, true);
});

test('Passport flags: failing MRZ flags both the name and the number', () => {
  const r = parse(`${TD3_BROKEN_NUM}\n${TD3_L1}\n${VISUAL_AGREEING}`);
  assert.equal(r.mrz?.allChecksOk, false);
  assert.equal(r.fields.fullName.needsReview, true);
  assert.equal(r.fields.idNumber.needsReview, true);
  assert.equal(r.fields.idNumber.lowConfidence, true);
});

test('Passport flags: visual-only passport (no MRZ) flags the name', () => {
  const r = parse(['PASSPORT', 'Name:', 'JOHN SMITH', 'Passport No:', 'X1234567'].join('\n'));
  assert.equal(r.documentType, 'PASSPORT');
  assert.equal(r.template, 'PASSPORT_VISUAL');
  assert.equal(r.fields.fullName.value, 'JOHN SMITH');
  assert.equal(r.fields.fullName.needsReview, true, 'no MRZ cross-check exists, so the name must be flagged');
  assert.equal(r.requiresHumanReview, true);
});

// ---------------------------------------------------------------------------
// Live card-detection tests: synthetic Latin-text cards (no real document).
// ---------------------------------------------------------------------------

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
});

const CARD_NAME = 'AHMED MOHAMED ALI TEST';
const CARD_NUMBER = 'TST987654321'; // letters on purpose: not a 14-digit
// Egyptian number, so the Egyptian-ID extractor stays out and the scan
// proves detection + flattening + whole-page reading (the zone benefit
// on a flattened card is measured on the real-20 set, not here).

function cardSvg(width: number, height: number, fontSize: number): string {
  // Rows are kept close together and the address line is long on
  // purpose: the detected text block must have a card-like aspect
  // ratio (~1.5). A first draft with only three short rows spread over
  // the full height produced a near-square text block (~1.1) that the
  // aspect check (1.15–2.2) correctly rejects — real cards have long
  // full-width lines, so the fixture must too.
  const s = fontSize;
  const lh = Math.round(s * 1.3);
  const row = (y: number, label: string, value: string) =>
    `<text x="80" y="${y}" font-family="monospace" font-size="${s}" fill="black">${label}</text>` +
    `<text x="80" y="${y + lh}" font-family="monospace" font-size="${s}" fill="black">${value}</text>`;
  const gap = Math.round(height * 0.2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
<rect width="100%" height="100%" fill="white"/>
<text x="80" y="${Math.round(s * 1.4)}" font-family="monospace" font-size="${s}" fill="black">TEST REPUBLIC - IDENTITY CARD</text>
${row(gap, 'Name:', CARD_NAME)}
${row(gap * 2, 'ID No:', CARD_NUMBER)}
${row(gap * 3, 'Address:', '12 TEST STREET, DOWNTOWN, CAIRO, EGYPT')}
${row(gap * 4, 'Nationality:', 'Egyptian')}
</svg>`;
}

async function writePng(filePath: string, buf: Buffer): Promise<void> {
  await sharp(buf).png().toFile(filePath);
}

test('Live: tilted card in a big frame is detected, flattened and still reads', async () => {
  const imgPath = path.resolve('./data/test-tilted-card.png');
  try {
    const card = await sharp(Buffer.from(cardSvg(1600, 1000, 46))).png().toBuffer();
    const rotated = await sharp(card)
      .rotate(10, { background: { r: 255, g: 255, b: 255, alpha: 0 } })
      .png()
      .toBuffer();
    const rmeta = await sharp(rotated).metadata();
    const photo = await sharp({
      create: { width: 2200, height: 1500, channels: 3, background: { r: 216, g: 216, b: 216 } }
    })
      .composite([
        {
          input: rotated,
          top: Math.floor((1500 - (rmeta.height ?? 1000)) / 2),
          left: Math.floor((2200 - (rmeta.width ?? 1600)) / 2)
        }
      ])
      .png()
      .toBuffer();
    await writePng(imgPath, photo);
    const res = await runDocumentOcr(imgPath, { mode: 'fast' });
    assert.equal(res.diagnostics?.cardDetect.applied, true, 'tilted card must be detected and flattened');
    assert.ok((res.diagnostics?.cardDetect.quads ?? 0) >= 1);
    assert.ok(res.preprocessingSteps.includes('card-detect:flattened'));
    assert.equal(res.fields.fullName.value, CARD_NAME);
    assert.equal(res.fields.idNumber.value, CARD_NUMBER);
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});

test('Live: two cards in one photo scan the largest and warn about the other', async () => {
  const imgPath = path.resolve('./data/test-two-cards.png');
  try {
    const card = await sharp(Buffer.from(cardSvg(1600, 1000, 46)))
      .resize(1100, 700)
      .png()
      .toBuffer();
    const photo = await sharp({
      create: { width: 2600, height: 1400, channels: 3, background: { r: 216, g: 216, b: 216 } }
    })
      .composite([
        { input: card, top: 350, left: 100 },
        { input: card, top: 350, left: 1400 }
      ])
      .png()
      .toBuffer();
    await writePng(imgPath, photo);
    const res = await runDocumentOcr(imgPath, { mode: 'fast' });
    assert.equal(res.diagnostics?.cardDetect.multiCard, true, 'two cards must be reported');
    assert.ok(res.warnings.some((w) => /Detected 2 documents/.test(w)), `expected multi-card warning, got: ${JSON.stringify(res.warnings)}`);
    assert.equal(res.fields.fullName.value, CARD_NAME);
    assert.equal(res.fields.idNumber.value, CARD_NUMBER);
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});

test('Live: small card in a big frame is upscaled, not rejected (LOW_RESOLUTION regression)', async () => {
  // Regression (structural fix, 2026-12-04): the real-20 retest showed
  // 14/20 scans 400ing with LOW_RESOLUTION_IMAGE — the flattened crop
  // is only the document's pixels inside the photo (225–765px long
  // edge), and preprocessImage refuses anything under 800px. A small
  // card (600x400) in a 1200x900 frame flattens to ~440x320, far below
  // the floor; the scan must upscale the crop to the pipeline's working
  // resolution and read it, not reject the upload.
  const imgPath = path.resolve('./data/test-small-card.png');
  try {
    const card = await sharp(Buffer.from(cardSvg(600, 400, 18))).png().toBuffer();
    const photo = await sharp({
      create: { width: 1200, height: 900, channels: 3, background: { r: 216, g: 216, b: 216 } }
    })
      .composite([{ input: card, top: 250, left: 300 }])
      .png()
      .toBuffer();
    await writePng(imgPath, photo);
    const res = await runDocumentOcr(imgPath, { mode: 'fast' });
    assert.equal(res.diagnostics?.cardDetect.applied, true, 'small card must be detected');
    assert.ok(res.preprocessingSteps.includes('card-upscaled'), `expected card-upscaled step, got: ${JSON.stringify(res.preprocessingSteps)}`);
    assert.equal(res.fields.fullName.value, CARD_NAME);
    assert.equal(res.fields.idNumber.value, CARD_NUMBER);
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});

test('Live: frame-filling card still reads (no regression on the normal case)', async () => {
  const imgPath = path.resolve('./data/test-frame-card.png');
  try {
    const card = await sharp(Buffer.from(cardSvg(1600, 1000, 46))).png().toBuffer();
    await writePng(imgPath, card);
    const res = await runDocumentOcr(imgPath, { mode: 'fast' });
    assert.ok(res.diagnostics?.cardDetect, 'diagnostics must carry cardDetect info');
    assert.equal(res.fields.fullName.value, CARD_NAME);
    assert.equal(res.fields.idNumber.value, CARD_NUMBER);
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});
