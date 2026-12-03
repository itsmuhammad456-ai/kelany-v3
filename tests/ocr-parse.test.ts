// Unit tests for the generic key-value extraction in ocrService
// (parseArabicOrEnglishIdText is pure — no OCR engine needed).
// Covers the after-run regressions: PSM 11 puts a label and its value on
// SEPARATE lines, and the old code accepted ":" as a nationality.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArabicOrEnglishIdText } from '../server/services/ocrService.ts';

const parse = (text: string) => parseArabicOrEnglishIdText(text, [], 85, {});

test('Split-line labels: value on the line after a bare label is read', () => {
  const text = [
    'TEST REPUBLIC',
    'IDENTITY CARD',
    'Name:',
    'JOHN MICHAEL TEST',
    'ID No:',
    'TST987654',
    'Date of birth:',
    '1980-02-14',
    'Nationality:',
    'Testlandian',
    'Date of issue:',
    '2021-03-01',
    'Date of expiry:',
    '2031-02-28'
  ].join('\n');
  const r = parse(text);
  assert.equal(r.fields.fullName.value, 'JOHN MICHAEL TEST');
  assert.equal(r.fields.idNumber.value, 'TST987654');
  assert.equal(r.fields.nationality.value, 'Testlandian');
  assert.equal(r.fields.dateOfBirth.value, '1980-02-14');
  assert.equal(r.fields.issueDate.value, '2021-03-01');
  assert.equal(r.fields.expiryDate.value, '2031-02-28');
});

test('Bare ":" after a label is never a value', () => {
  const r = parse(['Name:', 'JOHN MICHAEL TEST', 'Nationality:', 'Testlandian'].join('\n'));
  assert.equal(r.fields.nationality.value, 'Testlandian', '":" must not be stored as the nationality');
});

test('"Surname / Given names" must not become the name', () => {
  const r = parse(['Surname / Given names', 'TEST, AHMED MOHAMED', 'Passport No.', 'A12345678'].join('\n'));
  assert.equal(r.fields.fullName.value, '', 'the word "name" inside "Surname" is not a label');
  assert.equal(r.fields.idNumber.value, 'A12345678');
});

test('Same-line label: value still works', () => {
  const r = parse('Name: JOHN MICHAEL TEST\nDate of birth: 1980-02-14\nNationality: Testlandian');
  assert.equal(r.fields.fullName.value, 'JOHN MICHAEL TEST');
  assert.equal(r.fields.dateOfBirth.value, '1980-02-14');
  assert.equal(r.fields.nationality.value, 'Testlandian');
});

test('Split-line passport visual zone: dates and nationality are read', () => {
  const r = parse(
    ['PASSPORT', 'Surname / Given names', 'TEST, AHMED MOHAMED', 'Date of birth', '1990-03-22', 'Nationality', 'Egyptian', 'Date of expiry', '2032-05-10'].join('\n')
  );
  assert.equal(r.fields.dateOfBirth.value, '1990-03-22');
  assert.equal(r.fields.nationality.value, 'Egyptian');
  assert.equal(r.fields.expiryDate.value, '2032-05-10');
});

test('Failed MRZ check digit forces lowConfidence even at high OCR confidence', () => {
  // Fixture 08: DOB digit corrupted (1988 instead of 1985), check digit
  // not updated. The old code returned the wrong DOB at conf 90 as
  // trustworthy — a false accept. The machine KNOWS it failed validation.
  const text = [
    'P<EGYTEST<<LAYLA<<HASSAN<<<<<<<<<<<<<<<<<<<<',
    'B112233441EGY8807158F3001019<<<<<<<<<<<<<<04'
  ].join('\n');
  const r = parse(text);
  assert.equal(r.fields.dateOfBirth.value, '1988-07-15');
  assert.equal(r.fields.dateOfBirth.verified, false);
  assert.equal(r.fields.dateOfBirth.lowConfidence, true, 'a failing check digit must flag the field for review');
  assert.equal(r.mrz?.allChecksOk, false);
  assert.equal(r.requiresHumanReview, true);
  // The document number itself passed its own check digit — it stays trusted.
  assert.equal(r.fields.idNumber.value, 'B11223344');
  assert.equal(r.fields.idNumber.lowConfidence, false);
});

test('Name line that needed length normalisation is flagged for review', () => {
  // Fixture 12 as OCR read it: 47-char line 1 (filler read as letters).
  const text = [
    'P<TWNCHAN<<TAIMANK<<<<<CCECEEEECEEECEEECEECEECE',
    'F876543215TWN8809092M3209088<<<<<<<<<<<<<<06'
  ].join('\n');
  const r = parse(text);
  assert.equal(r.fields.idNumber.value, 'F87654321');
  assert.equal(r.fields.fullName.lowConfidence, true, 'a repaired name line is suspect even if the name looks clean');
});

test('Document type guessed from keywords alone is low-confidence', () => {
  const r = parse('TEST REPUBLIC\nIDENTITY CARD\nName:\nJOHN MICHAEL TEST\nNationality:\nTestlandian');
  assert.equal(r.fields.documentType.value, 'NATIONAL_ID');
  assert.equal(r.fields.documentType.lowConfidence, true, 'no MRZ / ID anchor means the type is a guess');
  assert.equal(r.fields.documentType.verified, false);
});

test('Follow-up: marriage certificate dispatch — husband is the core, wife + marriage in the blocks', () => {
  const text = [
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
    'الشاهد الأول: محمد علي اختبار [] الرقم القومي:28501150101123'
  ].join('\n');
  const r = parseArabicOrEnglishIdText(text, [], 85, { templateId: 'MARRIAGE_CERT' });
  assert.equal(r.template, 'MARRIAGE_CERT');
  assert.equal(r.documentType, 'OTHER');
  assert.equal(r.fields.fullName.value, 'احمد محمد علي اختبار', 'core name is the husband, not a card name');
  assert.equal(r.fields.idNumber.value, '29205150102316');
  assert.equal(r.fields.idNumber.verified, true, 'husband ID validates structurally');
  assert.equal(r.fields.dateOfBirth.value, '1992-05-15');
  assert.equal(r.fields.spouseFullName.value, 'سارة أحمد حسن اختبار');
  assert.equal(r.fields.spouseIdNumber.value, '28811302901124');
  assert.equal(r.fields.spouseIdNumber.verified, true);
  assert.equal(r.fields.spouseDateOfBirth.value, '1988-11-30');
  assert.equal(r.fields.marriageDate.value, '2023-06-15');
  assert.equal(r.fields.marriagePlace.value, 'القاهرة');
  assert.equal(r.fields.certificateNumber.value, '12345 / 2023');
  assert.ok(r.marriage, 'marriage block present');
  assert.equal(r.marriage!.witnesses[0].fullName, 'محمد علي اختبار');
  // The front extractor must NOT hijack the cert: no egyptianId anchor.
  assert.equal(r.egyptianId, null);
});

test('Follow-up: marriage detection works without templateId (keyword only)', () => {
  const r = parseArabicOrEnglishIdText(
    'قسيمة زواج\nرقم القسيمة: 12345 / 2023\nالزوج\nالاسم: احمد محمد علي\nالرقم القومي:29205150102316\nالزوجة\nالاسم: سارة أحمد حسن\nالرقم القومي:28811302901124',
    [], 85, {}
  );
  assert.equal(r.template, 'MARRIAGE_CERT');
  assert.equal(r.fields.idNumber.value, '29205150102316');
});

test('Follow-up: ID back dispatch — printed fields only, no name/ID, PDF417 warning', () => {
  const text = [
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
  ].join('\n');
  const r = parseArabicOrEnglishIdText(text, [], 85, { side: 'back', templateId: 'EGY_ID_BACK' });
  assert.equal(r.template, 'EGY_ID_BACK');
  assert.equal(r.documentType, 'NATIONAL_ID');
  assert.equal(r.fields.expiryDate.value, '2027-01-14');
  assert.equal(r.fields.address.value, 'vy شارع الاختبار, حي التجربة,القاهرة');
  assert.equal(r.fields.factoryNumber.value, '3017');
  assert.equal(r.fields.factoryNumber.verified, false, 'factory number is never verified');
  assert.equal(r.fields.idNumber.value, '', 'a back has no ID number');
  assert.equal(r.fields.fullName.value, '', 'a back has no name');
  assert.ok(r.idBack, 'idBack block present');
  assert.equal(r.idBack!.pdf417, 'OUT_OF_SCOPE');
  assert.ok(r.warnings.some((w) => w.includes('PDF417')));
  assert.equal(r.mrz, null, 'the PDF417 label line must not be mistaken for MRZ');
});

test('Follow-up: ID back detection works without side/templateId (back markers only)', () => {
  const r = parseArabicOrEnglishIdText(
    'بطاقة الرقم القومي — الخلف\nالعنوان\n12 شارع الاختبار, القاهرة\nرقم المصنع\n7890123\nتاريخ الانتهاء\n2027-01-14\nPDF417',
    [], 85, {}
  );
  assert.equal(r.template, 'EGY_ID_BACK');
  assert.equal(r.fields.factoryNumber.value, '7890123');
  assert.equal(r.fields.expiryDate.value, '2027-01-14');
});

test('Follow-up regression (fixture 15): merged whole-page + crop text parses a valid MRZ', () => {
  // Whole-page pass destroys line 2 (Arabic visual zone leaks in); the
  // crop pass reads it cleanly. The merged text must yield a fully
  // valid MRZ with the correct name — this is what the runDocumentOcr
  // merge gate now accepts.
  const whole = [
    'ARAB REPUBLIC OF EGYPT',
    'Passport No: A55556666',
    'P<EGYTEST<<OMAR<<KHALED<<cccceececcceccceecc',
    'ASSSSGG662EGYSS08259M3 401206 > > سمع > >>>>6'
  ].join('\n');
  const crop = [
    'SYNTHETICTESTDOCUMENTNOTAREALPASSPORT',
    'P<EGYTEST<<OMAR<<KHALED<<<<',
    'A555566662EGY9308259M3401206<<<<<<<<<<<<<<Q6'
  ].join('\n');
  const r = parseArabicOrEnglishIdText(`${whole}\n${crop}`, [], 85, {});
  assert.ok(r.mrz, 'merged text must parse an MRZ');
  assert.equal(r.mrz!.allChecksOk, true);
  assert.equal(r.fields.idNumber.value, 'A55556666');
  assert.equal(r.fields.dateOfBirth.value, '1993-08-25');
  assert.equal(r.fields.expiryDate.value, '2034-01-20');
  assert.equal(r.fields.fullName.value, 'OMAR KHALED TEST');
});

test('Follow-up: JPEG re-encode variant of the front — PHOTO is never taken as the name', () => {
  // Browser verification: the client re-encodes to JPEG before upload and
  // the thin digit line of the ID is lost, so the front extractor has no
  // anchor. The generic bare-label fallback used to take the PHOTO
  // placeholder box as the name (a false accept). A name needs >= 2 words,
  // and the front extractor's no-anchor pool (now the upper half) finds
  // the real Arabic name below the label.
  const text = [
    'ARAB REPUBLIC OF EGYPT',
    'جمهورية مصرالعربية',
    'NATIONAL IDENTITY CARD',
    'بطاقة الرقمالقومي',
    'الاسم',
    'PHOTO',
    'احمد محمد علياختبار',
    'تاريخالميلاد',
    '1920/15',
    'العنوان',
    'AHMED MOHAMED ALI TEST',
    'Date of Birth: 1992-05-15',
    'Vy شارع الاختبار حي التجرية,القاهرة',
    'الرقمالقومي',
    'SYNTHETIC TEST DOCUMENT — NOT AREAL ID'
  ].join('\n');
  const r = parseArabicOrEnglishIdText(text, [], 85, { templateId: 'EGY_ID_FRONT' });
  assert.notEqual(r.fields.fullName.value, 'PHOTO', 'PHOTO must never be stored as a name');
  assert.equal(r.fields.fullNameAr.value, 'احمد محمد علي اختبار');
  assert.equal(r.fields.idNumber.value, '', 'the ID line is genuinely unread here — it stays missing, never invented');
  assert.equal(r.fields.dateOfBirth.value, '1992-05-15');
});
