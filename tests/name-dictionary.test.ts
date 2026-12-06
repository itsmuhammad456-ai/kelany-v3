// Unit tests for the Egyptian-name dictionary correction (OCR focus track).
// Names used here are generic common Egyptian names, never a real person's
// data. The سارة/سازة case is the regression that motivated the dictionary:
// a one-letter OCR misread that used to be auto-accepted as a wrong name.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeName,
  findClosestDictionaryName,
  isPlausibleName,
  correctNameField,
  getDictionaryStats,
  weightedEditDistance
} from '../server/services/nameDictionary.ts';

test('dictionary has several hundred generic names', () => {
  const stats = getDictionaryStats();
  assert.ok(stats.male >= 150, `male ${stats.male}`);
  assert.ok(stats.female >= 100, `female ${stats.female}`);
  assert.ok(stats.family >= 150, `family ${stats.family}`);
  assert.ok(stats.total >= 400, `total ${stats.total}`);
});

test('normalizeName: diacritics, alef/hamza, teh marbuta, alef maksura, spacing', () => {
  assert.equal(normalizeName('أَحْمَدُ'), 'احمد');
  assert.equal(normalizeName('فَاطِمَة'), 'فاطمه');
  assert.equal(normalizeName('عَلِيّ'), 'علي');
  assert.equal(normalizeName('مُصْطَفَى'), 'مصطفي');
  assert.equal(normalizeName('  أحمد   محمد  '), 'احمد محمد');
  assert.equal(normalizeName('إبراهيم'), 'ابراهيم');
  assert.equal(normalizeName('آية'), 'ايه');
});

test('weightedEditDistance: dot/shape confusions cost half', () => {
  // سارة -> سازة: ر/ز are in one confusion group -> 0.5, not 1.
  assert.equal(weightedEditDistance('ساره', 'سازه'), 0.5);
  // ب/ت confusion is also half price.
  assert.equal(weightedEditDistance('تامر', 'بامر'), 0.5);
  // Unrelated substitutions cost a full 1 each (two of them here).
  assert.equal(weightedEditDistance('سارة', 'سالا'), 2);
  assert.equal(weightedEditDistance('سارة', 'سارة'), 0);
});

test('REGRESSION سارة/سازة: one-letter misread is corrected, never accepted as-is', () => {
  const hit = findClosestDictionaryName('سازة');
  assert.ok(hit, 'سازة must resolve to a dictionary name');
  assert.equal(hit.corrected, 'سارة');
  assert.ok(hit.distance <= 1, `distance ${hit.distance}`);
  assert.ok(hit.confidence >= 0.8, `confidence ${hit.confidence}`);

  const field = correctNameField('سازة', 0.9);
  assert.equal(field.value, 'سارة');
  assert.equal(field.source, 'dictionary');
  assert.equal(field.needsReview, false);
});

test('exact common names pass through unchanged with high confidence', () => {
  for (const name of ['أحمد', 'محمد', 'فاطمة', 'مريم', 'خالد', 'منى', 'عمر', 'سلمى']) {
    const field = correctNameField(name, 0.95);
    assert.equal(field.value, name, name);
    assert.equal(field.needsReview, false, name);
    assert.ok(field.confidence >= 0.95, `${name}: ${field.confidence}`);
  }
});

test('OCR spelling variants normalize to the canonical name', () => {
  // Hamza dropped, teh marbuta read as heh — both engines do this.
  assert.equal(correctNameField('احمد', 0.9).value, 'أحمد');
  assert.equal(correctNameField('فاطمه', 0.9).value, 'فاطمة');
  assert.equal(correctNameField('علي', 0.9).value, 'علي');
  assert.equal(correctNameField('ابراهيم', 0.9).value, 'إبراهيم');
});

test('garbage is rejected, never "corrected" into a different real name', () => {
  // Verified against the EXPANDED dictionary (19k entries): none of these
  // is within the correctable radius of any entry. 'مبعبع' used to be in
  // this list, but the expansion added 'متعب' as its unique near match
  // (distance 1.5) — that case is pinned separately below: the dictionary
  // offers the candidate, but the field never auto-applies it (match
  // confidence 0.79 < 0.8, so the original text goes to review).
  for (const garbage of ['كزخثط', 'سسسس', 'خرطوم', 'بطيخ', 'قققق', 'زززز', 'طخخخ', 'غغغغ']) {
    assert.equal(findClosestDictionaryName(garbage), null, garbage);
    const field = correctNameField(garbage, 0.9);
    assert.equal(field.needsReview, true, garbage);
    assert.equal(field.source, 'ocr', garbage);
    // Original text is returned, NOT a guessed real name.
    assert.equal(field.value, normalizeName(garbage), garbage);
    assert.equal(isPlausibleName(garbage), false, garbage);
  }
});

test('near-garbage with exactly one near name: offered, never auto-applied', () => {
  // 'مبعبع' is nonsense, but it is 1.5 edits from exactly one real name
  // ('متعب') — the strict guard's job is to OFFER such a candidate, and
  // the field's job is to refuse it when the match is weak (confidence
  // 0.79 < 0.8): the original text goes to human review, never a guess
  // written into the record.
  const closest = findClosestDictionaryName('مبعبع');
  assert.equal(closest?.corrected, 'متعب');
  assert.equal(closest?.distance, 1.5);
  const field = correctNameField('مبعبع', 0.9);
  assert.equal(field.source, 'ocr');
  assert.equal(field.needsReview, true);
  assert.equal(field.value, normalizeName('مبعبع'));
});

test('isPlausibleName: real names yes, mixed digits/latin/empty no', () => {
  assert.equal(isPlausibleName('سارة أحمد'), true);
  assert.equal(isPlausibleName('محمد'), true);
  assert.equal(isPlausibleName('سارة 123'), false);
  assert.equal(isPlausibleName('Sara أحمد'), false);
  assert.equal(isPlausibleName(''), false);
  assert.equal(isPlausibleName('   '), false);
  assert.equal(isPlausibleName('أحمد محمد علي حسن محمود مصطفى'), false); // > 5 words
});

test('multi-word names: triple and quadruple, error in any word', () => {
  // Triple name, error in the first word only.
  const triple = correctNameField('سازة أحمد محمد', 0.9);
  assert.equal(triple.value, 'سارة أحمد محمد');
  assert.equal(triple.needsReview, false);

  // Quadruple name, hamza/alef-maksura variants throughout.
  const quad = correctNameField('محمد احمد حسن على', 0.9);
  assert.equal(quad.value, 'محمد أحمد حسن علي');
  assert.equal(quad.needsReview, false);

  // One garbage word poisons the whole field -> review, original kept.
  const bad = correctNameField('سارة كزخثط محمد', 0.9);
  assert.equal(bad.needsReview, true);
  assert.equal(bad.source, 'ocr');
  assert.equal(bad.value, 'ساره كزخثط محمد');
});

test('weak match is NOT corrected: original text back for review (strict rule)', () => {
  // هبهبه is 1.5 edits from بهية — close enough to find, too weak to trust.
  // The field must keep the original text, not present بهية as a correction.
  const field = correctNameField('هبهبه', 0.9);
  assert.equal(field.value, 'هبهبه');
  assert.equal(field.source, 'ocr');
  assert.equal(field.needsReview, true);
});

test('low OCR confidence forces review even when the correction is clear', () => {
  const field = correctNameField('سازة', 0.4);
  assert.equal(field.value, 'سارة');
  assert.equal(field.needsReview, true);
});

test('empty input needs review and returns empty', () => {
  const field = correctNameField('', 0.9);
  assert.equal(field.value, '');
  assert.equal(field.needsReview, true);
  assert.equal(findClosestDictionaryName(''), null);
});

// ---------------------------------------------------------------------------
// Accuracy measurement vs the old system's 90% benchmark (name + card).
// This measures the DICTIONARY layer only, on deterministic simulated OCR
// errors (dot confusion, one substitution, one deletion, hamza/alef variants
// — the error modes PaddleOCR and Tesseract both make on Arabic names).
// It is NOT a measurement on real card photos: that needs the integration
// track with real OCR output. Clean + corrupted cases count as correct only
// when the final value equals the true name exactly; garbage counts as
// correct only when rejected (needsReview, original kept).
// ---------------------------------------------------------------------------

const CLEAN: string[] = [
  'أحمد محمد', 'فاطمة علي', 'مصطفى حسن', 'مريم إبراهيم', 'خالد سعيد',
  'منى عبد الله', 'عمر فاروق', 'سلمى حسن', 'طارق رمضان', 'هدى محمود',
  'كريم عبد العزيز', 'نادية سليم', 'وليد جمال', 'آية أحمد', 'سامح عادل',
  'رنا مصطفى', 'هاني شريف', 'دينا خالد', 'محمود سيد', 'أمل حسن'
];

// [true name, OCR-corrupted reading]
const CORRUPTED: Array<[string, string]> = [
  ['سارة أحمد', 'سازة أحمد'],
  ['تامر سعيد', 'بامر سعيد'],
  ['فاطمة حسن', 'فاطمه حسن'],
  ['أحمد محمد', 'احمد محمد'],
  ['خالد سليم', 'خالد سلبم'],
  ['منى عبد الرحمن', 'مني عبد الرحمن'],
  ['مريم إبراهيم', 'مريم ابراهيم'],
  ['عمر فاروق', 'عمر فاروق'], // control: no error
  ['سلمى حسن', 'سلمي حسن'],
  ['ياسر علي', 'ياسر على'],
  ['نادية سليم', 'ناديه سليم'],
  ['هدى محمود', 'هدي محمود'],
  ['كريم عبد العزيز', 'كريم عبد العزيز'],
  ['إيمان أحمد', 'ايمان احمد'],
  ['طارق رمضان', 'طارق رمضان'],
  ['زينب علي', 'زينب على'],
  ['محمود سيد', 'محمود سيد'],
  ['أمل حسن', 'امل حسن'],
  ['سامي عبد الله', 'سامي عبد الله'],
  ['رنا مصطفى', 'رنا مصطفي'],
  ['هاني شريف', 'هاني شريف'],
  ['دينا خالد', 'دينا خالد'],
  ['جمال سعيد', 'جمال سعيد'],
  ['سعيد حسن', 'سعيد حسن'],
  ['عادل رمضان', 'عادل رمضان'],
  ['أشرف علي', 'اشرف علي'],
  ['ماجد حسن', 'ماجد حسن'],
  ['وليد جمال', 'وليد جمال']
];

const GARBAGE: string[] = [
  'كزخثط', 'مبعبع', 'سسسس', 'خرطوم', 'بطيخ',
  'قققق', 'زززز', 'هبهبه', 'طعطع', 'مشمش',
  'كزخثط مبعبع', 'سسسس قققق', 'بطيخ خرطوم',
  'أحمد كزخثط', 'مبعبع محمد'
];

test('KNOWN LIMITATION: an OCR error that lands on ANOTHER real name cannot be caught by a dictionary alone', () => {
  // حسن misread as حسين, or شريف حسن misread as شريف حسين: the misreading
  // IS a valid name, so the dictionary (correctly) leaves it alone. This is
  // exactly what the dual-engine cross-check (Paddle primary, Tesseract
  // second) must catch in the integration track — when the engines disagree,
  // the field goes to review even though each reading looks valid alone.
  assert.equal(correctNameField('حسين علي', 0.9).value, 'حسين علي');
  assert.equal(correctNameField('شريف حسين', 0.9).value, 'شريف حسين');
  assert.equal(correctNameField('حسين علي', 0.9).needsReview, false);
});

test('ACCURACY vs 90% benchmark (dictionary layer, simulated OCR errors)', () => {
  let ok = 0;
  let total = 0;
  const failures: string[] = [];

  for (const name of CLEAN) {
    total++;
    const f = correctNameField(name, 0.95);
    if (f.value === name && !f.needsReview) ok++;
    else failures.push(`clean ${name} -> ${JSON.stringify(f)}`);
  }
  for (const [truth, corrupted] of CORRUPTED) {
    total++;
    const f = correctNameField(corrupted, 0.9);
    if (f.value === truth && !f.needsReview) ok++;
    else failures.push(`corrupted ${corrupted} -> ${JSON.stringify(f)} (want ${truth})`);
  }
  for (const g of GARBAGE) {
    total++;
    const f = correctNameField(g, 0.9);
    if (f.needsReview && f.source === 'ocr') ok++;
    else failures.push(`garbage ${g} -> ${JSON.stringify(f)}`);
  }

  const accuracy = ok / total;
  console.log(
    `name-dictionary accuracy: ${ok}/${total} = ${(accuracy * 100).toFixed(1)}% ` +
      `(clean ${CLEAN.length}, corrupted ${CORRUPTED.length}, garbage ${GARBAGE.length})`
  );
  if (failures.length > 0) console.log('failures:\n' + failures.join('\n'));
  assert.ok(accuracy >= 0.9, `accuracy ${(accuracy * 100).toFixed(1)}% is below the 90% benchmark`);
});

test('Name track 2026-12-05: nisba / terminal-letter forms are never "corrected" to their base', () => {
  // A nisba form (e.g. "حسني") is a different name from its base
  // ("حسن") — the dictionary once "corrected" the derived form to the
  // base, so even a correct engine reading came out wrong. A word that
  // is exactly the canonical + a terminal ي/ه is a real derived form;
  // keep it as-is.
  assert.equal(correctNameField('أحمد محمد حسني علي', 0.9).value, 'أحمد محمد حسني علي');
  assert.equal(correctNameField('عبده أحمد حسن', 0.9).value, 'عبده أحمد حسن');
  assert.equal(correctNameField('حسيني محمد علي', 0.9).value, 'حسيني محمد علي');
  assert.equal(findClosestDictionaryName('حسني')?.corrected, 'حسني');
  // The base itself still corrects normally (no terminal letter added).
  assert.equal(correctNameField('حسن أحمد علي', 0.9).value, 'حسن أحمد علي');
});
