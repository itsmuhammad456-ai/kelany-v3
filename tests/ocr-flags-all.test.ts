// Flag coverage for every ID field (flags-all track 2026-12-04).
// One test per flag rule, all at parse level (no image, no server):
// the real-20 baseline reproduced the run-2 leak — a wrong
// nationality ("Nationoltite", a misread of the label
// "Nationalité") came back at conf 80 with NO flag, and MRZ
// nationalities showed the modal's green "verified" badge while
// the MRZ checks had failed. Every text below is hand-written
// synthetic OCR output — never a real personal document.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseArabicOrEnglishIdText,
  mrzNationalityAgreesWithVisual,
  isKnownNationalityName,
} from '../server/services/ocrService.ts';
import { nationalityName } from '../server/services/countryCodes.ts';

// ICAO Doc 9303 worked example (TD3), UTO replaced with DEU so the
// code is a real dictionary code — no check digit covers the
// nationality code (or the issuing state), so all checks still pass.
const TD3_L1 = 'P<DEUERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
const TD3_L2 = 'L898902C36DEU7408122F1204159ZE184226B<<<<<10';
const TD3_L1_UTO = 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
const TD3_L2_UTO = 'L898902C36UTO7408122F1204159ZE184226B<<<<<10';
const VISUAL_AGREEING = ['Surname', 'ERIKSSON', 'Given names', 'ANNA MARIA', 'Nationality', 'German'].join('\n');
const VISUAL_FRENCH = ['Surname', 'ERIKSSON', 'Given names', 'ANNA MARIA', 'Nationality', 'French'].join('\n');
const VISUAL_CODE_ONLY = ['Surname', 'ERIKSSON', 'Given names', 'ANNA MARIA', 'Country code', 'DEU'].join('\n');

// Clean Egyptian front (same text as the e2e clean-parse pin).
const CLEAN_EGY = 'بطاقة تحقيق شخصية\nالاسم: محمود سعيد علي\n29208150103321\nتاريخ الانتهاء: 2030-05-01';

const CERT_TEXT = [
  'جمهورية مصر العربية',
  'قسيمةزواج',
  'رقم القسيمة: 2023 /12345',
  'تاريخ الزواج::2023-06-15',
  'مكان الزواج:القاهرة',
  'الزوج',
  'الاسم: احمد محمد علىاختبار',
  'الرقم القومي:29205150102316',
  'تاريخ الميلاد:1992-05-15',
  'الجنسية:مصري',
  'الزوجة',
  'الاسم: سارة أحمد حسناختبار',
  'الرقم القومي:28811302901124',
  'تاريخ الميلاد.1988-11-30',
  'الشاهد الأول: محمد علي اختبار [] الرقم القومي:28501150101123',
].join('\n');

const BACK_GOOD_FACTORY = [
  'بطاقة الرقم القومي — الخلف',
  'رقم المصنع: 7890123',
  'تاريخ الإصدار: 2023-01-14',
  'تاريخ الانتهاء: 2027-01-14',
  'PDF417',
].join('\n');

const BACK_SHORT_FACTORY = [
  'بطاقة الرقم القومي — الخلف',
  'رقم المصنع: 3017',
  'تاريخ الانتهاء: 2027-01-14',
  'PDF417',
].join('\n');

test('MRZ nationality: known code + visual agreement is NOT flagged (and never verified)', () => {
  const r = parseArabicOrEnglishIdText(`${VISUAL_AGREEING}\n${TD3_L1}\n${TD3_L2}`, [95, 95, 95], 95);
  assert.equal(r.fields.nationality.value, 'German');
  // No check digit covers the code, so it is never "verified" —
  // corroborated means "not flagged", not "proven".
  assert.equal(r.fields.nationality.verified, false);
  assert.equal(r.fields.nationality.needsReview, undefined);
  assert.equal(r.fields.nationality.lowConfidence, false);
  assert.equal(r.requiresHumanReview, false);
});

test('MRZ nationality: known code WITHOUT visual agreement IS flagged, and flips requiresHumanReview alone', () => {
  const r = parseArabicOrEnglishIdText(`${VISUAL_FRENCH}\n${TD3_L1}\n${TD3_L2}`, [95, 95, 95], 95);
  assert.equal(r.fields.nationality.value, 'German');
  assert.equal(r.fields.nationality.verified, false);
  assert.equal(r.fields.nationality.needsReview, true);
  assert.equal(r.fields.nationality.lowConfidence, true);
  // The name and the number are fully trusted here — the nationality
  // flag is the ONLY reason review is required (this is the hole
  // the old rule left: requiresHumanReview ignored every field
  // except name/number).
  assert.equal(r.fields.fullName.lowConfidence, false);
  assert.equal(r.fields.idNumber.lowConfidence, false);
  assert.equal(r.requiresHumanReview, true);
});

test('MRZ nationality: unknown code is flagged and kept as the raw code', () => {
  const r = parseArabicOrEnglishIdText(`${VISUAL_AGREEING}\n${TD3_L1_UTO}\n${TD3_L2_UTO}`, [95, 95, 95], 95);
  assert.equal(r.fields.nationality.value, 'UTO');
  assert.equal(r.fields.nationality.verified, false);
  assert.equal(r.fields.nationality.needsReview, true);
  assert.equal(r.fields.nationality.lowConfidence, true);
  assert.equal(r.requiresHumanReview, true);
});

test('mrzNationalityAgreesWithVisual: code word, English name, Arabic name — and the MRZ line itself does not count', () => {
  const mrz = { nationality: 'DEU', nationalityName: 'German' } as Parameters<typeof mrzNationalityAgreesWithVisual>[0];
  assert.equal(mrzNationalityAgreesWithVisual(mrz, VISUAL_CODE_ONLY), true, 'bare code word corroborates');
  assert.equal(mrzNationalityAgreesWithVisual(mrz, VISUAL_AGREEING), true, 'English name corroborates');
  assert.equal(mrzNationalityAgreesWithVisual(mrz, 'الجنسية: ألماني'), true, 'Arabic name corroborates');
  assert.equal(mrzNationalityAgreesWithVisual(mrz, 'Nationality: French'), false, 'a different nationality does not');
  assert.equal(mrzNationalityAgreesWithVisual(mrz, `${TD3_L1}\n${TD3_L2}`), false, 'MRZ lines alone must not self-corroborate');
});

test('label nationality: a garbage word is flagged (the run-2 / real-20 leak, conf 80)', () => {
  const r = parseArabicOrEnglishIdText('PASSPORT\nNationality: Nationoltite\nName: JOHN SMITH', [80, 80, 80], 80);
  assert.equal(r.fields.nationality.value, 'Nationoltite');
  assert.equal(r.fields.nationality.verified, false);
  assert.equal(r.fields.nationality.needsReview, true);
  assert.equal(r.fields.nationality.lowConfidence, true);
});

test('label nationality: a known English name is not flagged', () => {
  const r = parseArabicOrEnglishIdText('PASSPORT\nNationality: Egyptian\nName: JOHN SMITH', [80, 80, 80], 80);
  assert.equal(r.fields.nationality.value, 'Egyptian');
  assert.equal(r.fields.nationality.needsReview, undefined);
  assert.equal(r.fields.nationality.lowConfidence, false);
  assert.equal(r.fields.nationality.verified, false, 'a label read is never verified');
});

test('label nationality: a known code maps to its name and is not flagged', () => {
  const r = parseArabicOrEnglishIdText('PASSPORT\nNationality: FRA\nName: JOHN SMITH', [80, 80, 80], 80);
  assert.equal(r.fields.nationality.value, 'French');
  assert.equal(r.fields.nationality.needsReview, undefined);
  assert.equal(r.fields.nationality.lowConfidence, false);
});

test('label nationality: a known Arabic name is not flagged', () => {
  const r = parseArabicOrEnglishIdText('بطاقة تحقيق شخصية\nالجنسية: مصري\nالاسم: محمود سعيد علي', [80, 80, 80], 80);
  assert.equal(r.fields.nationality.value, 'مصري');
  assert.equal(r.fields.nationality.needsReview, undefined);
  assert.equal(r.fields.nationality.lowConfidence, false);
});

test('dictionary: SVK and the other missing European codes now map (the real-20 set has a Slovak passport)', () => {
  assert.equal(nationalityName('SVK'), 'Slovak');
  assert.equal(nationalityName('CZE'), 'Czech');
  assert.equal(nationalityName('HRV'), 'Croatian');
  assert.equal(nationalityName('UTO'), null, 'a fictional code stays unknown');
  assert.equal(isKnownNationalityName('Slovak'), true);
  assert.equal(isKnownNationalityName('سلوفاكي'), true);
  assert.equal(isKnownNationalityName('Nationoltite'), false);
});

test('Egyptian default nationality: verified from a structurally valid ID, not flagged, clean parse needs no review', () => {
  const r = parseArabicOrEnglishIdText(CLEAN_EGY, [88, 90], 89);
  assert.equal(r.fields.nationality.value, 'Egyptian');
  assert.equal(r.fields.nationality.verified, true, 'definitional: a valid Egyptian ID is Egyptian');
  assert.equal(r.fields.nationality.needsReview, undefined);
  assert.equal(r.fields.nationality.lowConfidence, false);
  assert.equal(r.requiresHumanReview, false);
});

test('gender: MRZ sex is never verified; EGY gender is verified only on a valid ID structure', () => {
  const mrz = parseArabicOrEnglishIdText(`${VISUAL_AGREEING}\n${TD3_L1}\n${TD3_L2}`, [95, 95, 95], 95);
  assert.equal(mrz.fields.gender.value, 'female');
  assert.equal(mrz.fields.gender.verified, false, 'no check digit covers the MRZ sex character');

  const egy = parseArabicOrEnglishIdText(CLEAN_EGY, [88, 90], 89);
  assert.equal(egy.fields.gender.value, 'female');
  assert.equal(egy.fields.gender.verified, true);
  assert.equal(egy.fields.gender.lowConfidence, false);

  // Same ID with an unassigned governorate (99): structure fails,
  // so the derived gender is impeached too.
  const bad = parseArabicOrEnglishIdText('بطاقة تحقيق شخصية\nالاسم: محمود سعيد علي\n29208159903321', [88, 90], 89);
  assert.equal(bad.egyptianId?.structureOk, false);
  assert.equal(bad.fields.gender.verified, false);
  assert.equal(bad.fields.gender.lowConfidence, true);
});

test('governorate: a failed ID structure impeaches the derived governorate', () => {
  const good = parseArabicOrEnglishIdText(CLEAN_EGY, [88, 90], 89);
  assert.equal(good.fields.governorate.value, 'Cairo');
  assert.equal(good.fields.governorate.verified, true);
  assert.equal(good.fields.governorate.lowConfidence, false);

  const bad = parseArabicOrEnglishIdText('بطاقة تحقيق شخصية\nالاسم: محمود سعيد علي\n29208159903321', [88, 90], 89);
  assert.equal(bad.fields.governorate.value, '');
  assert.equal(bad.fields.governorate.lowConfidence, true, 'empty value is low-confidence; a suspect value would be flagged too');
  assert.equal(bad.fields.dateOfBirth.lowConfidence, true, 'DOB already propagated the structure failure');
});

test('impossible dates: future DOB and age > 120 are flagged; a normal DOB is not', () => {
  const now = new Date('2026-12-04T00:00:00Z');
  const future = parseArabicOrEnglishIdText('PASSPORT\nDate of birth: 2035-01-01\nName: JOHN SMITH', [90, 90, 90], 90, { now });
  assert.equal(future.fields.dateOfBirth.value, '2035-01-01');
  assert.equal(future.fields.dateOfBirth.needsReview, true);
  assert.equal(future.fields.dateOfBirth.lowConfidence, true);

  const ancient = parseArabicOrEnglishIdText('PASSPORT\nDate of birth: 1900-01-01\nName: JOHN SMITH', [90, 90, 90], 90, { now });
  assert.equal(ancient.fields.dateOfBirth.value, '1900-01-01');
  assert.equal(ancient.fields.dateOfBirth.needsReview, true);

  const normal = parseArabicOrEnglishIdText('PASSPORT\nDate of birth: 1992-08-15\nName: JOHN SMITH', [90, 90, 90], 90, { now });
  assert.equal(normal.fields.dateOfBirth.value, '1992-08-15');
  assert.equal(normal.fields.dateOfBirth.needsReview, undefined);
  assert.equal(normal.fields.dateOfBirth.lowConfidence, false);
});

test('impossible dates: expiry before issue flags both; future issue flags; past expiry alone does not', () => {
  const now = new Date('2026-12-04T00:00:00Z');
  const swapped = parseArabicOrEnglishIdText(
    'PASSPORT\nDate of issue: 2020-01-15\nDate of expiry: 2019-01-14\nName: JOHN SMITH',
    [90, 90, 90], 90, { now },
  );
  assert.equal(swapped.fields.issueDate.value, '2020-01-15');
  assert.equal(swapped.fields.expiryDate.value, '2019-01-14');
  assert.equal(swapped.fields.issueDate.needsReview, true);
  assert.equal(swapped.fields.expiryDate.needsReview, true);

  const futureIssue = parseArabicOrEnglishIdText(
    'PASSPORT\nDate of issue: 2027-06-01\nDate of expiry: 2037-06-01\nName: JOHN SMITH',
    [90, 90, 90], 90, { now },
  );
  assert.equal(futureIssue.fields.issueDate.needsReview, true);
  assert.equal(futureIssue.fields.expiryDate.needsReview, undefined, 'a consistent expiry is not flagged');

  const expired = parseArabicOrEnglishIdText(
    'PASSPORT\nDate of issue: 2018-01-15\nDate of expiry: 2025-01-14\nName: JOHN SMITH',
    [90, 90, 90], 90, { now },
  );
  assert.equal(expired.fields.expiryDate.needsReview, undefined, 'an expired document is valid data, not a misread');
});

test('factory number: exactly 7 digits is not flagged; a shorter reading is', () => {
  const good = parseArabicOrEnglishIdText(BACK_GOOD_FACTORY, [], 90, { templateId: 'EGY_ID_BACK' });
  assert.equal(good.fields.factoryNumber.value, '7890123');
  assert.equal(good.fields.factoryNumber.needsReview, undefined);
  assert.equal(good.fields.factoryNumber.lowConfidence, false);

  const short = parseArabicOrEnglishIdText(BACK_SHORT_FACTORY, [], 90, { templateId: 'EGY_ID_BACK' });
  assert.equal(short.fields.factoryNumber.value, '3017');
  assert.equal(short.fields.factoryNumber.needsReview, true);
  assert.equal(short.fields.factoryNumber.lowConfidence, true);
});

test('spouse fields: a structurally valid wife ID leaves spouse fields unflagged (clean cert needs no review)', () => {
  const r = parseArabicOrEnglishIdText(CERT_TEXT, [], 90, { templateId: 'MARRIAGE_CERT' });
  assert.equal(r.fields.spouseIdNumber.value, '28811302901124');
  assert.equal(r.fields.spouseIdNumber.lowConfidence, false);
  assert.equal(r.fields.spouseDateOfBirth.lowConfidence, false);
  assert.equal(r.fields.spouseIdNumber.needsReview, undefined);
  assert.equal(r.requiresHumanReview, false, 'a clean cert is not flagged by the any-field extension');
});

test('spouse fields: a structurally invalid wife ID impeaches spouse ID and DOB', () => {
  const badCert = CERT_TEXT.replace('28811302901124', '28811309901124'); // governorate 99: not assigned
  const r = parseArabicOrEnglishIdText(badCert, [], 90, { templateId: 'MARRIAGE_CERT' });
  assert.equal(r.fields.spouseIdNumber.value, '28811309901124');
  assert.equal(r.fields.spouseIdNumber.verified, false);
  assert.equal(r.fields.spouseIdNumber.lowConfidence, true);
  assert.equal(r.fields.spouseDateOfBirth.lowConfidence, true);
  assert.equal(r.requiresHumanReview, true);
});

test('isKnownNationalityName: rejects bare codes and nonsense, accepts multi-word names', () => {
  assert.equal(isKnownNationalityName('FRA'), false, 'a bare code is not a name');
  assert.equal(isKnownNationalityName('South Korean'), true);
  assert.equal(isKnownNationalityName('مصري'), true);
  assert.equal(isKnownNationalityName(''), false);
  assert.equal(isKnownNationalityName('Nationoltite'), false);
});

test('address (depth-2 merge): any non-empty machine-read address is flagged — no deterministic validation exists', () => {
  // The flags-all track reproduced two wrong addresses at page-average
  // confidence 86/89 passing UNFLAGGED; a free-text Arabic address has
  // no lexicon, no check digit and no per-word confidence, so no rule
  // can tell a wrong address from a correct one. The merge therefore
  // flags every non-empty address for the reviewer to confirm. Address
  // is not a priority field, so the flag shows the "check" badge and
  // flips requiresHumanReview without blocking approval by itself.
  // Synthetic back text (same shape as the ocr-parse back fixture).
  const r = parseArabicOrEnglishIdText(
    'بطاقة الرقم القومي — الخلف\nالعنوان\n12 شارع الاختبار, القاهرة\nرقم المصنع\n7890123\nتاريخ الانتهاء\n2027-01-14\nPDF417',
    [],
    89,
    {}
  );
  assert.ok(r.fields.address.value.includes('شارع الاختبار'), 'address is read');
  assert.equal(r.fields.address.needsReview, true);
  assert.equal(r.fields.address.lowConfidence, true);
  assert.equal(r.requiresHumanReview, true);
});

test('address (depth-2 merge): an empty address is not flagged (absent is missing, not suspect)', () => {
  const r = parseArabicOrEnglishIdText('بطاقة تحقيق شخصية\nالاسم: محمود سعيد علي\n29208150103321\nتاريخ الانتهاء: 2030-05-01', [88, 90], 89);
  assert.equal(r.fields.address.value, '');
  assert.equal(r.fields.address.needsReview, undefined);
  assert.equal(r.requiresHumanReview, false);
});
