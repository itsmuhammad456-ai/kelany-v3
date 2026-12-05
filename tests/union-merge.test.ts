// Union merge (OCR port track, 2026-12-04).
//
// V2's union of all tried preprocessing variants instead of
// winner-take-all: lines from every variant merge before field
// composition, near-duplicates (Levenshtein <= 1) collapse to the
// highest-confidence copy. The union parse only FILLS fields the
// winner left empty (never overwrites), on the same template. All
// data here is synthetic test data — no real person's document.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  unionMergeTexts,
  unionLinesDuplicate,
  unionNormaliseLine,
  levenshtein
} from '../server/services/unionMerge.ts';
import { fillEmptyFieldsFromUnion, type OcrExtractionResult, type OcrFieldExtraction } from '../server/services/ocrService.ts';

test('levenshtein: identity, one edit, and longer distances', () => {
  assert.equal(levenshtein('', ''), 0);
  assert.equal(levenshtein('abc', 'abc'), 0);
  assert.equal(levenshtein('abc', 'ab'), 1);
  assert.equal(levenshtein('2960', '296O'), 1);
  assert.equal(levenshtein('abc', 'xyz'), 3);
});

test('unionNormaliseLine: trims, collapses spaces, normalises Eastern digits', () => {
  assert.equal(unionNormaliseLine('  أحمد   محمد  '), 'أحمد محمد');
  assert.equal(unionNormaliseLine('٢٩٢٠'), '2920');
});

test('unionLinesDuplicate: identical lines, 1-edit lines (len>=4), never short lines', () => {
  assert.equal(unionLinesDuplicate('أحمد محمد', 'أحمد محمد'), true);
  assert.equal(unionLinesDuplicate('296011', '296011'), true);
  // One OCR confusion apart (0 vs O) on a long-enough line: duplicate.
  assert.equal(unionLinesDuplicate('296011', '296O11'), true);
  // Completely different lines: not duplicates.
  assert.equal(unionLinesDuplicate('أحمد محمد', 'محمود علي'), false);
  // Short lines: a 1-char difference is a different value, not a confusion.
  assert.equal(unionLinesDuplicate('15', '16'), false);
  assert.equal(unionLinesDuplicate('15', '15'), true);
  assert.equal(unionLinesDuplicate('', 'abc'), false);
});

test('unionMergeTexts: distinct lines from all variants survive, in first-seen order', () => {
  const u = unionMergeTexts([
    { text: 'أحمد محمد\nالقاهرة', confidence: 80 },
    { text: 'الجيزة\n29205150102316', confidence: 70 }
  ]);
  assert.deepEqual(u.lines, ['أحمد محمد', 'القاهرة', 'الجيزة', '29205150102316']);
  assert.equal(u.droppedDuplicates, 0);
  assert.equal(u.variantsUsed, 2);
});

test('unionMergeTexts: near-duplicate lines collapse to the higher-confidence copy', () => {
  const u = unionMergeTexts([
    { text: '296O1150102316', confidence: 60 },
    { text: '29601150102316', confidence: 90 }
  ]);
  assert.deepEqual(u.lines, ['29601150102316']);
  assert.equal(u.droppedDuplicates, 1);
  assert.equal(u.variantsUsed, 2);
});

test('unionMergeTexts: a higher-confidence duplicate REPLACES the kept line in place', () => {
  const u = unionMergeTexts([
    { text: 'FIRST\n29601150102316\nLAST', confidence: 90 },
    { text: '296O1150102316', confidence: 50 }
  ]);
  // Lower-confidence duplicate drops; order is first-seen.
  assert.deepEqual(u.lines, ['FIRST', '29601150102316', 'LAST']);
  assert.equal(u.droppedDuplicates, 1);
});

test('unionMergeTexts: empty lines and blank variants contribute nothing', () => {
  const u = unionMergeTexts([
    { text: '\n\n', confidence: 80 },
    { text: 'only line', confidence: 70 }
  ]);
  assert.deepEqual(u.lines, ['only line']);
  assert.equal(u.variantsUsed, 1);
});

// ---------------------------------------------------------------------------
// Union fill: winner parse + union parse -> filled winner parse.
// ---------------------------------------------------------------------------

const blankField = (): OcrFieldExtraction => ({
  value: '',
  confidence: 0,
  lowConfidence: true,
  verified: false
});

function blankParsed(template: OcrExtractionResult['template']): OcrExtractionResult {
  const fields = {
    fullName: blankField(),
    fullNameAr: blankField(),
    idNumber: blankField(),
    nationality: blankField(),
    dateOfBirth: blankField(),
    issueDate: blankField(),
    expiryDate: blankField(),
    documentType: blankField(),
    gender: blankField(),
    address: blankField(),
    governorate: blankField(),
    factoryNumber: blankField(),
    spouseFullName: blankField(),
    spouseIdNumber: blankField(),
    spouseDateOfBirth: blankField(),
    spouseNationality: blankField(),
    marriageDate: blankField()
  };
  return {
    documentType: 'NATIONAL_ID',
    template,
    rawText: '',
    overallConfidence: 0,
    requiresHumanReview: false,
    fields,
    egyptianId: null,
    warnings: [],
    preprocessingSteps: []
  } as unknown as OcrExtractionResult;
}

test('fillEmptyFieldsFromUnion: fills only empty fields, caps confidence at 50, flags review', () => {
  const winner = blankParsed('EGY_ID_FRONT');
  winner.fields.fullName = { value: 'أحمد محمد', confidence: 90, lowConfidence: false, verified: false };
  const union = blankParsed('EGY_ID_FRONT');
  union.fields.fullName = { value: 'محمود علي', confidence: 90, lowConfidence: false, verified: false };
  union.fields.idNumber = { value: '29205150102316', confidence: 88, lowConfidence: false, verified: false };
  const filled = fillEmptyFieldsFromUnion(winner, union);
  assert.deepEqual(filled, ['idNumber']);
  assert.equal(winner.fields.fullName.value, 'أحمد محمد', 'a filled field is never overwritten');
  assert.equal(winner.fields.idNumber.value, '29205150102316');
  assert.equal(winner.fields.idNumber.confidence, 50, 'union confidence capped at 50');
  assert.equal(winner.fields.idNumber.needsReview, true);
  assert.equal(winner.fields.idNumber.lowConfidence, true);
  assert.equal(winner.requiresHumanReview, true);
  assert.ok(winner.egyptianId && winner.egyptianId.structureOk, 'valid filled number sets egyptianId');
});

test('fillEmptyFieldsFromUnion: template mismatch fills nothing', () => {
  const winner = blankParsed('EGY_ID_FRONT');
  const union = blankParsed('GENERIC');
  union.fields.idNumber = { value: '29205150102316', confidence: 88, lowConfidence: false, verified: false };
  assert.deepEqual(fillEmptyFieldsFromUnion(winner, union), []);
  assert.equal(winner.fields.idNumber.value, '');
});

test('fillEmptyFieldsFromUnion: nothing to fill returns empty and leaves review alone', () => {
  const winner = blankParsed('EGY_ID_FRONT');
  const union = blankParsed('EGY_ID_FRONT');
  assert.deepEqual(fillEmptyFieldsFromUnion(winner, union), []);
  assert.equal(winner.requiresHumanReview, false);
});
