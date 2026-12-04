// Egyptian national ID — BACK template.
// The back carries the printed fields the front does not: address
// (العنوان), factory number (رقم المصنع), and sometimes profession,
// religion and marital status (المهنة / الديانة / الحالة الاجتماعية).
// The PDF417 barcode on the back is OUT OF SCOPE: Tesseract cannot read
// PDF417 (audit §3.4) — the parser extracts the printed fields only and
// always warns the reviewer that the barcode was not read. The factory
// number is an OCR reading only — never verified, the reviewer confirms it.
//
// MARITAL STATUS + HUSBAND NAME (focus track, 2026-12-04):
// the back is the ONLY place these two fields print. The marital status
// is normalised to one of 7 canonical values and the husband's name is
// read from a wife's card back (a married woman's card prints
// "اسم الزوج" + the husband's name on the back). Each field is returned
// as a ScoredField { value, confidence, source, needsReview } — a wrong
// auto-accepted name is worse than an empty field, so low confidence
// ALWAYS forces manual review.
//
// DUAL-ENGINE RULE (user's old-system finding, 2026-12-04 12:56:
// "ويستخدم الإثنين بس الافضل كان paddle" — the old system used BOTH
// engines, Paddle best): PRIMARY engine = PaddleOCR, SECONDARY =
// Tesseract as a cross-check. extractIdBackMaritalFields(primaryText,
// secondaryText) implements that weighting at the parser level — the
// integration agent feeds it Paddle's text first and Tesseract's text
// second. Agreement boosts confidence; disagreement keeps the primary
// value and forces review; a value only the secondary engine saw is
// taken at a penalty and forced to review.
//
// ZONES (card-relative 0..1, origin top-left of the RECTIFIED back
// card, x left->right, y top->bottom): measured 2026-12-04 from the
// Wikimedia blank template "Egyptian National Id Card.png"
// (commons.wikimedia.org/wiki/File:Egyptian_National_Id_Card.png,
// 2792x3264, front over back) by locating the printed labels on the
// back card:
//   الرقم القومي   x .58-.79  y .06-.15   تاريخ الإصدار x .27-.47  y .05-.14
//   المهنة         x .73-.82  y .15-.22
//   النوع x .75-.82 / الديانة x .61-.68 / الحالة الاجتماعية x .30-.50,
//   all y .28-.36 (one label row)
//   تاريخ الانتهاء x .56-.79  y .46-.55
//   PDF417 barcode x .05-.95  y .64-.96
// The marital-status VALUE prints directly under its label (same
// column), so the marital zone covers label + value band (y .27-.45).
// The husband-name zone is INFERRED, not measured: the blank template
// carries no "اسم الزوج" label (it prints only on a married woman's
// card), so the zone is the full left-column band below the row-3
// values down to the barcode (y .36-.62, x .05-.55) — wherever the
// registry printer puts the husband line, it is in that band. Confirm
// against a real wife's card photo before tightening it.
// The integration agent crops these zones and OCRs them (Paddle first)
// BEFORE the full-page pass; the text parser below stays
// label-anchored, so extra text inside a crop is ignored.
//
// Labels are matched space-tolerantly: Tesseract glues RTL labels
// ("تاريخالانتهاء", "رقمالمصنع"), so every label regex allows zero or
// more spaces between the label's words. Both shapes are handled:
// same-line `label: value` and bare-label-then-value-on-the-next-line
// (the PSM 11 sparse-text pipeline splits them, same as the front).
import { stripBidiMarks, normalizeArabicDigits, normalizeOcrDateSeparators, alefTolerantLabel, normalizeArabicForMatch, repairArabicName } from './egyptianId.ts';

export interface EgyptianIdBackFields {
  address: string;
  factoryNumber: string;
  issueDate: string;
  expiryDate: string;
  profession: string;
  religion: string;
  /** Raw marital-status text as read (kept for compatibility). */
  maritalStatus: string;
  /**
   * Normalised marital status + confidence (focus track). Prefer this
   * over the raw string: value is one of the 7 canonical forms or
   * null, and needsReview is true whenever the reviewer must confirm.
   */
  maritalStatusDetail: ScoredField<MaritalStatusValue>;
  /**
   * Husband's name from a wife's card back (focus track). null when
   * the card is not a married woman's, or when it was not read —
   * needsReview tells the two apart.
   */
  husbandName: ScoredField<string>;
  /** Always 'OUT_OF_SCOPE' — Tesseract cannot read PDF417. */
  pdf417: 'OUT_OF_SCOPE';
  warnings: string[];
  sources: Record<string, string>;
}

/** The 7 canonical marital-status values (exactly as printed). */
export type MaritalStatusValue =
  | 'أعزب'
  | 'متزوج'
  | 'متزوجة'
  | 'مطلق'
  | 'مطلقة'
  | 'أرمل'
  | 'أرملة';

/**
 * One extracted field with its evidence. `confidence` is 0..1;
 * `source` is the OCR line the value came from ('' when absent);
 * `needsReview` is true whenever a human must confirm the value —
 * including a confidently-ABSENT husband name on a married woman's
 * card (expected but missing) and any inferred or disputed value.
 * A wrong auto-accepted value is worse than an empty field.
 */
export interface ScoredField<T> {
  value: T | null;
  confidence: number;
  source: string;
  needsReview: boolean;
}

/**
 * A crop zone on the RECTIFIED back card, relative coordinates 0..1
 * (origin top-left, x left->right, y top->bottom). The integration
 * agent crops the zone and OCRs it (Paddle first, Tesseract as
 * cross-check) before the full-page pass.
 */
export interface IdBackZone {
  field: 'maritalStatus' | 'husbandName';
  x: number;
  y: number;
  width: number;
  height: number;
  /** What the zone covers and how it was determined. */
  notes: string;
}

export const EGY_ID_BACK_ZONES: Record<'maritalStatus' | 'husbandName', IdBackZone> = {
  maritalStatus: {
    field: 'maritalStatus',
    // Label measured x .30-.50, y .29-.35; value prints directly under
    // it in the same column. Band ends at y .45, just above the
    // تاريخ الانتهاء label row (y .46).
    x: 0.26,
    y: 0.27,
    width: 0.28,
    height: 0.18,
    notes:
      'Label + value column for الحالة الاجتماعية (measured from the Wikimedia blank template). ' +
      'The value is one short word directly under the label.'
  },
  husbandName: {
    field: 'husbandName',
    // INFERRED zone (see header): the blank template carries no
    // اسم الزوج label — it prints only on a married woman's card.
    // Left-column band below the row-3 values (y .36) down to the
    // barcode (y .64), stopping short of the تاريخ الانتهاء label
    // (x .56+, y .46-.55) on the right. Confirm against a real
    // wife's card photo before tightening.
    x: 0.05,
    y: 0.36,
    width: 0.5,
    height: 0.26,
    notes:
      'Band where the registry printer puts "اسم الزوج" + the husband name on a married woman\'s card. ' +
      'Parser is label-anchored, so extra text in the crop is ignored.'
  }
};

const DATE_RE = /(\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{4})/;

function normalizeDate(raw: string): string {
  const p = raw.replace(/\//g, '-').split('-');
  const iso = p[0].length === 4 ? `${p[0]}-${p[1]}-${p[2]}` : `${p[2]}-${p[1]}-${p[0]}`;
  // Year plausibility guard: Tesseract misreads Eastern Arabic digits as
  // Western fragments that can form a VALID but absurd date (fixture 02:
  // the Eastern DOB ١٩٨٨-١١-٣٠ read as '01-11-5144' -> '5144-11-01', a
  // false accept). No real Egyptian document carries a date outside
  // 1900-2100; an implausible year means the digits were hallucinated,
  // so the date stays blank for the reviewer instead of wrong.
  // (Proven 2026-12-04.)
  const year = Number(iso.slice(0, 4));
  if (!Number.isFinite(year) || year < 1900 || year > 2100) return '';
  return iso;
}

function isRealIsoDate(iso: string): boolean {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.getUTCFullYear() === Number(m[1]) && dt.getUTCMonth() === Number(m[2]) - 1 && dt.getUTCDate() === Number(m[3]);
}

function tryDate(raw: string): string {
  const dm = normalizeOcrDateSeparators(raw).match(DATE_RE);
  if (!dm) return '';
  const d = normalizeDate(dm[1]);
  return isRealIsoDate(d) ? d : '';
}

// Label regexes: built from the label with alefTolerantLabel, so a
// plain alef read as a hamza-alef (or vice versa) still matches, and
// \s* between the label's words so glued labels match.
// tolerantLabel additionally tolerates Tesseract's ة/ه and ى/ي
// confusion at label positions ("الحاله الاجتماعيه" for
// "الحالة الاجتماعية", "الديانة" read "الديانة" with ه) and the
// one-dot confusions د/ذ ("الذيانة" for "الديانة") and ر/ز ("الروج"
// for "الزوج") — only for MATCHING labels; extracted values keep the
// original text. Single-pass replaces: the inserted classes contain
// none of the letters the later replaces target, so no double
// widening.
const tolerantLabel = (label: string) =>
  alefTolerantLabel(label)
    .replace(/ة/g, '[ةه]')
    .replace(/ى/g, '[ىي]')
    .replace(/[دذ]/g, '[دذ]')
    .replace(/[رز]/g, '[رز]');
const L = (label: string) => new RegExp(`^${tolerantLabel(label)}\\s*[:：.\\-ـ]?\\s*`);
const LABELS = {
  address: L('العنوان'),
  factory: L('رقم المصنع'),
  issue: L('تاريخ الإصدار'),
  issueAlt: L('تاريخ الاصدار'),
  expiry: L('تاريخ الانتهاء'),
  profession: L('المهنة'),
  religion: L('الديانة'),
  marital: L('الحالة الاجتماعية')
};
/**
 * Shared alternation of every label printed on the back, used for
 * run-pairing and guards. "اسم زوج" is a short form of "اسم الزوج";
 * the longer form comes first so it matches first.
 */
const BACK_LABELS_ALT = [
  'العنوان',
  'رقم المصنع',
  'تاريخ الإصدار',
  'تاريخ الاصدار',
  'تاريخ الانتهاء',
  'المهنة',
  'الديانة',
  'النوع',
  'الحالة الاجتماعية',
  'اسم الزوج',
  'اسم زوج'
]
  .map(tolerantLabel)
  .join('|');
const ANY_LABEL = new RegExp(`^(?:${BACK_LABELS_ALT}|بطاقة|جمهورية|PDF417)`);

/**
 * Does this text look like the BACK of an Egyptian ID (not the front)?
 * A back has NO 14-digit national ID anchor and carries back-only
 * markers: the factory number label, the word "الخلف", or the PDF417
 * placeholder. A front whose ID number failed to read does NOT match:
 * it has neither the factory label nor "الخلف" nor PDF417.
 */
export function looksLikeIdBack(rawText: string): boolean {
  const normalized = stripBidiMarks(normalizeArabicDigits(rawText));
  if (/\b\d{14}\b/.test(normalized)) return false;
  const squash = (s: string) => s.replace(/\s+/g, '');
  return (
    new RegExp(alefTolerantLabel('رقم المصنع')).test(normalized) ||
    squash(normalized).includes('الخلف') ||
    /PDF417/i.test(normalized)
  );
}

// ------------------------------------------------------------------
// Marital status + husband name (focus track).
// ------------------------------------------------------------------

// Canonical values keyed by their normalised form
// (normalizeArabicForMatch: alefs unified, ة->ه, ى->ي, tatweel and
// diacritics stripped). Matching is on whole TOKENS, never substrings:
// "غير متزوج" must NOT match "متزوج" — a negated line returns null.
// Deliberately NOT mapped: ز/ذ confusions ("اعذب") — too close to a
// false accept; the reviewer handles them. "عازب" is a genuine
// spelling of bachelor; "آنسة" (older cards, unmarried woman) maps to
// "أعزب" but is always flagged for review (gender form differs).
const MARITAL_BY_NORMALIZED: Record<string, MaritalStatusValue> = {
  'اعزب': 'أعزب',
  'عازب': 'أعزب',
  'انسه': 'أعزب',
  'متزوج': 'متزوج',
  'متزوجه': 'متزوجة',
  'مطلق': 'مطلق',
  'مطلقه': 'مطلقة',
  'ارمل': 'أرمل',
  'ارمله': 'أرملة'
};

// One-dot OCR confusions, ONLY as full normalised tokens and ALWAYS
// weak (forced review): ز read as ر is the classic Arabic OCR error
// ("متروجه" for "متزوجة", "اعرب" for "أعزب"). They are accepted only
// in the label-anchored marital slot — never as free text.
const MARITAL_CONFUSION: Record<string, MaritalStatusValue> = {
  'متروجه': 'متزوجة',
  'متروج': 'متزوج',
  'اعرب': 'أعزب'
};

/**
 * Normalise one candidate value string to a canonical status.
 * Returns weak=true when the reading needed a judgement call
 * (آنسة, or trailing junk after the status word) — the caller
 * forces review in that case.
 */
function normalizeMaritalValue(raw: string): { value: MaritalStatusValue | null; weak: boolean } {
  const cleaned = raw.replace(/[:：.\-ـ،,;()\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return { value: null, weak: false };
  const normalized = normalizeArabicForMatch(cleaned);
  if (normalized.includes('غير')) return { value: null, weak: false };
  const exact = MARITAL_BY_NORMALIZED[normalized];
  if (exact) return { value: exact, weak: normalized === 'انسه' };
  const confused = MARITAL_CONFUSION[normalized];
  if (confused) return { value: confused, weak: true };
  // First-token match: "متزوجة - القاهرة" still reads as متزوجة, but
  // trailing junk means the line was not a clean value.
  const first = normalized.split(' ')[0];
  const byFirst = MARITAL_BY_NORMALIZED[first] || MARITAL_CONFUSION[first];
  if (byFirst) return { value: byFirst, weak: true };
  return { value: null, weak: false };
}

/**
 * Run-aware label->value pairing, shared by the main extractor and
 * the marital pass: when idx is part of a run of consecutive bare
 * labels, pair positionally, label[i] <-> value[i]. Run bounds use
 * labelAlt only — anyLabelRe also matches header lines (بطاقة /
 * جمهورية / PDF417) which are not part of a label/value block;
 * walking back over them mis-pairs the first real label (regression:
 * address read as the factory number).
 * A run member must be a BARE label (label and nothing after it):
 * a same-line `label: value` line is NOT a run member — it already
 * carries its value. Treating it as bare mis-pairs the NEXT label
 * (live regression 2026-12-04: "الحالة الاجتماعية: متزوجة" counted
 * in the run pushed the husband label's value one line too far).
 */
function pairValueAfterLabel(
  lines: string[],
  idx: number,
  labelAlt: string,
  anyLabelRe: RegExp
): { value: string; line: string; idx: number } | null {
  const bareRe = new RegExp(`^(?:${labelAlt})\\s*[:：.\\-ـ]?\\s*$`);
  let runStart = idx;
  while (runStart - 1 >= 0 && bareRe.test(lines[runStart - 1])) runStart--;
  let runEnd = idx;
  while (runEnd + 1 < lines.length && bareRe.test(lines[runEnd + 1])) runEnd++;
  if (runEnd > runStart) {
    const vi = runEnd + 1 + (idx - runStart);
    const val = lines[vi];
    if (!val || anyLabelRe.test(val)) return null;
    return { value: val, line: val, idx: vi };
  }
  const v = lines[idx + 1];
  if (!v || anyLabelRe.test(v)) return null;
  return { value: v, line: v, idx: idx + 1 };
}

/** Value after a label on the same line, else the paired next line. */
function takeLabelValue(
  lines: string[],
  li: number,
  labelRe: RegExp,
  labelAlt: string,
  anyLabelRe: RegExp
): { value: string; line: string; idx: number } | null {
  const line = lines[li];
  if (!labelRe.test(line)) return null;
  const after = line.replace(labelRe, '').trim();
  if (after) return { value: after, line, idx: li };
  return pairValueAfterLabel(lines, li, labelAlt, anyLabelRe);
}

const HUSBAND_LABEL = new RegExp(`^${tolerantLabel('اسم الزوج')}\\s*[:：.\\-ـ]?\\s*`);
const HUSBAND_LABEL_ALT = new RegExp(`^${tolerantLabel('اسم زوج')}\\s*[:：.\\-ـ]?\\s*`);

/** Clean a husband-name candidate: repair glued words, drop junk. Returns '' when it is not a plausible Arabic name. */
function normToken(t: string): string {
  return t.replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
}

// Common Arabic name parts (normalised) for the still-glued
// heuristic below — the same set the front parser splits on.
const NAME_PARTS_NORM = new Set(
  ['احمد', 'محمد', 'علي', 'حسن', 'حسين', 'محمود', 'مصطفي', 'ابراهيم', 'خالد', 'وليد', 'عمرو', 'عمر', 'يوسف', 'كريم', 'سامي', 'طارق', 'هشام', 'اشرف', 'رضا', 'جمال', 'فاروق', 'عادل', 'نبيل', 'صلاح', 'فتحي', 'سيد', 'ساره', 'مني', 'هدي', 'ايمان', 'فاطمه', 'زينب', 'اميره', 'هبه', 'دينا', 'رامي', 'شريف', 'ماجد', 'حاتم', 'سليم', 'ناصر', 'جابر', 'سعيد', 'طه', 'رمضان', 'شعبان', 'عبده', 'حماده', 'ممدوح', 'عصام', 'ايمن', 'تامر', 'وائل', 'باسم', 'اختبار'].map(normToken)
);

function cleanHusbandName(raw: string): { name: string; glued: boolean } {
  // Cut off anything after a second label word on the same line.
  const cut = raw.split(/تاريخ|العنوان|المهنة|الديانة|الحالة|رقم المصنع|بطاقة/)[0];
  const name = repairArabicName(cut.replace(/[:：.\-ـ،,;()\[\]]/g, ' ').replace(/\s+/g, ' ').trim());
  if (!name || /\d/.test(name)) return { name: '', glued: false };
  const tokens = name.split(' ').filter((t) => /[\u0600-\u06FF]{2,}/.test(t));
  if (tokens.length === 0) return { name: '', glued: false };
  // Still-glued heuristic: a token of length >= 7 that starts with a
  // known name part plus >= 3 more letters is probably two words the
  // splitter could not split (its second half is not in the
  // dictionary — e.g. truncated by OCR). It is flagged, never
  // auto-accepted: "علىاختبا" (على + truncated اختبار) was live-read
  // as one token and would otherwise pass as a clean name.
  // Short tokens are exempt: real names like علياء/حسني start with a
  // common part and must not be flagged.
  const glued = tokens.some((t) => {
    if (t.length < 7) return false;
    const nt = normToken(t);
    for (const part of NAME_PARTS_NORM) {
      if (nt.length > part.length + 2 && nt.startsWith(part)) return true;
    }
    return false;
  });
  return { name: tokens.join(' '), glued };
}

const MARITAL_ABSENT_OK: MaritalStatusValue[] = ['أعزب', 'متزوج', 'مطلق', 'مطلقة', 'أرمل', 'أرملة'];

function emptyScored<T>(): ScoredField<T> {
  return { value: null, confidence: 0, source: '', needsReview: true };
}

/**
 * Single-engine parse of the two focus fields from one OCR text.
 * Used directly for one engine, and twice (primary + secondary) by
 * extractIdBackMaritalFields for the dual-engine merge.
 */
function parseMaritalSingle(rawText: string): {
  maritalStatus: ScoredField<MaritalStatusValue>;
  husbandName: ScoredField<string>;
  rawMarital: string;
  warnings: string[];
} {
  const normalized = stripBidiMarks(normalizeArabicDigits(rawText.replace(/\r/g, '\n')));
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  const warnings: string[] = [];
  const maritalLabelRe = new RegExp(`^${tolerantLabel('الحالة الاجتماعية')}\\s*[:：.\\-ـ]?\\s*`);
  // Pairing/guards use the FULL shared back label set (BACK_LABELS_ALT):
  // the back prints النوع / الديانة / الحالة الاجتماعية on ONE row,
  // so a bare-label run can hold three labels with fewer values (an
  // engine may drop one). Pairing must know EVERY label on the card,
  // or the first value is mis-paired — live regression 2026-12-04:
  // with الديانة/النوع unknown, "النوع" itself was taken as the
  // marital value.
  const valueLabelRe = BACK_LABELS_ALT;
  const anyLabelRe = ANY_LABEL;

  let rawMarital = '';
  let marital: ScoredField<MaritalStatusValue> = emptyScored();
  let husband: ScoredField<string> = emptyScored();
  let maritalLabelIdx = -1;
  let husbandLabelIdx = -1;

  // 1. Marital status via its label (same-line or bare-label-then-value).
  for (let li = 0; li < lines.length; li++) {
    const v = takeLabelValue(lines, li, maritalLabelRe, valueLabelRe, anyLabelRe);
    if (!v) continue;
    maritalLabelIdx = li;
    rawMarital = v.value;
    const n = normalizeMaritalValue(v.value);
    if (n.value) {
      const sameLine = v.idx === li;
      marital = {
        value: n.value,
        confidence: n.weak ? 0.75 : sameLine ? 0.95 : 0.85,
        source: v.line,
        needsReview: n.weak
      };
    } else if (/[\u0600-\u06FF]/.test(v.value)) {
      // Label found, value unreadable/unknown — never guess. The
      // window fallback below may still rescue it.
      marital = { value: null, confidence: 0.3, source: v.line, needsReview: true };
    }
    break;
  }

  // 2. Window fallback: the value may sit a few lines below its label
  // — sibling labels/values interleave in the 3-column row, an engine
  // may drop a value from the run, or a watermark fragment may sit in
  // between. Scan the 5 lines after the label for a status word (or
  // the whole text when the label itself was missed). Always reviewed.
  if (!marital.value) {
    const window = maritalLabelIdx >= 0 ? lines.slice(maritalLabelIdx + 1, maritalLabelIdx + 6) : lines;
    for (const line of window) {
      const n = normalizeMaritalValue(line);
      if (n.value) {
        marital = {
          value: n.value,
          confidence: maritalLabelIdx >= 0 ? 0.7 : 0.55,
          source: line,
          needsReview: true
        };
        break;
      }
    }
    if (!marital.value && maritalLabelIdx >= 0) {
      warnings.push(
        rawMarital
          ? `Marital status could not be read ("${rawMarital}") — enter it manually`
          : 'Marital status label found but its value could not be read — enter it manually'
      );
    }
  }

  // 3. Husband name via the "اسم الزوج" label (same-line or next line).
  for (let li = 0; li < lines.length; li++) {
    const v =
      takeLabelValue(lines, li, HUSBAND_LABEL, valueLabelRe, anyLabelRe) ||
      takeLabelValue(lines, li, HUSBAND_LABEL_ALT, valueLabelRe, anyLabelRe);
    if (!v) continue;
    husbandLabelIdx = li;
    const c = cleanHusbandName(v.value);
    if (c.name) {
      const tokens = c.name.split(' ').length;
      const sameLine = v.idx === li;
      husband = {
        value: c.name,
        confidence: c.glued ? 0.6 : tokens >= 2 ? (sameLine ? 0.9 : 0.8) : 0.6,
        source: v.line,
        needsReview: c.glued || tokens < 2
      };
    }
    break;
  }

  // 3b. Window fallback for the name: scan the 5 lines after the
  // label for an Arabic name-like line (>= 2 tokens, no digits, not a
  // label). Always reviewed — a name found this way was not anchored
  // to its label by the pairing.
  if (!husband.value && husbandLabelIdx >= 0) {
    for (const line of lines.slice(husbandLabelIdx + 1, husbandLabelIdx + 6)) {
      if (anyLabelRe.test(line)) continue;
      const c = cleanHusbandName(line);
      if (c.name && c.name.split(' ').length >= 2) {
        husband = { value: c.name, confidence: 0.6, source: line, needsReview: true };
        break;
      }
    }
    if (!husband.value) {
      warnings.push('Husband name label found but the name could not be read — enter it manually');
    }
  }

  // 4. Consistency between the two fields.
  if (marital.value === 'متزوجة' && !husband.value) {
    // A married woman's card MUST carry the husband's name — its
    // absence means the name was missed, not that there is none.
    husband = { value: null, confidence: 0.3, source: marital.source, needsReview: true };
    warnings.push('Marital status is متزوجة but no husband name was found on the back — check the card');
  } else if (marital.value && marital.value !== 'متزوجة' && husband.value) {
    // A husband name on a card whose status is not متزوجة contradicts
    // the status reading — keep the name, force review of both.
    husband = { ...husband, confidence: husband.confidence * 0.6, needsReview: true };
    marital = { ...marital, confidence: Math.min(marital.confidence, 0.6), needsReview: true };
    warnings.push(`Husband name found but marital status reads ${marital.value} — verify both`);
  } else if (!marital.value && husband.value) {
    // A husband name with no readable status: the card is a married
    // woman's. Infer the status, but never auto-accept an inference.
    marital = { value: 'متزوجة', confidence: 0.6, source: husband.source, needsReview: true };
    warnings.push('Marital status inferred as متزوجة from the husband name — confirm it');
  } else if (marital.value && MARITAL_ABSENT_OK.includes(marital.value) && !husband.value) {
    // Expected absence: single / divorced / widowed / married man —
    // no husband name belongs on the card.
    husband = { value: null, confidence: 0.9, source: marital.source, needsReview: false };
  }
  return { maritalStatus: marital, husbandName: husband, rawMarital, warnings };
}

function mergeScored<T>(
  primary: ScoredField<T>,
  secondary: ScoredField<T> | undefined,
  equal: (a: T, b: T) => boolean
): ScoredField<T> {
  if (!secondary) return primary;
  if (primary.value !== null && secondary.value !== null) {
    if (equal(primary.value, secondary.value)) {
      // Both engines read the same value independently — the strongest
      // signal this parser can produce. Still never exceeds 0.98:
      // OCR text is not ground truth. And agreement does NOT clear a
      // review flag: two weak readings agreeing (e.g. both via the
      // fallback scan, or both via a ز/ر confusion) is still weak.
      return {
        value: primary.value,
        confidence: Math.min(0.98, Math.max(primary.confidence, secondary.confidence) + 0.05),
        source: primary.source,
        needsReview: primary.needsReview || secondary.needsReview
      };
    }
    // Disagreement: keep the PRIMARY (Paddle) value, halve its
    // confidence, force review. Never silently pick the secondary.
    return {
      value: primary.value,
      confidence: primary.confidence * 0.5,
      source: primary.source,
      needsReview: true
    };
  }
  if (primary.value === null && secondary.value !== null) {
    // Only the cross-check engine saw it — take it at a penalty and
    // force review; the primary engine missing a short word is common,
    // but a value no primary read is not auto-accepted.
    return {
      value: secondary.value,
      confidence: secondary.confidence * 0.7,
      source: secondary.source,
      needsReview: true
    };
  }
  // Primary has it, secondary is silent — silence is not evidence
  // against; keep the primary reading unchanged.
  return primary;
}

/**
 * Dual-engine extraction of the two focus fields.
 *
 * @param primaryText   OCR text from the PRIMARY engine (PaddleOCR).
 * @param secondaryText OCR text from the SECONDARY engine (Tesseract),
 *                      used only as a cross-check; omit for single
 *                      engine use. Pass them in this order — swapping
 *                      them silently changes which value wins a
 *                      disagreement.
 * @returns { maritalStatus, husbandName } as ScoredFields.
 */
export function extractIdBackMaritalFields(
  primaryText: string,
  secondaryText?: string
): { maritalStatus: ScoredField<MaritalStatusValue>; husbandName: ScoredField<string> } {
  const p = parseMaritalSingle(primaryText);
  const s = secondaryText !== undefined ? parseMaritalSingle(secondaryText) : undefined;
  const nameEqual = (a: string, b: string) => normalizeArabicForMatch(a) === normalizeArabicForMatch(b);
  const maritalStatus = mergeScored(p.maritalStatus, s?.maritalStatus, (a, b) => a === b);
  let husbandName = mergeScored(p.husbandName, s?.husbandName, nameEqual);
  // The merged husband absence must follow the MERGED status, not
  // the primary-only status: e.g. primary read "أعزب" alone (husband
  // absent, fine) but the merge settled on "متزوجة" from the
  // secondary — then a missing husband name is a gap, not an OK.
  if (maritalStatus.value === 'متزوجة' && !husbandName.value) {
    husbandName = { value: null, confidence: 0.3, source: maritalStatus.source, needsReview: true };
  } else if (
    maritalStatus.value &&
    MARITAL_ABSENT_OK.includes(maritalStatus.value) &&
    !husbandName.value &&
    husbandName.needsReview
  ) {
    husbandName = { value: null, confidence: 0.9, source: maritalStatus.source, needsReview: false };
  }
  return { maritalStatus, husbandName };
}

export function extractEgyptianIdBackFields(rawText: string): EgyptianIdBackFields {
  const normalized = stripBidiMarks(normalizeArabicDigits(rawText.replace(/\r/g, '\n')));
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  const warnings: string[] = [
    'PDF417 barcode on the back is not read by OCR — printed fields only; verify the factory number against the card.'
  ];
  const sources: Record<string, string> = {};
  let address = '';
  let factoryNumber = '';
  let issueDate = '';
  let expiryDate = '';
  let profession = '';
  let religion = '';
  let maritalStatus = '';

  // Value after a label on the same line; if the label is bare, the
  // next non-label line is the value (PSM 11 splits label/value).
  // Run-aware pairing lives in pairValueAfterLabel above (shared with
  // the marital pass); run bounds use BACK_LABELS_ALT only — ANY_LABEL
  // also matches header lines (بطاقة / جمهورية / PDF417) which are not
  // part of a label/value block; walking back over them mis-pairs the
  // first real label (regression: address read as the factory number).
  const nextValue = (idx: number): { value: string; line: string; idx: number } | null =>
    pairValueAfterLabel(lines, idx, BACK_LABELS_ALT, ANY_LABEL);

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const take = (labelRe: RegExp): { value: string; line: string; idx: number } | null =>
      takeLabelValue(lines, li, labelRe, BACK_LABELS_ALT, ANY_LABEL);

    if (!address) {
      const v = take(LABELS.address);
      if (v) {
        // Address may continue on a second line (street, then district).
        let addr = v.value;
        const cont = lines[v.idx + 1];
        if (!addr.includes(',') && cont && !ANY_LABEL.test(cont) && /[\u0600-\u06FF]/.test(cont) && !/\d{4}/.test(cont)) {
          addr = `${addr} ${cont}`;
        }
        address = addr;
        sources.address = v.line;
      }
    }
    if (!factoryNumber) {
      const v = take(LABELS.factory);
      if (v) {
        const digits = v.value.replace(/\D/g, '');
        if (digits) {
          factoryNumber = digits;
          sources.factoryNumber = v.line;
        }
      }
    }
    if (!expiryDate) {
      const v = take(LABELS.expiry);
      if (v) {
        const d = tryDate(v.value);
        if (d) {
          expiryDate = d;
          sources.expiryDate = v.line;
        } else if (v.value) {
          warnings.push(`Expiry date on the back could not be read ("${v.value}") — enter it manually`);
        }
      }
    }
    if (!issueDate) {
      const v = take(LABELS.issue) || take(LABELS.issueAlt);
      if (v) {
        const d = tryDate(v.value);
        if (d) {
          issueDate = d;
          sources.issueDate = v.line;
        }
      }
    }
    if (!profession) {
      const v = take(LABELS.profession);
      if (v) {
        profession = v.value;
        sources.profession = v.line;
      }
    }
    if (!religion) {
      const v = take(LABELS.religion);
      if (v) {
        religion = v.value;
        sources.religion = v.line;
      }
    }
    if (!maritalStatus) {
      const v = take(LABELS.marital);
      if (v) {
        maritalStatus = v.value;
        sources.maritalStatus = v.line;
      }
    }
  }

  // Focus fields (single-engine parse of the same text; the
  // dual-engine merge lives in extractIdBackMaritalFields).
  const focus = parseMaritalSingle(rawText);
  warnings.push(...focus.warnings);
  if (focus.maritalStatus.source) sources.maritalStatus = focus.maritalStatus.source;
  if (focus.husbandName.source) sources.husbandName = focus.husbandName.source;

  return {
    address,
    factoryNumber,
    issueDate,
    expiryDate,
    profession,
    religion,
    maritalStatus,
    maritalStatusDetail: focus.maritalStatus,
    husbandName: focus.husbandName,
    pdf417: 'OUT_OF_SCOPE',
    warnings,
    sources
  };
}
