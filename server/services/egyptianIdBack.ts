// Egyptian national ID — BACK template.
// The back carries the printed fields the front does not: address
// (العنوان), factory number (رقم المصنع), and sometimes profession,
// religion and marital status (المهنة / الديانة / الحالة الاجتماعية).
// The PDF417 barcode on the back is OUT OF SCOPE: Tesseract cannot read
// PDF417 (audit §3.4) — the parser extracts the printed fields only and
// always warns the reviewer that the barcode was not read. The factory
// number is an OCR reading only — never verified, the reviewer confirms it.
//
// Labels are matched space-tolerantly: Tesseract glues RTL labels
// ("تاريخالانتهاء", "رقمالمصنع"), so every label regex allows zero or
// more spaces between the label's words. Both shapes are handled:
// same-line `label: value` and bare-label-then-value-on-the-next-line
// (the PSM 11 sparse-text pipeline splits them, same as the front).
import { stripBidiMarks, normalizeArabicDigits, normalizeOcrDateSeparators, alefTolerantLabel } from './egyptianId.ts';

export interface EgyptianIdBackFields {
  address: string;
  factoryNumber: string;
  issueDate: string;
  expiryDate: string;
  profession: string;
  religion: string;
  maritalStatus: string;
  /** Always 'OUT_OF_SCOPE' — Tesseract cannot read PDF417. */
  pdf417: 'OUT_OF_SCOPE';
  warnings: string[];
  sources: Record<string, string>;
}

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
const L = (label: string) => new RegExp(`^${alefTolerantLabel(label)}\\s*[:：.\\-ـ]?\\s*`);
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
const ANY_LABEL = new RegExp(
  `^(?:${alefTolerantLabel('العنوان')}|${alefTolerantLabel('رقم المصنع')}|${alefTolerantLabel('تاريخ الإصدار')}|${alefTolerantLabel('تاريخ الاصدار')}|${alefTolerantLabel('تاريخ الانتهاء')}|${alefTolerantLabel('المهنة')}|${alefTolerantLabel('الديانة')}|${alefTolerantLabel('الحالة الاجتماعية')}|بطاقة|جمهورية|PDF417)`
);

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
  // Run-aware pairing (same as the generic extractor): when idx is
  // part of a run of consecutive bare labels, pair positionally,
  // label[i] <-> value[i]. Run bounds use VALUE_LABEL only — ANY_LABEL
  // also matches header lines (بطاقة / جمهورية / PDF417) which are not
  // part of a label/value block; walking back over them mis-pairs the
  // first real label (regression: address read as the factory number).
  const VALUE_LABEL = new RegExp(
    `^(?:${alefTolerantLabel('العنوان')}|${alefTolerantLabel('رقم المصنع')}|${alefTolerantLabel('تاريخ الإصدار')}|${alefTolerantLabel('تاريخ الاصدار')}|${alefTolerantLabel('تاريخ الانتهاء')}|${alefTolerantLabel('المهنة')}|${alefTolerantLabel('الديانة')}|${alefTolerantLabel('الحالة الاجتماعية')})`
  );
  const nextValue = (idx: number): { value: string; line: string; idx: number } | null => {
    let runStart = idx;
    while (runStart - 1 >= 0 && VALUE_LABEL.test(lines[runStart - 1])) runStart--;
    let runEnd = idx;
    while (runEnd + 1 < lines.length && VALUE_LABEL.test(lines[runEnd + 1])) runEnd++;
    if (runEnd > runStart) {
      const vi = runEnd + 1 + (idx - runStart);
      const val = lines[vi];
      if (!val || ANY_LABEL.test(val)) return null;
      return { value: val, line: val, idx: vi };
    }
    const v = lines[idx + 1];
    if (!v || ANY_LABEL.test(v)) return null;
    return { value: v, line: v, idx: idx + 1 };
  };

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const take = (labelRe: RegExp): { value: string; line: string; idx: number } | null => {
      if (!labelRe.test(line)) return null;
      const after = line.replace(labelRe, '').trim();
      if (after) return { value: after, line, idx: li };
      return nextValue(li);
    };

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

  return { address, factoryNumber, issueDate, expiryDate, profession, religion, maritalStatus, pdf417: 'OUT_OF_SCOPE', warnings, sources };
}
