// Live dual-engine zone tests (server/services/ocrService.ts +
// server/services/ocrZones.ts). Runs the real engines on the synthetic
// fixtures — never real personal documents. Fixture 01 is the clean
// synthetic Egyptian ID front (truth: name "أحمد محمد علي اختبار",
// id 29205150102316); fixture 05 is its back; fixture 06 is a TD3
// passport (the zone pass must NOT run on passports).
//
// NOTE on spelling: a name the dictionary cannot fully resolve comes
// back in normalised spelling (أحمد -> احمد) — that is
// correctNameField's specified behaviour — so name assertions compare
// normalised forms.
//
// Fixtures live in tests/fixtures/ (committed, synthetic) and are
// resolved relative to this file, so the tests run on any machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runDocumentOcr,
  collectFrontZoneData,
  mergeFrontZones,
  shutdownOcrPool,
  shutdownPaddleEngine,
  type FrontZoneData
} from '../server/services/ocrService.ts';
import { normalizeName } from '../server/services/nameDictionary.ts';

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FRONT_01 = `${FIXTURE_DIR}/01-egypt-id-front-clean.png`;
const FRONT_24_DARK = `${FIXTURE_DIR}/24-egypt-id-front-p7-dark.png`;
const BACK_05 = `${FIXTURE_DIR}/05-egypt-id-back.png`;
const PASSPORT_06 = `${FIXTURE_DIR}/06-passport-td3-clean.png`;
// Fixture 01's printed 4th token is the synthetic placeholder "اختبار".
// The expanded dictionary (2026-12-05) contains the real name "اختيار"
// (0.5 edits away, ب/ي confusable), so the zone merge MAY correct it to
// "اختيار" — the designed near-miss correction. Whether the correction
// fires depends on the engine confidence on that run, so the test accepts
// EITHER the printed placeholder or the corrected real name (both are
// flagged for review; the value is never silently wrong). Fixture 24
// (dark) has the same synthetic 4th token and the same acceptance.
const EXPECTED_NAME_PRINTED = 'أحمد محمد علي اختبار';
const EXPECTED_NAME_CORRECTED = 'أحمد محمد علي اختيار';
const EXPECTED_NAME_24_PRINTED = 'طارق هشام سامي اختبار';
const EXPECTED_NAME_24_CORRECTED = 'طارق هشام سامي اختيار';
function assertFixtureName(actual: string, printed: string, corrected: string) {
  const n = normalizeName(actual);
  assert.ok(
    n === normalizeName(printed) || n === normalizeName(corrected),
    `fixture name must be the printed placeholder or the dictionary-corrected real name, got: ${actual}`
  );
}
function assertFixture01Name(actual: string) {
  assertFixtureName(actual, EXPECTED_NAME_PRINTED, EXPECTED_NAME_CORRECTED);
}
function assertFixture24Name(actual: string) {
  assertFixtureName(actual, EXPECTED_NAME_24_PRINTED, EXPECTED_NAME_24_CORRECTED);
}
const EXPECTED_ID = '29205150102316';

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
});

test('live front: zone pass fills name + number with contract fields', async () => {
  const res = await runDocumentOcr(FRONT_01, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast' });
  assert.equal(res.template, 'EGY_ID_FRONT');
  // Name: the zone merge returns the name (normalised spelling — the
  // printed placeholder "اختبار" may be corrected to the real name
  // "اختيار" by the expanded dictionary, see the helper above).
  assertFixture01Name(res.fields.fullName.value);
  assertFixture01Name(res.fields.fullNameAr.value);
  assert.ok(res.fields.fullName.source, 'name source must be set');
  assert.ok(['agree', 'disagree', 'single'].includes(res.fields.fullName.engineAgreement ?? ''));
  assert.equal(typeof res.fields.fullName.needsReview, 'boolean');
  // Number: the v9 digit reader is primary.
  assert.equal(res.fields.idNumber.value, EXPECTED_ID);
  assert.equal(res.fields.idNumber.source, 'digit-reader');
  assert.equal(res.fields.idNumber.needsReview, true, 'reader values always need review');
  assert.ok(res.preprocessingSteps.includes('dual-engine-zones(front)'));
  assert.equal(res.requiresHumanReview, true);
});

test('live front: collect + merge entry points (harness path)', async () => {
  const original = (await import('node:fs')).readFileSync(FRONT_01);
  const data = await collectFrontZoneData(original);
  assert.ok(data.zoneMs > 0);
  assert.ok(data.digitRead, 'digit reader must return a result on fixture 01');
  assert.equal(data.digitRead?.number, EXPECTED_ID);
  const { name, number } = mergeFrontZones(data, { dobPrefix: '2920515' });
  assertFixture01Name(name.value);
  assert.equal(number.value, EXPECTED_ID);
  assert.equal(number.source, 'digit-reader');
  // The three merge variants come from the same collected readings.
  const tessPrimary = mergeFrontZones(data, { namePrimary: 'tesseract', numberPrimary: 'tesseract' });
  assertFixture01Name(tessPrimary.name.value);
  const agreeOnly = mergeFrontZones(data, { namePrimary: 'agree-only', numberPrimary: 'agree-only' });
  assert.ok(['agree', 'disagree', 'single'].includes(agreeOnly.name.engineAgreement));
});

test('live front: zones off keeps the legacy behaviour (no zone markers)', async () => {
  const res = await runDocumentOcr(FRONT_01, {
    templateId: 'EGY_ID_FRONT',
    side: 'front',
    mode: 'fast',
    dualEngineZones: false
  });
  assert.equal(res.fields.idNumber.value, EXPECTED_ID);
  assert.equal(res.fields.fullName.engineAgreement, undefined);
  assert.equal(res.fields.idNumber.engineAgreement, undefined);
  assert.ok(!res.preprocessingSteps.includes('dual-engine-zones(front)'));
});

test('live front dark: zone name is kept and the number reads (dictionary-corrected fixture)', async () => {
  // Fixture 24 (dark): the printed 4th token is the synthetic
  // placeholder "اختبار". The expanded dictionary (2026-12-05) corrects
  // it to the real name "اختيار" in BOTH zone readings, so the zone
  // engines agree with each other and the 2-vs-1 tie-break for the
  // whole-page name no longer triggers — the corrected zone name wins
  // and is auto-accepted (needsReview false, the pinned confident-
  // correction behaviour, cf. سازة→سارة in tests/name-dictionary).
  // The tie-break itself is unit-tested in tests/ocr-zones.test.ts
  // (resolveNameDispute) with synthetic strings that the dictionary
  // does not alter.
  const res = await runDocumentOcr(FRONT_24_DARK, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast' });
  assertFixture24Name(res.fields.fullName.value);
  assert.equal(res.fields.fullName.needsReview, false, 'a confident dictionary correction is auto-accepted');
  assert.equal(res.fields.idNumber.value, '28806300305113');
});

test('live back: zone pass runs, back-only fields present, no crash', async () => {
  const res = await runDocumentOcr(BACK_05, { templateId: 'EGY_ID_BACK', side: 'back', mode: 'fast' });
  assert.equal(res.template, 'EGY_ID_BACK');
  // Crop-first scope (2026-12-05): the back keeps the husband's name
  // only — marital status is no longer returned. Fixture 05 prints no
  // husband name: it stays empty (never invented), and the field
  // exists for the modal.
  assert.equal('maritalStatus' in res.fields, false, 'marital status is out of scope on backs');
  assert.ok('husbandName' in res.fields);
  assert.equal(res.fields.husbandName?.value, '');
  assert.equal(typeof res.fields.husbandName?.needsReview, 'boolean');
  assert.ok(res.preprocessingSteps.includes('dual-engine-zones(back)'));
});

test('live passport: zone pass does not run on non-ID templates', async () => {
  const res = await runDocumentOcr(PASSPORT_06, { documentType: 'PASSPORT', mode: 'fast' });
  assert.ok(res.template === 'PASSPORT_MRZ' || res.template === 'PASSPORT_VISUAL');
  assert.ok(!res.preprocessingSteps.includes('dual-engine-zones(front)'));
  assert.ok(!res.preprocessingSteps.includes('dual-engine-zones(back)'));
  assert.equal('maritalStatus' in res.fields, false, 'back-only fields must not leak onto passports');
});

test('Name track 2026-12-05: multi-card top band is preferred when it is the fuller reading', () => {
  // Real-20 WA0003 shape: the standard zone lands on the top card's
  // address, so its name is a disputed rest-only fragment; the top band
  // reads card 1's full name, which contains every standard token plus
  // the first name. The top-band name must win (still flagged). A merely
  // disputed standard name is NOT enough on its own — the top band must
  // be the fuller reading (WA0013 regression guard).
  const data = {
    namePaddle: { text: 'سعيد علي حسن', confidence: 95 },
    nameTesseract: { text: 'ققق ززز', confidence: 40 },
    topNamePaddle: { text: 'محمود سعيد علي حسن', confidence: 95 },
    topNameTesseract: { text: 'ققق ززز', confidence: 40 },
    stripPaddle: { text: '', confidence: 0 },
    stripTesseract: { text: '', confidence: 0 },
    digitRead: null,
    digitReadFlat: null,
    digitReadUnwarped: null,
    digitReadUnwarpedAttempted: false,
    digitStripSource: 'flattened',
    digitLadder: null,
    digitLadderAttempted: false,
    lazyNid: null,
    lazyNidAttempted: false,
    zoneMs: 1
  } as unknown as FrontZoneData;
  const { name } = mergeFrontZones(data, { dobPrefix: null });
  assert.equal(normalizeName(name.value), normalizeName('محمود سعيد علي حسن'));
  assert.equal(name.needsReview, true, 'a disputed top-band name stays flagged');
});

test('Name track 2026-12-05: top band never overrides an agreed standard name', () => {
  const data = {
    namePaddle: { text: 'أحمد محمد علي حسن', confidence: 95 },
    nameTesseract: { text: 'أحمد محمد علي حسن', confidence: 90 },
    topNamePaddle: { text: 'محمود سعيد علي حسن', confidence: 95 },
    topNameTesseract: { text: 'ققق ززز', confidence: 40 },
    stripPaddle: { text: '', confidence: 0 },
    stripTesseract: { text: '', confidence: 0 },
    digitRead: null,
    digitReadFlat: null,
    digitReadUnwarped: null,
    digitReadUnwarpedAttempted: false,
    digitStripSource: 'flattened',
    digitLadder: null,
    digitLadderAttempted: false,
    lazyNid: null,
    lazyNidAttempted: false,
    zoneMs: 1
  } as unknown as FrontZoneData;
  const { name } = mergeFrontZones(data, { dobPrefix: null });
  assert.equal(normalizeName(name.value), normalizeName('أحمد محمد علي حسن'));
  assert.equal(name.engineAgreement, 'agree');
});
