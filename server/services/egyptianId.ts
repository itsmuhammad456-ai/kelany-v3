// Egyptian national ID (14-digit) parsing + front-of-card field extraction.
// The 14th digit is a check digit whose OFFICIAL algorithm is unpublished;
// a community reverse-engineered mod-11 scheme exists but is unofficial, so
// it is reported as a WARNING ONLY (checksumWarning) and never rejects an ID.
// Structure (century, real calendar date, governorate allow-list, gender)
// is validated strictly instead.

export const EGYPT_GOVERNORATES: Record<string, { en: string; ar: string }> = {
  '01': { en: 'Cairo', ar: 'القاهرة' },
  '02': { en: 'Alexandria', ar: 'الإسكندرية' },
  '03': { en: 'Port Said', ar: 'بورسعيد' },
  '04': { en: 'Suez', ar: 'السويس' },
  '11': { en: 'Damietta', ar: 'دمياط' },
  '12': { en: 'Dakahlia', ar: 'الدقهلية' },
  '13': { en: 'Sharqia', ar: 'الشرقية' },
  '14': { en: 'Qalyubia', ar: 'القليوبية' },
  '15': { en: 'Kafr El Sheikh', ar: 'كفر الشيخ' },
  '16': { en: 'Gharbia', ar: 'الغربية' },
  '17': { en: 'Monufia', ar: 'المنوفية' },
  '18': { en: 'Beheira', ar: 'البحيرة' },
  '19': { en: 'Ismailia', ar: 'الإسماعيلية' },
  '21': { en: 'Giza', ar: 'الجيزة' },
  '22': { en: 'Beni Suef', ar: 'بني سويف' },
  '23': { en: 'Faiyum', ar: 'الفيوم' },
  '24': { en: 'Minya', ar: 'المنيا' },
  '25': { en: 'Asyut', ar: 'أسيوط' },
  '26': { en: 'Sohag', ar: 'سوهاج' },
  '27': { en: 'Qena', ar: 'قنا' },
  '28': { en: 'Aswan', ar: 'أسوان' },
  '29': { en: 'Luxor', ar: 'الأقصر' },
  '31': { en: 'Red Sea', ar: 'البحر الأحمر' },
  '32': { en: 'New Valley', ar: 'الوادي الجديد' },
  '33': { en: 'Matruh', ar: 'مطروح' },
  '34': { en: 'North Sinai', ar: 'شمال سيناء' },
  '35': { en: 'South Sinai', ar: 'جنوب سيناء' },
  '88': { en: 'Born abroad', ar: 'مواليد الخارج' }
};

export interface EgyptianIdParse {
  nationalId: string;
  dateOfBirth: string; // ISO YYYY-MM-DD ('' when the encoded date is invalid)
  governorateCode: string;
  governorateNameEn: string;
  governorateNameAr: string;
  gender: 'male' | 'female';
  serial: string; // digits 10-13
  structureOk: boolean;
  structureErrors: string[];
  /** Unofficial mod-11 check disagrees — warning only, never a rejection. */
  checksumWarning: boolean;
}

const EASTERN_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/**
 * Bidi control marks Tesseract emits at the start of RTL lines
 * (U+200F RIGHT-TO-LEFT MARK is the common one on Egyptian ID cards).
 * They are invisible but break `^`-anchored label matching
 * ("‏الاسم: ..." never matches /^(?:الاسم)/) and leak into stored
 * values. Strip them before ANY label matching or display use.
 */
const BIDI_MARKS_RE = /[\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\uFEFF]/g;
export function stripBidiMarks(text: string): string {
  return text.replace(BIDI_MARKS_RE, '');
}

/**
 * Best-effort repair for a Tesseract segmentation artifact: two Arabic
 * name words glued into one token ("محمدعلي" instead of "محمد علي").
 * Splits a token ONLY when it is exactly the concatenation of two common
 * standalone name parts (each ≥3 letters). Conventionally-joined
 * compounds (عبد الله، عبد الرحمن…) are deliberately NOT in the list —
 * "عبدالله" is a legitimate single spelling and must never be split.
 * Anything ambiguous is left untouched for the human reviewer.
 */
const GLUED_NAME_PARTS = new Set(
  ['احمد', 'محمد', 'علي', 'حسن', 'حسين', 'محمود', 'مصطفي', 'ابراهيم', 'خالد', 'وليد', 'عمرو', 'عمر', 'يوسف', 'كريم', 'سامي', 'طارق', 'هشام', 'اشرف', 'رضا', 'جمال', 'فاروق', 'عادل', 'نبيل', 'صلاح', 'فتحي', 'سيد', 'ساره', 'مني', 'هدي', 'ايمان', 'فاطمه', 'زينب', 'اميره', 'هبه', 'دينا', 'رامي', 'شريف', 'ماجد', 'حاتم', 'سليم', 'ناصر', 'جابر', 'سعيد', 'طه', 'رمضان', 'شعبان', 'محمود', 'عبده', 'حماده', 'ممدوح', 'عصام', 'ايمن', 'تامر', 'وائل', 'باسم', 'عابدين', 'بدري', 'اختبار'].map((w) =>
    w.replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
  )
);
function normNameToken(t: string): string {
  return t.replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
}

/** Drop a leading token of `line` that duplicates `edgeTok` (normalized):
 * the best name line sometimes already starts with the first name
 * ('محمد' above + 'محمد حسين محمد' best -> 'محمد حسين محمد',
 * not 'محمد محمد حسين محمد'). Shared by the whole-page parser and
 * the zone extractor, which compose names the same way. */
export function dropLeadingDuplicateToken(line: string, edgeTok: string): string {
  const toks = line.split(/\s+/).filter(Boolean);
  if (toks.length > 1 && normNameToken(toks[0]) === normNameToken(edgeTok)) {
    return toks.slice(1).join(' ');
  }
  return line;
}
export function splitGluedArabicName(name: string): string {
  return name
    .split(/\s+/)
    .map((tok) => {
      if (tok.length < 6 || !/[\u0600-\u06FF]/.test(tok)) return tok;
      for (let i = 3; i <= tok.length - 3; i++) {
        const left = tok.slice(0, i);
        const right = tok.slice(i);
        if (GLUED_NAME_PARTS.has(normNameToken(left)) && GLUED_NAME_PARTS.has(normNameToken(right))) {
          return `${left} ${right}`;
        }
      }
      return tok;
    })
    .join(' ');
}

/** Convert Eastern Arabic digits ٠-٩ to Western 0-9. */
/**
 * Tesseract sometimes reads an alef with hamza as TWO alefs ("أاحمد" for
 * "أحمد") — the hamza's stroke is segmented as a second glyph. Collapse
 * runs of 2+ alef forms at the start of each word to a single alef.
 * Only at word start: a genuine doubled alef inside a word is not a
 * thing in Arabic names, and the hamza variant is preserved as written.
 */
export function collapseDoubleAlef(name: string): string {
  return name
    .split(/\s+/)
    .map((w) => w.replace(/^[أإآٱا]{2,}/, (m) => m[0]))
    .join(' ');
}

/**
 * Full name repair for an Arabic person name from OCR: split glued
 * words, collapse a doubled alef, and fix the one systematic ي/ى
 * confusion that is safe to fix — the standalone token "على" in a
 * person name is always the name "علي" (Ali); the preposition "على"
 * never appears as a name component, and Tesseract reads ي as ى in
 * the Naskh font. Other word-final ى (مصطفى، موسى، عيسى، يحيى) are
 * legitimate names and are left alone.
 */
export function repairArabicName(name: string): string {
  return collapseDoubleAlef(splitGluedArabicName(name))
    .split(/\s+/)
    .map((w) => (w === 'على' ? 'علي' : w))
    .join(' ');
}

/**
 * Build a regex source for an Arabic label that tolerates Tesseract's
 * alef confusion: a plain alef (ا) in the label may be read as any alef
 * form (أإآٱ), and a hamza-alef (أ/إ) may be read as a plain alef.
 * Only for MATCHING labels — extracted values keep the original text.
 * Whitespace in the label becomes \s* (Tesseract glues RTL labels).
 */
export function alefTolerantLabel(label: string): string {
  return label.replace(/[اأإآٱ]/g, '[اأإآٱ]').replace(/\s+/g, '\\s*');
}

/**
 * Normalise OCR bracket artifacts in date separators: in the Naskh font
 * the "-" and "/" glyphs render as tofu boxes, which Tesseract reads as
 * "[]" — "15[]06[]2023" is a date, not text. Replace bracket separators
 * BETWEEN digits with "-" so date regexes can match. Only between digits:
 * a standalone "[]" (e.g. in a certificate number) is left alone.
 */
export function normalizeOcrDateSeparators(text: string): string {
  return text.replace(/(\d)\s*\[\]\s*(\d)/g, '$1-$2').replace(/(\d)\s*[\[\]]\s*(\d)/g, '$1-$2');
}

export function normalizeArabicDigits(text: string): string {
  return text.replace(/[٠-٩]/g, (d) => String(EASTERN_DIGITS.indexOf(d)));
}

/**
 * Normalise Arabic for MATCHING only (never for display): strip tatweel
 * and diacritics, unify alef forms. Displayed names keep the original text.
 */
export function normalizeArabicForMatch(text: string): string {
  return normalizeArabicDigits(text)
    .replace(/ـ/g, '')
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

/** Unofficial community mod-11 scheme (PyPI egyptian-national-id, opt-in there). */
function unofficialChecksumOk(digits: string): boolean {
  const weights = [2, 7, 6, 5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(digits[i]) * weights[i];
  let check = 11 - (sum % 11);
  if (check === 10 || check === 11) check = 0;
  return check === Number(digits[13]);
}

function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseEgyptianNationalId(input: string): EgyptianIdParse | null {
  const digits = normalizeArabicDigits(input.trim());
  if (!/^\d{14}$/.test(digits)) return null;
  const errors: string[] = [];
  const centuryDigit = digits[0];
  if (centuryDigit !== '2' && centuryDigit !== '3') errors.push('century digit must be 2 or 3');
  const year = Number(centuryDigit === '2' ? '19' + digits.slice(1, 3) : '20' + digits.slice(1, 3));
  const month = Number(digits.slice(3, 5));
  const day = Number(digits.slice(5, 7));
  const dateValid = isRealDate(year, month, day);
  if (!dateValid) errors.push('encoded date of birth is not a real calendar date');
  const govCode = digits.slice(7, 9);
  const gov = EGYPT_GOVERNORATES[govCode];
  if (!gov) errors.push(`governorate code ${govCode} is not assigned`);
  const gender: 'male' | 'female' = Number(digits[12]) % 2 === 1 ? 'male' : 'female';
  return {
    nationalId: digits,
    dateOfBirth: dateValid
      ? `${year}-${digits.slice(3, 5)}-${digits.slice(5, 7)}`
      : '',
    governorateCode: govCode,
    governorateNameEn: gov ? gov.en : '',
    governorateNameAr: gov ? gov.ar : '',
    gender,
    serial: digits.slice(9, 13),
    structureOk: errors.length === 0,
    structureErrors: errors,
    checksumWarning: !unofficialChecksumOk(digits)
  };
}

/** All 14-digit candidates in OCR text (Eastern digits normalised). */
export function findEgyptianIds(rawText: string): string[] {
  const normalized = normalizeArabicDigits(rawText);
  const out: string[] = [];
  for (const m of normalized.matchAll(/\b([23]\d{13})\b/g)) out.push(m[1]);
  return out;
}

export interface EgyptianIdFrontFields {
  id: EgyptianIdParse | null;
  /** Arabic name as printed (largest Arabic block in the upper third). */
  fullNameAr: string;
  /** Two-line address block, joined, or '' when not found. */
  address: string;
  gender: 'male' | 'female' | '';
  dateOfBirth: string;
  issueDate: string;
  expiryDate: string;
  /** Cross-field mismatches / warnings for the reviewer (never silent). */
  warnings: string[];
  /** Which printed line each field came from, for review provenance. */
  sources: Record<string, string>;
}

const LABEL_LINES = /جمهوري|بطاقة|الرقم القومي|رقم قومي|شخصية|وزارة|الداخلية/i;
const ADDRESS_KEYWORDS = /شارع|حي|مدينة|محافظة|قرية|عزبة|منطقة|عمارة|شقة|طريق|ميدان|مركز|بلد/i;
/** Lenient Arabic comparison: hamza variants -> ا, ة -> ه, strip diacritics
 *  and tatweel. OCR drops or varies hamzas ("اسوان" vs "أسوان"), so
 *  governorate matching must not depend on the exact hamza. */
function looseAr(s: string): string {
  return s.replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/[ً-ٰٟـ]/g, '');
}
/** Address marker words that never occur in a person's name (directional /
 *  district words on the card's address lines: "مركز نجع حمادي", "قرية النخيل شرق",
 *  "الكرنك الجديدة", "معصرة سمالوط"). Matched as whole words in loose form,
 *  so "المغرب" does not trip the "غرب" marker. */
const ADDRESS_MARKER_WORDS = new Set(['اول', 'غرب', 'شرق', 'الجديده', 'القديمه', 'معصره']);
/** Arabic governorate names from the EGYPT_GOVERNORATES allow-list, in loose
 *  form. An address line on a card usually names its governorate bare
 *  ("أول قنا -قنا", "مركز نجع حمادي -قنا") with no street keyword, so
 *  the keyword list alone let the whole-page parser pick the address as
 *  the name (real-20 WA0013/WA0003/WA0016, 2026-12-05). No governorate
 *  name is a person's name, so matching one is safe. */
const GOVERNORATE_AR_LOOSE = Object.values(EGYPT_GOVERNORATES).map((g) => looseAr(g.ar));
/** True when a printed line is an address line, never a name line. Shared
 *  by the whole-page parser and the zone extractor (both must agree, so
 *  the zone-name guard can trust the whole-page name). */
export function isAddressLine(line: string): boolean {
  if (ADDRESS_KEYWORDS.test(line)) return true;
  const loose = looseAr(line);
  if (loose.split(/\s+/).some((w) => ADDRESS_MARKER_WORDS.has(w))) return true;
  return GOVERNORATE_AR_LOOSE.some((g) => g !== '' && loose.includes(g));
}
/** Strip a name-label prefix ("الاسم:", "الاسم الاول", "باقي الاسم") and
 *  return the remainder, or null when the line is only a label with no
 *  value ("الاسم الاول" alone leaves "الاول" — a label fragment, not a
 *  name word). Lines without a label prefix are returned unchanged. */
export function stripNameLabel(line: string): string | null {
  const m = line.match(/^(?:الاسم(?:\s+الاول)?|باقي\s+الاسم|name)\s*[:：\-]?\s*(.*)$/i);
  if (!m) return line;
  const rest = m[1].trim();
  if (!rest || /^(?:الأول|الاول)$/.test(rest)) return null;
  return rest;
}
const DATE_RE = /(\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{4})/;

function normalizeDate(raw: string): string {
  const p = raw.replace(/\//g, '-').split('-');
  const iso = p[0].length === 4 ? `${p[0]}-${p[1]}-${p[2]}` : `${p[2]}-${p[1]}-${p[0]}`;
  // Year plausibility guard: Tesseract misreads Eastern Arabic digits as
  // Western fragments that can form a VALID but absurd date (fixture 02
  // after the Latin-font regeneration: the Eastern DOB ١٩٨٨-١١-٣٠ read as
  // '01-11-5144' -> '5144-11-01', a false accept). No real Egyptian
  // document carries a date outside 1900-2100; an implausible year means
  // the digits were hallucinated, so the date stays blank for the
  // reviewer instead of wrong. (Proven 2026-12-04.)
  const year = Number(iso.slice(0, 4));
  if (!Number.isFinite(year) || year < 1900 || year > 2100) return '';
  return iso;
}

function hasArabic(s: string): boolean {
  return /[\u0600-\u06FF]/.test(s);
}

function arabicWordCount(s: string): number {
  return s.split(/\s+/).filter((w) => /[\u0600-\u06FF]/.test(w)).length;
}

/**
 * Front-of-card extraction. Anchor = the 14-digit number (its internal
 * structure validates itself; when several candidates exist the
 * structurally valid one wins). Name = the largest Arabic text block in
 * the upper half of the card — labels sit above/beside values on a real
 * card, so `label: value` regexes are NOT used. Issue/expiry come only
 * from printed labelled dates; the old first-date/last-date fallback is
 * deliberately gone — a missing date stays blank instead of wrong.
 */
export function extractEgyptianIdFields(rawText: string): EgyptianIdFrontFields {
  const normalized = stripBidiMarks(normalizeArabicDigits(rawText));
  const lines = normalized
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const warnings: string[] = [];
  const sources: Record<string, string> = {};

  // Anchor: prefer a structurally valid 14-digit candidate.
  let id: EgyptianIdParse | null = null;
  let idLineIdx = -1;
  const candidates: Array<{ parsed: EgyptianIdParse; idx: number }> = [];
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(/\b([23]\d{13})\b/g)) {
      const parsed = parseEgyptianNationalId(m[1]);
      if (parsed) candidates.push({ parsed, idx });
    }
  });
  const valid = candidates.find((c) => c.parsed.structureOk);
  const chosen = valid || candidates[0];
  if (chosen) {
    id = chosen.parsed;
    idLineIdx = chosen.idx;
    sources.idNumber = lines[idLineIdx];
    if (!id.structureOk) warnings.push(`ID structure invalid: ${id.structureErrors.join('; ')}`);
    if (id.checksumWarning) warnings.push('Unofficial check digit disagrees (warning only — official algorithm unpublished)');
  }

  const result: EgyptianIdFrontFields = {
    id,
    fullNameAr: '',
    address: '',
    gender: id ? id.gender : '',
    dateOfBirth: id ? id.dateOfBirth : '',
    issueDate: '',
    expiryDate: '',
    warnings,
    sources
  };

  // Name: largest Arabic block in the upper half (above the ID line when
  // the anchor exists, else the top half of all lines). The upper third
  // was too narrow when the ID line itself is unread (JPEG re-encode
  // loses thin digit lines): the name sits just below the third and was
  // missed, so the generic fallback took the PHOTO placeholder as the
  // name. Skip label lines, digit-heavy lines and single words.
  // Two-line composition (2026-12-05, mirrors extractNameFromZoneText):
  // on a real card the first name is usually its own short line above
  // the rest-of-name line, so the best line is joined with the short
  // line above it and a continuation line below it. The whole-page
  // single-line picker systematically returned the address fragment or
  // the rest-of-name only on the real-20 fronts (WA0012/WA0013/WA0002),
  // because the first-name line is one word and never entered the pool.
  const upperEnd = idLineIdx >= 0 ? idLineIdx : Math.max(1, Math.ceil(lines.length / 2));
  const namePool = lines.slice(0, upperEnd);
  const isNameCandidate = (line: string): boolean =>
    !LABEL_LINES.test(line) && !isAddressLine(line) && !/\d/.test(line);
  let bestName = '';
  let bestNameLine = '';
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < namePool.length; i++) {
    const line = namePool[i];
    if (!isNameCandidate(line)) continue;
    const words = arabicWordCount(line);
    if (words < 2) continue;
    const score = words * 10 + line.length;
    if (score > bestScore) {
      bestScore = score;
      bestName = line;
      bestNameLine = line;
      bestIdx = i;
    }
  }
  // Raw lines that became part of the name (best + joined neighbours) —
  // the address pass below must skip them, not collect them as address.
  const nameLineSet = new Set<string>();
  if (bestName) {
    // A label prefix on the same line ('الاسم: ...') is not part of the name.
    // (Bidi marks were already stripped above, so the ^ anchor matches.)
    const stripped = stripNameLabel(bestName);
    if (stripped) {
      bestName = stripped;
      nameLineSet.add(bestNameLine);
      const joinWords = (l: string): string[] =>
        l.split(/\s+/).filter((w) => /[\u0600-\u06FF]{3,}/.test(w));
      // Prepend: short line directly above the best line (the first name).
      if (bestIdx > 0) {
        const above = namePool[bestIdx - 1];
        if (isNameCandidate(above)) {
          const aboveVal = stripNameLabel(above);
          if (aboveVal) {
            const aw = joinWords(aboveVal);
            if (aw.length >= 1 && aw.length <= 2 && aw.every((w) => w.length >= 3)) {
              const aboveToks = aboveVal.split(/\s+/).filter(Boolean);
              const edgeTok = aboveToks[aboveToks.length - 1];
              bestName = `${aboveVal} ${edgeTok ? dropLeadingDuplicateToken(bestName, edgeTok) : bestName}`;
              nameLineSet.add(above);
            }
          }
        }
      }
      // Append: continuation line directly below, when the name is short.
      if (bestIdx + 1 < namePool.length && arabicWordCount(bestName) < 4) {
        const below = namePool[bestIdx + 1];
        if (isNameCandidate(below)) {
          const belowVal = stripNameLabel(below);
          if (belowVal) {
            const bw = joinWords(belowVal);
            if (bw.length >= 2 && bw.every((w) => w.length >= 3)) {
              const bestToks = bestName.split(/\s+/).filter(Boolean);
              const lastTok = bestToks[bestToks.length - 1];
              const belowClean = lastTok ? dropLeadingDuplicateToken(belowVal, lastTok) : belowVal;
              if (belowClean) {
                bestName = `${bestName} ${belowClean}`;
                nameLineSet.add(below);
              }
            }
          }
        }
      }
      // Best-effort repair for a Tesseract segmentation artifact
      // ("محمدعلي" -> "محمد علي"); ambiguous tokens stay untouched.
      bestName = repairArabicName(bestName);
      result.fullNameAr = bestName;
      sources.fullNameAr = bestName;
    }
  }

  // Address: Arabic lines below the name / around the ID line that are not
  // labels, dates or the name itself — up to two lines, joined. A leading
  // 'العنوان:' label on the same line is stripped (it is not the address).
  const addressLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i === idLineIdx) continue;
    const line = lines[i];
    if (nameLineSet.has(line)) continue;
    if (line === bestName || line === bestNameLine) continue;
    if (LABEL_LINES.test(line)) continue;
    if (DATE_RE.test(line)) continue;
    if (!hasArabic(line)) continue;
    if (arabicWordCount(line) < 2) continue;
    if (/\d{4}/.test(line) && !/شارع|حي|مدينة|محافظة|قرية|عزبة|منطقة|مركز|بلد/.test(line)) continue;
    addressLines.push(line.replace(/^(?:العنوان|address)\s*[:：\-]?\s*/i, '').trim());
    if (addressLines.length >= 2) break;
  }
  if (addressLines.length > 0) {
    result.address = addressLines.join('، ');
    sources.address = addressLines.join(' | ');
  }

  // Labelled dates only (issue / expiry). Never first/last date in text.
  // normalizeDate returns '' for an implausible year — skip it so a
  // later line can still fill the field.
  for (const line of lines) {
    const dm = line.match(DATE_RE);
    if (!dm) continue;
    const date = normalizeDate(dm[1]);
    if (!date) continue;
    if (!result.issueDate && /(إصدار|اصدار|issue)/i.test(line)) {
      result.issueDate = date;
      sources.issueDate = line;
    }
    if (!result.expiryDate && /(انتهاء|صالحة|سارية|expir|valid)/i.test(line)) {
      result.expiryDate = date;
      sources.expiryDate = line;
    }
  }

  // Cross-checks against the ID-derived values (mismatch = warning, not error).
  // An empty normalized date (implausible year) is not a mismatch — it is
  // an unread date, so it must not raise a spurious warning.
  if (id && id.dateOfBirth) {
    for (const line of lines) {
      const dm = line.match(DATE_RE);
      if (dm && /(ميلاد|birth|dob)/i.test(line)) {
        const printed = normalizeDate(dm[1]);
        if (printed && printed !== id.dateOfBirth) warnings.push(`Printed birth date ${printed} differs from ID-derived ${id.dateOfBirth}`);
        sources.dateOfBirth = line;
        break;
      }
    }
  }
  for (const line of lines) {
    if (/ذكر/.test(line) && id?.gender === 'female') warnings.push('Printed gender (male) differs from ID-derived gender (female)');
    if (/أنثى|انثى/.test(line) && id?.gender === 'male') warnings.push('Printed gender (female) differs from ID-derived gender (male)');
  }
  return result;
}
