// Unit tests for the name-composition track (2026-12-05): first-token
// cross-engine composition + dictionary-confirmed compound join + the
// zone-name guard's compound/extension consistency. Pure merge /
// extraction logic — no OCR engines run here. All person names are
// invented TEST data (common names in synthetic combinations — never
// real personal data).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyCompoundJoin,
  mergeNameField,
  type ZoneEngineText
} from '../server/services/ocrZones.ts';
import {
  compoundPartsOf,
  findClosestDictionaryName,
  isCompoundJoinedName,
  isExactDictionaryWord
} from '../server/services/nameDictionary.ts';
import { zoneNameMayReplaceWholePage } from '../server/services/ocrService.ts';

const PADDLE = (text: string, confidence = 92): ZoneEngineText => ({ text, confidence });
const TESS = (text: string, confidence = 88): ZoneEngineText => ({ text, confidence });

// ---------------------------------------------------------------------------
// First-token cross-engine composition
// ---------------------------------------------------------------------------

test('composition: one engine drops the first name initial, the other reads it — longer form + better rest wins, flagged', () => {
  // Paddle read the first name short ("حمد") with the full rest; Tesseract
  // read the full first name ("محمد") with the same rest. The composed
  // name takes the longer first token and the (identical) rest.
  const m = mergeNameField(PADDLE('حمد سعيد علي حسن'), TESS('محمد سعيد علي حسن'));
  assert.equal(m.value, 'محمد سعيد علي حسن');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

test('composition: WA0016 pattern — Paddle has the rest, Tesseract has the first name, the other rest is garbage', () => {
  // Paddle zone: first-name line "حمد" + rest line "سعيد علي حسن".
  // Tesseract zone: first name "محمد" + a glued address fragment
  // ("الكلحشرق") as the rest. The composition takes "محمد" from
  // Tesseract and the rest from Paddle (the only dictionary-plausible
  // rest) — neither engine alone read the full correct name.
  const m = mergeNameField(PADDLE('حمد\nسعيد علي حسن'), TESS('محمد\nالكلحشرق'));
  assert.equal(m.value, 'محمد سعيد علي حسن');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

test('composition: does NOT fire when the longer first token is not a real name', () => {
  // "زحمد" is one letter longer than "حمد" but is not a dictionary word
  // (and the dictionary cannot correct it — ambiguous). The rule must
  // not compose a first name that is not a real name: the primary value
  // stands at half confidence, flagged.
  const m = mergeNameField(PADDLE('حمد سعيد علي حسن'), TESS('زحمد سعيد علي حسن'));
  assert.equal(m.value, 'حمد سعيد علي حسن');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

test('composition: does NOT fire when both rests are garbage', () => {
  // Both engines read the first name (short vs full) but neither rest is
  // a real name fragment — composing a first name onto garbage would
  // manufacture a name. The primary value stands.
  const m = mergeNameField(PADDLE('حمد الكلحشرق'), TESS('محمد الكلحشرق'));
  assert.equal(m.value, 'حمد الكلحشرق');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

test('composition: does NOT fire for a two-plausible-names disagreement (حسن vs حسين — the never-flip rule)', () => {
  // "حسن" and "حسين" differ by more than a leading letter (the longer
  // does not end with the shorter), so the composition rule does not
  // apply — the existing never-flip behaviour stands.
  const m = mergeNameField(PADDLE('حسن محمد علي'), TESS('حسين محمد علي'));
  assert.equal(m.value, 'حسن محمد علي');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

// ---------------------------------------------------------------------------
// Dictionary-confirmed compound join
// ---------------------------------------------------------------------------

test('join: split pair joins when the other engine read it joined (clean evidence)', () => {
  const m = mergeNameField(PADDLE('عمر شمس الدين علي'), TESS('عمر شمسالدين علي'));
  assert.equal(m.value, 'عمر شمسالدين علي');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

test('join: split pair joins when the other engine read the joined form with a correctable misread', () => {
  // Tesseract read "زمسالدين" (ش misread as ز) — the dictionary corrects
  // it to the compound "شمسالدين" at distance 1, which is the evidence
  // the join needs. Without the correction the joined form would never
  // be seen in the raw text.
  const m = mergeNameField(PADDLE('عمر شمس الدين علي'), TESS('عمر زمسالدين علي'));
  assert.equal(m.value, 'عمر شمسالدين علي');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

test('join: agreed split reading stands (no joined evidence anywhere)', () => {
  const m = mergeNameField(PADDLE('عمر شمس الدين علي'), TESS('عمر شمس الدين علي'));
  assert.equal(m.value, 'عمر شمس الدين علي');
  assert.equal(m.engineAgreement, 'agree');
});

test('join: no joined evidence — a disagreement on another word does not trigger a join', () => {
  const m = mergeNameField(PADDLE('عمر شمس الدين علي'), TESS('عمر شمس الدين سعيد'));
  assert.equal(m.value, 'عمر شمس الدين علي');
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'disagree');
});

test('applyCompoundJoin: direct unit tests', () => {
  assert.equal(
    applyCompoundJoin('عمر شمس الدين علي', ['عمر شمسالدين علي']),
    'عمر شمسالدين علي'
  );
  assert.equal(
    applyCompoundJoin('عمر شمس الدين علي', ['عمر شمس الدين علي']),
    'عمر شمس الدين علي'
  );
  assert.equal(
    applyCompoundJoin('عمر شمس الدين علي', ['عمر زمسالدين علي']),
    'عمر شمسالدين علي'
  );
  assert.equal(
    applyCompoundJoin('عمر نور الدين علي', ['عمر نورالدين علي']),
    'عمر نورالدين علي'
  );
  assert.equal(
    applyCompoundJoin('محمد أحمد علي', ['محمد أحمد علي']),
    'محمد أحمد علي'
  );
  assert.equal(applyCompoundJoin('محمد', ['محمد']), 'محمد');
});

// ---------------------------------------------------------------------------
// Dictionary helpers (the evidence the two rules above rely on)
// ---------------------------------------------------------------------------

test('dictionary: misread joined compound corrects to the compound', () => {
  assert.equal(findClosestDictionaryName('زورالدين')?.corrected, 'نورالدين');
  assert.equal(findClosestDictionaryName('زمسالدين')?.corrected, 'شمسالدين');
});

test('dictionary: exact-word check distinguishes real names from misreads', () => {
  assert.equal(isExactDictionaryWord('محمد'), true);
  assert.equal(isExactDictionaryWord('حمد'), true);
  assert.equal(isExactDictionaryWord('نورالدين'), true);
  assert.equal(isExactDictionaryWord('زورالدين'), false);
  assert.equal(isExactDictionaryWord(''), false);
});

test('dictionary: compound parts', () => {
  assert.deepEqual(compoundPartsOf('نورالدين'), ['نور', 'الدين']);
  assert.deepEqual(compoundPartsOf('عبدالله'), ['عبد', 'الله']);
  assert.equal(compoundPartsOf('محمد'), null);
  assert.equal(isCompoundJoinedName('شمسالدين'), true);
  assert.equal(isCompoundJoinedName('شمس'), false);
});

// ---------------------------------------------------------------------------
// Guard consistency: the guard must accept what the merge produces
// ---------------------------------------------------------------------------

test('guard: joined zone name may replace a split whole-page name (compound-aware)', () => {
  assert.equal(zoneNameMayReplaceWholePage('عمر شمسالدين علي', 'عمر شمس الدين علي'), true);
  assert.equal(zoneNameMayReplaceWholePage('عمر شمس الدين علي', 'عمر شمسالدين علي'), true);
});

test('guard: composed zone name may replace a whole-page name whose first token is the short form', () => {
  // The whole-page reading dropped the first name's initial ("حمد");
  // the zone's composed name has the full form ("محمد"). Same
  // one-letter-extension relation as the composition rule, both real
  // names — the guard must not discard a composition it legitimises.
  assert.equal(zoneNameMayReplaceWholePage('محمد سعيد علي حسن', 'حمد سعيد علي حسن'), true);
});

test('guard: a genuinely different first name still blocks replacement', () => {
  assert.equal(zoneNameMayReplaceWholePage('محمد سعيد علي حسن', 'حسين سعيد علي حسن'), false);
});
