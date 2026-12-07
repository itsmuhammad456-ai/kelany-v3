// Template classification (depth-2 track 3): score-based upgrade of a
// GENERIC text-only parse from pooled weak signals, plus the parse-level
// hint contract (hint never overrides a text anchor).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractTemplateSignals,
  mergeTemplateSignals,
  scoreTemplate
} from '../server/services/templateClassify.ts';
import { parseArabicOrEnglishIdText } from '../server/services/ocrService.ts';

// --- signal extraction -------------------------------------------------

test('signals: front-like text (header + name + address, no 14-digit number)', () => {
  const s = extractTemplateSignals(
    [
      'جمهورية مصر العربية',
      'بطاقة تحقيق شخصية',
      'محمد',
      'محمد حسين محمد',
      'شارع سعد زغلول',
      'أول أسوان - أسوان'
    ].join('\n')
  );
  assert.equal(s.hdrJumhuriya, true);
  assert.equal(s.hdrBitaqa, true);
  assert.equal(s.addrKw, true);
  assert.equal(s.arabicChars >= 30, true);
  assert.equal(s.latinChars, 0);
  assert.equal(s.arabicLinesMultiword >= 2, true);
  assert.equal(s.mrzLikeLines, 0);
  assert.equal(scoreTemplate(s).template, 'EGY_ID_FRONT');
});

test('signals: back-like text (sariya + marital + gender)', () => {
  const s = extractTemplateSignals(
    ['حاصل على ليسانس حقوق', 'ذكر مسلم متزوج', 'البطاقة سارية حتى 2033/07/07'].join('\n')
  );
  assert.equal(s.sariya, true);
  assert.equal(s.marital, true);
  assert.equal(s.hasil, true);
  assert.equal(scoreTemplate(s).template, 'EGY_ID_BACK');
});

test('signals: passport-like text (PASSPORT word + Surname label + MRZ line)', () => {
  const s = extractTemplateSignals(
    [
      'REPUBLIQUE FRANCAISE',
      'PASSEPORT',
      'Nom / Surname',
      'BAUER',
      'P<FRA<BAUER<<NATHALIE<COLETTE<<<<<<<<<<<<<<<<<<<<',
      '23CF285777FRA6306243F3302277<<<<<<<<<<<<<<04'
    ].join('\n')
  );
  assert.equal(s.passportWord, true);
  assert.equal(s.surnameLabel, true);
  assert.equal(s.mrzLikeLines, 2);
  assert.equal(scoreTemplate(s).template, 'PASSPORT_VISUAL');
});

test('signals: blank text scores GENERIC', () => {
  const s = extractTemplateSignals('');
  assert.equal(scoreTemplate(s).template, 'GENERIC');
  assert.equal(scoreTemplate(mergeTemplateSignals(s, s)).template, 'GENERIC');
});

test('signals: merge pools booleans and counts across passes', () => {
  const a = extractTemplateSignals('بطاقة تحقيق شخصية');
  const b = extractTemplateSignals('شارع سعد زغلول\nمحمد حسين محمد\nأول أسوان');
  const m = mergeTemplateSignals(a, b);
  assert.equal(m.hdrBitaqa, true);
  assert.equal(m.addrKw, true);
  assert.equal(m.arabicChars, a.arabicChars + b.arabicChars);
  assert.equal(scoreTemplate(m).template, 'EGY_ID_FRONT');
});

// --- precedence ----------------------------------------------------------

test('precedence: back-exclusive beats front signals on the same text', () => {
  // A back also prints "بطاقة" (in "البطاقة سارية حتى") — sariya must win.
  const s = extractTemplateSignals(
    ['بطاقة تحقيق شخصية', 'ذكر مسلم متزوج', 'البطاقة سارية حتى 2033/07/07'].join('\n')
  );
  assert.equal(s.hdrBitaqa, true);
  assert.equal(scoreTemplate(s).template, 'EGY_ID_BACK');
});

test('precedence: MRZ-like line beats Arabic-heavy front signals', () => {
  // A Sudanese passport reads Arabic (جمهورية السودان) plus an MRZ line.
  const s = extractTemplateSignals(
    [
      'جمهورية السودان',
      'الاسم الكامل',
      'P<SDNOMNIA<ADAM<ABAKER<MUSA<<<<<<<<<<<<<<<<<',
      'P151940562SDN0302081F3604133<<<<<<<<<<<<<<04'
    ].join('\n')
  );
  assert.equal(scoreTemplate(s).template, 'PASSPORT_VISUAL');
});

test('precedence: Arabic-heavy alone without corroboration stays GENERIC', () => {
  // Two Arabic words and nothing else is not a front — too weak to act on.
  const s = extractTemplateSignals('محمد أحمد');
  assert.equal(scoreTemplate(s).template, 'GENERIC');
});

test('precedence: Latin-heavy Arabic text (Sudanese passport, no MRZ read) stays GENERIC', () => {
  const s = extractTemplateSignals(
    ['جمهورية السودان', 'OMNIA ADAM ABAKER MUSA', 'P15194056', 'SDN', '08-02-2003'].join('\n')
  );
  assert.equal(scoreTemplate(s).template, 'GENERIC');
});

test('precedence: marriage marker wins over everything', () => {
  const s = extractTemplateSignals(
    ['قسيمة زواج', 'محمد أحمد', 'شارع سعد زغلول', 'البطاقة سارية حتى 2030/01/01'].join('\n')
  );
  assert.equal(scoreTemplate(s).template, 'MARRIAGE_CERT');
});

test('signals: card serial pattern is NOT a signal (matches passport numbers too)', () => {
  // A 2-letter + 7-digit serial is a Slovak passport number pattern,
  // not an Egyptian card serial — it must not vote FRONT.
  const s = extractTemplateSignals(['AB1234567', 'Slovenska republika'].join('\n'));
  assert.equal(scoreTemplate(s).template, 'GENERIC');
});

// --- parse-level hint contract -------------------------------------------

test('parse hint: EGY_ID_FRONT hint applies the positional name block without an ID anchor', () => {
  // Realistic line order: header, two name lines, address, then dates —
  // the name sits in the upper half, where the front extractor looks.
  const r = parseArabicOrEnglishIdText(
    [
      'جمهورية مصر العربية',
      'بطاقة تحقيق شخصية',
      'محمد',
      'محمد حسين محمد',
      'شارع سعد زغلول',
      'أول أسوان - أسوان',
      '1990-05-16',
      'تاريخ الإصدار 2020-01-15',
      'تاريخ الانتهاء 2027-01-14'
    ].join('\n'),
    [80, 80, 80, 80, 80, 80, 80, 80, 80],
    80,
    { classifiedTemplate: 'EGY_ID_FRONT', classificationReasons: ['arabic-heavy', 'bitaqa'] }
  );
  assert.equal(r.template, 'EGY_ID_FRONT');
  assert.equal(r.templateClassification?.method, 'score');
  assert.deepEqual(r.templateClassification?.reasons, ['arabic-heavy', 'bitaqa']);
  assert.equal(r.fields.fullNameAr.value, 'محمد حسين محمد');
  assert.ok(r.warnings.some((w) => w.includes('layout signals')));
});

test('parse hint: EGY_ID_BACK hint runs the back parser and fills marital status', () => {
  // The marital value sits in its label-anchored slot, as on a real back.
  const r = parseArabicOrEnglishIdText(
    ['حاصل على ليسانس حقوق', 'الحالة الاجتماعية: متزوج', 'البطاقة سارية حتى 2033/07/07'].join('\n'),
    [80, 80, 80],
    80,
    { classifiedTemplate: 'EGY_ID_BACK', classificationReasons: ['sariya', 'marital-word'] }
  );
  assert.equal(r.template, 'EGY_ID_BACK');
  assert.equal(r.templateClassification?.method, 'score');
  assert.equal(r.fields.maritalStatus?.value, 'متزوج');
});

test('parse hint: PASSPORT_VISUAL hint sets the template and suppresses the generic name heuristic', () => {
  const r = parseArabicOrEnglishIdText(
    ['REPUBLIQUE FRANCAISE', 'PASSEPORT', 'Nom / Surname', 'BAUER'].join('\n'),
    [80, 80, 80, 80],
    80,
    { classifiedTemplate: 'PASSPORT_VISUAL', classificationReasons: ['passport-word'] }
  );
  assert.equal(r.template, 'PASSPORT_VISUAL');
  assert.equal(r.documentType, 'PASSPORT');
  assert.equal(r.templateClassification?.method, 'score');
});

test('blank-template guard: GENERIC heuristic name suppressed when no other identity content', () => {
  // The blank ID-back template: only printed label text, garbled past
  // the ^-anchored label filter ("تاريخ الاصدار" read as "تاريح..."
  // with ح for خ, so ^تاريخ never matches). No number, date,
  // nationality, address, MRZ or ID anywhere — the candidate is
  // indistinguishable from template print, so the name must come back
  // empty (matching the cropped path, where a blank back is empty-ok).
  const r = parseArabicOrEnglishIdText(
    ['تاريحالاصدار', 'المهنة', 'الحالهاللاجتماعيه', 'الدياتك'].join('\n'),
    [60, 60, 60, 60],
    55
  );
  assert.equal(r.template, 'GENERIC');
  assert.equal(r.fields.fullName.value, '');
  assert.equal(r.fields.fullNameAr.value, '');
  assert.ok(r.warnings.some((w) => w.includes('generic name guess was suppressed')));
});

test('blank-template guard: GENERIC heuristic name kept when other identity content exists', () => {
  // Same garbled label line, but the document also carries a
  // nationality read from its label — the heuristic name is kept
  // (flagged, capped confidence), as before.
  const r = parseArabicOrEnglishIdText(
    ['تاريحالاصدار', 'الجنسية', 'مصرية'].join('\n'),
    [80, 80, 80],
    80
  );
  assert.equal(r.template, 'GENERIC');
  assert.ok(r.fields.fullName.value.length > 0);
  assert.equal(r.fields.fullName.confidence, 55);
  assert.equal(r.fields.fullName.lowConfidence, true);
});

test('blank-template guard: a real name with no other content is kept (retry-parse case)', () => {
  // The first version of the guard suppressed ANY heuristic name when
  // the parse had no other content — but a retry/union parse of a
  // real card often has no other content in its TEXT (the number
  // comes from the digit reader, not the text). That regressed a real
  // card's name (WA0016, full mode 5/5 -> 4/5). A real person's name
  // is never a form label, so it must be kept even with nothing else
  // in the parse.
  const r = parseArabicOrEnglishIdText(['محمد حسين محمد'].join('\n'), [80], 80);
  assert.equal(r.template, 'GENERIC');
  assert.equal(r.fields.fullName.value, 'محمد حسين محمد');
  assert.equal(r.fields.fullName.confidence, 55);
  assert.equal(r.fields.fullName.lowConfidence, true);
  assert.ok(!r.warnings.some((w) => w.includes('generic name guess was suppressed')));
});

test('precedence: front-like text with a card serial (19 Latin chars) scores FRONT at cap 25', () => {
  // A real front carries ~11-12 Latin chars from the serial alone; cap 10
  // rejected it. 19 Latin / 67 Arabic = 78% Arabic share — still front.
  const s = extractTemplateSignals(
    [
      'جمهورية مصر العربية',
      'بطاقة تحقيق شخصية',
      'محمد حسين محمد',
      'شارع سعد زغلول',
      'AB1234567',
      'Alexandria'
    ].join('\n')
  );
  const r = scoreTemplate(s);
  assert.equal(r.template, 'EGY_ID_FRONT');
  assert.ok(r.reasons.includes('arabic-heavy'));
});

test('parse hint: an MRZ-like anchor that does not parse falls back to the hint', () => {
  // Two MRZ-like lines suppress the hint, but they do not parse as an
  // MRZ (no P< document line) — the scan must not end GENERIC with the
  // hint discarded (live: French passport WA0008).
  const mrzish = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ0123<<<', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0456<<<'].join('\n');
  const r = parseArabicOrEnglishIdText(mrzish, [80, 80], 80, {
    classifiedTemplate: 'PASSPORT_VISUAL',
    classificationReasons: ['given-label', 'passport-word']
  });
  assert.equal(r.template, 'PASSPORT_VISUAL');
  assert.equal(r.templateClassification?.method, 'score');
  assert.ok(r.warnings.some((w) => w.includes('fallback')));
});

test('parse hint: a text anchor beats the hint (MRZ lines present, hint says FRONT)', () => {
  const r = parseArabicOrEnglishIdText(
    [
      'P<FRA<BAUER<<NATHALIE<COLETTE<<<<<<<<<<<<<<<<<<<<',
      '23CF285777FRA6306243F3302277<<<<<<<<<<<<<<04'
    ].join('\n'),
    [85, 85],
    85,
    { classifiedTemplate: 'EGY_ID_FRONT', classificationReasons: ['arabic-heavy'] }
  );
  assert.equal(r.template, 'PASSPORT_MRZ');
  assert.equal(r.templateClassification?.method, 'text-anchor');
});

test('parse hint: a back marker in text beats a FRONT hint', () => {
  const r = parseArabicOrEnglishIdText(
    ['رقم المصنع', '123456', 'ذكر مسلم متزوج'].join('\n'),
    [80, 80, 80],
    80,
    { classifiedTemplate: 'EGY_ID_FRONT', classificationReasons: ['arabic-heavy'] }
  );
  assert.equal(r.template, 'EGY_ID_BACK');
  assert.equal(r.templateClassification?.method, 'text-anchor');
});

test('parse without hint: GENERIC text stays GENERIC with text-anchor method', () => {
  const r = parseArabicOrEnglishIdText('hello world\nfoo bar', [50, 50], 50, {});
  assert.equal(r.template, 'GENERIC');
  assert.equal(r.templateClassification?.method, 'text-anchor');
});

test('signals: pooled Tesseract Latin noise does not veto a front (bestArLatin cap)', () => {
  // Card-detection track (2026-12-05): Tesseract misreads Arabic as
  // Latin gibberish on a real front (31 Latin chars on the first pass
  // while Paddle reads 1) — pooling sums that noise across passes, so
  // the pooled Latin (33) breaks the cap of 25 even though the card's
  // best Arabic reading is clean. The cap must read bestArLatin.
  const paddleLike = extractTemplateSignals(
    ['جمهورية مصر العربية', 'بطاقة تحقيق شخصية', 'محمد حسين محمد', 'شارع سعد زغلول', 'أول أسوان'].join('\n')
  );
  const tessNoisy = extractTemplateSignals(
    ['جمهورية مصر العربية', 'بطاقة تحقيق شخصية', 'محمد حسين محمد', 'شارع سعد زغلول', 'ABX QWERTY ZXCVBNM', 'ASDFGHJKL POIUY'].join('\n')
  );
  const pooled = mergeTemplateSignals(paddleLike, tessNoisy);
  assert.ok(pooled.latinChars > 25, `pooled Latin ${pooled.latinChars} must exceed the old cap`);
  assert.equal(pooled.bestArLatin, paddleLike.latinChars);
  assert.equal(scoreTemplate(pooled).template, 'EGY_ID_FRONT');
});

test('signals: Latin-heavy best Arabic reading still stays GENERIC', () => {
  // The best Arabic reading itself carries 40 Latin chars (a genuinely
  // Latin-heavy document) — the cap must still veto it. The Latin is
  // split over two lines so no single line looks like an MRZ line.
  const heavy = extractTemplateSignals(
    ['جمهورية مصر العربية', 'بطاقة تحقيق شخصية', 'محمد حسين محمد', 'شارع سعد زغلول', 'ABCDEFGHIJKLMNOPQRST', 'UVWXYZABCDEFGHIJKLMN'].join('\n')
  );
  const light = extractTemplateSignals('محمد أحمد\nشارع النيل');
  const pooled = mergeTemplateSignals(heavy, light);
  assert.ok(pooled.bestArLatin > 25, `bestArLatin ${pooled.bestArLatin} must exceed the cap`);
  assert.equal(scoreTemplate(pooled).template, 'GENERIC');
});

test('signals: pooled share below 0.75 does not veto a front (bestArShare)', () => {
  // Card-detection track (2026-12-05): real fronts pooled share 0.66–0.75
  // (Tesseract Latin misreads summed across passes) while their cleanest
  // reading shares 0.98–1.00. The share guard must read bestArShare.
  const paddleLike = extractTemplateSignals(
    ['جمهورية مصر العربية', 'بطاقة تحقيق شخصية', 'محمد حسين محمد', 'شارع سعد زغلول', 'أول أسوان'].join('\n')
  );
  const noisy1 = extractTemplateSignals(
    ['جمهورية مصر العربية', 'بطاقة تحقيق شخصية', 'محمد حسين محمد', 'ABX QWERTY ZXCVBNM ASDF', 'POIUY LKJHGFDSAZXCV'].join('\n')
  );
  const noisy2 = extractTemplateSignals(
    ['جمهورية مصر العربية', 'بطاقة تحقيق شخصية', 'محمد حسين محمد', 'QWERTY ASDFGH ZXCVBN', 'POIUYTREWQ LKJHGFDS'].join('\n')
  );
  const pooled = mergeTemplateSignals(paddleLike, noisy1, noisy2);
  const share = pooled.arabicChars / (pooled.arabicChars + pooled.latinChars);
  assert.ok(share < 0.75, `pooled share ${share.toFixed(2)} must be below the old floor`);
  assert.ok(pooled.bestArShare >= 0.98, `bestArShare ${pooled.bestArShare.toFixed(2)} must be near 1.00`);
  assert.equal(scoreTemplate(pooled).template, 'EGY_ID_FRONT');
});

test('signals: Latin-heavy best Arabic reading still stays GENERIC (bestArShare)', () => {
  // Every substantial reading is ~50% Latin (share 0.50 < 0.75).
  const heavy = extractTemplateSignals(
    ['جمهورية مصر العربية', 'بطاقة تحقيق شخصية', 'محمد حسين محمد', 'ABX QWERTY ZXCVBNM ASDF', 'POIUY LKJHGFDSAZXCVBN'].join('\n')
  );
  assert.ok(heavy.arabicChars >= 30, `Arabic ${heavy.arabicChars} must be substantial`);
  assert.ok(heavy.bestArShare < 0.75, `bestArShare ${heavy.bestArShare.toFixed(2)} must be below the floor`);
  assert.equal(scoreTemplate(heavy).template, 'GENERIC');
});
