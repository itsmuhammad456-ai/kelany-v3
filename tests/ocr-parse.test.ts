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
