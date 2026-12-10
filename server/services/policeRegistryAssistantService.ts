/**
 * Foreign-guest police registry — AI assistant (wave-3 item 10).
 *
 * READ-ONLY. The assistant never registers anyone and never
 * changes any registration state: it reads the live guest files
 * and passport scans and answers which current foreign guests
 * are ready for police registration, what one foreign guest is
 * missing, and what is missing hotel-wide.
 *
 * What EXISTS (verified from the code, not assumed):
 * - There is NO police registry in the system — zero matches for
 *   «police» / «شرطة» in server/ and src/, no registration-status
 *   field on any table, no police page or service. Nothing here
 *   invents a registration status: every answer says so plainly.
 * - What the system DOES have: `guests.nationality`,
 *   `guests.document_type` (PASSPORT / NATIONAL_ID) and
 *   `guests.date_of_birth`, plus passport scans in
 *   `ocr_documents` (document_type PASSPORT or a PASSPORT_*
 *   template, status PENDING_REVIEW / APPROVED / REJECTED,
 *   migration 002). An APPROVED passport scan is the document
 *   the police form needs — that is the readiness signal.
 * - The same «current guests» scope as the documents track:
 *   stays CHECKED_IN (in-house whatever the checkout date) or
 *   CONFIRMED with check_out_date >= today.
 *
 * Foreign = the guest's nationality is recorded and is not
 * Egyptian, OR the declared document_type is PASSPORT (a
 * passport implies a foreign guest even when the nationality
 * field is empty). A NATIONAL_ID guest with an empty nationality
 * is Egyptian (a national ID implies Egyptian).
 *
 * Readiness items for registration (all three must hold):
 * - passport: an APPROVED passport scan on file (PENDING_REVIEW
 *   is shown separately — it is not a document on file; REJECTED
 *   is still missing).
 * - nationality: the nationality field is recorded.
 * - dob: a date of birth is recorded in the guest file (the VALUE
 *   is never shown — only «تاريخ الميلاد» as a missing label).
 *
 * Rules (from the user's standing decisions):
 * - Gate `guests.view` — the same gate as GET /api/guests and
 *   the Guests page: SYSTEM_ADMIN, HOTEL_MANAGER,
 *   FRONT_DESK_MANAGER, RECEPTIONIST, ACCOUNTING_MANAGER,
 *   BUFFET_STAFF, LAUNDRY_STAFF and TOURS_STAFF hold it
 *   (verified from the seed roles). The receptionist sees her
 *   guests' registration readiness — that is her job (she scans
 *   the passports: ocr.scan). ACCOUNTANT, TREASURER,
 *   STOREKEEPER, RESTAURANT_MANAGER, MAINTENANCE_STAFF and
 *   HOUSEKEEPING_STAFF do NOT — they get the standard refusal
 *   with NO figures and NO guest names, exactly as the page
 *   refuses them.
 * - NO passport numbers and NO national ID numbers are ever
 *   shown: the service never selects `id_number`. No birth year
 *   is ever shown (only the day + month of the property date in
 *   the sources line, never a guest's birth date). No salaries
 *   ever: nothing in this service reads a salary column.
 * - The assistant never registers, files, or changes anything —
 *   registration itself happens in the police register (paper /
 *   electronic) outside the system; the passport is scanned from
 *   the OCR page or the guest file on the Guests page.
 *
 * Detection lives here too (detectPoliceIntent): the assistant's
 * detectIntent calls it from block 0c22, AFTER open complaints
 * (0c21) and BEFORE availability (0d) — and the same result is
 * computed early as `policeWord` so the housekeeping room-status
 * / ready-rooms branches (0c2), the buffet branches (0c6), the
 * price block (0c7), the folio block (0c9), the search block
 * (0c11), the lost-found branch (0c12), the documents block
 * (0c18), the pre-arrival block (0c19), the guest-CRM block
 * (0d2) and the generic pending / low-stock rules (12 / 15)
 * never steal a police question: «الضيف الأجنبي في غرفة 101
 * متسجل؟» is a police question, not a guest-CRM card, and «إيه
 * اللي ناقص للتسجيل؟» is a police question, not the stock list.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type PoliceSection = 'list' | 'guest' | 'missing';

/** One registration-readiness item — the label is shown, the
 * underlying value (passport number, birth date) never is. */
export type PoliceMissingItem = 'passport' | 'nationality' | 'dob';

export const POLICE_MISSING_LABEL: Record<PoliceMissingItem, string> = {
  passport: 'جواز السفر (مسح معتمد)',
  nationality: 'الجنسية',
  dob: 'تاريخ الميلاد'
};

export interface PoliceDetected {
  intent: 'police_unregistered' | 'police_guest' | 'police_missing';
  /** Guest name the question names (guest intent only). */
  query?: string;
  /** Room number the question names (guest intent only). */
  roomNumber?: string;
  /** Booking number the question names (guest intent only). */
  bookingNumber?: string;
}

export interface PoliceGuestRow {
  id: number;
  nameAr: string;
  nameEn: string;
  guestCode: string;
  /** Nationality as recorded in the guest file ('' when missing). */
  nationality: string;
  documentType: string;
  isForeign: boolean;
  /** Rooms of the guest's active stay(s), if any. */
  roomNumbers: string[];
  bookingNumbers: string[];
  /** 'مقيم' / 'وصول اليوم' / 'وصول قادم' / '' (no active stay). */
  stayStatus: string;
  hasPassport: boolean;
  /** A passport scan is waiting for review (not on file yet). */
  pendingPassport: boolean;
  /** Registration items still missing (empty = ready). */
  missing: PoliceMissingItem[];
  /** All three readiness items hold. */
  ready: boolean;
}

export interface PoliceRich {
  kind: 'police';
  section: PoliceSection;
  /** Today (property date, ISO). */
  date: string;
  /** '9 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  guest: PoliceGuestRow | null;
  /** List section: current foreign guests, not-ready first.
   * Missing section: current foreign guests missing something.
   * Guest section: the other foreign guests of the same stay. */
  guests: PoliceGuestRow[];
  totalForeign: number;
  totalReady: number;
  totalNotReady: number;
  missingPassport: number;
  missingNationality: number;
  missingDob: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface PoliceAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: PoliceRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Police-registry readiness — same gate as the Guests page
 * (`GET /api/guests` requires `guests.view`). ACCOUNTANT,
 * TREASURER, STOREKEEPER, RESTAURANT_MANAGER, MAINTENANCE_STAFF
 * and HOUSEKEEPING_STAFF do NOT hold it — they get the standard
 * refusal with no figures and no guest names. */
export function canSeePolice(user: AuthUser): boolean {
  return user.permissions.includes('guests.view');
}

/* ------------------------------------------------------------------ */
/* Arabic normalisation + name extraction (local copy — this service
 * must not import assistantService.ts, which imports this file).    */
/* ------------------------------------------------------------------ */

function normAr(s: string): string {
  return String(s || '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokensOf(normalized: string): string[] {
  return normalized.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
}

const POLICE_STOP_WORDS = new Set([
  'شرطه', 'الشرطه', 'شرطي', 'الشرطي',
  'اجنبي', 'الاجنبي', 'اجانب', 'الاجانب', 'اجنبيه', 'الاجنبيه', 'اجنبيات', 'الاجنبيات',
  'تسجيل', 'التسجيل', 'تسجيلات', 'التسجيلات', 'متسجل', 'المتسجل', 'متسجله', 'المتسجله',
  'متسجلين', 'المتسجلين', 'متسجلش', 'متسجلوش', 'مسجل', 'المسجل', 'مسجله', 'المسجله', 'مسجلين', 'المسجلين',
  'مسجلش', 'اتسجلش', 'تسجلش',
  'سجل', 'السجل', 'سجلوا', 'سجلت', 'سجلنا', 'سجلوه', 'اتسجل',
  'جواز', 'الجواز', 'جوازات', 'الجوازات', 'سفر', 'السفر',
  'ناقص', 'الناقص', 'ناقصه', 'الناقصه', 'ناقصين', 'الناقصين', 'ناقصهم', 'الناقصهم',
  'مفقود', 'المفقود', 'مفقوده', 'المفقوده', 'مفقودين',
  'جاهز', 'الجاهز', 'جاهزه', 'الجاهزه', 'جاهزين', 'الجاهزين', 'تجهيز', 'التجهيز',
  'جنسيه', 'الجنسيه', 'جنسيات', 'الجنسيات',
  'ميلاد', 'الميلاد', 'تاريخ', 'التاريخ',
  'ضيف', 'الضيف', 'ضيوف', 'الضيوف', 'نزيل', 'النزيل', 'نزلاء', 'النزلاء',
  'عميل', 'العميل', 'عملاء', 'العملاء',
  'مقيم', 'المقيم', 'مقيمين', 'المقيمين', 'واصل', 'الواصل', 'واصلين', 'الواصلين',
  'غرفه', 'الغرفه', 'غرف', 'الغرف', 'حجز', 'الحجز',
  'ايه', 'مين', 'فين', 'كام', 'كم', 'هل', 'ليه', 'ازاي', 'عليه', 'عليها',
  'عنده', 'عندها', 'عندهم', 'عندنا', 'عندي', 'عندك', 'عندكم', 'فيه', 'في', 'فى', 'من', 'الي', 'إلى', 'على',
  'ده', 'دي', 'دا', 'دول', 'اللي', 'لسه', 'باقي', 'باقى', 'موجود', 'موجوده',
  'موجودين', 'كامل', 'كامله', 'مكتمل', 'مكتمله', 'ايه', 'هو', 'هي', 'كان',
  'كانت', 'اسمه', 'اسم', 'بتاع', 'بتاعت', 'ل', 'لل', 'و', 'يا', 'لو',
  'عيد', 'امتي', 'متي',
  'دخول', 'الدخول', 'خروج', 'الخروج',
  'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول',
  'دور', 'ابحث', 'بحث', 'لاقي', 'اوجد', 'فتش', 'تدور', 'تبحث',
  'حاله', 'الحاله', 'جاهزه', 'وضع', 'اخبار',
  'صفحه', 'الصفحه'
]);

/** Guest name out of the question — the police / foreign /
 * registration / room words are stripped, the rest is the name
 * («إيلينا متسجلة في الشرطة؟» → «إيلينا»). A room or BK number
 * is kept whole by the caller. */
export function extractPoliceQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (POLICE_STOP_WORDS.has(t)) return false;
      // «للتسجيل» / «للشرطة» — the «لل» prefix must be stripped
      // before the stop check, or «للتسجيل» survives and poisons
      // the name lookup (same ؟ lesson as the other services).
      const stripped = t.replace(/^لل/, '').replace(/^[لب]/, '');
      if (stripped !== t && POLICE_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t)) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const BK_RE = /BK-\d{4}-\d{4}/i;

/** A draft / reply verb as a whole word («ابعت رسالة ترحيب
 * للضيفة الأجنبية» is a WhatsApp draft, not a lookup — 0c0
 * owns it). */
const REPLY_WORD_RE = /(?:^|[\s؟?و])(رد|الرد|ردود|أجب|اجب)(?:[\s؟?]|$)/;

export function detectPoliceIntent(q: string, rawQuestion: string): PoliceDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectComplaintIntent / detectDocIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const has = (...ws: string[]) => ws.some((w) => q.includes(normAr(w)));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(normAr(w)));

  // A draft is NOT a lookup: «ابعت رسالة ترحيب للضيفة
  // الأجنبية» / «جهّز رسالة بالإنجليزي للضيف الأجنبي» is a
  // message to write (0c0 / 0c13 own it).
  const draftWord = has(
    'رساله', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات',
    'ابعت', 'ارسل', 'ابعث', 'اعتذار', 'اعتذر', 'تهنئه', 'هني', 'هنئ', 'بارك'
  );
  const tellGuest = has('بلغه', 'بلغها', 'بلغهم') ||
    (hasTok('قول', 'قولي') && has('للضيف', 'للنزيل', 'للعميل'));
  if (draftWord || tellGuest || REPLY_WORD_RE.test(q)) return null;

  // A birthday question is never a police question («عيد ميلاد
  // الضيف الأجنبي امتى؟» is owned by 0c20) — without this, the
  // «أجنبي» word alone would make policeWord true and guard
  // other blocks for a birthday question.
  if (has('عيد ميلاد')) return null;

  // Words are matched against the NORMALISED question (q) — write
  // them normalised (ة→ه, أ→ا, ى→ي), or they never match.
  // - «شرطه» is TOKEN-matched: plain has('شرط') would also match
  //   «شروط» (terms — «إيه شروط الحجز؟» is not a police question).
  // - «اجنبي» / «اجانب» are matched as separate words: the
  //   common substring «اجنب» is NOT a substring of «اجانب»
  //   (اجانب = ا ج ا ن ب, اجنبي = ا ج ن ب ي — the extra ا
  //   breaks it), so a plain has('اجنب') matches nothing.
  // - «تسجيل» / «متسجل» / «مسجل» are substrings that also cover
  //   «التسجيل» / «متسجلش» / «مسجلين». Bare «سجل» is deliberately
  //   NOT a register word on its own («سجل الدخول» is a login,
  //   «سجل الضيف» is the guest file) — it only counts as a token
  //   next to a police or foreign word, via the branches below.
  const policeNoun = hasTok('شرطه', 'الشرطه');
  const foreignWord = has('اجنبي', 'اجانب', 'foreign');
  const registerWord =
    has('تسجيل', 'متسجل', 'مسجل') ||
    hasTok('سجل', 'سجلوا', 'سجلت', 'سجلنا', 'سجلوه');
  if (!policeNoun && !foreignWord && !registerWord) return null;

  // «لسه» is deliberately NOT a missing word here: «مين من
  // الأجانب لسه متسجلش؟» is a LIST question («not yet
  // registered»), not a missing-items question — «لسه» only
  // means «missing» next to «ناقص» / «باقي».
  const missingWord =
    has('ناقص', 'مفقود') ||
    hasTok('باقي');
  // A money question about a foreigner («الضيف الأجنبي في غرفة
  // 101 عليه كام؟») is a folio / CRM question, not a police
  // question — the «أجنبي» word alone never owns a money
  // question. A police / registration word («شرطة» / «تسجيل»)
  // beats the money word: «الضيف الأجنبي متسجل وعليه كام؟»
  // stays police (the readiness answer).
  const moneyWord = has(
    'عليه', 'عليها', 'كام', 'كم', 'رصيد', 'مستحق', 'فاتوره', 'دفع', 'فلوس'
  );
  const moneyOnly = moneyWord && !policeNoun && !registerWord;
  const guestPluralWord = has('ضيوف', 'نزلاء', 'عملاء');
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const bkMatch = rawQuestion.match(BK_RE);
  const query = extractPoliceQuery(rawQuestion);

  // A bare register word with no police / foreign context is a
  // login or a guest-file question («تسجيل الدخول» / «سجل
  // الضيف»), NOT a police question — unless it asks what is
  // missing for registration («إيه اللي ناقص للتسجيل؟») or names
  // a guest / room / booking to register («تسجيل حجز
  // BK-2026-0002»), and no login/exit word is in it.
  if (!policeNoun && !foreignWord) {
    if (!(registerWord && (missingWord || roomMatch || bkMatch || query) && !has('دخول', 'خروج'))) return null;
  }

  // 1. ONE GUEST by room / booking — «الضيف الأجنبي في غرفة
  //    101 متسجل؟» / «تسجيل حجز BK-2026-0002».
  if ((roomMatch || bkMatch) && !guestPluralWord && !moneyOnly) {
    return {
      intent: 'police_guest',
      query,
      roomNumber: roomMatch?.[1],
      bookingNumber: bkMatch?.[0].toUpperCase()
    };
  }
  // 2. ONE GUEST by name — «إيلينا متسجلة في الشرطة؟» /
  //    «جون سميث ناقصه إيه للتسجيل؟».
  if (query && !guestPluralWord && !moneyOnly) {
    return { intent: 'police_guest', query };
  }
  // 3. ONE GUEST, no target — «الضيف الأجنبي ده متسجل؟»:
  //    the service asks which guest and lists the current
  //    foreign guests as candidates.
  if (has('ضيف', 'نزيل', 'عميل') && (policeNoun || registerWord) && !moneyOnly) {
    return { intent: 'police_guest', query };
  }
  // 4. MISSING — «إيه اللي ناقص للتسجيل؟» / «إيه اللي ناقص
  //    لتسجيل الأجانب؟» (no guest named).
  if (missingWord && !moneyOnly) {
    return { intent: 'police_missing' };
  }
  // 5. LIST — «مين من الأجانب لسه متسجلش في الشرطة؟» / «مين
  //    الأجانب اللي عندنا؟» / «فين سجل الشرطة؟» (the list answer
  //    + the «no standalone page» note covers it).
  if (moneyOnly) return null;
  return { intent: 'police_unregistered' };
}

/* ------------------------------------------------------------------ */
/* date helpers — day + month only in labels, never the year         */
/* ------------------------------------------------------------------ */

const MONTH_NAMES_AR = [
  '', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
];

/** '9 ديسمبر' — day + month only, never the year. */
function dayMonthLabel(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  if (!m || !d) return iso;
  return `${d} ${MONTH_NAMES_AR[m]}`;
}

/* ------------------------------------------------------------------ */
/* live data — same sources as the Guests page / OCR page              */
/* ------------------------------------------------------------------ */

function templateOf(extractedJson: string | null): string {
  try {
    return String(JSON.parse(extractedJson || '{}').template || '');
  } catch {
    return '';
  }
}

/** Slot of one ocr_documents row — the same classification as the
 * documents service (classifyDoc): a passport scan never fills an
 * ID-card slot, a marriage certificate never fills a card face. */
function classifyDoc(documentType: string, extractedJson: string | null): 'passport' | 'front' | 'back' | 'marriage' {
  const template = templateOf(extractedJson);
  if (template === 'MARRIAGE_CERT') return 'marriage';
  if (template === 'EGY_ID_BACK') return 'back';
  if (documentType === 'PASSPORT' || template.startsWith('PASSPORT')) return 'passport';
  return 'front';
}

/** Is an APPROVED passport scan on file for this guest, or is one
 * waiting for review? The passport NUMBER is never read — only
 * the scan's status. */
async function passportOnFile(
  db: Db,
  propertyId: number,
  guestId: number
): Promise<{ approved: boolean; pending: boolean }> {
  const docs = await db.prepare(
    `SELECT document_type, extracted_json, status FROM ocr_documents
     WHERE guest_id = ? AND property_id = ?`
  ).all(guestId, propertyId) as Array<{ document_type: string; extracted_json: string | null; status: string }>;
  let approved = false;
  let pending = false;
  for (const d of docs) {
    if (classifyDoc(String(d.document_type || ''), d.extracted_json) !== 'passport') continue;
    if (d.status === 'APPROVED') approved = true;
    else if (d.status === 'PENDING_REVIEW') pending = true;
  }
  return { approved, pending };
}

const EGYPTIAN_NATIONALITIES = new Set([
  '', 'egyptian', 'egypt', 'مصري', 'مصريه', 'مصر'
]);

/** Foreign = nationality recorded and not Egyptian, OR the
 * declared document is a passport. A NATIONAL_ID guest with an
 * empty nationality is Egyptian. */
export function isForeignGuest(nationality: string | null, documentType: string | null): boolean {
  if (String(documentType || '').toUpperCase() === 'PASSPORT') return true;
  const nat = String(nationality || '').trim().toLowerCase();
  if (nat === '') return false;
  return !EGYPTIAN_NATIONALITIES.has(nat);
}

interface GuestRow {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  document_type: string | null;
  nationality: string | null;
  date_of_birth: string | null;
}

function stayStatusLabel(stayStatus: string, checkInDate: string, today: string): string {
  if (stayStatus === 'CHECKED_IN') return 'مقيم';
  if (checkInDate <= today) return 'وصول اليوم';
  return 'وصول قادم';
}

/** Current guests: one row per guest with an active stay —
 * CHECKED_IN (in-house whatever the checkout date) or CONFIRMED
 * with check_out_date >= today. Same scope as the documents
 * track. */
async function activeGuests(
  db: Db,
  propertyId: number,
  today: string
): Promise<Array<{ guest: GuestRow; roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string }>> {
  const rows = await db.prepare(
    `SELECT g.id, g.guest_code, g.full_name, g.full_name_ar, g.document_type, g.nationality, g.date_of_birth,
            r.room_number, bk.booking_number, s.status AS stay_status, s.check_in_date
     FROM stay_guests sg
     JOIN stays s ON s.id = sg.stay_id
     JOIN guests g ON g.id = sg.guest_id
     JOIN rooms r ON r.id = s.room_id
     JOIN bookings bk ON bk.id = s.booking_id
     WHERE s.property_id = ? AND g.merged_into_guest_id IS NULL
       AND ((s.status = 'CHECKED_IN') OR (s.status = 'CONFIRMED' AND s.check_out_date >= ?))
     ORDER BY s.check_in_date ASC, g.id ASC`
  ).all(propertyId, today) as Array<{
    id: number; guest_code: string; full_name: string; full_name_ar: string;
    document_type: string | null; nationality: string | null; date_of_birth: string | null;
    room_number: string; booking_number: string; stay_status: string; check_in_date: string;
  }>;
  const byGuest = new Map<number, { guest: GuestRow; roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string; checkIn: string }>();
  for (const r of rows) {
    const label = stayStatusLabel(r.stay_status, r.check_in_date, today);
    const existing = byGuest.get(r.id);
    if (!existing) {
      byGuest.set(r.id, {
        guest: {
          id: r.id, guest_code: r.guest_code, full_name: r.full_name,
          full_name_ar: r.full_name_ar, document_type: r.document_type,
          nationality: r.nationality, date_of_birth: r.date_of_birth
        },
        roomNumbers: [String(r.room_number)],
        bookingNumbers: [String(r.booking_number)],
        stayStatus: label,
        checkIn: r.check_in_date
      });
    } else {
      if (!existing.roomNumbers.includes(String(r.room_number))) existing.roomNumbers.push(String(r.room_number));
      if (!existing.bookingNumbers.includes(String(r.booking_number))) existing.bookingNumbers.push(String(r.booking_number));
      // CHECKED_IN beats an arrival label for the same guest.
      if (label === 'مقيم') existing.stayStatus = label;
    }
  }
  return [...byGuest.values()].map(({ guest, roomNumbers, bookingNumbers, stayStatus }) => ({
    guest, roomNumbers, bookingNumbers, stayStatus
  }));
}

async function policeRow(
  db: Db,
  propertyId: number,
  guest: GuestRow,
  stayInfo: { roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string }
): Promise<PoliceGuestRow> {
  const { approved, pending } = await passportOnFile(db, propertyId, guest.id);
  const missing: PoliceMissingItem[] = [];
  if (!approved) missing.push('passport');
  if (!String(guest.nationality || '').trim()) missing.push('nationality');
  if (!String(guest.date_of_birth || '').trim()) missing.push('dob');
  return {
    id: guest.id,
    nameAr: String(guest.full_name_ar || ''),
    nameEn: String(guest.full_name || ''),
    guestCode: String(guest.guest_code || ''),
    nationality: String(guest.nationality || ''),
    documentType: String(guest.document_type || 'NATIONAL_ID'),
    isForeign: isForeignGuest(guest.nationality, guest.document_type),
    roomNumbers: stayInfo.roomNumbers,
    bookingNumbers: stayInfo.bookingNumbers,
    stayStatus: stayInfo.stayStatus,
    hasPassport: approved,
    pendingPassport: pending,
    missing,
    ready: missing.length === 0
  };
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`سجل الشرطة — جاهزية التسجيل • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: PoliceSection, date: string): PoliceRich {
  return {
    kind: 'police',
    section,
    date,
    dateLabel: dayMonthLabel(date),
    guest: null,
    guests: [],
    totalForeign: 0,
    totalReady: 0,
    totalNotReady: 0,
    missingPassport: 0,
    missingNationality: 0,
    missingDob: 0,
    notFound: null,
    candidates: [],
    knownGuests: [],
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيسجّلش حد في الشرطة ولا بيغيّر أي حالة؛ التسجيل نفسه يتم من سجل الشرطة (ورقي/إلكتروني) خارج النظام.';
const NO_REGISTRY_NOTE =
  'مهم: النظام لا يسجّل هل تم تقديم استمارة الشرطة فعلًا — لا توجد حالة تسجيل في النظام. هذه قائمة جاهزية التسجيل فقط: جواز سفر معتمد على الملف + الجنسية + تاريخ الميلاد مسجلين.';
const NO_PAGE_NOTE =
  'لا توجد صفحة سجل شرطة في النظام — جواز السفر يُمسح من صفحة المسح (OCR) أو من ملف الضيف في صفحة الضيوف.';
const PENDING_NOTE =
  'المسح المعلق لسه مش جواز سفر على الملف — لازم يتراجع ويعتمد من صفحة المسح الأول.';

function missingList(items: PoliceMissingItem[]): string {
  return items.map((i) => POLICE_MISSING_LABEL[i]).join('، ');
}

function guestLine(r: PoliceGuestRow): string {
  const where = r.roomNumbers.length > 0
    ? ` — غرفة ${r.roomNumbers.join('، ')} (${r.stayStatus})`
    : ' — بلا إقامة حالية';
  const nat = r.nationality ? ` — ${r.nationality}` : ' — الجنسية غير مسجلة';
  const readiness = r.ready
    ? 'جاهز للتسجيل ✓'
    : `ناقصه: ${missingList(r.missing)}`;
  const pending = r.pendingPassport && !r.hasPassport ? ' — جواز سفره بانتظار المراجعة' : '';
  return `• ${r.nameAr}${where}${nat} — ${readiness}${pending}`;
}

async function listAllGuests(db: Db, propertyId: number): Promise<GuestRow[]> {
  return await db.prepare(
    `SELECT id, guest_code, full_name, full_name_ar, document_type, nationality, date_of_birth
     FROM guests WHERE property_id = ? AND merged_into_guest_id IS NULL ORDER BY id ASC`
  ).all(propertyId) as unknown as GuestRow[];
}

/** Resolve the guest the question names: exact name → name
 * contains the whole query → any query token (≥ 2 chars) in the
 * name. Exactly one match wins; several → candidates; none →
 * notFound. No match is ever invented. */
function resolveGuest(
  all: GuestRow[],
  query?: string
): {
  guest?: GuestRow;
  candidates: GuestRow[];
  notFound: string | null;
} {
  if (!query) return { candidates: [], notFound: null };
  const qNorm = normAr(query);
  const exact = all.find((a) => normAr(a.full_name_ar) === qNorm || (a.full_name && a.full_name.toLowerCase() === String(query).toLowerCase()));
  if (exact) return { guest: exact, candidates: [], notFound: null };
  const contains = all.filter((a) => normAr(a.full_name_ar).includes(qNorm) || (a.full_name && a.full_name.toLowerCase().includes(String(query).toLowerCase())));
  if (contains.length === 1) return { guest: contains[0], candidates: [], notFound: null };
  if (contains.length > 1) return { candidates: contains, notFound: null };
  const qTokens = tokensOf(qNorm).filter((t) => t.length >= 2);
  const tokenHits = all.filter((a) => {
    const nameNorm = normAr(a.full_name_ar);
    const nameEn = String(a.full_name || '').toLowerCase();
    return qTokens.some((t) => nameNorm.includes(t) || nameEn.includes(t));
  });
  if (tokenHits.length === 1) return { guest: tokenHits[0], candidates: [], notFound: null };
  if (tokenHits.length > 1) return { candidates: tokenHits, notFound: null };
  return { candidates: [], notFound: query };
}

function activeStayInfoFor(
  active: Array<{ guest: GuestRow; roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string }>,
  guestId: number
): { roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string } {
  const found = active.find((a) => a.guest.id === guestId);
  if (!found) return { roomNumbers: [], bookingNumbers: [], stayStatus: '' };
  return { roomNumbers: found.roomNumbers, bookingNumbers: found.bookingNumbers, stayStatus: found.stayStatus };
}

function fillCounts(
  common: PoliceRich,
  rows: PoliceGuestRow[]
): void {
  common.totalForeign = rows.length;
  common.totalReady = rows.filter((r) => r.ready).length;
  common.totalNotReady = rows.length - common.totalReady;
  common.missingPassport = rows.filter((r) => r.missing.includes('passport')).length;
  common.missingNationality = rows.filter((r) => r.missing.includes('nationality')).length;
  common.missingDob = rows.filter((r) => r.missing.includes('dob')).length;
}

function notesFor(rows: PoliceGuestRow[]): string[] {
  const notes = [READONLY_NOTE, NO_REGISTRY_NOTE, NO_PAGE_NOTE];
  if (rows.some((r) => r.pendingPassport && !r.hasPassport)) notes.push(PENDING_NOTE);
  return notes;
}

/* ------------------------------------------------------------------ */
/* 1. «مين من الأجانب لسه متسجلش في الشرطة؟» — current foreign      */
/*    guests + registration readiness                                */
/* ------------------------------------------------------------------ */

export async function getPoliceListAnswer(db: Db, user: AuthUser): Promise<PoliceAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('list', today);
  const active = await activeGuests(db, pid, today);
  const rows = (await Promise.all(active.map(async (a) => await policeRow(db, pid, a.guest, {
      roomNumbers: a.roomNumbers, bookingNumbers: a.bookingNumbers, stayStatus: a.stayStatus
    })))).filter((r) => r.isForeign);
  // Not-ready first (they need action), then by room.
  rows.sort((a, b) => Number(a.ready) - Number(b.ready) || String(a.roomNumbers[0] || '').localeCompare(String(b.roomNumbers[0] || '')));
  common.guests = rows;
  fillCounts(common, rows);
  common.knownGuests = rows.map((r) => ({ id: r.id, name: r.nameAr }));
  const notes = notesFor(rows);
  common.notes = notes;

  if (rows.length === 0) {
    return {
      answer: 'مفيش ضيوف أجانب حاليين في الفندق دلوقتي — لا مقيمين ولا وصولات — فمفيش حد محتاج تسجيل شرطة.',
      sources,
      refused: false,
      rich: common
    };
  }
  if (common.totalNotReady === 0) {
    return {
      answer: `كل الأجانب الحاليين (${rows.length}) جاهزين للتسجيل في الشرطة ✓ — جواز سفرهم معتمد على الملف وبياناتهم كاملة.\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `الأجانب الحاليون: ${rows.length} (مقيمون + وصولات) — جاهز للتسجيل: ${common.totalReady}، ناقصهم حاجة: ${common.totalNotReady}`,
    ...rows.map((r) => guestLine(r)),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «الضيف الأجنبي في غرفة 101 متسجل؟» — one guest / room /      */
/*    booking                                                          */
/* ------------------------------------------------------------------ */

export async function getPoliceGuestAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<PoliceAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('guest', today);
  const active = await activeGuests(db, pid, today);
  const allGuests = await listAllGuests(db, pid);
  const foreignActive = (await Promise.all(active.map(async (a) => await policeRow(db, pid, a.guest, { roomNumbers: a.roomNumbers, bookingNumbers: a.bookingNumbers, stayStatus: a.stayStatus })))).filter((r) => r.isForeign);
  fillCounts(common, foreignActive);
  common.knownGuests = foreignActive.map((r) => ({ id: r.id, name: r.nameAr }));
  const notes = [READONLY_NOTE, NO_REGISTRY_NOTE, NO_PAGE_NOTE];
  common.notes = notes;

  const finishRow = (row: PoliceGuestRow): PoliceAnswer => {
    common.guest = row;
    common.guests = foreignActive.filter((r) => r.id !== row.id);
    const n = notesFor([row]);
    common.notes = n;
    const where = row.roomNumbers.length > 0 ? ` — غرفة ${row.roomNumbers.join('، ')} (${row.stayStatus})` : ' — بلا إقامة حالية';
    if (!row.isForeign) {
      return {
        answer: `${row.nameAr}${where} — مصري — لا يحتاج تسجيل شرطة.`,
        sources,
        refused: false,
        rich: common
      };
    }
    const nat = row.nationality ? ` — الجنسية: ${row.nationality}` : '';
    const lines = [
      row.ready
        ? `${row.nameAr}${where}${nat} — جاهز للتسجيل في الشرطة ✓ (جواز سفره معتمد على الملف وبياناته كاملة)`
        : `${row.nameAr}${where}${nat} — ناقصه للتسجيل: ${missingList(row.missing)}`,
      row.pendingPassport && !row.hasPassport ? 'جواز سفره بانتظار المراجعة — لازم يتراجع ويعتمد من صفحة المسح الأول.' : null,
      ...n
    ].filter((l): l is string => l !== null);
    return { answer: lines.join('\n'), sources, refused: false, rich: common };
  };

  // --- Room lookup: the guest staying in that room now. ---
  if (opts.roomNumber) {
    const room = String(opts.roomNumber);
    const roomExists = await db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, room) !== undefined;
    if (!roomExists) {
      return {
        answer: `مفيش غرفة برقم ${room} في الفندق — اتأكد من الرقم.`,
        sources,
        refused: false,
        rich: { ...common, notFound: room }
      };
    }
    const inRoom = active.filter((a) => a.roomNumbers.includes(room));
    if (inRoom.length === 0) {
      return {
        answer: `الغرفة ${room} مفيش فيها نزيل حالي — لا مقيم ولا وصول — فمفيش ضيف أجنبي أراجع تسجيله لها.`,
        sources,
        refused: false,
        rich: { ...common, notFound: `room-${room}` }
      };
    }
    // Primary guest first (activeGuests preserves stay order).
    const primary = inRoom[0];
    const row = await policeRow(db, pid, primary.guest, {
      roomNumbers: primary.roomNumbers, bookingNumbers: primary.bookingNumbers, stayStatus: primary.stayStatus
    });
    return finishRow(row);
  }

  // --- Booking lookup: the booking's primary guest. ---
  if (opts.bookingNumber) {
    const bk = opts.bookingNumber.toUpperCase();
    const booking = await db.prepare(
      'SELECT id, booking_number, primary_guest_id FROM bookings WHERE property_id = ? AND UPPER(booking_number) = ?'
    ).get(pid, bk) as { id: number; booking_number: string; primary_guest_id: number } | undefined;
    if (!booking) {
      return {
        answer: `مفيش حجز بالرقم ${bk} في النظام.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    const guest = allGuests.find((g) => g.id === Number(booking.primary_guest_id));
    if (!guest) {
      return {
        answer: `الحجز ${bk} موجود بس ملوش ضيف أساسي مسجل — راجع الحجز من صفحة الحجوزات.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    const row = await policeRow(db, pid, guest, activeStayInfoFor(active, guest.id));
    return finishRow(row);
  }

  // --- Name lookup (or no target at all). ---
  if (!opts.query) {
    const notReady = foreignActive.filter((r) => !r.ready);
    common.guests = notReady;
    return {
      answer: notReady.length > 0
        ? `أنهي ضيف؟ قولي الغرفة أو الاسم — والأجانب الحاليون الناقصهم حاجة للتسجيل دلوقتي:\n${notReady.map((r) => guestLine(r)).join('\n')}`
        : 'أنهي ضيف؟ قولي الغرفة أو الاسم — مثال: «الضيف الأجنبي في غرفة 101 متسجل؟».',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }
  const resolved = resolveGuest(allGuests, opts.query);
  if (resolved.candidates.length > 1) {
    return {
      answer: `الاسم «${opts.query}» بيشاور على أكتر من ضيف — أنهِي واحد؟\n${resolved.candidates.map((g) => `• ${g.full_name_ar}`).join('\n')}`,
      sources,
      refused: false,
      rich: { ...common, candidates: resolved.candidates.map((g) => ({ id: g.id, name: g.full_name_ar })), notFound: opts.query }
    };
  }
  if (!resolved.guest) {
    return {
      answer: `مفيش ضيف بالاسم «${opts.query}» في النظام.`,
      sources,
      refused: false,
      rich: { ...common, notFound: opts.query }
    };
  }
  const row = await policeRow(db, pid, resolved.guest, activeStayInfoFor(active, resolved.guest.id));
  return finishRow(row);
}

/* ------------------------------------------------------------------ */
/* 3. «إيه اللي ناقص للتسجيل؟» — what is missing, hotel-wide       */
/* ------------------------------------------------------------------ */

export async function getPoliceMissingAnswer(db: Db, user: AuthUser): Promise<PoliceAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('missing', today);
  const active = await activeGuests(db, pid, today);
  const rows = (await Promise.all(active.map(async (a) => await policeRow(db, pid, a.guest, {
      roomNumbers: a.roomNumbers, bookingNumbers: a.bookingNumbers, stayStatus: a.stayStatus
    })))).filter((r) => r.isForeign);
  const notReady = rows.filter((r) => !r.ready);
  // Most missing first, then by room.
  notReady.sort((a, b) => b.missing.length - a.missing.length || String(a.roomNumbers[0] || '').localeCompare(String(b.roomNumbers[0] || '')));
  common.guests = notReady;
  fillCounts(common, rows);
  common.knownGuests = rows.map((r) => ({ id: r.id, name: r.nameAr }));
  const notes = notesFor(rows);
  common.notes = notes;

  if (rows.length === 0) {
    return {
      answer: 'مفيش ضيوف أجانب حاليين في الفندق دلوقتي — لا مقيمين ولا وصولات — فمفيش حاجة ناقصة للتسجيل.',
      sources,
      refused: false,
      rich: common
    };
  }
  if (notReady.length === 0) {
    return {
      answer: `مفيش حاجة ناقصة للتسجيل — كل الأجانب الحاليين (${rows.length}) جاهزين ✓ (جواز سفرهم معتمد على الملف وبياناتهم كاملة).\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `اللي ناقص لتسجيل الأجانب الحاليين (${notReady.length} من ${rows.length}): جواز السفر: ${common.missingPassport}، الجنسية غير مسجلة: ${common.missingNationality}، تاريخ الميلاد غير مسجل: ${common.missingDob}`,
    ...notReady.map((r) => guestLine(r)),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
