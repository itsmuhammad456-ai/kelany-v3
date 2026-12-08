// Focus-field re-read tests (2026-12-08): after the user confirms one
// field, the system re-reads ONLY the empty field with full effort.
// The confirmed field is never re-read and can never be overwritten:
// the result contains only the target field, and any returned value
// is FORCED needsReview (a proposal the user still confirms) — even
// a dictionary-accepted agreed name (the card-21 dual-agree defect
// must never become an unflagged wrong value).
//
// Fixture is synthetic, in tests/fixtures/ — never real documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  refocusOcrField,
  shutdownOcrPool,
  shutdownPaddleEngine
} from '../server/services/ocrService.ts';
import { normalizeName } from '../server/services/nameDictionary.ts';

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FRONT_01 = `${FIXTURE_DIR}/01-egypt-id-front-clean.png`;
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

test('focus number on the synthetic fixture: reads the number, flagged, only the target field', async () => {
  const res = await refocusOcrField(fs.readFileSync(FRONT_01), 'idNumber');
  assert.equal(res.field, 'idNumber');
  assert.equal(res.value, EXPECTED_ID);
  // FORCED safety: a focus value is a proposal, never an accepted fact.
  assert.equal(res.needsReview, true);
  assert.equal(res.verified, false);
  assert.equal(res.lowConfidence, true);
  assert.equal(res.zoneSource, 'template');
  assert.ok(res.variantsTried.length >= 1);
  assert.ok(res.winnerVariant);
  // The result carries exactly one field — no other field payload.
  assert.ok(!('fullNameAr' in res) && !('husbandName' in res));
  assert.ok(!Object.keys(res).some((k) => k.startsWith('fullName') || k.startsWith('husband')));
});

test('focus name on the synthetic fixture: reads the name, flagged (even if dictionary-accepted)', async () => {
  const res = await refocusOcrField(fs.readFileSync(FRONT_01), 'fullNameAr');
  assert.equal(res.field, 'fullNameAr');
  assertFixture01Name(res.value);
  // The merge may accept this name (dictionary-corrected "اختيار" is a
  // real word) — the focus result must STILL be flagged: the card-21
  // dual-agree defect must never surface as an unflagged wrong name.
  assert.equal(res.needsReview, true);
  assert.equal(res.verified, false);
  assert.equal(res.zoneSource, 'template');
  assert.ok(res.winnerVariant);
});

test('focus number with a drawn zone: uses the drawn zone, reads the number', async () => {
  // Drawn box over the number row (bottom band of the flat card).
  const res = await refocusOcrField(fs.readFileSync(FRONT_01), 'idNumber', {
    drawnZone: { x: 0.05, y: 0.72, width: 0.9, height: 0.22 }
  });
  assert.equal(res.zoneSource, 'drawn');
  assert.equal(res.value, EXPECTED_ID);
  assert.equal(res.needsReview, true);
  assert.equal(res.verified, false);
});

test('focus name with a drawn zone: uses the drawn zone, reads the name', async () => {
  // Drawn box over the name lines (template name zone geometry:
  // right side of the card, x 0.35-0.99, y 0.20-0.55).
  const res = await refocusOcrField(fs.readFileSync(FRONT_01), 'fullNameAr', {
    drawnZone: { x: 0.35, y: 0.2, width: 0.64, height: 0.35 }
  });
  assert.equal(res.zoneSource, 'drawn');
  assertFixture01Name(res.value);
  assert.equal(res.needsReview, true);
  assert.equal(res.verified, false);
});

test('focus on a blank image: empty value, zoneSource none, user is told to draw the zone', async () => {
  const blank = await sharp({
    create: { width: 800, height: 600, channels: 3, background: { r: 255, g: 255, b: 255 } }
  }).png().toBuffer();
  const res = await refocusOcrField(blank, 'idNumber');
  assert.equal(res.value, '');
  assert.equal(res.zoneSource, 'none');
  assert.equal(res.winnerVariant, null);
  assert.ok(res.warnings.length >= 1);
  assert.equal(res.needsReview, true);
  assert.equal(res.verified, false);
});
