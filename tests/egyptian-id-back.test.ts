// Unit tests for the ID-back focus fields: marital status + husband
// name (focus track, 2026-12-04). Texts are hand-written realistic OCR
// output (glued RTL labels, bare-label-then-value, hamza-alef noise)
// modelled on the harness fixtures — never real personal documents.
// All person names below are invented TEST data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractEgyptianIdBackFields,
  extractIdBackMaritalFields,
  EGY_ID_BACK_ZONES,
  type MaritalStatusValue
} from '../server/services/egyptianIdBack.ts';

const BACK_HEAD = [
  'ARAB REPUBLIC OF EGYPT',
  'جمهورية مصر العربية',
  'بطاقة الرقم القومي — الخلف',
  'رقم المصنع',
  '7890123',
  'تاريخ الانتهاء',
  '2027-01-14',
  'PDF417'
];

const MARRIED_WIFE_SAME_LINE = [
  ...BACK_HEAD,
  'الحالة الاجتماعية: متزوجة',
  'اسم الزوج: احمد محمد علي اختبار'
].join('\n');

const MARRIED_WIFE_BARE_LABELS = [
  ...BACK_HEAD,
  'الحالةالاجتماعية',
  'متزوجة',
  'اسمالزوج',
  'احمد محمد علياختبار'
].join('\n');

test('back marital: متزوجة with husband name, same-line labels', () => {
  const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(MARRIED_WIFE_SAME_LINE);
  assert.equal(m.value, 'متزوجة');
  assert.equal(m.confidence, 0.95);
  assert.equal(m.needsReview, false);
  assert.ok(m.source.includes('الحالة الاجتماعية'));
  assert.equal(h.value, 'احمد محمد علي اختبار');
  assert.equal(h.confidence, 0.9);
  assert.equal(h.needsReview, false);
});

test('back marital: متزوجة with husband name, bare labels + glued words', () => {
  const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(MARRIED_WIFE_BARE_LABELS);
  assert.equal(m.value, 'متزوجة');
  assert.equal(m.confidence, 0.85);
  assert.equal(m.needsReview, false);
  // Glued "علياختبار" is repaired to two words.
  assert.equal(h.value, 'احمد محمد علي اختبار');
  assert.equal(h.confidence, 0.8);
  assert.equal(h.needsReview, false);
});

test('back marital: أعزب — no husband name, and that absence is OK', () => {
  const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: أعزب'].join('\n')
  );
  assert.equal(m.value, 'أعزب');
  assert.equal(m.needsReview, false);
  assert.equal(h.value, null);
  assert.equal(h.needsReview, false, 'a single man has no husband name to miss');
  assert.ok(h.confidence >= 0.9);
});

test('back marital: مطلق and أرمل — no husband name, no review', () => {
  for (const status of ['مطلق', 'أرمل', 'مطلقة', 'أرملة', 'متزوج'] as MaritalStatusValue[]) {
    const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(
      [...BACK_HEAD, `الحالة الاجتماعية: ${status}`].join('\n')
    );
    assert.equal(m.value, status);
    assert.equal(h.value, null);
    assert.equal(h.needsReview, false, `${status} must not demand a husband name`);
  }
});

test('back marital: متزوجة without a husband name forces review', () => {
  const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: متزوجة'].join('\n')
  );
  assert.equal(m.value, 'متزوجة');
  assert.equal(h.value, null);
  assert.equal(h.needsReview, true, 'a married woman must have a husband name on the back');
  assert.ok(h.confidence < 0.5);
});

test('back marital: unclear status -> null + needsReview, never a guess', () => {
  // Garbled value under a good label.
  const garbled = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: مـتـز?جـة'].join('\n')
  );
  assert.equal(garbled.maritalStatus.value, null);
  assert.equal(garbled.maritalStatus.needsReview, true);
  // No label and no status word at all.
  const absent = extractIdBackMaritalFields(BACK_HEAD.join('\n'));
  assert.equal(absent.maritalStatus.value, null);
  assert.equal(absent.maritalStatus.needsReview, true);
  assert.equal(absent.husbandName.value, null);
  assert.equal(absent.husbandName.needsReview, true, 'unknown status cannot confirm the absence');
  // Negation must not match: "غير متزوج" is NOT متزوج.
  const negated = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: غير متزوج'].join('\n')
  );
  assert.equal(negated.maritalStatus.value, null);
  assert.equal(negated.maritalStatus.needsReview, true);
});

test('back marital: husband name without a status infers متزوجة — flagged', () => {
  const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'اسم الزوج: احمد محمد علي اختبار'].join('\n')
  );
  assert.equal(h.value, 'احمد محمد علي اختبار');
  assert.equal(m.value, 'متزوجة');
  assert.equal(m.needsReview, true, 'an inferred status is never auto-accepted');
  assert.ok(m.confidence < 0.7);
});

test('back marital: husband name contradicting the status forces review of both', () => {
  const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: أعزب', 'اسم الزوج: احمد محمد علي اختبار'].join('\n')
  );
  assert.equal(h.value, 'احمد محمد علي اختبار');
  assert.equal(h.needsReview, true);
  assert.equal(m.needsReview, true);
});

test('back marital: single-word husband name is kept but flagged', () => {
  const { husbandName: h } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: متزوجة', 'اسم الزوج: احمد'].join('\n')
  );
  assert.equal(h.value, 'احمد');
  assert.equal(h.needsReview, true);
  assert.ok(h.confidence < 0.75);
});

test('back marital: ة/ه and alef variants normalise (متزوجه -> متزوجة)', () => {
  const { maritalStatus: m } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: متزوجه'].join('\n')
  );
  assert.equal(m.value, 'متزوجة');
  const widowed = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحاله الاجتماعيه: ارمله'].join('\n')
  );
  assert.equal(widowed.maritalStatus.value, 'أرملة');
});

test('back marital: dual engine — agreement boosts, disagreement keeps Paddle + review', () => {
  const paddle = MARRIED_WIFE_SAME_LINE;
  const tesseractSame = [
    ...BACK_HEAD,
    'الحالة الاجتماعية',
    'متزوجة',
    'اسم الزوج',
    'احمد محمد علي اختبار'
  ].join('\n');
  const agree = extractIdBackMaritalFields(paddle, tesseractSame);
  assert.equal(agree.maritalStatus.value, 'متزوجة');
  assert.ok(agree.maritalStatus.confidence >= 0.98, 'agreement caps at 0.98');
  assert.equal(agree.maritalStatus.needsReview, false);
  assert.equal(agree.husbandName.value, 'احمد محمد علي اختبار');
  assert.equal(agree.husbandName.needsReview, false);

  // Tesseract disagrees on the status: Paddle wins, review forced.
  const disagree = extractIdBackMaritalFields(
    paddle,
    [...BACK_HEAD, 'الحالة الاجتماعية: مطلقة', 'اسم الزوج: احمد محمد علي اختبار'].join('\n')
  );
  assert.equal(disagree.maritalStatus.value, 'متزوجة', 'primary (Paddle) wins a disagreement');
  assert.equal(disagree.maritalStatus.needsReview, true);
  assert.ok(disagree.maritalStatus.confidence < 0.6);

  // Only Tesseract saw the status: taken at a penalty, flagged.
  const secondaryOnly = extractIdBackMaritalFields(
    BACK_HEAD.join('\n'),
    [...BACK_HEAD, 'الحالة الاجتماعية: أعزب'].join('\n')
  );
  assert.equal(secondaryOnly.maritalStatus.value, 'أعزب');
  assert.equal(secondaryOnly.maritalStatus.needsReview, true);
  assert.ok(secondaryOnly.maritalStatus.confidence < 0.85);
});

test('back marital: full extractor wires the scored fields (raw string kept)', () => {
  const b = extractEgyptianIdBackFields(MARRIED_WIFE_SAME_LINE);
  assert.equal(b.maritalStatus, 'متزوجة', 'raw string stays for compatibility');
  assert.equal(b.maritalStatusDetail.value, 'متزوجة');
  assert.equal(b.maritalStatusDetail.needsReview, false);
  assert.equal(b.husbandName.value, 'احمد محمد علي اختبار');
  assert.equal(b.expiryDate, '2027-01-14');
  assert.equal(b.factoryNumber, '7890123');
  assert.equal(b.pdf417, 'OUT_OF_SCOPE');
});

test('back marital: fixture-05-style back (no marital fields) — no false accept', () => {
  const b = extractEgyptianIdBackFields(
    [
      'ARAB REPUBLIC OF EGYPT',
      'جمهورية مصر العربية',
      'بطاقة الرقم القومي — الخلف',
      'العنوان',
      'vy شارع الاختبار, حي التجربة,القاهرة',
      'رقمالمصنع',
      '3017',
      'تاريخالانتهاء',
      '2027-01-14',
      'PDF417 PLACEHOLDER — decorative bars only, not a real barcode'
    ].join('\n')
  );
  assert.equal(b.maritalStatusDetail.value, null);
  assert.equal(b.husbandName.value, null);
  assert.equal(b.address, 'vy شارع الاختبار, حي التجربة,القاهرة');
});

test('back marital: 3-column row — labels run, one value dropped by OCR', () => {
  // Live Tesseract shape (back-single): the row-3 labels arrive as a
  // run of three bare labels, the religion value is missing, so only
  // two values follow. Positional pairing must still give the marital
  // status its own value, not the gender value or a label word.
  const { maritalStatus: m, husbandName: h } = extractIdBackMaritalFields(
    [
      ...BACK_HEAD,
      'الحالةالاجتماعية',
      'الذيانة',
      'النوع',
      'اعزب',
      'ذكر',
      'تاريخالانتهاء',
      '2027-01-14'
    ].join('\n')
  );
  assert.equal(m.value, 'أعزب');
  assert.equal(m.needsReview, false);
  assert.equal(h.value, null);
  assert.equal(h.needsReview, false);
});

test('back marital: watermark fragment between labels and values — window fallback', () => {
  // Live Paddle shape: a fragment ("TEST" from the watermark) sits
  // between the label run and the values. The window fallback must
  // still find the status word a few lines below its label.
  const { maritalStatus: m } = extractIdBackMaritalFields(
    [
      ...BACK_HEAD,
      'الحالة الاجتماعية',
      'الديانة',
      'TEST',
      'النوع',
      'أعزب',
      'مسلم',
      'ذكر'
    ].join('\n')
  );
  assert.equal(m.value, 'أعزب');
  assert.equal(m.needsReview, true, 'a fallback-scan value is always reviewed');
  assert.ok(m.confidence >= 0.7 && m.confidence < 0.85);
});

test('back marital: ز read as ر (متروجه) maps weakly, always reviewed', () => {
  const { maritalStatus: m } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: متروجه'].join('\n')
  );
  assert.equal(m.value, 'متزوجة');
  assert.equal(m.needsReview, true);
  assert.ok(m.confidence < 0.85);
});

test('back marital: still-glued husband name is kept but flagged', () => {
  // Live Tesseract read: "احمد محمد علىاختبا" — على glued to a
  // truncated اختبار. The name is kept (reviewer corrects it) but
  // must never pass as clean.
  const { husbandName: h } = extractIdBackMaritalFields(
    [...BACK_HEAD, 'الحالة الاجتماعية: متزوجة', 'اسمالزوج', 'احمد محمد علىاختبا'].join('\n')
  );
  assert.equal(h.value, 'احمد محمد علىاختبا');
  assert.equal(h.needsReview, true);
  assert.ok(h.confidence <= 0.6);
});

test('back marital: agreement of two WEAK readings keeps the review flag', () => {
  const weak = [...BACK_HEAD, 'الحالة الاجتماعية: متروجه'].join('\n');
  const { maritalStatus: m } = extractIdBackMaritalFields(weak, weak);
  assert.equal(m.value, 'متزوجة');
  assert.equal(m.needsReview, true, 'two weak readings agreeing is still weak');
  assert.ok(m.confidence > 0.75 && m.confidence <= 0.98);
});

test('back marital: full extractor raw status on 3-column text is not a label word', () => {
  const b = extractEgyptianIdBackFields(
    [
      ...BACK_HEAD,
      'الحالةالاجتماعية',
      'الذيانة',
      'النوع',
      'اعزب',
      'ذكر'
    ].join('\n')
  );
  assert.equal(b.maritalStatus, 'اعزب');
  assert.notEqual(b.maritalStatus, 'النوع');
  assert.equal(b.maritalStatusDetail.value, 'أعزب');
});

test('back zones: inside the card, marital above the barcode, husband below the marital row', () => {
  const { maritalStatus: mz, husbandName: hz } = EGY_ID_BACK_ZONES;
  for (const z of [mz, hz]) {
    assert.ok(z.x >= 0 && z.y >= 0 && z.x + z.width <= 1 && z.y + z.height <= 1, 'zone must fit inside the card');
    assert.ok(z.width > 0 && z.height > 0);
    assert.ok(z.notes.length > 10, 'zone must document its basis');
  }
  // Barcode band is y .64-.96 (measured from the blank template).
  assert.ok(mz.y + mz.height <= 0.64, 'marital zone must end above the barcode');
  assert.ok(hz.y + hz.height <= 0.64, 'husband zone must end above the barcode');
  assert.ok(hz.y >= mz.y, 'husband zone starts at/below the marital label row');
  assert.ok(hz.y + hz.height > mz.y + mz.height, 'husband zone reaches further down than the marital zone');
  // The two zones may share the value band but must not be identical.
  assert.notDeepEqual(mz, hz);
});
