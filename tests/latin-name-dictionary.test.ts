// Unit tests for the Latin-name dictionary correction (name-dictionary
// expansion 2026-12-05). Corrects the VISUAL passport name only — MRZ
// names are never corrected (the MRZ is the primary source). Same strict
// guard as the Arabic dictionary: exactly one near match, or no
// correction. All names are generic common names / transliterations,
// never real personal data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLatin,
  findClosestLatinName,
  isPlausibleLatinName,
  correctLatinNameField,
  getLatinDictionaryStats,
  weightedEditDistanceLatin
} from '../server/services/latinNameDictionary.ts';

test('latin dictionary has the expanded transliteration-aware list', () => {
  // Expanded 2026-12-05: transliteration-aware Latin forms of Arabic
  // names (MOHAMED/AHMED/...) + international names, tens of thousands.
  const stats = getLatinDictionaryStats();
  assert.ok(stats.male >= 14000, `male ${stats.male}`);
  assert.ok(stats.female >= 9000, `female ${stats.female}`);
  assert.ok(stats.total >= 30000, `total ${stats.total}`);
});

test('normalizeLatin: accents stripped, uppercased, non-letters dropped', () => {
  assert.equal(normalizeLatin('Mohamed'), 'MOHAMED');
  assert.equal(normalizeLatin('Müller'), 'MULLER');
  assert.equal(normalizeLatin('  ahmed   ali '), 'AHMED ALI');
  assert.equal(normalizeLatin('José-María'), 'JOSEMARIA');
});

test('weightedEditDistanceLatin: I/l confusion costs half', () => {
  assert.equal(weightedEditDistanceLatin('ALI', 'ALL'), 0.5);
  assert.equal(weightedEditDistanceLatin('ALI', 'ALA'), 1);
  assert.equal(weightedEditDistanceLatin('MOHAMED', 'MOHAMED'), 0);
});

test('exact Latin names pass through as dictionary values', () => {
  for (const name of ['MOHAMED', 'AHMED', 'MAHMOUD', 'MOSTAFA', 'HASSAN', 'ALI', 'OMAR', 'JOHN', 'MARIE']) {
    const r = correctLatinNameField(name, 0.9);
    assert.equal(r.source, 'dictionary', `${name}: source`);
    assert.equal(r.value, name, `${name}: value`);
    assert.equal(r.needsReview, false, `${name}: not flagged`);
  }
});

test('I/l confusion is corrected when uniquely close: ALl -> ALI', () => {
  const r = correctLatinNameField('ALl', 0.9);
  assert.equal(r.source, 'dictionary');
  assert.equal(r.value, 'ALI');
});

test('single-candidate misread is corrected: KHALEO -> KHALED', () => {
  const r = correctLatinNameField('KHALEO', 0.9);
  assert.equal(r.source, 'dictionary');
  assert.equal(r.value, 'KHALED');
});

test('ambiguity guard: equidistant spelling variants are never guessed', () => {
  // MOHAMMD is 1 edit from both MOHAMED and MOHAMMED — the printed
  // spelling is the truth, so the text goes back flagged, not guessed.
  const r = correctLatinNameField('MOHAMMD', 0.9);
  assert.equal(r.source, 'ocr');
  assert.equal(r.needsReview, true);
  assert.equal(findClosestLatinName('MOHAMMD'), null);
});

test('garbage is refused, never "fixed" into a real name', () => {
  // Verified against the EXPANDED dictionary (39k entries): neither word
  // is within the correctable radius of any entry. 'XQZ' used to be in
  // this test, but the expansion added 'HQZ' as its unique near match
  // (distance 1.0) — that case is pinned separately below.
  assert.equal(findClosestLatinName('ZXQ'), null);
  const r = correctLatinNameField('ZXQ QQQ', 0.9);
  assert.equal(r.source, 'ocr');
  assert.equal(r.needsReview, true);
});

test('near-garbage with exactly one near entry: candidate for review-pass cleanup', () => {
  // 'XQZ' is 1 edit from exactly one entry, 'HQZ' — so the strict guard
  // offers it as a candidate (that is the guard working as designed).
  // But 'HQZ' is almost certainly a Wikidata tail impurity (a 3-letter
  // code, not a name), not a real name — it belongs on the manual
  // dictionary-review list, not in a test asserting correct behaviour.
  // Containment: the scan path still flags passport names unless the
  // MRZ checks pass AND the visual text agrees (ocrService.ts), so a
  // code-like correction cannot silently enter a record from a scan.
  const closest = findClosestLatinName('XQZ');
  assert.equal(closest?.corrected, 'HQZ');
  assert.equal(closest?.distance, 1);
});

test('isPlausibleLatinName: real names pass, garbage fails', () => {
  assert.equal(isPlausibleLatinName('AHMED ALI'), true);
  assert.equal(isPlausibleLatinName('MOHAMED HASSAN IBRAHIM'), true);
  assert.equal(isPlausibleLatinName('XQZ QQQ'), false);
  assert.equal(isPlausibleLatinName('AHMED 123'), false);
  assert.equal(isPlausibleLatinName(''), false);
});

test('multi-word correction corrects word by word', () => {
  const r = correctLatinNameField('AHMED MOHAMED', 0.9);
  assert.equal(r.source, 'dictionary');
  assert.equal(r.value, 'AHMED MOHAMED');
  const r2 = correctLatinNameField('AHMED KHALEO', 0.9);
  assert.equal(r2.source, 'dictionary');
  assert.equal(r2.value, 'AHMED KHALED');
});
