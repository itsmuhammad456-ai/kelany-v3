// Zone-name guard (depth-2 merge, 2026-12-04): the template-class track
// showed the front zone pass overwriting a CORRECT whole-page name with
// a TRUNCATED zone name on cut-off cards (front name 1/1/4/0 → 0/1/5/0
// once fronts were classified and the zone pass started running). The
// guard lets a zone name replace the whole-page name only when it
// agrees with it. All names below are hand-written synthetic values —
// never real personal data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { zoneNameMayReplaceWholePage } from '../server/services/ocrService.ts';

test('guard: identical zone and whole-page names may replace (no-op)', () => {
  assert.equal(zoneNameMayReplaceWholePage('محمد أحمد علي', 'محمد أحمد علي'), true);
});

test('guard: zone name containing every whole-page token may replace (fuller read)', () => {
  assert.equal(zoneNameMayReplaceWholePage('محمد أحمد علي حسن', 'محمد أحمد علي'), true);
});

test('guard: truncated zone name must NOT replace a longer whole-page name (the regression)', () => {
  // Cut-off card: the zone crop lost the last token(s) while the
  // whole-page reading got the full name right.
  assert.equal(zoneNameMayReplaceWholePage('محمد أحمد', 'محمد أحمد علي'), false);
  assert.equal(zoneNameMayReplaceWholePage('محمد', 'محمد أحمد علي'), false);
});

test('guard: same-length but different zone name must NOT replace', () => {
  assert.equal(zoneNameMayReplaceWholePage('علي حسن إبراهيم', 'محمد أحمد علي'), false);
});

test('guard: longer zone name missing whole-page tokens must NOT replace', () => {
  assert.equal(zoneNameMayReplaceWholePage('علي حسن إبراهيم سعيد', 'محمد أحمد علي'), false);
});

test('guard: empty whole-page name — zone stands (nothing to protect)', () => {
  assert.equal(zoneNameMayReplaceWholePage('محمد أحمد علي', ''), true);
});

test('guard: Latin names follow the same rule', () => {
  assert.equal(zoneNameMayReplaceWholePage('JOHN SMITH', 'JOHN MICHAEL SMITH'), false);
  assert.equal(zoneNameMayReplaceWholePage('JOHN MICHAEL SMITH', 'JOHN MICHAEL SMITH'), true);
  assert.equal(zoneNameMayReplaceWholePage('JOHN MICHAEL SMITH JR', 'JOHN MICHAEL SMITH'), true);
});

test('guard: mixed-script whole-page garbage must NOT block the zone (name track 2026-12-05)', () => {
  // A whole-page Tesseract name mixing Latin fragments with Arabic
  // ("aw! LAS محمد علي حسن") is OCR garbage, not a name. It must not
  // block the correct zone name.
  assert.equal(zoneNameMayReplaceWholePage('أحمد محمد علي حسن', 'aw! LAS محمد علي حسن'), true);
  // A single-script whole-page name is still protected (the guard's
  // original job): a truncated zone must not replace it.
  assert.equal(zoneNameMayReplaceWholePage('محمد أحمد', 'محمد أحمد علي حسن'), false);
  // A pure Latin name is not garbage either (passport Latin names).
  assert.equal(zoneNameMayReplaceWholePage('JOHN SMITH', 'JOHN MICHAEL SMITH'), false);
});

test('guard: symbol-carrying whole-page name must NOT block the zone', () => {
  assert.equal(zoneNameMayReplaceWholePage('أحمد محمد علي', 'محمد | حسين «علي»'), true);
});

test('guard: a glued whole-page token counts as its words (name-composition track, 2026-12-05)', () => {
  // The whole-page reading glued two name words into one token
  // ("اميراحمد"); the zone name has both words separately. The guard
  // must not block the fuller zone name over a spacing artifact.
  // (Production case: WA0016 whole-page "نصر اميراحمد" vs the composed
  // zone name — the guard blocked the correct composition until the
  // token comparison split glued tokens.)
  assert.equal(zoneNameMayReplaceWholePage('محمد نصر امير أحمد', 'نصر اميراحمد'), true);
  // Symmetric: a glued zone token counts as its words too.
  assert.equal(zoneNameMayReplaceWholePage('محمد نصر اميراحمد', 'محمد نصر امير أحمد'), true);
  // But a glued token that does NOT split into the zone's words still blocks.
  assert.equal(zoneNameMayReplaceWholePage('محمد نصر امير أحمد', 'نصر الكلحشرق'), false);
});
