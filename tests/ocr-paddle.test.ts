// PaddleOCR-ONNX engine tests (behind the `ocr_engine` flag — Tesseract
// is the default; final specimen comparison 2026-12-04: Paddle 73.9%
// field accuracy / 16 false accepts vs Tesseract 83.9% / 5).
// - fixRtlLine: the CRNN returns Arabic in visual (reversed) order; the
//   engine restores logical order for Arabic-dominant lines only.
// - DB post-processing pieces: min-area rectangle, unclip (must EXPAND),
//   box scoring, connected components.
// - The bundled ONNX models have their pinned sizes (a truncated model
//   must never run silently).
// - End to end on the synthetic fixture 01 (no real person's document):
//   the engine reads the ID number + DOB directly, and a full scan with
//   engine 'paddle' fills the parsed fields; engine 'tesseract' still
//   works through the fallback path.
// - A 180-degree-rotated fixture still reads (cls corrects it).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  fixRtlLine,
  minAreaRect,
  unclipQuad,
  boxScoreFast,
  findComponents,
  describeOnnxModels,
  ONNX_MODEL_SIZES,
  getPaddleEngine,
  shutdownPaddleEngine
} from '../server/services/paddleOcrEngine.ts';
import { runDocumentOcr, shutdownOcrPool } from '../server/services/ocrService.ts';

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
});

test('fixRtlLine: pure Arabic line is restored to logical order', () => {
  assert.equal(fixRtlLine('ةيبرعلا رصم ةيروهمج'), 'جمهورية مصر العربية');
  assert.equal(fixRtlLine('رابتخا يلع دمحم دمحأ'), 'أحمد محمد علي اختبار');
  // Spaceless visual form of 'تاريخ الميلاد' (the recogniser dropped
  // the space) — restored spaceless; the parser's label patterns
  // already tolerate the missing space.
  assert.equal(fixRtlLine('داليملاخيرات'), 'تاريخالميلاد');
});

test('fixRtlLine: digit runs keep their order inside an RTL line', () => {
  // '٢١ شارع الاختبار الحي' (the recogniser dropped the space between
  // شارع and الاختبار — the space that survives lands correctly).
  assert.equal(fixRtlLine('لايح رابتخالاعراش ٢١'), '٢١ شارعالاختبار حيال');
  // Visual order of 'تاريخ الميلاد 1988-11-30' as the recogniser returns it
  // (Arabic runs reversed, the digit run kept in reading order).
  assert.equal(fixRtlLine('1988-11-30 داليملا خيرات'), 'تاريخ الميلاد 1988-11-30');
});

test('fixRtlLine: Latin/digit lines are left exactly as read', () => {
  assert.equal(fixRtlLine('Date of Birth: 1992-05-15'), 'Date of Birth: 1992-05-15');
  assert.equal(fixRtlLine('29205150102316'), '29205150102316');
  assert.equal(fixRtlLine('KS6889889'), 'KS6889889');
  assert.equal(fixRtlLine('NATIONAL IDENTITY CARDه'), 'NATIONAL IDENTITY CARDه');
});

test('minAreaRect: horizontal strip returns its corners, short side = height', () => {
  const pts: Array<[number, number]> = [];
  for (let x = 100; x <= 500; x++) for (let y = 50; y <= 60; y++) pts.push([x, y]);
  const { box, shortSide } = minAreaRect(pts);
  assert.deepEqual(box, [[100, 50], [500, 50], [500, 60], [100, 60]]);
  assert.equal(shortSide, 10);
});

test('unclipQuad: expands a box by area*ratio/perimeter (never shrinks)', () => {
  // 400x10 strip, ratio 1.6: d = 4000*1.6/820 ≈ 7.8.
  const out = unclipQuad([[100, 50], [500, 50], [500, 60], [100, 60]], 1.6);
  assert.ok(out[0][0] < 100 && out[0][1] < 50, `tl should move out, got ${JSON.stringify(out[0])}`);
  assert.ok(out[2][0] > 500 && out[2][1] > 60, `br should move out, got ${JSON.stringify(out[2])}`);
  assert.ok(Math.abs(out[0][0] - 92.2) < 0.5 && Math.abs(out[0][1] - 42.2) < 0.5);
});

test('boxScoreFast: mean of the probability map inside the quad', () => {
  const prob = new Float32Array(100 * 100);
  for (let y = 40; y < 60; y++) for (let x = 40; x < 60; x++) prob[y * 100 + x] = 0.9;
  // Float32 storage: 0.9 is 0.899999976 in float32, so compare loosely.
  assert.ok(Math.abs(boxScoreFast(prob, 100, 100, [[45, 45], [55, 45], [55, 55], [45, 55]]) - 0.9) < 1e-6);
  assert.equal(boxScoreFast(prob, 100, 100, [[70, 70], [80, 70], [80, 80], [70, 80]]), 0);
});

test('findComponents: two separate blobs stay separate', () => {
  const mask = new Uint8Array(20 * 20);
  for (let y = 2; y < 5; y++) for (let x = 2; x < 5; x++) mask[y * 20 + x] = 1;
  for (let y = 12; y < 15; y++) for (let x = 12; x < 15; x++) mask[y * 20 + x] = 1;
  const comps = findComponents(mask, 20, 20);
  assert.equal(comps.length, 2);
  assert.equal(comps[0].length, 8); // 3x3 block minus the interior pixel
  assert.equal(comps[1].length, 8);
});

test('bundled ONNX models have their pinned exact sizes', () => {
  const desc = describeOnnxModels();
  assert.equal(desc.source, 'bundled');
  for (const f of desc.files) {
    assert.equal(f.ok, true, `${f.lang} size ${f.size} !== pinned ${ONNX_MODEL_SIZES[`${f.lang}.onnx`] ?? ONNX_MODEL_SIZES[`${f.lang}.txt`]}`);
  }
});

test('engine reads fixture 01 directly: ID number + DOB in the raw text', async () => {
  const buf = fs.readFileSync('/home/hatch/workspace/ocr/fixtures/01-egypt-id-front-clean.png');
  const r = await getPaddleEngine().recognize(buf, { languageSet: 'core' });
  assert.match(r.engine, /^paddleocr-onnx\//);
  assert.ok(r.confidence > 50, `confidence ${r.confidence}`);
  assert.ok(r.text.includes('29205150102316'), `ID number missing from raw text:\n${r.text}`);
  assert.ok(r.text.includes('1992-05-15'), `DOB missing from raw text:\n${r.text}`);
  assert.ok(r.text.includes('جمهورية مصر العربية'), `Arabic header not fixed to logical order:\n${r.text}`);
});

test('full scan with engine paddle fills the ID fields on fixture 01', async () => {
  const r = await runDocumentOcr('/home/hatch/workspace/ocr/fixtures/01-egypt-id-front-clean.png', {
    templateId: 'EGY_ID_FRONT',
    side: 'front',
    mode: 'fast',
    engine: 'paddle'
  });
  assert.match(r.engine, /^paddleocr-onnx\//);
  assert.equal(r.template, 'EGY_ID_FRONT');
  assert.equal(r.fields.idNumber.value, '29205150102316');
  // Crop-first scope (2026-12-05): the front keeps name + number only;
  // DOB is out of scope (the digit reader's DOB cross-check still
  // runs internally — it just is not returned as a field anymore).
  assert.equal(r.fields.dateOfBirth.value, '');
  // Fixture 01's printed 4th token is the synthetic placeholder
  // "اختبار". The expanded dictionary (2026-12-05) contains the real
  // name "اختيار" (canonical "إختيار", 0.5 edits away, ب/ي confusable),
  // so the Paddle full scan may return the dictionary-corrected
  // canonical spelling instead of the printed placeholder — the designed
  // near-miss correction. Accept either.
  assert.ok(
    r.fields.fullNameAr.value === 'أحمد محمد علي اختبار' ||
      r.fields.fullNameAr.value === 'أحمد محمد علي إختيار',
    `fixture 01 name must be the printed placeholder or the dictionary-corrected real name, got: ${r.fields.fullNameAr.value}`
  );
  assert.equal(r.diagnostics?.langPathSource, 'bundled');
});

test('full scan with engine tesseract still works (fallback path)', async () => {
  const r = await runDocumentOcr('/home/hatch/workspace/ocr/fixtures/01-egypt-id-front-clean.png', {
    templateId: 'EGY_ID_FRONT',
    side: 'front',
    mode: 'fast',
    engine: 'tesseract'
  });
  assert.equal(r.engine, 'tesseract.js/6.0.1/lstm');
  assert.equal(r.template, 'EGY_ID_FRONT');
  assert.equal(r.fields.idNumber.value, '29205150102316');
  assert.equal(r.diagnostics?.langPathSource, 'bundled');
});

test('a 180-degree-rotated fixture still reads its ID number (cls)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-rot180-'));
  try {
    const src = '/home/hatch/workspace/ocr/fixtures/01-egypt-id-front-clean.png';
    const rotated = path.join(dir, 'rot180.png');
    await sharp(src).rotate(180).png().toFile(rotated);
    const r = await runDocumentOcr(rotated, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast', engine: 'paddle' });
    assert.match(r.engine, /^paddleocr-onnx\//);
    assert.ok(r.rawText.includes('29205150102316'), `ID number missing after 180-degree rotation:\n${r.rawText}`);
    assert.equal(r.fields.idNumber.value, '29205150102316');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
