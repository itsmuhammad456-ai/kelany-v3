// Flatten-on-upload tests (2026-12-07): a cropped upload that is really
// a FULL photo must be flattened before OCR (otherwise Tesseract crawls
// on the whole tilted photo toward the 30s per-job guard — WA0012/WA0002
// 502 on the fixed-crop path); a tight pre-cropped card must NOT be
// re-flattened (re-flattening WA0012's flat upload to a 0.884 tilted
// inner quad cut its name: correct -> empty).
//
// Fixtures are synthetic, in tests/fixtures/ — never real documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  runDocumentOcr,
  croppedFlattenApplies,
  shutdownOcrPool,
  shutdownPaddleEngine
} from '../server/services/ocrService.ts';
import { normalizeName } from '../server/services/nameDictionary.ts';

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FRONT_01 = `${FIXTURE_DIR}/01-egypt-id-front-clean.png`;
// Fixture 01's printed 4th token is the synthetic placeholder "اختبار".
// The expanded dictionary contains the real name "اختيار" (0.5 edits
// away), so the zone merge MAY correct it — accept either (same
// treatment as the dual-engine and paddle tests).
const EXPECTED_NAME_PRINTED = 'أحمد محمد علي اختبار';
const EXPECTED_NAME_CORRECTED = 'أحمد محمد علي اختيار';
const EXPECTED_ID = '29205150102316';

function assertFixture01Name(actual: string) {
  const n = normalizeName(actual);
  assert.ok(
    n === normalizeName(EXPECTED_NAME_PRINTED) || n === normalizeName(EXPECTED_NAME_CORRECTED),
    `fixture name must be the printed placeholder or the dictionary-corrected real name, got: ${actual}`
  );
}

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
});

test('croppedFlattenApplies: only a sub-region card is flattened', () => {
  assert.equal(croppedFlattenApplies(null), false);
  // Full photos needing flatten (measured real-20 areaFracs).
  assert.equal(croppedFlattenApplies({ quad: [[0, 0], [1, 0], [1, 1], [0, 1]], areaFrac: 0.21, score: 1, boxCount: 5 }), true);
  assert.equal(croppedFlattenApplies({ quad: [[0, 0], [1, 0], [1, 1], [0, 1]], areaFrac: 0.41, score: 1, boxCount: 5 }), true);
  // Flat uploads / near-frame cards: never re-flattened (would cut content).
  assert.equal(croppedFlattenApplies({ quad: [[0, 0], [1, 0], [1, 1], [0, 1]], areaFrac: 0.5, score: 1, boxCount: 5 }), false);
  assert.equal(croppedFlattenApplies({ quad: [[0, 0], [1, 0], [1, 1], [0, 1]], areaFrac: 0.65, score: 1, boxCount: 5 }), false);
  assert.equal(croppedFlattenApplies({ quad: [[0, 0], [1, 0], [1, 1], [0, 1]], areaFrac: 0.88, score: 1, boxCount: 5 }), false);
  assert.equal(croppedFlattenApplies({ quad: [[0, 0], [1, 0], [1, 1], [0, 1]], areaFrac: 1.0, score: 1, boxCount: 5 }), false);
});

test('cropped full-photo upload: card detected + flattened, name + number still read', async () => {
  // Synthetic "full photo": fixture 01 (1600x1000 flat card) scaled to
  // ~1100px wide, rotated 6 degrees, pasted centered on a 1400x1800
  // neutral canvas — the card is a sub-region (~30% of the frame), the
  // way a real phone photo holds the card.
  const tmp = path.join(os.tmpdir(), `cropped-flatten-full-${Date.now()}.png`);
  try {
    const card = await sharp(FRONT_01)
      .resize({ width: 1100 })
      .rotate(6, { background: { r: 207, g: 200, b: 189, alpha: 1 } })
      .toBuffer();
    const meta = await sharp(card).metadata();
    await sharp({
      create: { width: 1400, height: 1800, channels: 3, background: { r: 207, g: 200, b: 189 } }
    })
      .composite([{ input: card, left: Math.round((1400 - (meta.width || 1100)) / 2), top: Math.round((1800 - (meta.height || 688)) / 2) }])
      .png()
      .toFile(tmp);
    const res = await runDocumentOcr(tmp, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast', cropped: true });
    assert.equal(res.template, 'EGY_ID_FRONT');
    assert.equal(res.diagnostics?.cropped, true);
    assert.equal(res.diagnostics?.cardDetect.applied, true);
    assert.ok(res.preprocessingSteps.includes('card-detect:cropped-flattened'));
    assertFixture01Name(res.fields.fullName.value);
    assert.equal(res.fields.idNumber.value, EXPECTED_ID);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
});

test('cropped flat card upload: detection declines, old behaviour kept', async () => {
  const res = await runDocumentOcr(FRONT_01, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast', cropped: true });
  assert.equal(res.template, 'EGY_ID_FRONT');
  assert.equal(res.diagnostics?.cardDetect.applied, false);
  assert.ok(res.preprocessingSteps.includes('card-detect:skipped-cropped'));
  assert.ok(!res.preprocessingSteps.some((s) => s.startsWith('card-detect:flattened')));
  assertFixture01Name(res.fields.fullName.value);
  assert.equal(res.fields.idNumber.value, EXPECTED_ID);
});
