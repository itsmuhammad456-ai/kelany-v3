// Score-based template classification for OCR scans (Kelany v3, OCR depth-2 track 3).
//
// Problem: the text-only anchors in parseArabicOrEnglishIdText never fire
// on real phone photos — the 14-digit ID is unread (number 0/6), the MRZ
// lines are undetected (2/11), the back markers are unread — so the
// template stays GENERIC on 18/20 real scans, and the template-gated
// zone passes (front name/number zones, back marital zones) never run.
// The classifier therefore scores WEAK signals pooled across every text
// the pipeline already produced (whole-page Tesseract passes) PLUS one
// Paddle recognition pass on the whole photo, and upgrades GENERIC to a
// specific template only when the evidence is exclusive or corroborated.
//
// Measured on the 20 real photos (2026-12-04, probes in
// ~/workspace/ocr-depth2/template-class/.run/):
// - Quad aspect ratio does NOT separate templates: the detected quad is
//   the TEXT block, not the card edges (fronts 1.18-1.93, passports
//   1.17-2.08, backs 1.53; several quads are 3-6-box fragments, one a
//   portrait slice of a landscape card). Aspect is NOT used as a signal.
// - The flattened crop is often a fragment that excludes the header, so
//   header evidence must ALSO come from the whole photo (whole-photo
//   Paddle reads the header on fronts the flattened crop misses).
// - Exclusive signals (never occur on another template in the set):
//   back — "سارية حتى" (card-valid-until, printed only on backs),
//   marital words, "حاصل على", "رقم المصنع", PDF417;
//   passport — an MRZ-like line (25+ [A-Z0-9<] chars), the word
//   PASSPORT/PASSEPORT, Surname/Given-names labels.
// - Front fallback (no exclusive signal exists for a front whose number
//   is unread): Arabic-heavy text (≥30 Arabic chars, ≤25 Latin chars in
//   the cleanest substantial Arabic reading (≥30 Arabic chars) — the
//   pooled Latin sum is NOT used, it accumulates Tesseract's
//   Arabic-as-Latin misreads across passes; the Arabic share is the
//   cleanest substantial reading's share (0.98–1.00 on real fronts),
//   NOT the pooled share (real fronts pooled 0.66–0.75); ≥3 lines)
//   corroborated by a header word
//   (بطاقة / جمهورية), an address keyword, a 14-digit run, or ≥2
//   multi-word Arabic lines. On the real-20 union texts this fires on
//   6/6 fronts and on no passport (Sudanese passports carry too much
//   Latin; other passports carry almost no Arabic). Backs are excluded
//   first by the back-exclusive rule; a marriage certificate is
//   excluded first by its marker (checked on the union text, because
//   the marker may be absent from the kept Tesseract text).
// - The card serial [A-Z]{2}\d{7} is deliberately NOT a signal: it
//   (a 2-letter + 7-digit serial also matches passport numbers, so it is
//   deliberately NOT a signal).
//
// Safety: the scorer NEVER overrides a text-anchored template —
// runDocumentOcr calls it only when the text-only parse is GENERIC.
// A wrong score-based classification can only route a scan to a zone
// pass whose fields are all review-gated (the zone merges flag
// disagreements; the scan's requiresHumanReview is already true at
// these confidences). No field is ever auto-accepted by classification.
import { normalizeArabicDigits, stripBidiMarks } from './egyptianId.ts';

/** Weak template evidence extracted from one OCR text. All counts are over the normalised text. */
export interface TemplateSignals {
  chars: number;
  lines: number;
  arabicChars: number;
  latinChars: number;
  /**
   * Latin chars of the pooled text with the MOST Arabic chars (the
   * best Arabic reading). Card-detection track (2026-12-05): the
   * front fallback's Latin cap must use THIS, not the pooled Latin
   * sum — Tesseract misreads Arabic as Latin gibberish (31–43 Latin
   * chars on one real front's first pass, while Paddle on the same
   * photo reads 0–1), and pooling sums that noise across every pass
   * (first + retries + Paddle), so a better-reading pipeline vetoes
   * its own fronts at the cap. Measured on the real fronts: the
   * CLEANEST substantial Arabic reading (≥30 Arabic chars) carries
   * 0–1 Latin chars, while a genuinely Latin-heavy document stays
   * Latin-heavy in every substantial reading — so the cap reads the
   * MINIMUM Latin load among the substantial readings (Infinity when
   * no pooled text reads ≥30 Arabic chars, which can only veto).
   */
  bestArLatin: number;
  /**
   * Best Arabic share among the substantial readings (≥30 Arabic
   * chars): max of arabic/(arabic+latin). Same root cause as
   * bestArLatin — the pooled share sums Tesseract's Latin misreads
   * across passes (real fronts pooled 0.66–0.75 and vetoed
   * themselves at the 0.75 floor, while their cleanest reading
   * shares 0.98–1.00). A genuinely Latin-heavy document stays
   * Latin-heavy in its cleanest substantial reading.
   */
  bestArShare: number;
  /** Lines with >=2 Arabic words, no digits, not a label/header line. */
  arabicLinesMultiword: number;
  hdrJumhuriya: boolean;
  hdrBitaqa: boolean;
  hdrWizara: boolean;
  lblRaqmQawmi: boolean;
  lblIsm: boolean;
  addrKw: boolean;
  marital: boolean;
  genderWords: boolean;
  religion: boolean;
  sariya: boolean;
  hasil: boolean;
  factoryNo: boolean;
  pdf417: boolean;
  marriageMarker: boolean;
  passportWord: boolean;
  surnameLabel: boolean;
  givenLabel: boolean;
  mrzLikeLines: number;
  digitRunMax: number;
  digitRun14: number;
}

export function emptyTemplateSignals(): TemplateSignals {
  return {
    chars: 0,
    lines: 0,
    arabicChars: 0,
    latinChars: 0,
    bestArLatin: 0,
    bestArShare: 0,
    arabicLinesMultiword: 0,
    hdrJumhuriya: false,
    hdrBitaqa: false,
    hdrWizara: false,
    lblRaqmQawmi: false,
    lblIsm: false,
    addrKw: false,
    marital: false,
    genderWords: false,
    religion: false,
    sariya: false,
    hasil: false,
    factoryNo: false,
    pdf417: false,
    marriageMarker: false,
    passportWord: false,
    surnameLabel: false,
    givenLabel: false,
    mrzLikeLines: 0,
    digitRunMax: 0,
    digitRun14: 0
  };
}

const ARABIC_WORD_RE = /[\u0600-\u06FF]+/g;
const LABEL_LINE_RE =
  /^(?:جمهوري|بطاقة|وزارة|الاسم|العنوان|الجنسية|تاريخ|المهنة|الديانة|الحالة|الرقم|رقم|الداخلية|شخصية)/i;

/** Extract template signals from one OCR text (any engine, any pass). Never throws. */
export function extractTemplateSignals(rawText: string): TemplateSignals {
  const out = emptyTemplateSignals();
  try {
    const t = normalizeArabicDigits(stripBidiMarks((rawText || '').replace(/\r/g, '\n')));
    const lines = t
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    out.lines = lines.length;
    out.chars = t.replace(/\s/g, '').length;
    out.arabicChars = (t.match(/[\u0600-\u06FF]/g) || []).length;
    out.latinChars = (t.match(/[A-Za-z]/g) || []).length;
    // A single text is its own best Arabic reading.
    out.bestArLatin = out.latinChars;
    out.bestArShare =
      out.arabicChars + out.latinChars > 0 ? out.arabicChars / (out.arabicChars + out.latinChars) : 0;
    for (const line of lines) {
      const arabicWords = line.match(ARABIC_WORD_RE) || [];
      if (arabicWords.length >= 2 && !/\d/.test(line) && !LABEL_LINE_RE.test(line)) {
        out.arabicLinesMultiword += 1;
      }
      if (/^[A-Z0-9<]{25,}$/.test(line.replace(/\s+/g, '').toUpperCase())) out.mrzLikeLines += 1;
    }
    const digitRuns = (t.match(/\d{4,}/g) || []).map((r) => r.length);
    out.digitRunMax = digitRuns.length ? Math.max(...digitRuns) : 0;
    out.digitRun14 = digitRuns.filter((n) => n === 14).length;
    const squash = t.replace(/\s+/g, '');
    out.hdrJumhuriya = /جمهوري/.test(t);
    out.hdrBitaqa = /بطاق[ةه]/.test(t);
    out.hdrWizara = /وزار[ةه]/.test(t);
    out.lblRaqmQawmi = /الرقم\s*القومي|رقم\s*قومي/.test(t);
    out.lblIsm = /الاسم/.test(t);
    out.addrKw = /شارع|محافظة|قرية|مدينة|حي|مركز/.test(t);
    // Whole-token marital words: "غير متزوج" still proves a BACK (the
    // marital field is printed on backs regardless of value) — substring
    // matching is correct for CLASSIFICATION (the back extractor, not
    // this scorer, resolves the negated value).
    out.marital = /متزوج|أعزب|اعزب|مطلق|أرمل|ارمل/.test(t);
    out.genderWords = /ذكر|أنثى|انثى/.test(t);
    out.religion = /مسلم|مسيحي/.test(t);
    out.sariya = /سارية|ساريه/.test(t);
    out.hasil = /حاصل\s*على/.test(t);
    out.factoryNo = /رقم\s*المصنع/.test(t);
    out.pdf417 = /PDF417/i.test(t);
    out.marriageMarker =
      /MARRIAGE CERTIFICATE/i.test(t) ||
      /قسيمة\s*زواج|عقد\s*زواج|شهادة\s*زواج/i.test(t) ||
      squash.includes('قسيمةزواج') ||
      squash.includes('عقدزواج') ||
      squash.includes('شهادةزواج');
    out.passportWord = /passport|passeport|pasaporte|passaporto/i.test(t);
    out.surnameLabel = /surname/i.test(t);
    out.givenLabel = /given\s*names?/i.test(t);
  } catch {
    // Signal extraction must never break a scan.
  }
  return out;
}

/** Pool signals across several texts (OR booleans, sum counts, max runs). */
export function mergeTemplateSignals(...list: TemplateSignals[]): TemplateSignals {
  const out = emptyTemplateSignals();
  // The best Arabic reading (most Arabic chars) carries the Latin cap:
  // its Latin load is the document's real Latin load, not the sum of
  // every pass's Tesseract misreads. Measured: a Tesseract retry can
  // read MORE Arabic than Paddle (and proportionally more Latin
  // misreads), so "most Arabic" still vetoes real fronts — the cap
  // reads the MINIMUM Latin load among the substantial readings
  // (≥30 Arabic chars). A genuinely Latin-heavy document stays
  // Latin-heavy in every substantial reading; a front's cleanest
  // reading carries 0–1 Latin chars. The same selection drives the
  // Arabic-share guard: the MAXIMUM share among the substantial
  // readings (a front's cleanest reading shares 0.98–1.00; the pooled
  // share sums the same misreads and vetoed real fronts at 0.66–0.75).
  let bestArLatin = Number.POSITIVE_INFINITY;
  let bestArShare = 0;
  for (const s of list) {
    if (s.arabicChars >= 30) {
      if (s.latinChars < bestArLatin) bestArLatin = s.latinChars;
      const share = s.arabicChars / (s.arabicChars + s.latinChars);
      if (share > bestArShare) bestArShare = share;
    }
  }
  out.bestArLatin = bestArLatin;
  out.bestArShare = bestArShare;
  for (const s of list) {
    out.chars += s.chars;
    out.lines += s.lines;
    out.arabicChars += s.arabicChars;
    out.latinChars += s.latinChars;
    out.arabicLinesMultiword += s.arabicLinesMultiword;
    out.mrzLikeLines += s.mrzLikeLines;
    out.digitRunMax = Math.max(out.digitRunMax, s.digitRunMax);
    out.digitRun14 += s.digitRun14;
    for (const k of [
      'hdrJumhuriya',
      'hdrBitaqa',
      'hdrWizara',
      'lblRaqmQawmi',
      'lblIsm',
      'addrKw',
      'marital',
      'genderWords',
      'religion',
      'sariya',
      'hasil',
      'factoryNo',
      'pdf417',
      'marriageMarker',
      'passportWord',
      'surnameLabel',
      'givenLabel'
    ] as const) {
      if (s[k]) out[k] = true;
    }
  }
  return out;
}

export type ScoredTemplate = 'EGY_ID_FRONT' | 'EGY_ID_BACK' | 'PASSPORT_VISUAL' | 'MARRIAGE_CERT' | 'GENERIC';

export interface TemplateScore {
  template: ScoredTemplate;
  /** Number of firing signals behind the decision (diagnostics only). */
  score: number;
  reasons: string[];
}

/**
 * Score pooled signals to a template. Precedence is exclusive-first:
 * marriage marker, then back-exclusive, then passport-exclusive, then
 * the corroborated Arabic-heavy front fallback, else GENERIC.
 */
export function scoreTemplate(s: TemplateSignals): TemplateScore {
  if (s.marriageMarker) {
    return { template: 'MARRIAGE_CERT', score: 1, reasons: ['marriage-marker'] };
  }
  const backReasons: string[] = [];
  if (s.sariya) backReasons.push('sariya');
  if (s.marital) backReasons.push('marital-word');
  if (s.hasil) backReasons.push('hasil');
  if (s.factoryNo) backReasons.push('factory-number');
  if (s.pdf417) backReasons.push('pdf417');
  if (backReasons.length > 0) {
    return { template: 'EGY_ID_BACK', score: backReasons.length, reasons: backReasons };
  }
  const passReasons: string[] = [];
  if (s.mrzLikeLines > 0) passReasons.push(`mrz-like-lines:${s.mrzLikeLines}`);
  if (s.passportWord) passReasons.push('passport-word');
  if (s.surnameLabel) passReasons.push('surname-label');
  if (s.givenLabel) passReasons.push('given-label');
  if (passReasons.length > 0) {
    return { template: 'PASSPORT_VISUAL', score: passReasons.length, reasons: passReasons };
  }
  const totalLatin = s.latinChars;
  const totalArabic = s.arabicChars;
  // Card-detection track (2026-12-05): the Arabic-share guard reads
  // bestArShare (the cleanest substantial reading's share), NOT the
  // pooled share — the pooled share sums Tesseract's Latin misreads
  // across passes and vetoed real fronts at 0.66–0.75.
  const arabicHeavy =
    totalArabic >= 30 && s.bestArLatin <= 25 && s.bestArShare >= 0.75 && s.lines >= 3;
  const frontReasons: string[] = [];
  if (s.hdrBitaqa) frontReasons.push('bitaqa');
  if (s.hdrJumhuriya) frontReasons.push('jumhuriya');
  if (s.addrKw) frontReasons.push('address-keyword');
  if (s.lblRaqmQawmi) frontReasons.push('raqm-qawmi-label');
  if (s.digitRun14 > 0) frontReasons.push('14-digit-run');
  if (s.arabicLinesMultiword >= 2) frontReasons.push(`arabic-lines:${s.arabicLinesMultiword}`);
  if (arabicHeavy && frontReasons.length > 0) {
    return { template: 'EGY_ID_FRONT', score: frontReasons.length + 1, reasons: ['arabic-heavy', ...frontReasons] };
  }
  return { template: 'GENERIC', score: 0, reasons: [] };
}
