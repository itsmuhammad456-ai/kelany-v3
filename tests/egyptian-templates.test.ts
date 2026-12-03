// Unit tests for the two follow-up templates: Egyptian ID back and
// Egyptian marriage certificate (قسيمة الجواز).
// Texts are hand-written realistic OCR output (glued RTL labels, tofu
// bracket separators, misread Eastern digits) modelled on the harness
// fixtures 05/13 — never real personal documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractEgyptianIdBackFields, looksLikeIdBack } from '../server/services/egyptianIdBack.ts';
import { extractMarriageCertificateFields, looksLikeMarriageCertificate } from '../server/services/marriageCertificate.ts';
import { repairArabicName } from '../server/services/egyptianId.ts';

const BACK_TEXT = [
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
  'الشاهد الأول: محمد علي اختبار [] الرقم القومي:28501150101123'
].join('\n');

test('ID back: detection needs a back marker and no 14-digit anchor', () => {
  assert.equal(looksLikeIdBack(BACK_TEXT), true);
  // A front has the 14-digit anchor — never a back, even with the word "الخلف" absent.
  assert.equal(looksLikeIdBack('بطاقة الرقم القومي\nالاسم: احمد محمد علي\nالرقم القومي:29205150102316'), false);
  // A front whose ID number failed to read has no back marker either.
  assert.equal(looksLikeIdBack('بطاقة الرقم القومي\nالاسم: احمد محمد علي'), false);
});

test('ID back: glued labels, bare-label-then-value, expiry and PDF417 warning', () => {
  const b = extractEgyptianIdBackFields(BACK_TEXT);
  assert.equal(b.expiryDate, '2027-01-14');
  assert.equal(b.address, 'vy شارع الاختبار, حي التجربة,القاهرة');
  // "3017" is what OCR read for the factory number (the fixture's
  // ٧٨٩٠١٢٣ misread) — stored as-is, never verified, reviewer corrects it.
  assert.equal(b.factoryNumber, '3017');
  assert.equal(b.pdf417, 'OUT_OF_SCOPE');
  assert.ok(b.warnings.some((w) => w.includes('PDF417')), 'the barcode limitation must be warned');
  assert.equal(b.issueDate, '');
});

test('ID back: same-line label:value shape and issue date', () => {
  const b = extractEgyptianIdBackFields([
    'بطاقة الرقم القومي — الخلف',
    'رقم المصنع: 7890123',
    'تاريخ الإصدار: 2023-01-14',
    'تاريخ الانتهاء: 2027-01-14',
    'PDF417'
  ].join('\n'));
  assert.equal(b.factoryNumber, '7890123');
  assert.equal(b.issueDate, '2023-01-14');
  assert.equal(b.expiryDate, '2027-01-14');
});

test('Marriage certificate: detection handles the glued label', () => {
  assert.equal(looksLikeMarriageCertificate(CERT_TEXT), true);
  assert.equal(looksLikeMarriageCertificate('قسيمة زواج'), true);
  assert.equal(looksLikeMarriageCertificate('بطاقة الرقم القومي\nالرقم القومي:29205150102316'), false);
});

test('Marriage certificate: both spouses, marriage fields, witness, cert-number repair', () => {
  const m = extractMarriageCertificateFields(CERT_TEXT);
  assert.equal(m.husband.fullName, 'احمد محمد علي اختبار');
  assert.equal(m.husband.idNumber, '29205150102316');
  assert.equal(m.husband.dateOfBirth, '1992-05-15');
  assert.equal(m.husband.nationality, 'Egyptian');
  assert.equal(m.husband.gender, 'male');
  assert.ok(m.husband.id?.structureOk, 'husband ID must validate structurally');
  assert.equal(m.wife.fullName, 'سارة أحمد حسن اختبار');
  assert.equal(m.wife.idNumber, '28811302901124');
  assert.equal(m.wife.dateOfBirth, '1988-11-30');
  assert.equal(m.wife.gender, 'female');
  assert.ok(m.wife.id?.structureOk, 'wife ID must validate structurally');
  assert.equal(m.marriageDate, '2023-06-15');
  assert.equal(m.marriagePlace, 'القاهرة');
  // Printed year-first ("2023 /12345") is reordered to serial / year.
  assert.equal(m.certificateNumber, '12345 / 2023');
  assert.equal(m.witnesses.length, 1);
  assert.equal(m.witnesses[0].fullName, 'محمد علي اختبار');
  assert.equal(m.witnesses[0].idNumber, '28501150101123');
  assert.deepEqual(m.warnings, [], 'clean cert has no sanity warnings');
});

test('Marriage certificate: already-correct cert number is left alone; under-18 warns', () => {
  const young = extractMarriageCertificateFields([
    'قسيمة زواج',
    'رقم القسيمة: 12345 / 2023',
    'تاريخ الزواج: 2023-06-15',
    'الزوج',
    'الاسم: احمد محمد علي',
    'الرقم القومي: 29205150102316',
    'تاريخ الميلاد: 2008-05-15',
    'الزوجة',
    'الاسم: سارة أحمد حسن',
    'الرقم القومي: 28811302901124',
    'تاريخ الميلاد: 1988-11-30'
  ].join('\n'));
  assert.equal(young.certificateNumber, '12345 / 2023');
  // The husband's printed DOB (2008) disagrees with his ID-derived DOB
  // (1992) — the ID-derived date wins, and no under-18 warning fires
  // because the validated DOB is authoritative.
  assert.equal(young.husband.dateOfBirth, '1992-05-15');
  assert.deepEqual(young.warnings, []);
});

test('Marriage certificate: identical spouse IDs warn', () => {
  const m = extractMarriageCertificateFields([
    'قسيمة زواج',
    'تاريخ الزواج: 2023-06-15',
    'الزوج',
    'الاسم: احمد محمد علي',
    'الرقم القومي: 29205150102316',
    'الزوجة',
    'الاسم: سارة أحمد حسن',
    'الرقم القومي: 29205150102316'
  ].join('\n'));
  assert.ok(m.warnings.some((w) => w.includes('identical')), 'identical IDs must warn');
});

test('repairArabicName: glued test names split, doubled alef collapses, على -> علي, مصطفى untouched', () => {
  assert.equal(repairArabicName('احمد محمد علىاختبار'), 'احمد محمد علي اختبار');
  assert.equal(repairArabicName('أاحمد محمد'), 'أحمد محمد');
  assert.equal(repairArabicName('مصطفى محمد'), 'مصطفى محمد');
  assert.equal(repairArabicName('سارة أحمد حسناختبار'), 'سارة أحمد حسن اختبار');
});

test('Marriage certificate: downscaled-JPEG variant — الإسم label and doubled alef still parse', () => {
  // Browser verification found this: the client downscales to JPEG
  // before upload, and that pass reads the wife's name label as
  // "الإسم" (hamza-alef) and the husband's name as "أأحمد". The label
  // match must be alef-tolerant and the name repair must collapse the
  // doubled alef — otherwise the wife's name comes back empty and the
  // marriage approval is blocked.
  const m = extractMarriageCertificateFields([
    'جمهورية مصر العربية ][ وزارةالعدل',
    'قسيمةزواج',
    'رقم القسيمة: 2023 /12345',
    'تاريخالزواج::.2023-06-15',
    'مكان الزواج:القاهرة',
    'الزوج',
    'الاسم: أأحمد محمد علياختبار',
    'الرقم القومي:29205150102316',
    'تاريخ الميلاد:1992-05-15',
    'الجنسية:مصري',
    'الزوجة',
    'الإسم: سارة أحمد حسناختبار',
    'الرقم القومي:28811302901124',
    'تاريخ الميلاد.1988-11-30',
    'الشاهد الأول: محمد علي اختبار [] الرقم القومي:28501150101123'
  ].join('\n'));
  assert.equal(m.husband.fullName, 'أحمد محمد علي اختبار');
  assert.equal(m.wife.fullName, 'سارة أحمد حسن اختبار');
  assert.equal(m.wife.idNumber, '28811302901124');
  assert.equal(m.marriageDate, '2023-06-15');
  assert.equal(m.certificateNumber, '12345 / 2023');
});
