// Unit tests for the Egyptian national ID template (WP-3).
// IDs are invented test data, never a real person's number.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEgyptianNationalId,
  extractEgyptianIdFields,
  findEgyptianIds,
  normalizeArabicDigits,
  stripNameLabel,
  isAddressLine,
  EGYPT_GOVERNORATES
} from '../server/services/egyptianId.ts';

test('Valid ID: Cairo male, century 2 (1992-08-15)', () => {
  const r = parseEgyptianNationalId('29208150103311');
  assert.ok(r);
  assert.equal(r.structureOk, true);
  assert.deepEqual(r.structureErrors, []);
  assert.equal(r.dateOfBirth, '1992-08-15');
  assert.equal(r.governorateCode, '01');
  assert.equal(r.governorateNameEn, 'Cairo');
  assert.equal(r.gender, 'male');
  assert.equal(r.serial, '0331');
});

test('Valid ID: Luxor female, century 3 (2001-03-12)', () => {
  const r = parseEgyptianNationalId('30103122904426');
  assert.ok(r);
  assert.equal(r.structureOk, true);
  assert.equal(r.dateOfBirth, '2001-03-12');
  assert.equal(r.governorateCode, '29');
  assert.equal(r.governorateNameEn, 'Luxor');
  assert.equal(r.gender, 'female');
});

test('Valid ID: born abroad (88)', () => {
  const r = parseEgyptianNationalId('30507078801239');
  assert.ok(r);
  assert.equal(r.structureOk, true);
  assert.equal(r.governorateCode, '88');
  assert.equal(r.governorateNameEn, 'Born abroad');
  assert.equal(r.dateOfBirth, '2005-07-07');
});

test('Invalid governorate codes (05, 20, 30) are rejected', () => {
  for (const gov of ['05', '20', '30']) {
    const id = `2920815${gov}03311`;
    const r = parseEgyptianNationalId(id);
    assert.ok(r);
    assert.equal(r.structureOk, false, `${id} should fail structure`);
    assert.ok(r.structureErrors.some((e) => e.includes('governorate')));
  }
});

test('Invalid calendar date (30 Feb) is rejected', () => {
  const r = parseEgyptianNationalId('29202300103311');
  assert.ok(r);
  assert.equal(r.structureOk, false);
  assert.equal(r.dateOfBirth, '');
});

test('Invalid century digit is rejected', () => {
  const r = parseEgyptianNationalId('19208150103311');
  assert.ok(r);
  assert.equal(r.structureOk, false);
});

test('Non-14-digit input returns null', () => {
  assert.equal(parseEgyptianNationalId('2920815010331'), null);
  assert.equal(parseEgyptianNationalId('not-an-id'), null);
});

test('Eastern Arabic digits are normalised', () => {
  assert.equal(normalizeArabicDigits('٢٩٢٠٨١٥٠١٠٣٣١١'), '29208150103311');
  const r = parseEgyptianNationalId('٢٩٢٠٨١٥٠١٠٣٣١١');
  assert.ok(r);
  assert.equal(r.dateOfBirth, '1992-08-15');
  assert.equal(r.governorateCode, '01');
});

test('Checksum is a warning only: structure stays valid either way', () => {
  const r = parseEgyptianNationalId('29208150103311');
  assert.ok(r);
  assert.equal(typeof r.checksumWarning, 'boolean');
  assert.equal(r.structureOk, true, 'unofficial checksum must never flip structureOk');
});

test('Governorate allow-list matches the audit (01-04, 11-19, 21-29, 31-35, 88)', () => {
  const codes = Object.keys(EGYPT_GOVERNORATES).sort();
  assert.deepEqual(codes, [
    '01', '02', '03', '04', '11', '12', '13', '14', '15', '16', '17', '18', '19',
    '21', '22', '23', '24', '25', '26', '27', '28', '29', '31', '32', '33', '34', '35', '88'
  ]);
});

test('findEgyptianIds finds candidates in mixed text', () => {
  const found = findEgyptianIds('الرقم القومي 29208150103311 وبطاقة أخرى 30103122904426');
  assert.deepEqual(found, ['29208150103311', '30103122904426']);
});

test('Front extraction: name is the Arabic block above the number, dates only from labels', () => {
  const text = [
    'جمهورية مصر العربية',
    'بطاقة تحقيق شخصية',
    'محمود سعيد علي حسن',
    'شارع التحرير الدقي الجيزة',
    'محافظة الجيزة',
    '29208150103311',
    'تاريخ الإصدار: 2020-01-15',
    'تاريخ الانتهاء: 2030-01-15',
    '2025-06-01'
  ].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.ok(f.id);
  assert.equal(f.id.nationalId, '29208150103311');
  assert.equal(f.fullNameAr, 'محمود سعيد علي حسن');
  assert.equal(f.dateOfBirth, '1992-08-15');
  assert.equal(f.gender, 'male');
  assert.equal(f.issueDate, '2020-01-15');
  assert.equal(f.expiryDate, '2030-01-15', 'unlabelled trailing date must NOT become the expiry');
  assert.ok(f.address.includes('شارع التحرير'), 'address block should be extracted');
});

test('Front extraction: no first/last-date fallback when labels are absent', () => {
  const text = ['محمود سعيد علي حسن', '29208150103311', '2020-01-15', '2030-01-15'].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.ok(f.id);
  assert.equal(f.issueDate, '', 'unlabelled dates must stay blank, not guessed');
  assert.equal(f.expiryDate, '');
  assert.equal(f.dateOfBirth, '1992-08-15', 'DOB still comes from the ID number');
});

test('Front extraction: structurally invalid ID is flagged, not dropped', () => {
  const text = ['محمود سعيد علي حسن', '29208152003311'].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.ok(f.id);
  assert.equal(f.id.structureOk, false);
  assert.ok(f.warnings.some((w) => w.includes('governorate')));
});

test('G4: label with a leading RTL mark (U+200F) is stripped from the name', () => {
  const text = [
    'جمهورية مصر العربية',
    'بطاقة تحقيق شخصية',
    '\u200Fالاسم: أحمد محمد علي اختبار',
    'العنوان: 12 شارع التحرير القاهرة',
    '29205150102316'
  ].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.ok(f.id);
  assert.equal(f.id.nationalId, '29205150102316');
  assert.equal(f.fullNameAr, 'أحمد محمد علي اختبار', 'the الاسم: label (after an invisible RTL mark) must not be stored');
  assert.ok(!f.fullNameAr.includes('الاسم'), 'label must be gone');
  assert.equal(f.address, '12 شارع التحرير القاهرة', 'the العنوان: label must not be stored in the address');
  assert.ok(!f.address.includes('العنوان'), 'address label must be gone');
  assert.ok(!f.address.includes('أحمد محمد علي'), 'the name line must not leak into the address');
});

test('G4: glued name words from Tesseract segmentation are split best-effort', () => {
  const text = ['جمهورية مصر العربية', 'أحمد محمدعلي اختبار', '29205150102316'].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.equal(f.fullNameAr, 'أحمد محمد علي اختبار', '"محمدعلي" should split into "محمد علي"');
});

test('G4: conventionally-joined names are never split', () => {
  const text = ['جمهورية مصر العربية', 'عبدالله أحمد حسن', '29205150102316'].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.equal(f.fullNameAr, 'عبدالله أحمد حسن', '"عبدالله" is a legitimate single spelling');
});

test('Name track 2026-12-05: whole-page two-line join (first name above rest)', () => {
  // Real-card layout: the first name is its own one-word line above the
  // rest-of-name line. The old single-line picker returned the rest only.
  const text = [
    'جمهورية مصر العربية',
    'بطاقة تحقيق شخصية',
    'أحمد',
    'محمد علي حسن',
    '29205150102316'
  ].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.equal(f.fullNameAr, 'أحمد محمد علي حسن');
});

test('Name track 2026-12-05: bare governorate address never becomes the name', () => {
  // Real-card shape: the whole-page name was the address fragment
  // "أول قنا -قنا" because no street keyword was present. The address
  // line must be filtered and the correct zone-readable name kept.
  const text = [
    'جمهورية مصر العربية',
    'بطاقة تحقيق الشخصية',
    'محمود',
    'سعيد علي حسن',
    'شارع التحرير',
    'أول قنا -قنا',
    '29205150102316'
  ].join('\n');
  const f = extractEgyptianIdFields(text);
  assert.equal(f.fullNameAr, 'محمود سعيد علي حسن');
  assert.ok(!f.fullNameAr.includes('قنا'), 'governorate must not be in the name');
  assert.ok(!f.address.includes('محمود سعيد علي'), 'the joined name must not leak into the address');
});

test('Name track 2026-12-05: isAddressLine on bare governorate / marker lines', () => {
  assert.equal(isAddressLine('أول قنا -قنا'), true);
  assert.equal(isAddressLine('مركز نجع حمادي -قنا'), true);
  assert.equal(isAddressLine('قرية النخيل شرق'), true);
  assert.equal(isAddressLine('شارع التحرير'), true);
  assert.equal(isAddressLine('محمد سعيد علي'), false);
  assert.equal(isAddressLine('أحمد محمد علي حسن'), false);
});

test('Name track 2026-12-05: stripNameLabel', () => {
  assert.equal(stripNameLabel('الاسم: أحمد محمد'), 'أحمد محمد');
  assert.equal(stripNameLabel('الاسم الاول'), null, 'bare label has no value');
  assert.equal(stripNameLabel('الاسم الاول: محمود'), 'محمود');
  assert.equal(stripNameLabel('باقي الاسم: محمد سعيد علي'), 'محمد سعيد علي');
  assert.equal(stripNameLabel('محمود سعيد علي حسن'), 'محمود سعيد علي حسن', 'no label prefix — unchanged');
});
