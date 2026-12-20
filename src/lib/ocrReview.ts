/**
 * OCR review helpers (audit fixes 2026-12-20) — pure functions shared
 * by the scan modal (and mirrored server-side where approval is
 * enforced): plain-Arabic warning translation for reception, national
 * ID normalization/validation, and the short-name heads-up.
 *
 * Server warnings are technical English (engine names, MSE numbers,
 * gate reasons) — those belong in diagnostics, not in front of the
 * receptionist. `translateOcrWarning` maps each known warning family
 * to one plain Arabic sentence; an unknown warning becomes a generic
 * «راجع البيانات» line instead of leaking raw technical text.
 */
import { toWesternDigits } from './guestSearch.ts';

/** Normalize a typed/scanned ID number: Eastern Arabic digits → Western, spaces/dashes stripped. */
export function normalizeIdNumber(s: string): string {
  return toWesternDigits(String(s || '')).replace(/[\s-]/g, '');
}

/**
 * Egyptian national ID gate for approval: exactly 14 digits after
 * normalization. Returns an Arabic error message, or null when valid.
 * (Structure/checksum stay advisory — the official checksum algorithm
 * is unpublished; length + digits is the hard gate.)
 */
export function egyptianIdError(s: string): string | null {
  const d = normalizeIdNumber(s);
  if (!d) return 'الرقم القومي مطلوب قبل الاعتماد.';
  if (!/^\d+$/.test(d)) return 'الرقم القومي يجب أن يكون أرقامًا فقط — راجع الرقم على البطاقة.';
  if (d.length !== 14) return `الرقم القومي يجب أن يكون 14 رقمًا — المكتوب الآن ${d.length} رقمًا. راجع الرقم على البطاقة.`;
  return null;
}

/**
 * Marital status (الحالة الاجتماعية) — Batch B. Muhammad: «اظهر بس
 * مش مطلوبه»: the value is SHOWN (scan review + guest file) and
 * editable, but it is NEVER required — empty never blocks approval
 * or saving. Canonical values exactly as printed on the card back
 * (mirrors MaritalStatusValue in server/services/egyptianIdBack.ts).
 */
export const MARITAL_STATUS_OPTIONS = [
  'أعزب', 'متزوج', 'متزوجة', 'مطلق', 'مطلقة', 'أرمل', 'أرملة'
] as const;

/**
 * Digit-by-digit verification (Batch B): group a national ID for
 * visual comparison against the card — 4-4-4-2 for a full 14-digit
 * number («2880 5150 1099 99»). Partial input groups what exists so
 * the receptionist can compare while typing; non-digits are dropped
 * after Eastern→Western normalization.
 */
export function groupNationalId(s: string): string[] {
  const d = normalizeIdNumber(s).replace(/\D/g, '');
  if (!d) return [];
  const groups: string[] = [];
  let rest = d;
  for (const size of [4, 4, 4, 2]) {
    if (!rest) break;
    groups.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  if (rest) groups.push(rest);
  return groups;
}

/** Relative (0–1) crop zone on the card image. */
export interface RelativeZone { x: number; y: number; width: number; height: number }

/**
 * Where the enlarged national-number strip is cropped from in the
 * review photo (CSS crop of the existing preview — no extra server
 * work, weak-device safe). The receptionist's own drawn number zone
 * wins when present (exact); otherwise the Egyptian ID front template
 * band: the number prints large across the bottom of the card.
 */
export const ID_FRONT_NUMBER_STRIP_ZONE: RelativeZone = { x: 0.01, y: 0.7, width: 0.98, height: 0.28 };

export function numberStripZone(
  drawn: RelativeZone | null | undefined,
  templateId: string
): RelativeZone | null {
  if (drawn && drawn.width > 0 && drawn.height > 0) return drawn;
  if (templateId === 'EGY_ID_FRONT') return ID_FRONT_NUMBER_STRIP_ZONE;
  return null;
}

/** True when a name looks incomplete (< 3 words) — warn, never block. */
export function nameLooksShort(name: string): boolean {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length < 3;
}

const WARNING_RULES: Array<{ test: RegExp; ar: string }> = [
  // Wrong card side (server already writes these in Arabic — keep as-is).
  { test: /يبدو أن الصورة ل(ظهر|وجه) البطاقة/, ar: '' },
  // Engine degraded / unavailable.
  {
    test: /OCR engine unavailable|extraction ran degraded|engine.*failed|second pass failed|zone pass failed/i,
    ar: 'محرك القراءة لم يعمل بكامل قوته في هذه المسحة — قد تكون بعض البيانات ناقصة، راجع كل حقل على البطاقة نفسها.'
  },
  // Flagged number: checksum / unverified digit reads.
  {
    test: /checksum|check digit|UNVERIFIED|digit reader|digit ladder|lazy NID|abstained/i,
    ar: 'الرقم القومي غير مؤكد آليًا — قارنه رقمًا برقم مع البطاقة قبل الاعتماد.'
  },
  // Image quality.
  {
    test: /غير حادة|poor quality|blank or unreadable|almost nothing|unreadable|tilted/i,
    ar: 'جودة الصورة ضعيفة — إن كانت البيانات ناقصة أعد التصوير بإضاءة أفضل وثبّت الهاتف.'
  },
  // No Arabic read.
  {
    test: /NO_ARABIC_TEXT|no Arabic/i,
    ar: 'لم تُقرأ أي حروف عربية من الصورة — اكتب الاسم العربي يدويًا أو أعد التصوير.'
  },
  // Empty regions.
  {
    test: /Name region read empty/i,
    ar: 'لم يُقرأ الاسم من الصورة — اكتبه يدويًا كما هو على البطاقة.'
  },
  {
    test: /Husband-name region read empty|husband name could not be read|no husband name/i,
    ar: 'لم يُقرأ اسم الزوج من ظهر البطاقة — اكتبه يدويًا إن وُجد، أو اعتمد بدونه.'
  },
  // Zone vs whole-page disagreement.
  {
    test: /Zone (name|number)|differs from the whole-page|disagrees with the whole-page/i,
    ar: 'اختلفت قراءتان للبيانات — تأكد من القيمة الصحيحة على البطاقة نفسها.'
  },
  {
    test: /regions you marked/i,
    ar: 'تمت القراءة من المناطق التي حددتها يدويًا — قارن القيم بالبطاقة نفسها قبل الاعتماد.'
  },
  // ID structure / cross-field mismatches.
  {
    test: /ID structure invalid|structural validation/i,
    ar: 'الرقم القومي لا يطابق التركيب المعتاد — راجعه على البطاقة قبل الاعتماد.'
  },
  {
    test: /differs from ID-derived|Printed (birth date|gender)/i,
    ar: 'يوجد اختلاف بين المطبوع على البطاقة والمستنتج من الرقم القومي — راجع الحقول قبل الاعتماد.'
  },
  {
    test: /identical — one of them was misread/i,
    ar: 'الرقم القومي للزوج والزوجة متطابقان — أحدهما مقروء خطأ، راجعهما على القسيمة.'
  },
  {
    test: /Marriage date is in the future/i,
    ar: 'تاريخ الزواج في المستقبل — راجعه على القسيمة.'
  },
  {
    test: /under 18|minimum marriage age/i,
    ar: 'يوجد تنبيه بخصوص سن الزواج في القسيمة — راجع التواريخ قبل الاعتماد.'
  },
  // Passport / MRZ.
  {
    test: /MRZ/i,
    ar: 'شريط القراءة الآلي في الجواز يحتاج مراجعة — تأكد من كل حقل على الجواز نفسه.'
  },
  {
    test: /expiry date is in the past/i,
    ar: 'تاريخ انتهاء المستند قد مضى — تأكد من التاريخ على المستند نفسه.'
  },
  {
    test: /nationality code/i,
    ar: 'رمز الجنسية غير معروف — تأكد من الجنسية على المستند نفسه.'
  },
  // Template / document-type uncertainty.
  {
    test: /Template identified|confirm the document type/i,
    ar: 'نوع المستند غير مؤكد — تأكد أن نوع المستند المختار يطابق الصورة.'
  },
  {
    test: /No identity fields found|blank or unreadable/i,
    ar: 'لم تُقرأ بيانات هوية من الصورة — أعد التصوير أو اكتب البيانات يدويًا.'
  },
  {
    test: /Card not found/i,
    ar: 'لم تُعثر على البطاقة في الصورة — صوّر البطاقة كاملة داخل الإطار أو حدّد المناطق يدويًا.'
  },
  // Back-of-card marital hints.
  {
    test: /Marital status/i,
    ar: 'راجع الحالة الاجتماعية واسم الزوج على ظهر البطاقة قبل الاعتماد.'
  },
  {
    test: /Expiry date on the back/i,
    ar: 'لم يُقرأ تاريخ الانتهاء من ظهر البطاقة — اكتبه يدويًا إن احتجته.'
  }
];

/**
 * One plain-Arabic sentence for a server warning. Already-Arabic
 * warnings (wrong side, sharpness) pass through with the technical
 * parenthetical stripped. Unknown technical text never leaks raw.
 */
export function translateOcrWarning(warning: string): string {
  const w = String(warning || '').trim();
  if (!w) return '';
  for (const rule of WARNING_RULES) {
    if (rule.test.test(w)) {
      if (rule.ar) return rule.ar;
      // Pass-through Arabic: drop technical parentheticals like (حدة Laplacian 12، الحد 25).
      return w.replace(/\([^)]*[A-Za-z][^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    }
  }
  if (/[؀-ۿ]/.test(w) && !/[A-Za-z]{4,}/.test(w)) return w;
  return 'تنبيه من القراءة الآلية — راجع البيانات على المستند نفسه قبل الاعتماد.';
}

/** Translate + de-duplicate a warning list for the review banner. */
export function translateOcrWarnings(warnings: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const w of warnings) {
    const t = translateOcrWarning(String(w || ''));
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Guest date fields (DOB / issue / expiry) — dialect-safe parsing.
 *
 * On Postgres these columns are DATE; on SQLite TEXT. Sending '' for
 * an empty date (the normal front-of-card case: issue/expiry are
 * printed on the BACK) is accepted by SQLite but rejected by
 * Postgres ("invalid input syntax for type date"), which surfaced
 * live (2026-12-20) as a generic approval failure. So: empty means
 * NULL, known formats normalize to ISO, and an impossible or
 * unreadable date is a specific Arabic error naming the field —
 * never a silent 500.
 */
export type GuestDateParse =
  | { ok: true; value: string | null }
  | { ok: false; message: string };

export function parseGuestDate(value: unknown, labelAr: string): GuestDateParse {
  const raw = toWesternDigits(String(value ?? '')).trim();
  if (!raw) return { ok: true, value: null };
  let y = 0, m = 0, d = 0;
  let match = raw.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
  if (match) {
    y = Number(match[1]); m = Number(match[2]); d = Number(match[3]);
  } else if ((match = raw.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/))) {
    d = Number(match[1]); m = Number(match[2]); y = Number(match[3]);
  } else {
    return { ok: false, message: `${labelAr} غير مفهوم — اكتبه بصيغة يوم/شهر/سنة أو اتركه فارغًا.` };
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    y < 1900 || y > 2100 ||
    dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d
  ) {
    return { ok: false, message: `${labelAr} غير صحيح — راجع اليوم والشهر والسنة على البطاقة.` };
  }
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { ok: true, value: iso };
}
