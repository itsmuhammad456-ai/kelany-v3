/**
 * Tour manifests — AI assistant (wave-3 item 12).
 *
 * READ-ONLY. The assistant never books, cancels or changes a
 * tour: it reads the live tour bookings (`tour_bookings` joined
 * to `tours` / `guests` / `bookings` / `stays` / `rooms`) and
 * answers who is going on a tour on a date, what one tour's
 * manifest is, what one tour booking is, and what the tours
 * cost. Booking / cancelling happens from the Tours page
 * (tours.operate).
 *
 * What EXISTS (verified from the code, not assumed):
 * - `tours` (migration 004): code, name_ar / name_en,
 *   supplier_id, guide_name, transport_info, capacity,
 *   adult_price, child_price, cost_per_person,
 *   commission_percent, is_active. Seeded: TOUR-PYRAMIDS
 *   «رحلة الأهرامات والمتحف المصري» (capacity 24, guide
 *   أ. حسام رشوان, 1450 / 750) and TOUR-NILE-CRUISE «رحلة
 *   عشاء نيلية فاخرة» (capacity 40, guide أ. نيفين كمال,
 *   1100 / 600).
 * - `tour_bookings` (migration 004): tour_booking_number
 *   `TUR-YYYY-NNNN` (nextSequenceNumber, prefix 'TUR'),
 *   tour_id, tour_date, booking_id / stay_id / guest_id,
 *   customer_name, adults, children, total_amount,
 *   total_cost, commission_amount, billing_mode ROOM_CHARGE /
 *   DIRECT_PAYMENT (the UI also sends GUEST_CREDIT), status
 *   CONFIRMED / COMPLETED / CANCELLED, participants_json
 *   (the UI never sends participants — it is '[]' in practice;
 *   parsed defensively when present), journal_entry_id.
 * - Money (operationsRoutes POST /tours/bookings + migration
 *   047 tourControlService): the money is settled AT CREATION,
 *   never at the tour date — ROOM_CHARGE posts its folio charge
 *   at creation, DIRECT_PAYMENT cash lands in the tours box at
 *   creation, GUEST_CREDIT spend posts only after the manager
 *   approves it (guest_credit_transactions service_type='TOURS',
 *   service_order_id = tour booking id, status PENDING_APPROVAL
 *   until then). A pending credit amount is shown on its own
 *   line and never counted as paid/collected. The manifest
 *   shows each booking's total_amount (what the Tours page
 *   shows) but never a money total — this track answers WHO is
 *   going, not how much money there is; money lives in the
 *   Tours control tab / profit report.
 * - The Tours page (DepartmentsPages.tsx «الرحلات والأنشطة
 *   السياحية») is the live view: bookings list + control tab
 *   (per-booking collected / settled / due) + profit report.
 * - A manifest's pax is adults + children per booking. A
 *   CANCELLED booking never counts; COMPLETED counts for its
 *   (past) date. Remaining seats = capacity − booked pax.
 *
 * Rules (from the user's standing decisions):
 * - Gate `tours.view` — the same gate as GET /api/tours and
 *   GET /api/tours/bookings and the Tours page: SYSTEM_ADMIN,
 *   HOTEL_MANAGER, FRONT_DESK_MANAGER, RECEPTIONIST and
 *   TOURS_STAFF hold it (verified from the seed roles).
 *   ACCOUNTING_MANAGER, ACCOUNTANT, TREASURER, STOREKEEPER,
 *   RESTAURANT_MANAGER, BUFFET_STAFF, LAUNDRY_STAFF,
 *   MAINTENANCE_STAFF and HOUSEKEEPING_STAFF do NOT — they get
 *   the standard refusal with NO figures and NO guest names,
 *   exactly as the page refuses them.
 * - No salaries ever: nothing in this service reads a salary
 *   column. No national ID numbers ever: the service never
 *   selects `id_number`. No birth year ever (dates are day +
 *   month only).
 * - A money question about a tour («جولة بكرة عليها كام؟»)
 *   is a folio / CRM question, not a manifest question —
 *   detection returns null for it, so the folio block owns it.
 * - «رحلة» is token-matched, never substring-matched:
 *   plain has('رحله') also matches «مرحله» (the stage of
 *   something), which would steal housekeeping / laundry
 *   questions.
 *
 * Detection lives here too (detectTourIntent): the assistant's
 * detectIntent calls it from block 0c24, AFTER laundry (0c23)
 * and BEFORE availability (0d) — and the same result is
 * computed early as `tourWord` so the housekeeping room-status
 * / ready-rooms branches (0c2), the buffet branches (0c6), the
 * price block (0c7), the folio block (0c9), the search block
 * (0c11), the lost-found branch (0c12), the documents block
 * (0c18), the pre-arrival block (0c19), the guest-CRM block
 * (0d2) and the generic pending / low-stock rules (12 / 15)
 * never steal a tour question: «جولة بكرة جاهزة؟» is a tour
 * question, not a housekeeping ready-room, and «رحلة الأهرامات
 * بكام؟» is a tour price, not a room-price suggestion.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { getBaseCurrency } from './fxService.ts';

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type TourSection = 'day' | 'named' | 'booking' | 'prices';

export type TourBookingStatus = 'CONFIRMED' | 'COMPLETED' | 'CANCELLED';

export const TOUR_STATUS_LABEL: Record<TourBookingStatus, string> = {
  CONFIRMED: 'مؤكدة',
  COMPLETED: 'تمت',
  CANCELLED: 'ملغاة'
};

/** Billing-mode label — the money is settled at creation, never
 * at the tour date (see the header). */
export const TOUR_BILLING_LABEL: Record<string, string> = {
  ROOM_CHARGE: 'على حساب الغرفة',
  DIRECT_PAYMENT: 'مدفوع مباشرة',
  GUEST_CREDIT: 'من رصيد الضيف — بانتظار اعتماد المدير'
};

export interface TourDetected {
  intent: 'tour_day' | 'tour_named' | 'tour_booking' | 'tour_prices';
  /** Tour name the question names (named / prices intents). */
  query?: string;
  /** Tour booking number the question names (booking intent). */
  bookingNumber?: string;
}

export interface TourBookingRow {
  id: number;
  /** 'TUR-2026-0001'. */
  bookingNumber: string;
  tourId: number;
  tourNameAr: string;
  tourNameEn: string;
  tourDate: string;
  /** '10 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  customerName: string;
  guestNameAr: string;
  guestNameEn: string;
  roomNumber: string;
  /** Hotel booking number, when the tour is linked to a stay. */
  hotelBookingNumber: string;
  adults: number;
  children: number;
  pax: number;
  /** Names from participants_json, when the booking carries any. */
  participants: string[];
  totalAmount: number;
  billingMode: string;
  billingLabel: string;
  /** GUEST_CREDIT spend still PENDING_APPROVAL — never counted
   * as paid/collected. */
  creditPending: number;
  status: TourBookingStatus;
  statusLabel: string;
}

export interface TourManifestRow {
  tourId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  guideName: string;
  transportInfo: string;
  capacity: number;
  adultPrice: number;
  childPrice: number;
  isActive: boolean;
  date: string;
  dateLabel: string;
  /** Non-cancelled bookings on this date for this tour. */
  bookings: TourBookingRow[];
  totalBookings: number;
  pax: number;
  remainingSeats: number;
  /** Booked pax exceeds the tour capacity. */
  overbooked: boolean;
}

export interface TourUpcomingDate {
  date: string;
  dateLabel: string;
  bookings: number;
  pax: number;
}

export interface TourRich {
  kind: 'tour';
  section: TourSection;
  /** The date the answer is about (property date, ISO). */
  date: string;
  /** '10 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  baseCurrency: string;
  /** Named section: the manifest of the next occurrence (or of
   * the named date). Prices section: null (the tours list below
   * is the card). */
  tour: TourManifestRow | null;
  /** Day section: every tour running that day. Prices section:
   * the tour catalogue. */
  tours: TourManifestRow[];
  /** Booking section: the one booking. */
  booking: TourBookingRow | null;
  totalPax: number;
  totalBookings: number;
  totalTours: number;
  /** Named section, no date: the tour's upcoming dates. */
  upcomingDates: TourUpcomingDate[];
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface TourAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: TourRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Tour manifests — same gate as the Tours page
 * (`GET /api/tours/bookings` requires `tours.view`) and
 * App.tsx route map (`tours: ['tours.view']`).
 * ACCOUNTING_MANAGER, ACCOUNTANT, TREASURER, STOREKEEPER,
 * RESTAURANT_MANAGER, BUFFET_STAFF, LAUNDRY_STAFF,
 * MAINTENANCE_STAFF and HOUSEKEEPING_STAFF do NOT hold it —
 * they get the standard refusal with no figures and no guest
 * names. */
export function canSeeTours(user: AuthUser): boolean {
  return user.permissions.includes('tours.view');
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

function fmt(n: number): string {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Strip the definite article from every word («الأهرامات» →
 * «اهرامات», «النيل» → «نيل») so a name matches with or
 * without it, on both sides. */
function stripDefinite(s: string): string {
  return s.split(' ').map((w) => w.replace(/^ال/, '')).join(' ');
}

const TOUR_STOP_WORDS = new Set([
  'جوله', 'الجوله', 'جولات', 'الجولات', 'رحله', 'الرحله', 'رحلات', 'الرحلات',
  'تور', 'التور', 'تورز', 'التورز', 'tour', 'tours', 'excursion', 'trip',
  'فيها', 'فيه', 'في', 'فى', 'من', 'الي', 'إلى', 'على', 'عن', 'ل', 'لل', 'و', 'يا', 'لو',
  'كام', 'كم', 'عدد', 'فرد', 'افراد', 'الافراد', 'مشارك', 'المشارك', 'مشاركين', 'المشاركين',
  'شخص', 'اشخاص', 'الاشخاص', 'نفر', 'انفار',
  'مين', 'رايح', 'الرايح', 'رايحين', 'الرايحين', 'رايحه', 'الرايحه', 'رايحات',
  'يروح', 'يروحوا', 'هيروح', 'هيروحوا', 'ذاهب', 'الذاهب', 'ذاهبين',
  'قايمه', 'القايمه', 'قائمه', 'القائمه', 'قائمة', 'القائمة',
  'اسماء', 'الاسماء', 'اسم', 'الاسم', 'اسامي', 'الاسامي',
  'موجود', 'موجوده', 'موجودين', 'اخبار', 'الاخبار', 'حاله', 'الحاله', 'وضع', 'الوضع',
  'جاهز', 'الجاهز', 'جاهزه', 'الجاهزه', 'جاهزين', 'الجاهزين', 'تجهيز', 'التجهيز',
  'متاح', 'المتاح', 'متاحه', 'المتاحه', 'متاحين', 'المتاحين', 'متوفر', 'المتوفر', 'متوفره', 'المتوفره',
  'فاضي', 'الفاضي', 'فاضيه', 'الفاضيه', 'فاضيين', 'الفاضيين', 'شاغر', 'الشاغر',
  'سعر', 'السعر', 'اسعار', 'الاسعار', 'تكلفه', 'التكلفه', 'بكام', 'بكم',
  'حجز', 'الحجز', 'حجوزات', 'الحجوزات', 'محجوز', 'المحجوز', 'محجوزه', 'المحجوزه',
  'بكره', 'بكرا', 'غدا', 'الغد', 'بعد', 'النهارده', 'النهارده', 'اليوم', 'النهارده',
  'امبارح', 'الامس', 'امس', 'البارح', 'البارحه',
  'ايه', 'مين', 'فين', 'هل', 'ليه', 'ازاي', 'عليه', 'عليها',
  'عنده', 'عندها', 'عندهم', 'عندنا', 'عندي', 'عندك', 'عندكم',
  'ده', 'دي', 'دا', 'دول', 'اللي', 'باقي', 'باقى', 'كامل', 'كامله', 'مكتمل', 'مكتمله',
  'هو', 'هي', 'كان', 'كانت', 'اسمه', 'بتاع', 'بتاعت',
  'دخول', 'الدخول', 'خروج', 'الخروج', 'ساعه', 'الساعه',
  'اشرح', 'فاتوره', 'فاتورة', 'الفاتوره', 'الفاتورة', 'دفع', 'الدفع', 'فلوس', 'الفلوس',
  'رصيد', 'الرصيد', 'مستحق', 'المستحق', 'رقم', 'الرقم',
  'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول',
  'دور', 'ابحث', 'بحث', 'لاقي', 'اوجد', 'فتش', 'تدور', 'تبحث',
  'صفحه', 'الصفحه', 'تفاصيل', 'التفاصيل', 'بيانات', 'البيانات',
  'ضيف', 'الضيف', 'ضيوف', 'الضيوف', 'نزيل', 'النزيل', 'نزلاء', 'النزلاء',
  'عميل', 'العميل', 'عملاء', 'العملاء',
  'غرفه', 'الغرفه', 'غرف', 'الغرف', 'سعه', 'السعه', 'اماكن', 'الاماكن',
  'يناير', 'فبراير', 'مارس', 'ابريل', 'مايو', 'يونيو', 'يوليو', 'اغسطس', 'سبتمبر', 'اكتوبر', 'نوفمبر', 'ديسمبر',
  'السبت', 'الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعه',
  'يوم', 'اليوم', 'غدا', 'اسبوع', 'الاسبوع', 'شهر', 'الشهر'
]);

/** Tour name out of the question — the tour / date / count /
 * price words are stripped, the rest is the name («جولة
 * الأهرامات فيها كام؟» → «الأهرامات»، «رحلة عشاء نيلية
 * بكام؟» → «عشاء نيلية»). A TUR number is kept whole by the
 * caller. */
export function extractTourQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (TOUR_STOP_WORDS.has(t)) return false;
      const stripped = t.replace(/^لل/, '').replace(/^[لب]/, '');
      if (stripped !== t && TOUR_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t)) return false;
      if (/^tur-\d{4}-\d{4}$/i.test(t)) return false;
      if (/^bk-\d{4}-\d{4}$/i.test(t)) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const TUR_RE = /TUR-\d{4}-\d{4}/i;

/** Tour words — TOKEN-matched, never substring-matched:
 * plain has('رحله') also matches «مرحله» (the stage of
 * something), which would steal housekeeping / laundry
 * questions. Every form with and without «ال» is listed
 * because tokens keep the article. */
const TOUR_TOKENS = new Set([
  'جوله', 'الجوله', 'جولات', 'الجولات',
  'رحله', 'الرحله', 'رحلات', 'الرحلات',
  'تور', 'التور', 'تورز', 'التورز', 'tour', 'tours'
]);

/** A draft / reply verb as a whole word («ابعت رسالة لجولة
 * بكرة» is a WhatsApp draft, not a lookup — 0c0 owns it). */
const REPLY_WORD_RE = /(?:^|[\s؟?و])(رد|الرد|ردود|أجب|اجب)(?:[\s؟?]|$)/;

const MONTH_WORDS = ['يناير', 'فبراير', 'مارس', 'ابريل', 'مايو', 'يونيو', 'يوليو', 'اغسطس', 'سبتمبر', 'اكتوبر', 'نوفمبر', 'ديسمبر'];
const WEEKDAY_WORDS = ['السبت', 'الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعه'];

export function detectTourIntent(q: string, rawQuestion: string): TourDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectLaundryIntent / detectPoliceIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const has = (...ws: string[]) => ws.some((w) => q.includes(normAr(w)));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(normAr(w)));

  // Words are matched against the NORMALISED question (q) — write
  // them normalised (ة→ه, أ→ا, ى→ي), or they never match.
  const tourWord = tokens.some((t) => TOUR_TOKENS.has(t));
  if (!tourWord) return null;

  // A draft is NOT a lookup: «ابعت رسالة لجولة بكرة» is a
  // message to write (0c0 / 0c13 own it).
  const draftWord = has(
    'رساله', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات',
    'ابعت', 'ارسل', 'ابعث', 'اعتذار', 'اعتذر', 'تهنئه', 'هني', 'هنئ', 'بارك'
  );
  const tellGuest = has('بلغه', 'بلغها', 'بلغهم') ||
    (hasTok('قول', 'قولي') && has('للضيف', 'للنزيل', 'للعميل'));
  if (draftWord || tellGuest || REPLY_WORD_RE.test(q)) return null;

  // A birthday question is never a tour question («عيد ميلاد
  // الضيف» is owned by 0c20).
  if (has('عيد ميلاد')) return null;
  // A review-reply question is never a tour question.
  if (has('تقييم', 'تقييمات', 'ريفيو', 'review', 'وداع', 'توديع')) return null;
  // A complaint question is never a tour question (0c21 owns it).
  if (hasTok('شكوي', 'شكوى', 'شكاوي', 'اشتكي', 'اشتكى')) return null;
  // A documents question is never a tour question (0c18 owns it).
  if (has('مستند', 'مستندات', 'وثيقه', 'وثائق', 'جواز', 'باسبور')) return null;
  // An approvals question is never a tour question (0c14 owns it).
  if (has('موافقه', 'موافقات')) return null;
  // «مين غيّر سعر رحلة…؟» is an audit question (0c15 owns it).
  if (hasTok('غير', 'غيّر') && has('سعر', 'اسعار')) return null;
  // A notes keyword search («دوّر على كلمة جولة في ملاحظات
  // الضيوف») is a search question (0c11 owns it).
  if (has('ملاحظات', 'ملاحظه')) return null;

  // A date was named («بكرة» / «النهاردة» / «يوم 20» /
  // «20 ديسمبر» / a weekday) — the dispatch resolves it with
  // parseArabicDate; detection only needs to know one was named.
  const dateWord =
    has('بكره', 'بكرا', 'غدا', 'الغد', 'النهارده', 'اليوم') ||
    /يوم\s*\d{1,2}/.test(q) ||
    /\d{1,2}\s*[/\-]\s*\d{1,2}/.test(q) ||
    has(...MONTH_WORDS) ||
    has(...WEEKDAY_WORDS);
  const countWord = has('فرد', 'افراد', 'مشارك', 'مشاركين', 'شخص', 'اشخاص', 'عدد');
  const availWord = has('متاح', 'متاحه', 'متاحة', 'فاضي', 'فاضيه', 'فاضية', 'متوفر', 'متوفره', 'متوفرة');
  const manifestWord = countWord ||
    has('مين', 'رايح', 'رايحين', 'فيها', 'قايمه', 'قائمه', 'قائمة', 'اسماء', 'الاسماء', 'موجود', 'جاهز', 'متاح');
  // A money question about a tour («جولة بكرة عليها كام؟»)
  // is a folio / CRM question — the tour word alone never
  // owns a money question. A count word beats the money word:
  // «جولة بكرة فيها كام فرد؟» asks how many PEOPLE, not money.
  const moneyWord = has(
    'عليه', 'عليها', 'رصيد', 'مستحق', 'فاتوره', 'دفع', 'اتدفع', 'فلوس'
  ) || (hasTok('كام', 'كم') && !countWord);
  const moneyOnly = moneyWord && !manifestWord;
  const priceWord = has('سعر', 'اسعار', 'تكلفه');
  const priceAsk = priceWord || hasTok('بكام', 'بكم');
  const turMatch = rawQuestion.match(TUR_RE);
  const query = extractTourQuery(rawQuestion);

  // 1. ONE BOOKING by number — «حجز الجولة TUR-2026-0001».
  if (turMatch) {
    return { intent: 'tour_booking', bookingNumber: turMatch[0].toUpperCase() };
  }
  // 2. PRICE LIST — «أسعار الرحلات إيه؟» / «رحلة الأهرامات
  //    بكام؟». A named tour filters the list to that tour.
  if (priceAsk && !moneyOnly) {
    return { intent: 'tour_prices', query };
  }
  // 3. ONE TOUR by name — «جولة الأهرامات فيها كام؟» / «جولة
  //    الأهرامات بكرة فيها كام فرد؟» (the dispatch passes the
  //    resolved date when one was named). A purely-money
  //    question («جولة الأهرامات عليها كام؟») stays folio/CRM.
  if (query && !moneyOnly) {
    return { intent: 'tour_named', query };
  }
  // 4. ONE DAY — «جولة بكرة فيها كام فرد؟» / «مين رايح جولة
  //    بكرة؟» / «جولات النهاردة» / «هل جولة بكرة متاحة؟».
  //    A bare money question («جولة بكرة عليها كام؟») is not a
  //    manifest question — it falls through to folio/CRM.
  if (moneyOnly) return null;
  if (dateWord || availWord || countWord || manifestWord) {
    return { intent: 'tour_day' };
  }
  // 5. BARE tour word — «إيه الجولات؟»: the live catalogue
  //    (tours + prices + capacity + guide) is the answer.
  return { intent: 'tour_prices' };
}

/* ------------------------------------------------------------------ */
/* date helpers — day + month only in labels, never the year         */
/* ------------------------------------------------------------------ */

const MONTH_NAMES_AR = [
  '', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
];

/** '10 ديسمبر' — day + month only, never the year. */
function dayMonthLabel(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  if (!m || !d) return iso;
  return `${d} ${MONTH_NAMES_AR[m]}`;
}

/* ------------------------------------------------------------------ */
/* live data — same sources as the Tours page                       */
/* ------------------------------------------------------------------ */

interface TourDbRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  guide_name: string;
  transport_info: string;
  capacity: number;
  adult_price: number;
  child_price: number;
  is_active: number;
}

interface BookingDbRow {
  id: number;
  tour_booking_number: string;
  tour_id: number;
  tour_date: string;
  booking_id: number | null;
  stay_id: number | null;
  guest_id: number | null;
  customer_name: string;
  adults: number;
  children: number;
  total_amount: number;
  total_cost: number;
  commission_amount: number;
  billing_mode: string;
  status: string;
  participants_json: string;
  tour_name_ar: string;
  tour_name_en: string;
  guide_name: string;
  transport_info: string;
  capacity: number;
  adult_price: number;
  child_price: number;
  guest_name_ar: string | null;
  guest_name_en: string | null;
  booking_number: string | null;
  room_number: string | null;
}

/** GUEST_CREDIT spend still PENDING_APPROVAL per tour booking
 * (service_type='TOURS', service_order_id = tour booking id) —
 * never counted as paid/collected. */
async function pendingCreditByBooking(db: Db, propertyId: number): Promise<Map<number, number>> {
  const rows = await db.prepare(
    `SELECT service_order_id AS booking_id, COALESCE(SUM(amount), 0) AS pending
     FROM guest_credit_transactions
     WHERE property_id = ? AND service_type = 'TOURS' AND type = 'SPEND' AND status = 'PENDING_APPROVAL'
     GROUP BY service_order_id`
  ).all(propertyId) as Array<{ booking_id: number; pending: number }>;
  return new Map(rows.map((r) => [Number(r.booking_id), Number(r.pending || 0)]));
}

/** The participants list, parsed defensively: the UI never
 * sends participants, so it is '[]' in practice; when present
 * it may be names or { name } objects. */
function parseParticipants(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(String(raw));
    if (!Array.isArray(arr)) return [];
    return arr
      .map((p) => {
        if (typeof p === 'string') return p.trim();
        if (p && typeof p === 'object') {
          return String((p as Record<string, unknown>).name || (p as Record<string, unknown>).full_name || (p as Record<string, unknown>).name_ar || '').trim();
        }
        return '';
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function loadTours(db: Db, propertyId: number): Promise<TourDbRow[]> {
  return await db.prepare(
    `SELECT id, code, name_ar, name_en, guide_name, transport_info, capacity,
            adult_price, child_price, is_active
     FROM tours WHERE property_id = ? ORDER BY id ASC`
  ).all(propertyId) as unknown as TourDbRow[];
}

async function loadBookingRows(
  db: Db,
  propertyId: number,
  where: string,
  params: Array<string | number>
): Promise<BookingDbRow[]> {
  return await db.prepare(
    `SELECT tb.*, t.name_ar AS tour_name_ar, t.name_en AS tour_name_en,
            t.guide_name, t.transport_info, t.capacity, t.adult_price, t.child_price,
            g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en,
            bk.booking_number AS booking_number,
            COALESCE(r.room_number,
              (SELECT r2.room_number FROM stays s2 JOIN rooms r2 ON r2.id = s2.room_id
               WHERE s2.booking_id = tb.booking_id ORDER BY s2.id ASC LIMIT 1)) AS room_number
     FROM tour_bookings tb
     JOIN tours t ON t.id = tb.tour_id
     LEFT JOIN guests g ON g.id = tb.guest_id
     LEFT JOIN bookings bk ON bk.id = tb.booking_id
     LEFT JOIN stays s ON s.id = tb.stay_id
     LEFT JOIN rooms r ON r.id = s.room_id
     WHERE tb.property_id = ? ${where}
     ORDER BY tb.tour_date ASC, tb.id ASC`
  ).all(propertyId, ...params) as unknown as BookingDbRow[];
}

function bookingRow(
  db: Db,
  propertyId: number,
  r: BookingDbRow,
  pendingCredit: Map<number, number>
): TourBookingRow {
  const adults = Number(r.adults || 0);
  const children = Number(r.children || 0);
  const status = String(r.status || 'CONFIRMED') as TourBookingStatus;
  const billingMode = String(r.billing_mode || 'ROOM_CHARGE');
  return {
    id: Number(r.id),
    bookingNumber: String(r.tour_booking_number || ''),
    tourId: Number(r.tour_id),
    tourNameAr: String(r.tour_name_ar || ''),
    tourNameEn: String(r.tour_name_en || ''),
    tourDate: String(r.tour_date || ''),
    dateLabel: dayMonthLabel(String(r.tour_date || '')),
    customerName: String(r.customer_name || ''),
    guestNameAr: String(r.guest_name_ar || ''),
    guestNameEn: String(r.guest_name_en || ''),
    roomNumber: r.room_number ? String(r.room_number) : '',
    hotelBookingNumber: r.booking_number ? String(r.booking_number) : '',
    adults,
    children,
    pax: adults + children,
    participants: parseParticipants(r.participants_json),
    totalAmount: Number(r.total_amount || 0),
    billingMode,
    billingLabel: TOUR_BILLING_LABEL[billingMode] || billingMode,
    creditPending: pendingCredit.get(Number(r.id)) || 0,
    status,
    statusLabel: TOUR_STATUS_LABEL[status] || status
  };
}

function manifestRow(
  tour: TourDbRow,
  date: string,
  bookings: TourBookingRow[]
): TourManifestRow {
  const pax = bookings.reduce((sum, b) => sum + b.pax, 0);
  const capacity = Number(tour.capacity || 0);
  return {
    tourId: Number(tour.id),
    code: String(tour.code || ''),
    nameAr: String(tour.name_ar || ''),
    nameEn: String(tour.name_en || ''),
    guideName: String(tour.guide_name || ''),
    transportInfo: String(tour.transport_info || ''),
    capacity,
    adultPrice: Number(tour.adult_price || 0),
    childPrice: Number(tour.child_price || 0),
    isActive: Boolean(tour.is_active),
    date,
    dateLabel: dayMonthLabel(date),
    bookings,
    totalBookings: bookings.length,
    pax,
    remainingSeats: capacity - pax,
    overbooked: pax > capacity
  };
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`الرحلات — قوائم الجولات • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: TourSection, date: string, baseCurrency: string): TourRich {
  return {
    kind: 'tour',
    section,
    date,
    dateLabel: dayMonthLabel(date),
    baseCurrency,
    tour: null,
    tours: [],
    booking: null,
    totalPax: 0,
    totalBookings: 0,
    totalTours: 0,
    upcomingDates: [],
    notFound: null,
    candidates: [],
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيحجزش ولا بيلغي ولا بيغيّر أي جولة؛ الحجز والإلغاء من صفحة الرحلات.';
const MONEY_NOTE =
  'الدفع يُحصَّل عند الحجز مش يوم الجولة: الدفع المباشر نقدًا في خزنة الرحلات، والدفع على الغرفة مع فاتورة النزيل، ورصيد الضيف بانتظار اعتماد المدير — معلّق، مش مدفوع. تفاصيل الفلوس في تبويب الضبط المالي في صفحة الرحلات.';
const CANCELLED_NOTE = 'الحجوزات الملغاة مش محسوبة في أي عدد هنا.';

/** Resolve the tour the question names: exact name → name
 * contains the whole query → any query token (≥ 2 chars) in
 * the name. The definite article is stripped from both sides
 * («الأهرامات» = «اهرامات»). Exactly one match wins; several
 * → candidates; none → notFound. No match is ever invented. */
function resolveTour(
  all: TourDbRow[],
  query?: string
): {
  tour?: TourDbRow;
  candidates: TourDbRow[];
  notFound: string | null;
} {
  if (!query) return { candidates: [], notFound: null };
  const qNorm = stripDefinite(normAr(query));
  const qEn = String(query).toLowerCase();
  const exact = all.find(
    (t) => stripDefinite(normAr(t.name_ar)) === qNorm || t.name_en.toLowerCase() === qEn
  );
  if (exact) return { tour: exact, candidates: [], notFound: null };
  const contains = all.filter(
    (t) => stripDefinite(normAr(t.name_ar)).includes(qNorm) || t.name_en.toLowerCase().includes(qEn)
  );
  if (contains.length === 1) return { tour: contains[0], candidates: [], notFound: null };
  if (contains.length > 1) return { candidates: contains, notFound: null };
  const qTokens = tokensOf(qNorm).filter((t) => t.length >= 2);
  const tokenHits = all.filter((t) => {
    const nameNorm = stripDefinite(normAr(t.name_ar));
    const nameEn = t.name_en.toLowerCase();
    return qTokens.some((tok) => nameNorm.includes(tok) || nameEn.includes(tok));
  });
  if (tokenHits.length === 1) return { tour: tokenHits[0], candidates: [], notFound: null };
  if (tokenHits.length > 1) return { candidates: tokenHits, notFound: null };
  return { candidates: [], notFound: query };
}

function bookingLine(b: TourBookingRow, baseCurrency: string): string {
  const who = b.guestNameAr || b.customerName || 'بلا اسم مسجل';
  const where = b.roomNumber ? ` — غرفة ${b.roomNumber}` : '';
  const names = b.participants.length > 0 ? ` — المشاركون: ${b.participants.join('، ')}` : '';
  const flags = [
    b.creditPending > 0 ? `معلّق — رصيد ضيف ${fmt(b.creditPending)} ${baseCurrency} بانتظار اعتماد المدير، مش مدفوع` : null,
    b.status === 'COMPLETED' ? 'تمت' : null
  ].filter((f): f is string => f !== null);
  return `• ${b.bookingNumber} — ${who}${where} — ${b.adults} بالغ + ${b.children} طفل = ${b.pax} فرد${names} — ${fmt(b.totalAmount)} ${baseCurrency} (${b.billingLabel})${flags.length > 0 ? ` — ${flags.join('، ')}` : ''}`;
}

function manifestLines(m: TourManifestRow, baseCurrency: string): string[] {
  const head = `— ${m.nameAr} (${m.dateLabel}) — ${m.pax} فرد في ${m.totalBookings} حجز — السعة ${m.capacity} — المتبقي ${m.remainingSeats} مقعد${m.overbooked ? ' ⚠ فوق السعة!' : ''}${m.guideName ? ` — المرشد: ${m.guideName}` : ''}${m.transportInfo ? ` — المواصلات: ${m.transportInfo}` : ''}`;
  if (m.bookings.length === 0) return [head, '  مفيش حجوزات على الجولة دي في اليوم ده.'];
  return [head, ...m.bookings.map((b) => `  ${bookingLine(b, baseCurrency)}`)];
}

/* ------------------------------------------------------------------ */
/* 1. «جولة بكرة فيها كام فرد؟» — all tours on a date             */
/* ------------------------------------------------------------------ */

export async function getTourDayAnswer(db: Db, user: AuthUser, dateISO: string): Promise<TourAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('day', dateISO, base);
  const tours = await loadTours(db, pid);
  const pendingCredit = await pendingCreditByBooking(db, pid);
  const rows = (await loadBookingRows(db, pid, `AND tb.tour_date = ? AND tb.status != 'CANCELLED'`, [dateISO]))
    .map((r) => bookingRow(db, pid, r, pendingCredit));
  const manifests = tours
    .map((t) => manifestRow(t, dateISO, rows.filter((b) => b.tourId === Number(t.id))))
    .filter((m) => m.totalBookings > 0);
  common.tours = manifests;
  common.totalBookings = rows.length;
  common.totalPax = rows.reduce((sum, b) => sum + b.pax, 0);
  common.totalTours = manifests.length;
  common.notes = [READONLY_NOTE, MONEY_NOTE, CANCELLED_NOTE];

  if (rows.length === 0) {
    return {
      answer: `مفيش جولات محجوزة يوم ${dayMonthLabel(dateISO)} — لا حجوزات مؤكدة ولا مكتملة في اليوم ده.`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `جولات يوم ${dayMonthLabel(dateISO)}: ${manifests.length} جولة — ${rows.length} حجز — ${common.totalPax} فرد.`,
    ...manifests.flatMap((m) => manifestLines(m, base)),
    ...common.notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «جولة الأهرامات فيها كام؟» — one tour, next occurrence     */
/*    (or the named date)                                            */
/* ------------------------------------------------------------------ */

export async function getTourNamedAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; dateISO?: string }
): Promise<TourAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('named', opts.dateISO || today, base);
  const tours = await loadTours(db, pid);
  const pendingCredit = await pendingCreditByBooking(db, pid);
  const notes = [READONLY_NOTE, MONEY_NOTE, CANCELLED_NOTE];
  common.notes = notes;

  if (!opts.query) {
    common.tours = tours.map((t) => manifestRow(t, opts.dateISO || today, []));
    return {
      answer: 'أنهي جولة؟ قولي اسمها — مثال: «جولة الأهرامات فيها كام؟».',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }
  const resolved = resolveTour(tours, opts.query);
  if (resolved.candidates.length > 1) {
    return {
      answer: `الاسم «${opts.query}» بيشاور على أكتر من جولة — أنهِي واحدة؟\n${resolved.candidates.map((t) => `• ${t.name_ar}`).join('\n')}`,
      sources,
      refused: false,
      rich: { ...common, candidates: resolved.candidates.map((t) => ({ id: Number(t.id), name: String(t.name_ar) })), notFound: opts.query }
    };
  }
  if (!resolved.tour) {
    return {
      answer: `مفيش جولة بالاسم «${opts.query}» في النظام.`,
      sources,
      refused: false,
      rich: { ...common, notFound: opts.query }
    };
  }
  const tour = resolved.tour;

  // A named date: that date's manifest for this tour.
  if (opts.dateISO) {
    const rows = (await loadBookingRows(
      db, pid,
      `AND tb.tour_id = ? AND tb.tour_date = ? AND tb.status != 'CANCELLED'`,
      [tour.id, opts.dateISO]
    )).map((r) => bookingRow(db, pid, r, pendingCredit));
    const m = manifestRow(tour, opts.dateISO, rows);
    common.tour = m;
    common.tours = [m];
    common.totalBookings = rows.length;
    common.totalPax = m.pax;
    common.totalTours = 1;
    if (rows.length === 0) {
      return {
        answer: `جولة ${tour.name_ar} يوم ${dayMonthLabel(opts.dateISO)}: مفيش حجوزات — السعة ${tour.capacity} والمتبقي ${tour.capacity} مقعد.`,
        sources,
        refused: false,
        rich: common
      };
    }
    const lines = [
      `جولة ${tour.name_ar} يوم ${dayMonthLabel(opts.dateISO)}: ${m.pax} فرد في ${rows.length} حجز — السعة ${tour.capacity} — المتبقي ${m.remainingSeats} مقعد${m.overbooked ? ' ⚠ فوق السعة!' : ''}.`,
      ...manifestLines(m, base).slice(1),
      ...notes
    ];
    return { answer: lines.join('\n'), sources, refused: false, rich: common };
  }

  // No date: the next upcoming occurrence (today onwards) + the
  // tour's other upcoming dates.
  const upcoming = (await db.prepare(
    `SELECT tour_date AS date, COUNT(*) AS bookings, COALESCE(SUM(adults + children), 0) AS pax
     FROM tour_bookings WHERE property_id = ? AND tour_id = ? AND tour_date >= ? AND status != 'CANCELLED'
     GROUP BY tour_date ORDER BY tour_date ASC LIMIT 4`
  ).all(pid, tour.id, today) as Array<{ date: string; bookings: number; pax: number }>).map((d) => ({
    date: String(d.date),
    dateLabel: dayMonthLabel(String(d.date)),
    bookings: Number(d.bookings),
    pax: Number(d.pax)
  }));
  common.upcomingDates = upcoming;
  if (upcoming.length === 0) {
    return {
      answer: `جولة ${tour.name_ar}: مفيش عليها حجوزات جاية — آخر موعد محجوز عدى. السعر: بالغ ${fmt(Number(tour.adult_price || 0))} ${base} / طفل ${fmt(Number(tour.child_price || 0))} ${base} — السعة ${tour.capacity}.`,
      sources,
      refused: false,
      rich: common
    };
  }
  const nextDate = upcoming[0].date;
  const rows = (await loadBookingRows(
    db, pid,
    `AND tb.tour_id = ? AND tb.tour_date = ? AND tb.status != 'CANCELLED'`,
    [tour.id, nextDate]
  )).map((r) => bookingRow(db, pid, r, pendingCredit));
  const m = manifestRow(tour, nextDate, rows);
  common.tour = m;
  common.tours = [m];
  common.totalBookings = rows.length;
  common.totalPax = m.pax;
  common.totalTours = 1;
  const otherDates = upcoming.slice(1);
  const lines = [
    `جولة ${tour.name_ar} — أقرب موعد: ${dayMonthLabel(nextDate)} — ${m.pax} فرد في ${rows.length} حجز — السعة ${tour.capacity} — المتبقي ${m.remainingSeats} مقعد${m.overbooked ? ' ⚠ فوق السعة!' : ''}.`,
    ...manifestLines(m, base).slice(1),
    ...(otherDates.length > 0
      ? [`مواعيد جاية تانية: ${otherDates.map((d) => `${d.dateLabel} (${d.pax} فرد، ${d.bookings} حجز)`).join('، ')}.`]
      : []),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 3. «حجز الجولة TUR-2026-0001» — one booking by number          */
/* ------------------------------------------------------------------ */

export async function getTourBookingAnswer(
  db: Db,
  user: AuthUser,
  bookingNumber: string
): Promise<TourAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('booking', today, base);
  const notes = [READONLY_NOTE, MONEY_NOTE];
  common.notes = notes;
  const num = bookingNumber.toUpperCase();
  const pendingCredit = await pendingCreditByBooking(db, pid);
  const rows = (await loadBookingRows(db, pid, 'AND UPPER(tb.tour_booking_number) = ?', [num]))
    .map((r) => bookingRow(db, pid, r, pendingCredit));
  if (rows.length === 0) {
    return {
      answer: `مفيش حجز جولة بالرقم ${num} في النظام.`,
      sources,
      refused: false,
      rich: { ...common, notFound: num }
    };
  }
  const b = rows[0];
  common.booking = b;
  common.totalBookings = 1;
  common.totalPax = b.pax;
  const lines = [
    `حجز الجولة ${b.bookingNumber} — ${b.tourNameAr} — يوم ${b.dateLabel} — ${b.statusLabel}${b.status === 'CANCELLED' ? ' (مش محسوبة في أي عدد)' : ''}`,
    bookingLine(b, base),
    b.participants.length > 0 ? `المشاركون: ${b.participants.join('، ')}.` : null,
    b.guestNameAr ? `الضيف: ${b.guestNameAr}${b.roomNumber ? ` — غرفة ${b.roomNumber}` : ''}${b.hotelBookingNumber ? ` — حجز ${b.hotelBookingNumber}` : ''}.` : null,
    ...notes
  ].filter((l): l is string => l !== null);
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 4. «أسعار الرحلات إيه؟» — the live tour catalogue              */
/* ------------------------------------------------------------------ */

export async function getTourPricesAnswer(
  db: Db,
  user: AuthUser,
  query?: string
): Promise<TourAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('prices', today, base);
  const all = await loadTours(db, pid);
  const notes = [READONLY_NOTE, 'الأسعار والسعة والمرشد من قائمة الرحلات الحية — تغييرها من صفحة الرحلات.'];
  common.notes = notes;
  common.tours = all.map((t) => manifestRow(t, today, []));

  if (all.length === 0) {
    return {
      answer: 'مفيش رحلات مسجلة في النظام — أضفها من صفحة الرحلات.',
      sources,
      refused: false,
      rich: common
    };
  }
  if (query) {
    const resolved = resolveTour(all, query);
    if (resolved.candidates.length > 1) {
      return {
        answer: `الاسم «${query}» بيشاور على أكتر من جولة — أنهِي واحدة؟\n${resolved.candidates.map((t) => `• ${t.name_ar}`).join('\n')}`,
        sources,
        refused: false,
        rich: { ...common, candidates: resolved.candidates.map((t) => ({ id: Number(t.id), name: String(t.name_ar) })), notFound: query }
      };
    }
    if (!resolved.tour) {
      return {
        answer: `مفيش جولة بالاسم «${query}» — دي قائمة الرحلات الحالية:\n${all.map((t) => `• ${t.name_ar} — بالغ ${fmt(Number(t.adult_price || 0))} ${base} / طفل ${fmt(Number(t.child_price || 0))} ${base} — السعة ${t.capacity}`).join('\n')}`,
        sources,
        refused: false,
        rich: { ...common, notFound: query }
      };
    }
    const t = resolved.tour;
    common.tours = [manifestRow(t, today, [])];
    return {
      answer: `أسعار الرحلات — «${query}»:\n• ${t.name_ar} — بالغ ${fmt(Number(t.adult_price || 0))} ${base} / طفل ${fmt(Number(t.child_price || 0))} ${base} — السعة ${t.capacity}${t.guide_name ? ` — المرشد: ${t.guide_name}` : ''}${!t.is_active ? ' — موقوفة حاليًا' : ''}\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  return {
    answer: `أسعار الرحلات الحالية (${all.length}):\n${all.map((t) => `• ${t.name_ar} — بالغ ${fmt(Number(t.adult_price || 0))} ${base} / طفل ${fmt(Number(t.child_price || 0))} ${base} — السعة ${t.capacity}${Number(t.is_active) !== 1 ? ' — موقوفة' : ''}`).join('\n')}\n${notes.join('\n')}`,
    sources,
    refused: false,
    rich: common
  };
}
