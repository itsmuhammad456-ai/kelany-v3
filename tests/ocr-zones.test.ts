// Unit tests for the zone-directed OCR module (server/services/ocrZones.ts).
// Pure merge / extraction logic — no OCR engines run here (live engine
// tests live in tests/ocr-dual-engine.test.ts). All person names are
// invented TEST data. Note the dictionary (591 names) does NOT contain
// "اختبار", so a fixture name ending in اختبار always comes back with
// needsReview=true even on dual-engine agreement — that is the specified
// strict behaviour, asserted below.
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  EGY_ID_FRONT_ZONES,
  EGY_ID_FRONT_STRIP_ZONE,
  cropZone,
  orientedBuffer,
  mapZoneToFlattened,
  extractNameFromZoneText,
  extractNumberCandidates,
  mergeNameField,
  mergeNumberField,
  mergeBackMaritalFields,
  resolveNameDispute,
  type DigitReadSummary,
  type ZoneEngineText
} from '../server/services/ocrZones.ts';
import { normalizeName } from '../server/services/nameDictionary.ts';

const PADDLE = (text: string, confidence = 92): ZoneEngineText => ({ text, confidence });
const TESS = (text: string, confidence = 88): ZoneEngineText => ({ text, confidence });
const READER = (number: string | null, confidence = 75): DigitReadSummary => ({
  number,
  confidence,
  dobPrefix: number ? number.slice(0, 7) : null,
  dobKnown: number ? 7 : 0,
  dobMismatch: false,
  meanMse: 0.05,
  agree: 14,
  gateReason: number ? '' : 'no 14-digit row found'
});

// The fixture-01 ID (synthetic test data, from the truth JSON).
const FIXTURE_ID = '29205150102316';

// A second structurally valid synthetic number, distinct from FIXTURE_ID
// (never a real person's number) — the "different valid number" the
// merge tests below disagree against.
const OTHER_ID = '29902030100010';

test('zones: name zone is inside the card and excludes the photo box', () => {
  const z = EGY_ID_FRONT_ZONES.name;
  assert.ok(z.x >= 0.33, 'photo box (x < 0.33) must be outside the name zone');
  assert.ok(z.x + z.width <= 1 && z.y + z.height <= 1);
  assert.ok(z.y < 0.26, 'zone must start above the fixture name line (y 0.26)');
  assert.ok(z.y + z.height >= 0.45, 'zone must cover the real-card rest-of-name line (y ~0.43)');
  assert.ok(EGY_ID_FRONT_STRIP_ZONE.y === 0.55, 'strip zone documents the cropIdStripBand bounds');
});

test('cropZone: crops the name zone (no upscaling, like the other OCR crops)', async () => {
  const src = await sharp({
    create: { width: 1600, height: 1000, channels: 3, background: { r: 250, g: 248, b: 240 } }
  })
    .png()
    .toBuffer();
  // Zone is 0.64 x 0.35 of 1600x1000 = 1024x350 (height raised 0.30 ->
  // 0.35 on 2026-12-05: the rest-of-name line was cut mid-glyph at the
  // bottom on real-20 WA0002); withoutEnlargement keeps it at native
  // size (a larger source is resized to width 1600).
  const out = await cropZone(src, EGY_ID_FRONT_ZONES.name);
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 1024);
  assert.equal(meta.height, 350);

  const big = await sharp({
    create: { width: 3200, height: 2000, channels: 3, background: { r: 250, g: 248, b: 240 } }
  })
    .png()
    .toBuffer();
  const outBig = await cropZone(big, EGY_ID_FRONT_ZONES.name);
  const metaBig = await sharp(outBig).metadata();
  assert.equal(metaBig.width, 1600);
  // 0.35 zone on a 3200x2000 source: 700px tall, resized to width 1600
  // -> ~547px (was ~469 at the old 0.30 height).
  assert.ok((metaBig.height ?? 0) > 500 && (metaBig.height ?? 0) < 600, `height ${metaBig.height}`);
});

test('extractNameFromZoneText: Paddle-style fully glued name is split on dictionary words', () => {
  // Live regression (fixture 01): Paddle returns the name with all
  // spaces dropped, plus a stray one-letter 'ع' line. Both must be
  // handled — the glue split, the fragment never prepended.
  const text = ['الاسم', 'ع', 'أحمدمحمدعلياختبار', 'تاريخالميلاد', '1992-05-15'].join('\n');
  assert.equal(extractNameFromZoneText(text), 'أحمد محمد علي اختبار');
});

test('extractNameFromZoneText: Tesseract-style partial glue is repaired', () => {
  assert.equal(extractNameFromZoneText('الاسم\nاحمد محمد علىاختبار'), 'احمد محمد علي اختبار');
});

test('splitGluedNameWords: multi-way glues split, real single names stay whole', async () => {
  const { splitGluedNameWords } = await import('../server/services/nameDictionary.ts');
  assert.deepEqual(splitGluedNameWords('احمدمحمدعلياختبار'), ['أحمد', 'محمد', 'علي', 'اختبار']);
  assert.deepEqual(splitGluedNameWords('محمدعلي'), ['محمد', 'علي']);
  assert.deepEqual(splitGluedNameWords('السيدالاحمر'), ['السيد', 'الاحمر']);
  // Single-name guard (2026-12-05): a token that starts with a LONG
  // dictionary name (5 letters) leaving only a 1-2 letter tail is a
  // single (unlisted) name, NOT a glue — even when a shorter prefix
  // would split it. 'احبابيل' starts with 'احباب' (leaves 'يل') but
  // would split as 'احب' + 'ابيل' at the 3-letter boundary without
  // the guard. (Synthetic token built from dictionary pieces.)
  assert.deepEqual(splitGluedNameWords('احبابيل'), ['احبابيل']);
  for (const single of ['عبدالله', 'ابراهيم', 'حسني', 'علياء', 'عبدالمنعم', 'عابدين', 'بدوى', 'عبدالعزيز']) {
    assert.deepEqual(splitGluedNameWords(single), [single], `${single} must never split`);
  }
});

test('extractNameFromZoneText: fixture-style single line with label', () => {
  assert.equal(extractNameFromZoneText('الاسم\nأحمد محمد علي حسن'), 'أحمد محمد علي حسن');
  assert.equal(extractNameFromZoneText('الاسم: أحمد محمد علي حسن'), 'أحمد محمد علي حسن');
});

test('extractNameFromZoneText: best line already starting with the first name is not duplicated', () => {
  // Zone lines 'محمد' + 'محمد حسين محمد' must compose to 'محمد حسين محمد',
  // not 'محمد محمد حسين محمد' (whole-page parser had the same duplication).
  assert.equal(extractNameFromZoneText('محمد\nمحمد حسين محمد'), 'محمد حسين محمد');
  // A genuinely distinct first name is still prepended.
  assert.equal(extractNameFromZoneText('حاتم\nمهدي عبدالعزيز دخيل'), 'حاتم مهدي عبدالعزيز دخيل');
});

test('extractNameFromZoneText: real-card two lines (first name + rest) join', () => {
  // Invented test names in the first+rest layout of the old card.
  assert.equal(extractNameFromZoneText('أحمد\nمحمد علي حسن'), 'أحمد محمد علي حسن');
  assert.equal(extractNameFromZoneText('الاسم الاول\nأحمد\nباقي الاسم\nمحمد علي حسن'), 'أحمد محمد علي حسن');
});

test('extractNameFromZoneText: "الاسم الاول" label never leaks "الاول" as a name', () => {
  assert.equal(extractNameFromZoneText('الاسم الاول\nمحمود'), 'محمود');
  assert.equal(extractNameFromZoneText('الاسم الاول'), '');
});

test('extractNameFromZoneText: DOB label/value and address lines are filtered', () => {
  const text = [
    'الاسم',
    'أحمد محمد علي حسن',
    'تاريخ الميلاد',
    '1992-05-15',
    'العنوان',
    '١٢ شارع الاختبار، حي التجربة، القاهرة'
  ].join('\n');
  assert.equal(extractNameFromZoneText(text), 'أحمد محمد علي حسن');
});

test('extractNameFromZoneText: labels and digits only -> empty', () => {
  assert.equal(extractNameFromZoneText('الاسم\nتاريخ الميلاد\n1992-05-15'), '');
});

test('extractNumberCandidates: Western + Eastern digits, structure-valid first', () => {
  assert.deepEqual(extractNumberCandidates(`foo\n${FIXTURE_ID}\nbar`), [FIXTURE_ID]);
  assert.deepEqual(extractNumberCandidates('٢٩٢٠٥١٥٠١٠٢٣١٦'), [FIXTURE_ID]);
  // Same-line fragments join to one candidate.
  assert.deepEqual(extractNumberCandidates('2920 5150 1023 16'), [FIXTURE_ID]);
  // A structurally-invalid 14-digit run is returned only when nothing valid exists.
  assert.deepEqual(extractNumberCandidates('29999999999999'), ['29999999999999']);
  assert.deepEqual(extractNumberCandidates('no digits here'), []);
});

test('mergeNameField: agreement -> dual-agree, high confidence, no review', () => {
  const m = mergeNameField(PADDLE('الاسم\nأحمد محمد علي حسن'), TESS('الاسم\nأحمد محمد علي حسن'));
  assert.equal(m.value, 'أحمد محمد علي حسن');
  assert.equal(m.source, 'dual-agree');
  assert.equal(m.engineAgreement, 'agree');
  assert.ok(m.confidence >= 90 && m.confidence <= 98, `conf ${m.confidence}`);
  assert.equal(m.needsReview, false);
});

test('mergeNameField: agreement on a dictionary-miss name still needs review', () => {
  // "زعبور" is not a dictionary word (verified miss against the
  // expanded dictionary): both engines agree, but the dictionary
  // cannot vouch for the name, so review stays on. The value is the
  // RAW engine reading (hamza kept) — the dictionary's normalised
  // spelling is used for matching only, never imposed on the displayed
  // value when no correction was applied.
  // (The old fixture token "اختبار" stopped being a miss when the
  // dictionary expansion added "اختيار" — 0.5 away, a confusable
  // ب/ي substitution — so the merge now correctly corrects it.
  // "زعبور" is the replacement miss token.)
  const m = mergeNameField(PADDLE('أحمد محمد علي زعبور'), TESS('أحمد محمد علي زعبور'));
  assert.equal(m.value, 'أحمد محمد علي زعبور');
  assert.equal(m.engineAgreement, 'agree');
  assert.equal(m.needsReview, true);
});

test('mergeNameField: two plausible real names disagreeing -> Paddle kept, review, never flipped', () => {
  // حسن vs حسين: both are real dictionary names. The dictionary
  // cannot resolve this; only the disagreement routes it to review.
  const m = mergeNameField(PADDLE('حسن محمد علي'), TESS('حسين محمد علي'));
  assert.equal(m.value, 'حسن محمد علي', 'primary value kept, never replaced by the secondary');
  assert.equal(m.engineAgreement, 'disagree');
  assert.equal(m.needsReview, true);
  assert.ok(m.confidence < 60, `conf ${m.confidence} (halved)`);
});

test('mergeNameField: agree-only returns empty on disagreement', () => {
  const m = mergeNameField(PADDLE('حسن محمد علي'), TESS('حسين محمد علي'), { primary: 'agree-only' });
  assert.equal(m.value, '');
  assert.equal(m.engineAgreement, 'disagree');
  assert.equal(m.needsReview, true);
});

test('mergeNameField: tesseract-primary mirror (measurement variant)', () => {
  const m = mergeNameField(PADDLE('حسن محمد علي'), TESS('حسين محمد علي'), { primary: 'tesseract' });
  assert.equal(m.value, 'حسين محمد علي');
  assert.equal(m.engineAgreement, 'disagree');
  assert.equal(m.needsReview, true);
});

test('mergeNameField: primary silent, secondary read -> secondary at 0.7x, review', () => {
  const m = mergeNameField(PADDLE('الاسم'), TESS('أحمد محمد علي حسن'));
  assert.equal(m.value, 'أحمد محمد علي حسن');
  // Exact dictionary match: the source is 'dictionary' (the name was
  // validated against the dictionary), not the raw engine name.
  assert.equal(m.source, 'dictionary');
  assert.equal(m.engineAgreement, 'single');
  assert.equal(m.needsReview, true);
  assert.ok(m.confidence < 70, `conf ${m.confidence}`);
});

test('mergeNameField: both silent -> empty, review', () => {
  const m = mergeNameField(PADDLE(''), TESS(''));
  assert.equal(m.value, '');
  assert.equal(m.confidence, 0);
  assert.equal(m.needsReview, true);
  assert.equal(m.engineAgreement, 'single');
});

test('mergeNameField: dictionary near-miss is corrected before the cross-check', () => {
  // على (with alef maksura) is Tesseract's ي/ى confusion for علي.
  const m = mergeNameField(PADDLE('أحمد محمد على حسن'), TESS('أحمد محمد علي حسن'));
  assert.equal(m.value, 'أحمد محمد علي حسن');
  assert.equal(m.engineAgreement, 'agree');
});

test('mergeNameField: single-word result is always flagged (a line was missed)', () => {
  const m = mergeNameField(PADDLE('أحمد'), TESS('أحمد'));
  assert.equal(m.value, 'أحمد');
  assert.equal(m.needsReview, true);
  assert.ok(m.confidence <= 65, `conf ${m.confidence}`);
});

test('mergeNumberField: reader primary, engines agree -> digit-reader, agree', () => {
  const m = mergeNumberField(READER(FIXTURE_ID), FIXTURE_ID, FIXTURE_ID);
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.source, 'digit-reader');
  assert.equal(m.engineAgreement, 'agree');
  assert.equal(m.confidence, 75);
  assert.equal(m.needsReview, true, 'reader values always need review (confidence caps at 80)');
});

test('mergeNumberField: reader primary, engine reads a different valid number -> disagree, reader kept', () => {
  const other = OTHER_ID; // structurally valid synthetic-style number
  const m = mergeNumberField(READER(FIXTURE_ID), other, null);
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.engineAgreement, 'disagree');
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: reader abstains, engines agree -> candidate, never auto-accepted (digit-reader measurement variant)', () => {
  const m = mergeNumberField(READER(null), FIXTURE_ID, FIXTURE_ID, { primary: 'digit-reader' });
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.source, 'dual-agree');
  assert.equal(m.confidence, 60);
  assert.equal(m.engineAgreement, 'agree');
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: reader abstains, engines disagree -> no value taken (digit-reader measurement variant)', () => {
  const other = OTHER_ID;
  const m = mergeNumberField(READER(null), FIXTURE_ID, other, { primary: 'digit-reader' });
  assert.equal(m.value, '');
  assert.equal(m.engineAgreement, 'disagree');
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: digit-reader-paddle (production default) — reader abstains, Paddle valid + Tesseract different -> Paddle candidate', () => {
  const other = OTHER_ID;
  const m = mergeNumberField(READER(null), FIXTURE_ID, other);
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.source, 'paddle');
  assert.equal(m.confidence, 50);
  assert.equal(m.engineAgreement, 'single');
  assert.equal(m.needsReview, true, 'engine fallback is never auto-accepted');
});

test('mergeNumberField: digit-reader-paddle — reader abstains, Tesseract only -> empty (Tesseract never votes on the number)', () => {
  const m = mergeNumberField(READER(null), null, FIXTURE_ID);
  assert.equal(m.value, '');
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: digit-reader-paddle — reader present, Tesseract disagrees but Paddle silent -> reader kept, agreement single (not disagree)', () => {
  const other = OTHER_ID;
  const m = mergeNumberField(READER(FIXTURE_ID), null, other);
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.source, 'digit-reader');
  assert.equal(m.engineAgreement, 'single', 'a Tesseract fragment is not a disagreement');
});

test('mergeNumberField: digit-reader-only — reader abstains -> empty even when both engines agree', () => {
  const m = mergeNumberField(READER(null), FIXTURE_ID, FIXTURE_ID, { primary: 'digit-reader-only' });
  assert.equal(m.value, '');
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: paddle variant never returns a Tesseract number', () => {
  const m = mergeNumberField(READER(null), null, FIXTURE_ID, { primary: 'paddle' });
  assert.equal(m.value, '');
});

test('mergeNumberField: tesseract variant never returns a Paddle number', () => {
  const m = mergeNumberField(READER(null), FIXTURE_ID, null, { primary: 'tesseract' });
  assert.equal(m.value, '');
});

test('mergeNumberField: reader abstains, engines disagree, paddle-primary -> paddle value', () => {
  const other = OTHER_ID;
  const m = mergeNumberField(READER(null), FIXTURE_ID, other, { primary: 'paddle' });
  assert.equal(m.value, FIXTURE_ID);
  assert.equal(m.source, 'paddle');
  assert.equal(m.confidence, 45);
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: agree-only with a single engine reading -> empty', () => {
  const m = mergeNumberField(READER(null), FIXTURE_ID, null, { primary: 'agree-only' });
  assert.equal(m.value, '');
  assert.equal(m.engineAgreement, 'single');
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: DOB cross-check vetoes an engine candidate', () => {
  // The candidate's first 7 digits (2920515) do not match the known DOB prefix.
  const m = mergeNumberField(READER(null), FIXTURE_ID, FIXTURE_ID, { dobPrefix: '2990101' });
  assert.equal(m.value, '');
  assert.equal(m.needsReview, true);
});

test('mergeNumberField: structurally-invalid engine numbers are ignored', () => {
  const m = mergeNumberField(READER(null), '29999999999999', '29999999999999');
  assert.equal(m.value, '');
  assert.equal(m.needsReview, true);
});

test('resolveNameDispute: agreement is not a dispute -> zone stands', () => {
  const merged = mergeNameField(PADDLE('خالد أحمد محمود اختبار'), TESS('خالد أحمد محمود اختبار'));
  assert.equal(merged.engineAgreement, 'agree');
  assert.equal(
    resolveNameDispute({ wholePage: 'خالد أحمد محمود اختبار', merged, secondary: 'خالد أحمد محمود اختبار' }),
    'zone'
  );
});

test('resolveNameDispute: whole-page equals secondary -> whole-page (2-vs-1 against the primary)', () => {
  const merged = mergeNameField(PADDLE('خالد أحمد محمود خطأ'), TESS('خالد أحمد محمود اختبار'));
  assert.equal(merged.engineAgreement, 'disagree');
  assert.equal(
    resolveNameDispute({ wholePage: 'خالد أحمد محمود اختبار', merged, secondary: 'خالد أحمد محمود اختبار' }),
    'whole-page'
  );
});

test('resolveNameDispute: whole-page differs from secondary -> zone primary stands', () => {
  const merged = mergeNameField(PADDLE('خالد أحمد محمود اختبار'), TESS('خالد أحمد محمود خطأ'));
  assert.equal(merged.engineAgreement, 'disagree');
  assert.equal(
    resolveNameDispute({ wholePage: 'خالد أحمد محمود آخر', merged, secondary: 'خالد أحمد محمود خطأ' }),
    'zone'
  );
});

test('resolveNameDispute: one-word secondary agreement is not evidence -> zone stands', () => {
  const merged = mergeNameField(PADDLE('خالد أحمد محمود خطأ'), TESS('خالد'));
  assert.equal(merged.engineAgreement, 'disagree');
  assert.equal(
    resolveNameDispute({ wholePage: 'خالد أحمد محمود اختبار', merged, secondary: 'خالد' }),
    'zone'
  );
});

test('resolveNameDispute: empty whole-page or secondary -> zone stands', () => {
  const merged = mergeNameField(PADDLE('خالد أحمد محمود خطأ'), TESS('خالد أحمد محمود اختبار'));
  assert.equal(resolveNameDispute({ wholePage: '', merged, secondary: 'خالد أحمد محمود اختبار' }), 'zone');
  assert.equal(resolveNameDispute({ wholePage: 'خالد أحمد محمود اختبار', merged, secondary: '' }), 'zone');
});

test('mergeBackMaritalFields: dual-agree on متزوجة + husband name', () => {
  const wife = ['الحالة الاجتماعية: متزوجة', 'اسم الزوج: احمد محمد علي حسن'].join('\n');
  const m = mergeBackMaritalFields(wife, wife);
  assert.equal(m.maritalStatus.value, 'متزوجة');
  assert.equal(m.maritalStatus.engineAgreement, 'agree');
  assert.equal(m.maritalStatus.source, 'dual-agree');
  assert.equal(m.husbandName.value, 'احمد محمد علي حسن');
  assert.equal(m.husbandName.engineAgreement, 'agree');
});

test('mergeBackMaritalFields: disagreement keeps Paddle at half confidence, review', () => {
  const p = ['الحالة الاجتماعية: متزوجة', 'اسم الزوج: احمد محمد علي حسن'].join('\n');
  const t = ['الحالة الاجتماعية: متزوجة', 'اسم الزوج: حسين محمد علي حسن'].join('\n');
  const m = mergeBackMaritalFields(p, t);
  assert.equal(m.husbandName.value, 'احمد محمد علي حسن');
  assert.equal(m.husbandName.engineAgreement, 'disagree');
  assert.equal(m.husbandName.needsReview, true);
  assert.ok(m.husbandName.confidence <= 50, `conf ${m.husbandName.confidence}`);
});

test('mergeBackMaritalFields: agreed absence (أعزب) is agree, no review', () => {
  const single = 'الحالة الاجتماعية: أعزب';
  const m = mergeBackMaritalFields(single, single);
  assert.equal(m.maritalStatus.value, 'أعزب');
  assert.equal(m.husbandName.value, '');
  assert.equal(m.husbandName.engineAgreement, 'agree');
  assert.equal(m.husbandName.needsReview, false);
});

test('cropZone: tiny image still crops (bounds clamped to >=1px)', async () => {
  const empty = await sharp({
    create: { width: 10, height: 10, channels: 3, background: { r: 255, g: 255, b: 255 } }
  })
    .png()
    .toBuffer();
  const out = await cropZone(empty, EGY_ID_FRONT_ZONES.name);
  const meta = await sharp(out).metadata();
  assert.ok((meta.width ?? 0) <= 1600);
});

test('Name track 2026-12-05: header label remainder never becomes a name candidate', () => {
  // Real-20 WA0002: "بطاقة تحقيق الشخصية" in the zone left "تحقيق
  // الشخص" as a fake 2-word candidate that outscored the real 1-word
  // first name. Header/field labels drop the whole line now.
  assert.equal(extractNameFromZoneText('بطاقة تحقيق الشخصية\nأحمد محمد علي حسن'), 'أحمد محمد علي حسن');
  assert.equal(extractNameFromZoneText('بطاقة تحقيق الشخصية'), '');
  assert.equal(extractNameFromZoneText('المهنة: مهندس\nأحمد محمد علي'), 'أحمد محمد علي');
  assert.equal(extractNameFromZoneText('جمهورية مصر العربية\nأحمد محمد علي'), 'أحمد محمد علي');
});

test('Name track 2026-12-05: garbage symbol line never outscores the real name', () => {
  // Fixture 01 with the taller zone (y 0.20-0.55): Tesseract reads the
  // synthetic watermark as Arabic-looking glyphs with | " « + symbols.
  // The largest-block scoring must not pick that line over the name.
  const text = 'أحمد محمد علي اختبار\nلاس اع إلده ي. أ دا لاس ىب اث |إل""«ام+';
  assert.equal(extractNameFromZoneText(text), 'أحمد محمد علي اختبار');
});

test('Name track 2026-12-05: bare governorate address never joins the zone name', () => {
  // The taller zone (y 0.20-0.55) can pull an address line in; the
  // strengthened address filter must keep it out of the append join.
  assert.equal(
    extractNameFromZoneText('أحمد\nمحمد علي حسن\nأول قنا -قنا'),
    'أحمد محمد علي حسن'
  );
  assert.equal(
    extractNameFromZoneText('أحمد\nمحمد علي حسن\nمركز نجع حمادي -قنا'),
    'أحمد محمد علي حسن'
  );
});

test('Name track 2026-12-05: merge containment — fuller secondary wins, still flagged', () => {
  // Real-20 WA0012: Paddle's zone read is the truncated first name
  // only ("أحمد"), Tesseract's is the full name. The secondary contains
  // every primary token and has more, so the fuller reading is taken —
  // but the engines did disagree, so review stays on.
  const m = mergeNameField(PADDLE('أحمد'), TESS('أحمد محمد علي حسن'));
  assert.equal(normalizeName(m.value), normalizeName('أحمد محمد علي حسن'));
  assert.equal(m.engineAgreement, 'disagree');
  assert.equal(m.needsReview, true);
});

test('Name track 2026-12-05: merge containment does NOT fire on different names', () => {
  // حسن vs حسين: neither contains the other's tokens — the primary
  // stands (existing behaviour, pinned here so the containment rule
  // cannot flip a genuine disagreement).
  const m = mergeNameField(PADDLE('حسن محمد علي'), TESS('حسين محمد علي'));
  assert.equal(m.value, 'حسن محمد علي');
  assert.equal(m.engineAgreement, 'disagree');
  assert.equal(m.needsReview, true);
});

/* ---- Zones mapping: EXIF orientation (zones track, 2026-12-06) ----
 * The receptionist draws boxes on the ORIENTED photo the browser shows;
 * the server must crop the same region of the oriented pixels. The old
 * cropZone measured the rect in STORED dimensions and applied it AFTER
 * .rotate() — on an EXIF orientation-6 phone photo (stored 631x1000,
 * displayed 1000x631) the name box landed on the wrong side of the card
 * (pixel-proven: mean colour red instead of blue) and the number box
 * threw "bad extract area". Wide boxes masked the shift; tight boxes
 * exposed it — exactly the user's symptom. */
async function exif6Fixture(): Promise<Buffer> {
  // White left half / black right half (greyscale-safe: cropZone greyscales).
  const W = 1000, H = 631;
  const raw = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    const v = x < W / 2 ? 255 : 0;
    raw[i] = v; raw[i + 1] = v; raw[i + 2] = v;
  }
  const base = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg().toBuffer();
  // Stored rotated 90 deg CCW + orientation 6 (viewer rotates 90 CW back).
  return sharp(base).rotate(270).withMetadata({ orientation: 6 }).jpeg().toBuffer();
}

async function meanColour(buf: Buffer): Promise<{ r: number; g: number; b: number; w: number; h: number }> {
  const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  let r = 0, g = 0, b = 0;
  const n = info.width * info.height;
  for (let i = 0; i < data.length; i += 3) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
  return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n), w: info.width, h: info.height };
}

test('cropZone: EXIF orientation-6 photo crops the DISPLAYED region, not the stored one', async () => {
  const stored = await exif6Fixture();
  const sm = await sharp(stored).metadata();
  assert.equal(sm.orientation, 6);
  assert.equal(sm.width, 631);
  assert.equal(sm.height, 1000);
  // Left half as displayed is WHITE.
  const left = await cropZone(stored, { x: 0, y: 0, width: 0.5, height: 1 });
  const lc = await meanColour(left);
  assert.ok(lc.r > 200 && lc.g > 200 && lc.b > 200, `left half must be white, got r=${lc.r} g=${lc.g} b=${lc.b}`);
  assert.equal(lc.w, 500);
  // Default name zone (x 0.35-0.99, y 0.20-0.55 of the DISPLAYED 1000x631)
  // is 640x220 and mostly BLACK (right side).
  const name = await cropZone(stored, EGY_ID_FRONT_ZONES.name);
  const nc = await meanColour(name);
  assert.equal(nc.w, 640);
  assert.ok(nc.h >= 218 && nc.h <= 222, `name height ${nc.h}`);
  assert.ok(nc.r < 80 && nc.g < 80 && nc.b < 80, `name zone must be black-dominant, got r=${nc.r} g=${nc.g} b=${nc.b}`);
});

test('mapZoneToFlattened: axis-aligned quad maps a zone by scale+translate', () => {
  // Photo 1000x1000, card quad = rect x 0.10-0.90 / y 0.20-0.80, flat 800x600.
  // Photo point (0.20, 0.30) -> flat ((0.20-0.10)/0.80, (0.30-0.20)/0.60) = (0.125, 0.1667).
  const quad = [[0.1, 0.2], [0.9, 0.2], [0.9, 0.8], [0.1, 0.8]] as const;
  const m = mapZoneToFlattened({ x: 0.2, y: 0.3, width: 0.2, height: 0.1 }, quad as never, 1000, 1000, 800, 600);
  assert.ok(m, 'must map');
  assert.ok(Math.abs(m!.x - 0.125) < 0.001, `x ${m!.x}`);
  assert.ok(Math.abs(m!.y - 0.1667) < 0.001, `y ${m!.y}`);
  assert.ok(Math.abs(m!.width - 0.25) < 0.001, `w ${m!.width}`);
  assert.ok(Math.abs(m!.height - 0.1667) < 0.001, `h ${m!.height}`);
});

test('mapZoneToFlattened: full-quad zone maps to (nearly) the full flat card', () => {
  const quad = [[0.1, 0.2], [0.9, 0.2], [0.9, 0.8], [0.1, 0.8]] as const;
  const m = mapZoneToFlattened({ x: 0.1, y: 0.2, width: 0.8, height: 0.6 }, quad as never, 1000, 1000, 800, 600);
  assert.ok(m, 'must map');
  assert.ok(m!.x < 0.01 && m!.y < 0.01 && m!.width > 0.99 && m!.height > 0.99, JSON.stringify(m));
});

test('mapZoneToFlattened: skewed quad stays inside the flat card, null on bad input', () => {
  // Trapezoid (card tilted: top edge shorter, shifted right).
  const quad = [[0.2, 0.2], [0.8, 0.25], [0.9, 0.8], [0.1, 0.75]] as const;
  const m = mapZoneToFlattened({ x: 0.3, y: 0.4, width: 0.3, height: 0.2 }, quad as never, 1000, 1000, 800, 600);
  assert.ok(m, 'must map');
  assert.ok(m!.x >= 0 && m!.y >= 0 && m!.x + m!.width <= 1 && m!.y + m!.height <= 1, JSON.stringify(m));
  assert.ok(m!.width > 0.05 && m!.height > 0.05, JSON.stringify(m));
  assert.equal(mapZoneToFlattened({ x: 0.3, y: 0.4, width: 0.3, height: 0.2 }, quad as never, 0, 1000, 800, 600), null);
});

test('orientedBuffer: no-EXIF photo passes through byte-identical (digit reader pixels never change)', async () => {
  const plain = await sharp({
    create: { width: 800, height: 600, channels: 3, background: { r: 10, g: 20, b: 30 } }
  })
    .jpeg()
    .toBuffer();
  const out = await orientedBuffer(plain);
  assert.ok(out.equals(plain), 'must be the identical buffer, not a re-encode');
});

test('orientedBuffer: EXIF-6 photo comes back oriented, losslessly', async () => {
  const stored = await exif6Fixture();
  const out = await orientedBuffer(stored);
  const m = await sharp(out).metadata();
  assert.equal(m.width, 1000);
  assert.equal(m.height, 631);
  assert.ok(!m.orientation || m.orientation === 1, `orientation ${m.orientation}`);
  const c = await meanColour(out);
  // White left / black right survives the lossless orient (mean ~127).
  assert.ok(c.r > 110 && c.r < 145, `mean grey ${c.r}`);
});
