/**
 * Pre-arrival preparation — AI assistant (wave-3 item 7).
 *
 * READ-ONLY + DRAFTS-ONLY. The assistant never changes a booking,
 * never checks anyone in, never sends a message: it reads the same
 * live sources as the front-desk board / Guests page / OCR page and
 * answers who is arriving tomorrow (with a readiness checklist per
 * arrival) and what one arriving guest still needs before arrival.
 *
 * What EXISTS (verified from the code, not assumed):
 * - Arrivals are stays: `stays` with status CONFIRMED and a
 *   check_in_date, joined to `bookings` (booking_number, notes =
 *   the wizard's «طلبات خاصة...» field, deposit_expected) and
 *   `rooms` (room_number, status, hk_status CLEAN/DIRTY/CLEANING/
 *   INSPECTED/READY — migration 029) and `guests` (phone, vip_level,
 *   vip_reason, is_blacklisted, blacklist_reason — migration 049).
 * - The same arrivals query as the daily briefing
 *   (briefingAssistantService.ts): CONFIRMED stays on the date,
 *   ordered by room; `getBookingFinancialSummary` for the money
 *   (depositExpected/Paid/Remaining/Status, guestDue with pending
 *   counted as paid on the guest's account, pendingCoveredDue —
 *   the same figures as the booking card).
 * - Document slots come from the guest-documents service
 *   (getGuestDocSlots): APPROVED only counts as on file; a
 *   PENDING_REVIEW scan is shown separately and never counted;
 *   REJECTED is still missing.
 * - Room readiness comes from `rooms.hk_status` plus the latest
 *   open housekeeping task for the room (housekeeping_tasks with
 *   status not READY/CANCELLED, with the assignee's name).
 * - The welcome / pre-arrival MESSAGE draft already exists
 *   (wave-1 item 9, whatsappDraftsAssistantService.ts — templates
 *   welcome + pre_arrival, wa.me link, copy button, blacklist
 *   warning, never sends). This track does NOT build a second
 *   draft system: «جهّز رسالة ترحيب للضيف» already routes to
 *   wa_welcome and «رسالة قبل الوصول» to wa_pre_arrival. The only
 *   draft change here is routing «رسالة تأكيد وصول» to the
 *   pre_arrival template (it used to fall to welcome — a welcome
 *   draft for a guest who has not arrived yet).
 *
 * Rules (from the user's standing decisions):
 * - Gate `reservations.view` — the same gate as the board /
 *   availability (GET /api/reservations/availability): manager,
 *   front-desk manager, RECEPTIONIST, accounting manager, buffet
 *   staff and tours staff hold it (verified from the seed roles).
 *   ACCOUNTANT, housekeeping, storekeeper, maintenance, treasurer,
 *   restaurant manager and laundry staff do NOT — they get the
 *   standard refusal with NO figures and NO guest names, exactly
 *   as the board refuses them.
 * - A deposit is NOT a check-in condition (the deposit gate was
 *   removed): an unpaid deposit is a «to collect» line, never a
 *   readiness failure. Ready = room ready AND documents complete.
 * - Pending money is shown separately and never counted as paid:
 *   guestDue is what the guest still owes AFTER pending payments
 *   are counted as paid on his account; the official due and the
 *   pending-covered part are both shown.
 * - No salaries ever: nothing in this service reads a salary
 *   column. No national ID numbers ever: only the guest names
 *   already visible in the directory, the document types, and
 *   counts.
 * - The assistant never asks for a document, never changes a
 *   document's state, never sends a message, never changes a
 *   booking — preparation happens on the Reservations / Guests /
 *   Housekeeping pages.
 *
 * Detection lives here too (detectPrepIntent): the assistant's
 * detectIntent calls it from block 0c19, AFTER guest documents
 * (0c18) and BEFORE availability (0d) — and the same result is
 * computed early as `prepWord` so the housekeeping room-status /
 * ready-rooms branches (0c2), the search block (0c11) and the
 * generic pending / low-stock rules (12 / 15) never steal a
 * pre-arrival question: «غرفة 202 جاهزة لبكره؟» is a preparation
 * question, not a housekeeping room status, and «إيه اللي ناقص
 * لوصول بكره؟» is a preparation question, not the stock list.
 * A bare «مين جاي؟» (no future date) is NOT prep — rule 18 owns
 * today's arrivals. A shift question («مين جاي بكره في الوردية؟»)
 * is never prep — 0c4 owns it.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import {
  getGuestDocSlots,
  type DocSlot
} from './guestDocumentsAssistantService.ts';
import { addDaysISO } from '../utils/crypto.ts';

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type PrepSection = 'arrivals' | 'guest';

export interface PrepDetected {
  intent: 'arrivals_tomorrow' | 'prep_guest';
  /** Guest name the question names (prep intent only). */
  query?: string;
  /** Room number the question names (prep intent only). */
  roomNumber?: string;
  /** Booking number the question names (prep intent only). */
  bookingNumber?: string;
}

export interface PrepHkTask {
  type: string;
  typeAr: string;
  status: string;
  statusAr: string;
  assignee: string;
}

export interface PrepCheck {
  key: 'room' | 'docs' | 'deposit' | 'requests' | 'phone' | 'vip' | 'blacklist';
  ok: boolean;
  label: string;
  detail: string;
}

export interface PrepArrivalRow {
  bookingId: number;
  bookingNumber: string;
  guestId: number;
  guestName: string;
  guestNameEn: string;
  guestCode: string;
  phone: string;
  hasPhone: boolean;
  vipLevel: string;
  vipReason: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  roomNumber: string;
  roomTypeNameAr: string;
  roomStatus: string;
  hkStatus: string;
  hkStatusAr: string;
  openHkTask: PrepHkTask | null;
  roomReady: boolean;
  checkIn: string;
  checkOut: string;
  nights: number;
  adults: number;
  children: number;
  mealPlan: string;
  stayStatus: string;
  missingDocs: DocSlot[];
  pendingDocs: DocSlot[];
  specialRequests: string;
  depositExpected: number;
  depositPaid: number;
  depositRemaining: number;
  depositStatus: string;
  guestDue: number;
  pendingCoveredDue: number;
  totalAmount: number;
  currency: string;
  /** Room ready AND documents complete (a deposit is not a
   * check-in condition, so an unpaid deposit never blocks it). */
  ready: boolean;
  needsAttention: boolean;
  checks: PrepCheck[];
}

export interface PrepRich {
  kind: 'prep';
  section: PrepSection;
  /** The date the arrivals list is for (ISO), or '' for a guest answer. */
  date: string;
  dateLabel: string;
  /** 'next-month' / 'next-year' / 'past' from the date parser, or null. */
  dateNote: string | null;
  guest: PrepArrivalRow | null;
  arrivals: PrepArrivalRow[];
  totalArrivals: number;
  readyCount: number;
  needsAttentionCount: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface PrepAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: PrepRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Pre-arrival preparation — same gate as the board / availability
 * (`reservations.view`): SYSTEM_ADMIN, HOTEL_MANAGER,
 * FRONT_DESK_MANAGER, RECEPTIONIST, ACCOUNTING_MANAGER,
 * BUFFET_STAFF and TOURS_STAFF hold it (verified from the seed
 * roles). ACCOUNTANT, TREASURER, STOREKEEPER, RESTAURANT_MANAGER,
 * MAINTENANCE_STAFF, LAUNDRY_STAFF and HOUSEKEEPING_STAFF do NOT
 * — they get the standard refusal with no figures and no guest
 * names, exactly as the board refuses them. */
export function canSeePrep(user: AuthUser): boolean {
  return user.permissions.includes('reservations.view');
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

const PREP_STOP_WORDS = new Set([
  'وصول', 'الوصول', 'وصولات', 'الوصولات', 'واصل', 'الواصل', 'واصلين', 'الواصلين',
  'جاي', 'الجاي', 'جايين', 'الجايين', 'جايه', 'الجايه',
  'يوصل', 'يوصلوا', 'ييجي', 'هييجي', 'هيوصل', 'يصل', 'قادم', 'القادم', 'قادمين', 'القادمين',
  'بكره', 'البكره', 'بكرا', 'البكرا', 'غدا', 'الغد', 'بعد', 'اليوم', 'النهارده',
  'محتاج', 'المحتاج', 'محتاجه', 'المحتاجه', 'محتاجين', 'المحتاجين',
  'جاهز', 'الجاهز', 'جاهزه', 'الجاهزه', 'جاهزين', 'الجاهزين',
  'تجهيز', 'التجهيز', 'جهز', 'الجهز', 'جهزوا', 'حضروا',
  'ناقص', 'الناقص', 'ناقصه', 'الناقصه', 'ناقصين', 'الناقصين', 'ناقصهم', 'الناقصهم',
  'مفقود', 'المفقود', 'مفقوده', 'المفقوده', 'مفقودين',
  'طلبات', 'الطلبات', 'طلب', 'الطلب', 'خاصه', 'الخاصه',
  'ضيف', 'الضيف', 'ضيوف', 'الضيوف', 'نزيل', 'النزيل', 'نزلاء', 'النزلاء',
  'عميل', 'العميل', 'عملاء', 'العملاء',
  'غرفه', 'الغرفه', 'غرف', 'الغرف', 'حجز', 'الحجز', 'حجوزات', 'الحجوزات',
  'ايه', 'مين', 'فين', 'كام', 'كم', 'هل', 'ليه', 'ازاي', 'عليه', 'عليها',
  'عنده', 'عندها', 'عندهم', 'فيه', 'في', 'من', 'الي', 'علي',
  'ده', 'دي', 'دا', 'دول', 'اللي', 'لسه', 'باقي', 'موجود', 'موجوده',
  'موجودين', 'كامل', 'كامله', 'مكتمل', 'مكتمله', 'هو', 'هي', 'كان',
  'كانت', 'اسمه', 'اسم', 'بتاع', 'بتاعت', 'ل', 'لل', 'و', 'يا', 'لو', 'ما',
  'دفع', 'دفعه', 'فلوس', 'رصيد', 'مستحق', 'فاتوره', 'الفاتوره',
  'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول',
  'دور', 'ابحث', 'بحث', 'لاقي', 'اوجد', 'فتش', 'تدور', 'تبحث',
  'حاله', 'وضع', 'اخبار', 'قبل', 'بعد', 'لما', 'اما',
  'شركه', 'الشركه', 'شركات', 'الشركات',
  'يوم', 'السبت', 'الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعه',
  'يناير', 'فبراير', 'مارس', 'ابريل', 'مايو', 'يونيو', 'يوليو', 'اغسطس', 'سبتمبر', 'اكتوبر', 'نوفمبر', 'ديسمبر'
]);

/** Guest name out of the question — the arrival / prep / room /
 * booking words are stripped, the rest is the name («خالد محتاج
 * إيه قبل الوصول؟» → «خالد»). A room or BK number is kept whole
 * by the caller. */
export function extractPrepQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (PREP_STOP_WORDS.has(t)) return false;
      const stripped = t.replace(/^لل/, '').replace(/^[لب]/, '');
      if (stripped !== t && PREP_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t)) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const BK_RE = /BK-\d{4}-\d{4}/i;

export function detectPrepIntent(q: string, rawQuestion: string): PrepDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectDocIntent / detectShareIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const has = (...ws: string[]) => ws.some((w) => q.includes(w));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(w));

  // A shift question is never a pre-arrival question («مين جاي بكره
  // في الوردية؟» is shift_next, 0c4 owns it).
  if (has('ورديه', 'ورديات', 'شيفت', 'شيفتات')) return null;
  // A WhatsApp draft question is owned by 0c0 («جهّز رسالة ترحيب»
  // is a draft, not a checklist) and a review-reply question by
  // 0c13 — a «رسالة» / «تقييم» word means draft, not prep.
  if (has('رساله', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات', 'تقييم', 'تقييمات', 'ريفيو', 'review', 'وداع')) return null;
  // An approvals question is triage territory, never prep.
  if (has('موافقه', 'اعتماد') || /APR-\d{4}-\d{4}/i.test(rawQuestion)) return null;

  // Words are matched against the NORMALISED question (q) — write
  // them normalised (ة→ه, أ→ا, ى→ي), or they never match.
  const arrivalWord = has(
    'وصول', 'وصولات', 'واصل', 'واصلين', 'جاي', 'جايين', 'جايه',
    'يوصل', 'يوصلوا', 'ييجي', 'هييجي', 'هيوصل', 'يصل', 'قادم', 'قادمين'
  );
  const tomorrowWord = has('بكره', 'بكرا', 'غدا', 'الغد');
  // Arrival context for a per-guest question: an arrival word OR a
  // tomorrow word («غرفة 202 جاهزة لبكره؟» has no «وصول» word —
  // the «بكره» is the arrival context). «بكره» alone is NOT an
  // arrival word for the list branch: «بكره فيه ايه؟» is a
  // briefing question (rule 19b), not an arrivals list.
  const arrivalCtx = arrivalWord || tomorrowWord;
  // A future date mention: «يوم 20» / «20 ديسمبر» / «20/12» / a
  // weekday name. The dispatch resolves it with parseArabicDate —
  // detection only needs to know a date was named. «النهاردة» /
  // «اليوم» is deliberately NOT here: today's arrivals belong to
  // rule 18, not to this track.
  const dateWord =
    tomorrowWord ||
    /يوم\s*\d{1,2}/.test(q) ||
    /\d{1,2}\s*[/\-]\s*\d{1,2}/.test(q) ||
    has('يناير', 'فبراير', 'مارس', 'ابريل', 'مايو', 'يونيو', 'يوليو', 'اغسطس', 'سبتمبر', 'اكتوبر', 'نوفمبر', 'ديسمبر') ||
    has('السبت', 'الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعه');
  // NOTE — «جهز» (imperative) is NOT here on purpose: «جهز غرفة
  // 103 للوصول» is a housekeeping ACTION command (wave-1 item 5
  // owns it, hk_action, refused read-only) — an order to prepare
  // a room, not a question about readiness. A prep question asks
  // («جاهزة؟» / «محتاج إيه؟» / «تجهيز» as a noun); the imperative
  // «جهز» never asks. Keeping it here stole the HK action test.
  const prepWordStrong = has(
    'محتاج', 'محتاجه', 'محتاجين', 'جاهز', 'جاهزه', 'جاهزين',
    'تجهيز', 'طلبات', 'استعداد'
  );
  const missingWord =
    has('ناقص', 'مفقود') ||
    hasTok('لسه', 'باقي');
  const guestWord = has('ضيف', 'نزيل', 'عميل');
  const guestPluralWord = has('ضيوف', 'نزلاء', 'عملاء');
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const bkMatch = rawQuestion.match(BK_RE);
  const query = extractPrepQuery(rawQuestion);
  const searchVerb =
    /(?:^|[\s؟?و])(?:ت|ي)?(دور|ابحث|بحث|لاقي|اوجد|فتش)(?:\s+(علي|عن|لي|لل|ضيف|نزيل|عميل|الضيف|النزيل|العميل))/.test(q);

  // 1. ARRIVALS LIST — «مين جاي بكره؟» / «إيه وصولات بكره؟» /
  //    «مين جاي بعد بكره؟» / «مين جاي يوم 20؟» / «مين جاي
  //    السبت؟». A «ناقص» word means the user is asking WHAT IS
  //    MISSING, not for the list (branch 2c owns it). A room,
  //    booking or name turns it into a per-guest question
  //    (branch 2); a bare «مين جاي؟» (no future date) stays
  //    with rule 18 (today's arrivals).
  if (arrivalWord && dateWord && !missingWord && !roomMatch && !bkMatch && !query) {
    return { intent: 'arrivals_tomorrow' };
  }
  if (arrivalWord && dateWord && !missingWord && !roomMatch && !bkMatch && guestPluralWord) {
    return { intent: 'arrivals_tomorrow' };
  }
  // 2. PREP GUEST — one arriving guest's checklist.
  //    Room / booking + an arrival context + a prep word: «غرفة
  //    202 جاهزة لبكره؟» / «جهّز غرفة 202 لبكره» / «حجز
  //    BK-2026-0002 محتاج إيه قبل الوصول؟». A room/BK + a bare
  //    «ناقص» is a DOCUMENTS question (0c18 owns «ناقص» +
  //    room/BK) — it does not fire here.
  if ((roomMatch || bkMatch) && arrivalCtx && prepWordStrong) {
    return {
      intent: 'prep_guest',
      query,
      roomNumber: roomMatch?.[1],
      bookingNumber: bkMatch?.[0].toUpperCase()
    };
  }
  //    Name + arrival context + prep/missing: «خالد محتاج إيه قبل
  //    الوصول؟» / «إيه اللي ناقص لوصول خالد بكره؟». A search verb
  //    with a name + an arrival context is the same lookup («دوّر
  //    على خالد جاي بكره»).
  if (query && arrivalCtx && (prepWordStrong || missingWord || searchVerb)) {
    if (!guestPluralWord) {
      return { intent: 'prep_guest', query };
    }
  }
  if (searchVerb && query && arrivalCtx && !guestPluralWord) {
    return { intent: 'prep_guest', query };
  }
  //    Guest word + arrival context + prep, no name/room/booking:
  //    «الضيف ده محتاج إيه قبل ما ييجي؟» — the service asks which
  //    guest and lists tomorrow's arrivals as candidates.
  if (guestWord && arrivalCtx && prepWordStrong) {
    return { intent: 'prep_guest', query };
  }
  //    «إيه اللي ناقص لوصول بكره؟» — no guest named: the service
  //    answers with tomorrow's arrivals and what each is missing.
  if (arrivalWord && missingWord && dateWord && !roomMatch && !bkMatch && !query) {
    return { intent: 'prep_guest' };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* live data — same sources as the board / Guests page / OCR page     */
/* ------------------------------------------------------------------ */

const HK_STATUS_AR: Record<string, string> = {
  CLEAN: 'نظيفة',
  DIRTY: 'متسخة',
  CLEANING: 'قيد التنظيف',
  INSPECTED: 'بانتظار الفحص',
  READY: 'جاهزة'
};

const HK_TASK_TYPE_AR: Record<string, string> = {
  CHECKOUT_CLEAN: 'تنظيف بعد مغادرة',
  STAYOVER: 'تنظيف إقامة',
  DEEP_CLEAN: 'تنظيف عميق',
  INSPECTION: 'فحص',
  TURNOVER: 'تجهيز',
  TOUCH_UP: 'تلميع'
};

const HK_TASK_STATUS_AR: Record<string, string> = {
  PENDING: 'معلقة',
  IN_PROGRESS: 'قيد التنفيذ',
  SUBMITTED: 'مُسلَّمة للفحص',
  INSPECTED: 'مفحوصة',
  READY: 'جاهزة',
  NEEDS_RECLEAN: 'تحتاج إعادة تنظيف',
  CANCELLED: 'ملغاة',
  ON_HOLD: 'متوقفة'
};

const MEAL_PLAN_AR: Record<string, string> = {
  RO: 'بدون وجبات',
  BB: 'فطار',
  HB: 'فطار وعشاء',
  FB: 'ثلاث وجبات',
  AI: 'شامل'
};

export const DOC_SLOT_LABEL: Record<DocSlot, string> = {
  front: 'بطاقة — الوجه',
  back: 'بطاقة — الظهر',
  passport: 'جواز السفر',
  marriage: 'قسيمة زواج'
};

function fmtMoney(n: number): string {
  return Number(n || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`تجهيز الوصول • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: PrepSection): PrepRich {
  return {
    kind: 'prep',
    section,
    date: '',
    dateLabel: '',
    dateNote: null,
    guest: null,
    arrivals: [],
    totalArrivals: 0,
    readyCount: 0,
    needsAttentionCount: 0,
    notFound: null,
    candidates: [],
    knownGuests: [],
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيغيّرش حجز ولا بيسكّن حد ولا بيبعت رسالة؛ التجهيز من صفحة الحجوزات والضيوف والنظافة، والرسالة مسودة للمراجعة بس.';
const DEPOSIT_NOTE =
  'الدفعة المقدمة مش شرط للتسكين — الضيف بيتسكّن عادي، والدفعة خط «للتحصيل» بس.';
const PENDING_NOTE =
  'المبلغ المعلق (بانتظار الاعتماد) محسوب كمدفوع في حساب الضيف بس — المتبقي الرسمي هو الإجمالي ناقص المعتمد فقط.';
const DOCS_NOTE =
  '«موجود» يعني مسح معتمد على الملف — المسح المعلق لسه مش مستند مؤكد، والمرفوض لا يُحتسب.';

interface StayRow {
  stay_id: number;
  booking_id: number;
  booking_number: string;
  room_id: number;
  room_number: string;
  room_type_name_ar: string;
  room_status: string;
  hk_status: string;
  check_in_date: string;
  check_out_date: string;
  adults: number;
  children: number;
  meal_plan: string;
  nightly_rate: number;
  stay_status: string;
  stay_notes: string;
  booking_notes: string;
  deposit_expected: number;
  currency: string;
  guest_id: number;
  guest_code: string;
  guest_name_ar: string;
  guest_name: string;
  phone: string;
  vip_level: string;
  vip_reason: string;
  is_blacklisted: number;
  blacklist_reason: string;
  document_type: string;
  spouse_full_name: string;
}

async function stayRowsForDate(
  db: Db,
  propertyId: number,
  dateISO: string
): Promise<StayRow[]> {
  return await db.prepare(
    `SELECT s.id AS stay_id, s.booking_id, bk.booking_number,
            s.room_id, r.room_number, rt.name_ar AS room_type_name_ar,
            r.status AS room_status, r.hk_status,
            s.check_in_date, s.check_out_date, s.adults, s.children,
            s.meal_plan, s.nightly_rate, s.status AS stay_status,
            s.notes AS stay_notes, bk.notes AS booking_notes,
            bk.deposit_expected, bk.currency,
            g.id AS guest_id, g.guest_code, g.full_name_ar AS guest_name_ar,
            g.full_name AS guest_name, g.phone, g.vip_level, g.vip_reason,
            g.is_blacklisted, g.blacklist_reason, g.document_type, g.spouse_full_name
     FROM stays s
     JOIN rooms r ON r.id = s.room_id
     JOIN room_types rt ON rt.id = s.room_type_id
     JOIN bookings bk ON bk.id = s.booking_id
     JOIN guests g ON g.id = bk.primary_guest_id
     WHERE s.property_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED'
     ORDER BY r.room_number ASC, s.id ASC`
  ).all(propertyId, dateISO) as unknown as StayRow[];
}

/** Latest open housekeeping task for a room, if any (a READY or
 * CANCELLED task does not block the room). */
async function openHkTask(db: Db, propertyId: number, roomId: number): Promise<PrepHkTask | null> {
  const row = await db.prepare(
    `SELECT ht.task_type, ht.status, u.full_name AS assignee_name
     FROM housekeeping_tasks ht
     LEFT JOIN users u ON u.id = ht.assigned_to
     WHERE ht.property_id = ? AND ht.room_id = ?
       AND ht.status NOT IN ('READY', 'CANCELLED')
     ORDER BY ht.created_at DESC, ht.id DESC LIMIT 1`
  ).get(propertyId, roomId) as
    | { task_type: string; status: string; assignee_name: string | null }
    | undefined;
  if (!row) return null;
  return {
    type: String(row.task_type || ''),
    typeAr: HK_TASK_TYPE_AR[String(row.task_type || '')] || String(row.task_type || ''),
    status: String(row.status || ''),
    statusAr: HK_TASK_STATUS_AR[String(row.status || '')] || String(row.status || ''),
    assignee: String(row.assignee_name || '')
  };
}

function nightsOf(checkIn: string, checkOut: string): number {
  const ms = new Date(`${checkOut}T12:00:00`).getTime() - new Date(`${checkIn}T12:00:00`).getTime();
  return Math.max(1, Math.round(ms / 86400000));
}

async function buildRow(db: Db, propertyId: number, s: StayRow): Promise<PrepArrivalRow> {
  const fin = await getBookingFinancialSummary(db, Number(s.booking_id));
  const { missing, pending } = await getGuestDocSlots(db, propertyId, Number(s.guest_id));
  const openTask = await openHkTask(db, propertyId, Number(s.room_id));
  const hkStatus = String(s.hk_status || 'CLEAN');
  // A room is ready when housekeeping says so (READY or CLEAN)
  // AND no cleaning task is still open for it. INSPECTED means
  // cleaned but awaiting the final check — nearly ready, still a
  // to-do. DIRTY / CLEANING is not ready.
  const roomReady = (hkStatus === 'READY' || hkStatus === 'CLEAN') && openTask === null;
  const requests = [String(s.booking_notes || '').trim(), String(s.stay_notes || '').trim()]
    .filter((t) => t.length > 0)
    .join(' — ');
  const depositExpected = Number(fin.depositExpected || 0);
  const depositPaid = Number(fin.depositPaid || 0);
  const depositRemaining = Number(fin.depositRemaining || 0);
  const depositStatus = String(fin.depositStatus || 'NONE');
  const guestDue = Number(fin.guestDue || 0);
  const pendingCoveredDue = Number(fin.pendingCoveredDue || 0);
  const currency = String(fin.currency || s.currency || 'EGP');
  const isBlacklisted = Boolean(s.is_blacklisted);
  const vipLevel = String(s.vip_level || 'STANDARD');
  const checks: PrepCheck[] = [];
  checks.push({
    key: 'room',
    ok: roomReady,
    label: 'الغرفة',
    detail: roomReady
      ? `جاهزة ✓ (${HK_STATUS_AR[hkStatus] || hkStatus})`
      : openTask
        ? `${HK_STATUS_AR[hkStatus] || hkStatus} — مهمة ${openTask.typeAr} ${openTask.statusAr}${openTask.assignee ? ` (مكلف بها ${openTask.assignee})` : ''}`
        : `${HK_STATUS_AR[hkStatus] || hkStatus} — تحتاج تجهيز`
  });
  checks.push({
    key: 'docs',
    ok: missing.length === 0,
    label: 'المستندات',
    detail:
      missing.length === 0
        ? 'كاملة ✓'
        : `ناقصه: ${missing.map((m) => DOC_SLOT_LABEL[m]).join('، ')}${pending.length > 0 ? ` — بانتظار المراجعة: ${pending.map((m) => DOC_SLOT_LABEL[m]).join('، ')}` : ''}`
  });
  checks.push({
    key: 'deposit',
    ok: depositStatus !== 'UNPAID',
    label: 'الدفعة المقدمة',
    detail:
      depositExpected <= 0
        ? 'لا توجد دفعة مقدمة محددة'
        : depositStatus === 'PAID'
          ? `مدفوعة ✓ (${fmtMoney(depositExpected)} ${currency})`
          : depositStatus === 'PARTIAL'
            ? `مدفوع ${fmtMoney(depositPaid)} من ${fmtMoney(depositExpected)} ${currency} — متبقي ${fmtMoney(depositRemaining)}`
            : `متبقي ${fmtMoney(depositRemaining)} ${currency} — تُحصَّل عند الوصول`
  });
  if (requests) {
    checks.push({ key: 'requests', ok: true, label: 'طلبات خاصة', detail: requests });
  }
  if (!String(s.phone || '').trim()) {
    checks.push({ key: 'phone', ok: false, label: 'الهاتف', detail: 'لا يوجد رقم هاتف على الملف — لا يمكن مراسلته' });
  }
  if (vipLevel && vipLevel !== 'STANDARD') {
    checks.push({ key: 'vip', ok: true, label: 'VIP', detail: `مستوى ${vipLevel}${String(s.vip_reason || '').trim() ? ` — ${String(s.vip_reason).trim()}` : ''}` });
  }
  if (isBlacklisted) {
    checks.push({
      key: 'blacklist',
      ok: false,
      label: 'القائمة السوداء',
      detail: `⚠ الضيف في القائمة السوداء${String(s.blacklist_reason || '').trim() ? ` — ${String(s.blacklist_reason).trim()}` : ''} — راجع الإدارة قبل التسكين`
    });
  }
  const ready = roomReady && missing.length === 0;
  const needsAttention =
    !ready || depositRemaining > 0.01 || isBlacklisted || !String(s.phone || '').trim();
  return {
    bookingId: Number(s.booking_id),
    bookingNumber: String(s.booking_number),
    guestId: Number(s.guest_id),
    guestName: String(s.guest_name_ar || s.guest_name || ''),
    guestNameEn: String(s.guest_name || ''),
    guestCode: String(s.guest_code || ''),
    phone: String(s.phone || ''),
    hasPhone: String(s.phone || '').trim().length > 0,
    vipLevel,
    vipReason: String(s.vip_reason || ''),
    isBlacklisted,
    blacklistReason: String(s.blacklist_reason || ''),
    roomNumber: String(s.room_number),
    roomTypeNameAr: String(s.room_type_name_ar || ''),
    roomStatus: String(s.room_status || ''),
    hkStatus,
    hkStatusAr: HK_STATUS_AR[hkStatus] || hkStatus,
    openHkTask: openTask,
    roomReady,
    checkIn: String(s.check_in_date),
    checkOut: String(s.check_out_date),
    nights: nightsOf(String(s.check_in_date), String(s.check_out_date)),
    adults: Number(s.adults || 1),
    children: Number(s.children || 0),
    mealPlan: String(s.meal_plan || 'RO'),
    stayStatus: String(s.stay_status || 'CONFIRMED'),
    missingDocs: missing,
    pendingDocs: pending,
    specialRequests: requests,
    depositExpected,
    depositPaid,
    depositRemaining,
    depositStatus,
    guestDue,
    pendingCoveredDue,
    totalAmount: Number(fin.totalAmount || 0),
    currency,
    ready,
    needsAttention,
    checks
  };
}

function mealPlanLabel(code: string): string {
  return MEAL_PLAN_AR[code] || code;
}

function rowLine(r: PrepArrivalRow): string {
  const flag = r.ready ? '✓ جاهز' : '⚠ يحتاج تجهيز';
  const money =
    r.guestDue > 0.01
      ? ` — متبقي عليه ${fmtMoney(r.guestDue)} ${r.currency}${r.pendingCoveredDue > 0.01 ? ` (منها ${fmtMoney(r.pendingCoveredDue)} معلّق بانتظار الاعتماد)` : ''}`
      : ' — لا متبقي عليه';
  return `• ${r.guestName} — غرفة ${r.roomNumber} (${r.roomTypeNameAr}، ${r.nights} ${r.nights === 1 ? 'ليلة' : 'ليالٍ'}، ${mealPlanLabel(r.mealPlan)}) — ${flag}${money}`;
}

async function listAllGuests(db: Db, propertyId: number): Promise<Array<{ id: number; full_name: string; full_name_ar: string }>> {
  return await db.prepare(
    `SELECT id, full_name, full_name_ar FROM guests
     WHERE property_id = ? AND merged_into_guest_id IS NULL ORDER BY id ASC`
  ).all(propertyId) as unknown as Array<{ id: number; full_name: string; full_name_ar: string }>;
}

/** Resolve the guest the question names: exact name → name
 * contains the whole query → any query token (≥ 2 chars) in the
 * name. Exactly one match wins; several → candidates; none →
 * notFound. No match is ever invented. */
function resolveGuest(
  all: Array<{ id: number; full_name: string; full_name_ar: string }>,
  query?: string
): {
  guest?: { id: number; full_name: string; full_name_ar: string };
  candidates: Array<{ id: number; full_name: string; full_name_ar: string }>;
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

/** The arriving stay for a guest: the earliest CONFIRMED stay
 * with check-in today or later; if the guest already checked in,
 * his current stay (the prep question is already late for him,
 * but the checklist still answers). */
async function stayRowForGuest(
  db: Db,
  propertyId: number,
  guestId: number,
  today: string
): Promise<StayRow | null> {
  const rows = await db.prepare(
    `SELECT s.id AS stay_id, s.booking_id, bk.booking_number,
            s.room_id, r.room_number, rt.name_ar AS room_type_name_ar,
            r.status AS room_status, r.hk_status,
            s.check_in_date, s.check_out_date, s.adults, s.children,
            s.meal_plan, s.nightly_rate, s.status AS stay_status,
            s.notes AS stay_notes, bk.notes AS booking_notes,
            bk.deposit_expected, bk.currency,
            g.id AS guest_id, g.guest_code, g.full_name_ar AS guest_name_ar,
            g.full_name AS guest_name, g.phone, g.vip_level, g.vip_reason,
            g.is_blacklisted, g.blacklist_reason, g.document_type, g.spouse_full_name
     FROM stays s
     JOIN rooms r ON r.id = s.room_id
     JOIN room_types rt ON rt.id = s.room_type_id
     JOIN bookings bk ON bk.id = s.booking_id
     JOIN guests g ON g.id = bk.primary_guest_id
     WHERE s.property_id = ? AND bk.primary_guest_id = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 0
                   WHEN s.status = 'CONFIRMED' THEN 1 ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, guestId, today) as unknown as StayRow[];
  return rows[0] || null;
}

async function stayRowForRoom(
  db: Db,
  propertyId: number,
  roomNumber: string,
  today: string
): Promise<StayRow | null> {
  const rows = await db.prepare(
    `SELECT s.id AS stay_id, s.booking_id, bk.booking_number,
            s.room_id, r.room_number, rt.name_ar AS room_type_name_ar,
            r.status AS room_status, r.hk_status,
            s.check_in_date, s.check_out_date, s.adults, s.children,
            s.meal_plan, s.nightly_rate, s.status AS stay_status,
            s.notes AS stay_notes, bk.notes AS booking_notes,
            bk.deposit_expected, bk.currency,
            g.id AS guest_id, g.guest_code, g.full_name_ar AS guest_name_ar,
            g.full_name AS guest_name, g.phone, g.vip_level, g.vip_reason,
            g.is_blacklisted, g.blacklist_reason, g.document_type, g.spouse_full_name
     FROM stays s
     JOIN rooms r ON r.id = s.room_id
     JOIN room_types rt ON rt.id = s.room_type_id
     JOIN bookings bk ON bk.id = s.booking_id
     JOIN guests g ON g.id = bk.primary_guest_id
     WHERE s.property_id = ? AND r.room_number = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 0
                   WHEN s.status = 'CONFIRMED' THEN 1 ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, roomNumber, today) as unknown as StayRow[];
  return rows[0] || null;
}

async function stayRowForBooking(
  db: Db,
  propertyId: number,
  bookingNumber: string,
  today: string
): Promise<StayRow | null> {
  const rows = await db.prepare(
    `SELECT s.id AS stay_id, s.booking_id, bk.booking_number,
            s.room_id, r.room_number, rt.name_ar AS room_type_name_ar,
            r.status AS room_status, r.hk_status,
            s.check_in_date, s.check_out_date, s.adults, s.children,
            s.meal_plan, s.nightly_rate, s.status AS stay_status,
            s.notes AS stay_notes, bk.notes AS booking_notes,
            bk.deposit_expected, bk.currency,
            g.id AS guest_id, g.guest_code, g.full_name_ar AS guest_name_ar,
            g.full_name AS guest_name, g.phone, g.vip_level, g.vip_reason,
            g.is_blacklisted, g.blacklist_reason, g.document_type, g.spouse_full_name
     FROM stays s
     JOIN rooms r ON r.id = s.room_id
     JOIN room_types rt ON rt.id = s.room_type_id
     JOIN bookings bk ON bk.id = s.booking_id
     JOIN guests g ON g.id = bk.primary_guest_id
     WHERE s.property_id = ? AND UPPER(bk.booking_number) = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 0
                   WHEN s.status = 'CONFIRMED' THEN 1 ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, bookingNumber.toUpperCase(), today) as unknown as StayRow[];
  return rows[0] || null;
}

/* ------------------------------------------------------------------ */
/* 1. «مين جاي بكره؟» — arrivals on a date, with readiness          */
/* ------------------------------------------------------------------ */

export async function getArrivalsTomorrowAnswer(
  db: Db,
  user: AuthUser,
  dateISO: string,
  dateNote?: string | null
): Promise<PrepAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('arrivals');
  const dateLabel = formatDateAr(dateISO);
  common.date = dateISO;
  common.dateLabel = dateLabel;
  common.dateNote = dateNote || null;
  const notes = [READONLY_NOTE, DEPOSIT_NOTE, PENDING_NOTE];
  common.notes = notes;

  if (dateISO < today) {
    return {
      answer: `التاريخ ${dateLabel} مضى بالفعل — قولي تاريخًا قادمًا، مثلًا «مين جاي بكره؟».`,
      sources,
      refused: false,
      rich: common
    };
  }

  const rows = await Promise.all((await stayRowsForDate(db, pid, dateISO)).map(async (s) => await buildRow(db, pid, s)));
  // Needs attention first, then by room.
  rows.sort((a, b) => Number(b.needsAttention) - Number(a.needsAttention) || a.roomNumber.localeCompare(b.roomNumber));
  common.arrivals = rows;
  common.totalArrivals = rows.length;
  common.readyCount = rows.filter((r) => r.ready).length;
  common.needsAttentionCount = rows.filter((r) => r.needsAttention).length;
  common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));

  if (rows.length === 0) {
    const lines = [
      `مفيش وصولات يوم ${dateLabel} — لا حجوزات مؤكدة بتبدأ في التاريخ ده.`,
      ...(dateNote === 'next-month' ? ['(التاريخ ده عدى الشهر ده — فحسبت الشهر الجاي.)'] : []),
      ...(dateNote === 'next-year' ? ['(التاريخ ده عدى السنة دي — فحسبت السنة الجاية.)'] : []),
      ...notes
    ];
    return { answer: lines.join('\n'), sources, refused: false, rich: common };
  }
  const lines = [
    `وصولات ${dateLabel}: ${rows.length} ${rows.length === 1 ? 'ضيف' : 'ضيوف'} — ${common.readyCount} جاهز${common.readyCount === 1 ? '' : 'ين'}، ${common.needsAttentionCount} يحتاج${common.needsAttentionCount === 1 ? '' : 'ون'} متابعة${dateNote === 'next-month' ? ' (التاريخ ده عدى الشهر ده — فحسبت الشهر الجاي)' : ''}${dateNote === 'next-year' ? ' (التاريخ ده عدى السنة دي — فحسبت السنة الجاية)' : ''}`,
    ...rows.map((r) => rowLine(r)),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «الضيف ده محتاج إيه قبل ما ييجي؟» — one guest's checklist    */
/* ------------------------------------------------------------------ */

export async function getPrepGuestAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string; dateISO?: string }
): Promise<PrepAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('guest');
  const notes = [READONLY_NOTE, DEPOSIT_NOTE, PENDING_NOTE, DOCS_NOTE];
  common.notes = notes;
  const tomorrow = addDaysISO(today, 1);
  const listDate = opts.dateISO || tomorrow;
  const listDateLabel = formatDateAr(listDate);

  // --- No target: «إيه اللي ناقص لوصول بكره؟» / «الضيف ده محتاج
  //     إيه قبل ما ييجي؟» with no name — show tomorrow's arrivals
  //     with what each is missing, so the user can pick one. ---
  if (!opts.query && !opts.roomNumber && !opts.bookingNumber) {
    const rows = await Promise.all((await stayRowsForDate(db, pid, listDate)).map(async (s) => await buildRow(db, pid, s)));
    rows.sort((a, b) => Number(b.needsAttention) - Number(a.needsAttention) || a.roomNumber.localeCompare(b.roomNumber));
    common.arrivals = rows;
    common.totalArrivals = rows.length;
    common.readyCount = rows.filter((r) => r.ready).length;
    common.needsAttentionCount = rows.filter((r) => r.needsAttention).length;
    common.date = listDate;
    common.dateLabel = listDateLabel;
    common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));
    if (rows.length === 0) {
      return {
        answer: `أنهي ضيف؟ مفيش وصولات يوم ${listDateLabel} أصلًا — قولي الغرفة أو الاسم أو رقم الحجز، مثال: «الضيف في غرفة 202 محتاج إيه قبل ما ييجي؟».`,
        sources,
        refused: false,
        rich: { ...common, notFound: 'no-name' }
      };
    }
    const lines = [
      `أنهي ضيف؟ وصولات ${listDateLabel} (${rows.length}) — واللي ناقص لكل واحد:`,
      ...rows.map((r) => {
        const missing: string[] = [];
        if (!r.roomReady) missing.push(`الغرفة ${r.hkStatusAr}${r.openHkTask ? ` — مهمة ${r.openHkTask.typeAr} ${r.openHkTask.statusAr}` : ''}`);
        if (r.missingDocs.length > 0) missing.push(`مستندات: ${r.missingDocs.map((m) => DOC_SLOT_LABEL[m]).join('، ')}`);
        if (r.depositRemaining > 0.01) missing.push(`دفعة مقدمة متبقية ${fmtMoney(r.depositRemaining)} ${r.currency}`);
        if (!r.hasPhone) missing.push('لا يوجد هاتف على الملف');
        if (r.isBlacklisted) missing.push('⚠ في القائمة السوداء');
        return `• ${r.guestName} — غرفة ${r.roomNumber}: ${missing.length > 0 ? missing.join('؛ ') : 'جاهز ✓'}`;
      }),
      ...notes
    ];
    return { answer: lines.join('\n'), sources, refused: false, rich: { ...common, notFound: 'no-name' } };
  }

  const allGuests = await listAllGuests(db, pid);
  let stay: StayRow | null = null;

  // --- Room lookup: the guest arriving in that room. ---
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
    stay = await stayRowForRoom(db, pid, room, today);
    if (!stay) {
      return {
        answer: `الغرفة ${room} مفيش فيها وصول قادم ولا نزيل حالي — لا حجز مؤكد جاي ولا مقيم — فمفيش تجهيز أراجعه لها.`,
        sources,
        refused: false,
        rich: { ...common, notFound: `room-${room}` }
      };
    }
  }

  // --- Booking lookup. ---
  if (!stay && opts.bookingNumber) {
    const bk = opts.bookingNumber.toUpperCase();
    const booking = await db.prepare(
      'SELECT id FROM bookings WHERE property_id = ? AND UPPER(booking_number) = ?'
    ).get(pid, bk) as { id: number } | undefined;
    if (!booking) {
      return {
        answer: `مفيش حجز بالرقم ${bk} في النظام.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    stay = await stayRowForBooking(db, pid, bk, today);
    if (!stay) {
      return {
        answer: `الحجز ${bk} موجود بس مفيش فيه إقامة قادمة ولا مقيم حالي (ملغي أو غادر أو لم يبدأ بعد بلا غرفة) — راجع الحجز من صفحة الحجوزات.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
  }

  // --- Name lookup. ---
  if (!stay && opts.query) {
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
    stay = await stayRowForGuest(db, pid, resolved.guest.id, today);
    if (!stay) {
      return {
        answer: `${resolved.guest.full_name_ar} موجود في النظام بس مفيش له وصول قادم ولا إقامة حالية — راجع حجوزاته من صفحة الضيوف.`,
        sources,
        refused: false,
        rich: { ...common, notFound: opts.query }
      };
    }
  }

  // stay is set here (every branch above either returns or sets it).
  const row = await buildRow(db, pid, stay!);
  common.guest = row;
  common.date = row.checkIn;
  common.dateLabel = formatDateAr(row.checkIn);
  const arrived = row.stayStatus === 'CHECKED_IN';
  const when = arrived
    ? `وصل بالفعل (مقيم من ${formatDateAr(row.checkIn)})`
    : row.checkIn === today
      ? 'وصول اليوم'
      : `وصول ${formatDateAr(row.checkIn)}`;
  const lines = [
    `${row.guestName} — غرفة ${row.roomNumber} (${row.roomTypeNameAr}، ${row.nights} ${row.nights === 1 ? 'ليلة' : 'ليالٍ'}، ${mealPlanLabel(row.mealPlan)}) — ${when} — ${row.ready ? 'جاهز ✓' : '⚠ يحتاج تجهيز'}`,
    ...row.checks.map((c) => `• ${c.label}: ${c.detail}`),
    row.guestDue > 0.01
      ? `• المتبقي عليه: ${fmtMoney(row.guestDue)} ${row.currency}${row.pendingCoveredDue > 0.01 ? ` (منها ${fmtMoney(row.pendingCoveredDue)} معلّق بانتظار الاعتماد — محسوب كمدفوع في حسابه)` : ''} — الإجمالي ${fmtMoney(row.totalAmount)} ${row.currency}`
      : `• لا متبقي عليه — الإجمالي ${fmtMoney(row.totalAmount)} ${row.currency} مسدد`,
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
