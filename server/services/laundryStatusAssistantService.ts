/**
 * Laundry status — AI assistant (wave-3 item 11).
 *
 * READ-ONLY. The assistant never changes a laundry order's
 * status and never creates an order: it reads the live laundry
 * orders (`laundry_orders` + `laundry_order_items` + the price
 * list `laundry_services`) and answers where a room's / guest's
 * laundry is in the Kanban pipeline, what is still unfinished,
 * and what the price list is. Changing a stage happens from the
 * Laundry page (laundry.operate).
 *
 * What EXISTS (verified from the code, not assumed):
 * - `laundry_orders` (migration 004, pipeline timestamps in
 *   migration 010): status RECEIVED → PROCESSING → READY →
 *   DELIVERED (+ CANCELLED), received_date,
 *   expected_delivery_date, processing_at / ready_at /
 *   delivered_at, billing_mode ROOM_CHARGE / DIRECT_PAYMENT /
 *   GUEST_CREDIT (migration 041 widened the CHECK), total_amount,
 *   total_cost, has_incident, room_id / guest_id / booking_id.
 * - `laundry_order_items`: the pieces (service + description +
 *   quantity + unit price).
 * - `laundry_services`: the price list (seeded: shirt 65,
 *   suit 220, dress 180).
 * - Billing (operationsRoutes POST /laundry/orders — the money
 *   is settled AT CREATION, never at delivery):
 *   - ROOM_CHARGE: journal Dr GUEST_AR / Cr REV_LAUNDRY +
 *     a folio charge on the booking, both at creation — the
 *     amount is on the guest's folio, not "pending".
 *   - DIRECT_PAYMENT: cash lands in the laundry box's portion
 *     of the picked container at creation — paid at creation.
 *   - GUEST_CREDIT: the folio charge posts at creation, but
 *     the credit spend posts only after the manager approves
 *     it — that amount is PENDING, shown on its own line and
 *     never counted as paid/collected.
 * - The Laundry page (DepartmentsPages.tsx) is the live view:
 *   Kanban RECEIVED «تم الاستلام» → PROCESSING «قيد الغسيل»
 *   → READY «عاد للاستقبال — جاهز» → DELIVERED «تم التسليم»,
 *   and an order is overdue when it is not DELIVERED /
 *   CANCELLED and expected_delivery_date < today.
 *
 * Rules (from the user's standing decisions):
 * - Gate `laundry.view` — the same gate as GET /api/laundry/orders
 *   and the Laundry page: SYSTEM_ADMIN, HOTEL_MANAGER,
 *   FRONT_DESK_MANAGER, RECEPTIONIST and LAUNDRY_STAFF hold it
 *   (verified from the seed roles). ACCOUNTING_MANAGER,
 *   ACCOUNTANT, TREASURER, STOREKEEPER, RESTAURANT_MANAGER,
 *   BUFFET_STAFF, TOURS_STAFF, MAINTENANCE_STAFF and
 *   HOUSEKEEPING_STAFF do NOT — they get the standard refusal
 *   with NO figures and NO guest names, exactly as the page
 *   refuses them. (Housekeeping washes the linen, but the
 *   Laundry page itself does not open for them.)
 * - No salaries ever: nothing in this service reads a salary
 *   column. No national ID numbers ever: the service never
 *   selects `id_number`. Amounts shown are the order totals
 *   the Laundry page itself shows to the same roles.
 * - A money question about laundry («غسيل غرفة 101 عليه كام؟»)
 *   is a folio / CRM question, not a laundry-status question —
 *   detection returns null for it, so the folio block owns it.
 * - «غسيل أموال» (money laundering) is not hotel laundry —
 *   detection returns null for it.
 *
 * Detection lives here too (detectLaundryIntent): the assistant's
 * detectIntent calls it from block 0c23, AFTER police registry
 * (0c22) and BEFORE availability (0d) — and the same result is
 * computed early as `laundryWord` so the housekeeping room-status
 * / ready-rooms branches (0c2), the buffet branches (0c6), the
 * price block (0c7), the folio block (0c9), the search block
 * (0c11), the lost-found branch (0c12), the documents block
 * (0c18), the pre-arrival block (0c19), the guest-CRM block
 * (0d2) and the generic pending / low-stock rules (12 / 15)
 * never steal a laundry question: «غسيل غرفة 101 جاهز؟» is a
 * laundry question, not a housekeeping ready-room, and «إيه
 * الغسيل اللي لسه مخلصش؟» is a laundry question, not the stock
 * list.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { getBaseCurrency } from './fxService.ts';

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type LaundrySection = 'open' | 'room' | 'order' | 'prices';

export type LaundryStatus = 'RECEIVED' | 'PROCESSING' | 'READY' | 'DELIVERED' | 'CANCELLED';

export const LAUNDRY_STATUS_LABEL: Record<LaundryStatus, string> = {
  RECEIVED: 'تم الاستلام',
  PROCESSING: 'قيد الغسيل',
  READY: 'جاهز — عاد للاستقبال',
  DELIVERED: 'تم التسليم',
  CANCELLED: 'ملغي'
};

/** Billing-mode label — what the money state actually is (the
 * money is settled at creation, never at delivery). */
export const LAUNDRY_BILLING_LABEL: Record<string, string> = {
  ROOM_CHARGE: 'على حساب الغرفة',
  DIRECT_PAYMENT: 'مدفوع مباشرة',
  GUEST_CREDIT: 'من رصيد الضيف — بانتظار اعتماد المدير'
};

export interface LaundryDetected {
  intent: 'laundry_open' | 'laundry_room' | 'laundry_order' | 'laundry_prices';
  /** Guest / service name the question names. */
  query?: string;
  /** Room number the question names (room intent only). */
  roomNumber?: string;
  /** Booking number the question names (room intent only). */
  bookingNumber?: string;
  /** Order number the question names (order intent only). */
  orderNumber?: string;
}

export interface LaundryOrderRow {
  id: number;
  orderNumber: string;
  status: LaundryStatus;
  guestId: number | null;
  guestNameAr: string;
  guestNameEn: string;
  roomNumber: string;
  bookingNumber: string;
  receivedDate: string;
  /** '9 ديسمبر' — day + month only, never the year. */
  receivedLabel: string;
  expectedDeliveryDate: string;
  expectedLabel: string;
  deliveredAt: string | null;
  /** '9 ديسمبر، 14:30' — day + month + time, never the year. */
  deliveredLabel: string;
  /** 'غسيل وكوي قميص ×2، تنظيف جاف بدلة كاملة ×1'. */
  itemsSummary: string;
  itemCount: number;
  totalAmount: number;
  billingMode: string;
  billingLabel: string;
  hasIncident: boolean;
  /** Open and past its expected delivery date. */
  overdue: boolean;
  /** Whole days since it was received. */
  ageDays: number;
}

export interface LaundryServiceRow {
  code: string;
  nameAr: string;
  nameEn: string;
  price: number;
}

export interface LaundryRich {
  kind: 'laundry';
  section: LaundrySection;
  /** Today (property date, ISO). */
  date: string;
  /** '9 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  baseCurrency: string;
  order: LaundryOrderRow | null;
  /** Open section: unfinished orders, oldest first. Room
   * section: that room's / guest's orders, newest first.
   * Prices section: [] (the services list below is the card). */
  orders: LaundryOrderRow[];
  totalOpen: number;
  byStatus: { RECEIVED: number; PROCESSING: number; READY: number };
  totalOpenAmount: number;
  totalOverdue: number;
  /** GUEST_CREDIT open orders — pending manager approval,
   * never counted as paid/collected. */
  totalPendingCredit: number;
  services: LaundryServiceRow[];
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface LaundryAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: LaundryRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Laundry status — same gate as the Laundry page
 * (`GET /api/laundry/orders` requires `laundry.view`) and
 * App.tsx route map (`laundry: ['laundry.view']`).
 * ACCOUNTING_MANAGER, ACCOUNTANT, TREASURER, STOREKEEPER,
 * RESTAURANT_MANAGER, BUFFET_STAFF, TOURS_STAFF,
 * MAINTENANCE_STAFF and HOUSEKEEPING_STAFF do NOT hold it —
 * they get the standard refusal with no figures and no guest
 * names. */
export function canSeeLaundry(user: AuthUser): boolean {
  return user.permissions.includes('laundry.view');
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

const LAUNDRY_STOP_WORDS = new Set([
  'غسيل', 'الغسيل', 'غسيله', 'الغسيله', 'لاندري', 'اللاندري', 'laundry', 'lnd',
  'طلب', 'الطلب', 'طلبات', 'الطلبات', 'اوردر', 'الاوردر',
  'مستلم', 'المستلم', 'استلم', 'الاستلام', 'استلام', 'قيد', 'الغسيل',
  'جاهز', 'الجاهز', 'جاهزه', 'الجاهزه', 'جاهزين', 'الجاهزين', 'تجهيز', 'التجهيز',
  'اتسلم', 'تسلم', 'التسلم', 'تسليم', 'التسليم', 'وصل', 'الوصل', 'واصل', 'الواصل',
  'فين', 'اين', 'لسه', 'مخلصش', 'خلص', 'الخلص', 'خلصت', 'متبقي', 'المتبقي',
  'متاخر', 'المتاخر', 'متاخره', 'المتاخره', 'تاخر', 'التاخر', 'اتاخر', 'فات', 'الفات',
  'موجود', 'موجوده', 'موجودين', 'اخبار', 'الاخبار', 'حاله', 'الحاله', 'وضع', 'الوضع',
  'ناقص', 'الناقص', 'ناقصه', 'الناقصه', 'ناقصين', 'الناقصين', 'مفقود', 'المفقود',
  'مفقوده', 'المفقوده', 'مفقودين', 'معلق', 'المعلق', 'معلقه', 'المعلقه',
  'سعر', 'السعر', 'اسعار', 'الاسعار', 'تكلفه', 'التكلفه', 'بكام', 'بكم', 'كام', 'كم',
  'خدمه', 'الخدمه', 'خدمات', 'الخدمات', 'قايمه', 'القايمه', 'قائمه', 'القائمه',
  'ضيف', 'الضيف', 'ضيوف', 'الضيوف', 'نزيل', 'النزيل', 'نزلاء', 'النزلاء',
  'عميل', 'العميل', 'عملاء', 'العملاء',
  'غرفه', 'الغرفه', 'غرف', 'الغرف', 'حجز', 'الحجز', 'حجوزات', 'الحجوزات',
  'ايه', 'مين', 'فين', 'هل', 'ليه', 'ازاي', 'عليه', 'عليها',
  'عنده', 'عندها', 'عندهم', 'عندنا', 'عندي', 'عندك', 'عندكم', 'فيه', 'في', 'فى', 'من', 'الي', 'إلى', 'على',
  'ده', 'دي', 'دا', 'دول', 'اللي', 'باقي', 'باقى', 'كامل', 'كامله', 'مكتمل', 'مكتمله',
  'هو', 'هي', 'كان', 'كانت', 'اسمه', 'اسم', 'بتاع', 'بتاعت', 'ل', 'لل', 'و', 'يا', 'لو',
  'دخول', 'الدخول', 'خروج', 'الخروج', 'اليوم', 'النهارده', 'النهاردة', 'بكره', 'امبارح',
  'اشرح', 'فاتوره', 'فاتورة', 'الفاتوره', 'الفاتورة', 'دفع', 'الدفع', 'فلوس', 'الفلوس',
  'رصيد', 'الرصيد', 'مستحق', 'المستحق', 'رقم', 'الرقم',
  'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول',
  'دور', 'ابحث', 'بحث', 'لاقي', 'اوجد', 'فتش', 'تدور', 'تبحث',
  'صفحه', 'الصفحه', 'قطع', 'القطع', 'قطعه', 'القطعه'
]);

/** Guest / service name out of the question — the laundry /
 * stage / room words are stripped, the rest is the name
 * («غسيل خالد فين؟» → «خالد»، «غسيل القميص بكام؟» → «قميص»).
 * A room or LND number is kept whole by the caller. */
export function extractLaundryQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (LAUNDRY_STOP_WORDS.has(t)) return false;
      // «للغسيل» / «للقميص» — the «لل» prefix must be stripped
      // before the stop check, or «للغسيل» survives and poisons
      // the name lookup (same ؟ lesson as the other services).
      const stripped = t.replace(/^لل/, '').replace(/^[لب]/, '');
      if (stripped !== t && LAUNDRY_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t)) return false;
      if (/^lnd-\d{4}-\d{4}$/i.test(t)) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const LND_RE = /LND-\d{4}-\d{4}/i;

/** A draft / reply verb as a whole word («ابعت رسالة للضيف عن
 * الغسيل» is a WhatsApp draft, not a lookup — 0c0 owns it). */
const REPLY_WORD_RE = /(?:^|[\s؟?و])(رد|الرد|ردود|أجب|اجب)(?:[\s؟?]|$)/;

export function detectLaundryIntent(q: string, rawQuestion: string): LaundryDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectPoliceIntent / detectDocIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const has = (...ws: string[]) => ws.some((w) => q.includes(normAr(w)));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(normAr(w)));

  // «غسيل أموال» (money laundering) is not hotel laundry.
  if (has('اموال', 'أموال')) return null;

  // Words are matched against the NORMALISED question (q) — write
  // them normalised (ة→ه, أ→ا, ى→ي), or they never match.
  const laundryWord = has('غسيل', 'لاندري', 'laundry');
  if (!laundryWord) return null;

  // A draft is NOT a lookup: «ابعت رسالة للضيف عن الغسيل» is a
  // message to write (0c0 / 0c13 own it).
  const draftWord = has(
    'رساله', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات',
    'ابعت', 'ارسل', 'ابعث', 'اعتذار', 'اعتذر', 'تهنئه', 'هني', 'هنئ', 'بارك'
  );
  const tellGuest = has('بلغه', 'بلغها', 'بلغهم') ||
    (hasTok('قول', 'قولي') && has('للضيف', 'للنزيل', 'للعميل'));
  if (draftWord || tellGuest || REPLY_WORD_RE.test(q)) return null;

  // A birthday question is never a laundry question («عيد ميلاد
  // الضيف» is owned by 0c20).
  if (has('عيد ميلاد')) return null;

  // Stage / state words («فين؟» / «جاهز؟» / «اتسلم؟» / «لسه
  // مخلصش؟») — a question carrying one is about WHERE the
  // laundry is, not about money.
  const stageWord = has(
    'مستلم', 'استلم', 'قيد', 'جاهز', 'اتسلم', 'تسلم', 'تسليم',
    'وصل', 'فين', 'لسه', 'مخلصش', 'خلص', 'متبقي', 'متاخر',
    'تاخر', 'اتاخر', 'فات', 'موجود', 'اخبار', 'حاله', 'وضع', 'ناقص', 'مفقود', 'معلق'
  );
  // A money question about laundry («غسيل غرفة 101 عليه كام؟»)
  // is a folio / CRM question — the laundry word alone never
  // owns a money question. A stage word beats the money word:
  // «غسيل غرفة 101 اتسلم وعليه كام؟» stays laundry (the stage
  // answer carries the total).
  const moneyWord = has(
    'عليه', 'عليها', 'كام', 'كم', 'رصيد', 'مستحق', 'فاتوره', 'دفع', 'اتدفع', 'فلوس'
  );
  const moneyOnly = moneyWord && !stageWord;
  const priceWord = has('سعر', 'اسعار', 'تكلفه');
  const priceAsk = priceWord || hasTok('بكام', 'بكم', 'كام', 'كم');
  const guestWord = has('ضيف', 'نزيل', 'عميل');
  const lndMatch = rawQuestion.match(LND_RE);
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const bkMatch = rawQuestion.match(/BK-\d{4}-\d{4}/i);
  const query = extractLaundryQuery(rawQuestion);

  // 1. ONE ORDER by number — «طلب الغسيل LND-2026-0001 فين؟».
  if (lndMatch) {
    return { intent: 'laundry_order', orderNumber: lndMatch[0].toUpperCase() };
  }
  // 2. PRICE LIST — «أسعار الغسيل إيه؟» / «غسيل القميص بكام؟».
  //    A room / booking target beats the price ask («غسيل غرفة
  //    101 بكام؟» is a money question for the folio, not the
  //    price list).
  if (priceAsk && !roomMatch && !bkMatch && !guestWord) {
    return { intent: 'laundry_prices', query };
  }
  // 3. ONE ROOM / BOOKING — «غسيل الغرفة 305 فين؟» / «الغسيل
  //    ده اتسلم؟» for a room — unless it is purely a money
  //    question («غسيل غرفة 101 عليه كام؟» stays folio/CRM).
  if ((roomMatch || bkMatch) && !moneyOnly) {
    return {
      intent: 'laundry_room',
      query,
      roomNumber: roomMatch?.[1],
      bookingNumber: bkMatch?.[0].toUpperCase()
    };
  }
  // 4. ONE GUEST by name — «غسيل خالد فين؟» / «سلمى غسيلها
  //    اتسلم؟».
  if (query && !moneyOnly) {
    return { intent: 'laundry_room', query };
  }
  // 5. ONE GUEST, no target — «الغسيل ده اتسلم؟»: the service
  //    asks which guest and lists the open orders as candidates.
  //    A demonstrative («ده» / «دي») with a stage word also
  //    names a SPECIFIC laundry («الغسيل ده اتسلم؟» is not the
  //    open list — the user has one order in mind).
  if ((guestWord || (hasTok('ده', 'دي', 'دا') && stageWord)) && !moneyOnly) {
    return { intent: 'laundry_room', query };
  }
  // 6. OPEN LIST — «إيه الغسيل اللي لسه مخلصش؟» / «إيه أخبار
  //    الغسيل؟» / «الغسيل المتأخر إيه؟». A bare money question
  //    («الغسيل عليه كام؟» with no guest named) is not a
  //    laundry-status question — it falls through to folio/CRM.
  if (moneyOnly) return null;
  return { intent: 'laundry_open' };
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

/** '9 ديسمبر، 14:30' — day + month + time, never the year. */
function dayMonthTimeLabel(ts: string | null): string {
  if (!ts) return '';
  const [datePart, timePart] = String(ts).split(' ');
  if (!datePart || !timePart) return dayMonthLabel(String(ts));
  return `${dayMonthLabel(datePart)}، ${timePart.slice(0, 5)}`;
}

/** Whole days between two ISO dates (UTC noon arithmetic, the
 * same safe pattern as the booking wizard). */
function daysBetween(aIso: string, bIso: string): number {
  const a = new Date(`${aIso}T12:00:00Z`).getTime();
  const b = new Date(`${bIso}T12:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

/* ------------------------------------------------------------------ */
/* live data — same sources as the Laundry page                      */
/* ------------------------------------------------------------------ */

interface OrderDbRow {
  id: number;
  order_number: string;
  status: string;
  booking_id: number | null;
  stay_id: number | null;
  room_id: number | null;
  guest_id: number | null;
  received_date: string;
  expected_delivery_date: string;
  delivered_at: string | null;
  billing_mode: string;
  total_amount: number;
  has_incident: number;
  room_number: string | null;
  guest_name_ar: string | null;
  guest_name_en: string | null;
  booking_number: string | null;
}

interface ItemDbRow {
  item_description: string;
  quantity: number;
}

async function loadOrderRows(
  db: Db,
  propertyId: number,
  where: string,
  params: Array<string | number>
): Promise<OrderDbRow[]> {
  return await db.prepare(
    `SELECT lo.*, r.room_number, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en,
            bk.booking_number
     FROM laundry_orders lo
     LEFT JOIN rooms r ON r.id = lo.room_id
     LEFT JOIN guests g ON g.id = lo.guest_id
     LEFT JOIN bookings bk ON bk.id = lo.booking_id
     WHERE lo.property_id = ? ${where}
     ORDER BY lo.received_date ASC, lo.id ASC`
  ).all(propertyId, ...params) as unknown as OrderDbRow[];
}

async function loadItems(db: Db, orderId: number): Promise<ItemDbRow[]> {
  return await db.prepare(
    'SELECT item_description, quantity FROM laundry_order_items WHERE laundry_order_id = ? ORDER BY id ASC'
  ).all(orderId) as unknown as ItemDbRow[];
}

async function orderRow(
  db: Db,
  propertyId: number,
  r: OrderDbRow,
  today: string
): Promise<LaundryOrderRow> {
  const items = await loadItems(db, r.id);
  const itemCount = items.reduce((sum, it) => sum + Number(it.quantity || 0), 0);
  const itemsSummary = items.length > 0
    ? items.map((it) => `${it.item_description} ×${Number(it.quantity || 0)}`).join('، ')
    : 'بلا أصناف';
  const status = String(r.status || 'RECEIVED') as LaundryStatus;
  const open = status !== 'DELIVERED' && status !== 'CANCELLED';
  return {
    id: r.id,
    orderNumber: String(r.order_number || ''),
    status,
    guestId: r.guest_id !== null && r.guest_id !== undefined ? Number(r.guest_id) : null,
    guestNameAr: String(r.guest_name_ar || ''),
    guestNameEn: String(r.guest_name_en || ''),
    roomNumber: r.room_number ? String(r.room_number) : '',
    bookingNumber: r.booking_number ? String(r.booking_number) : '',
    receivedDate: String(r.received_date || ''),
    receivedLabel: dayMonthLabel(String(r.received_date || '')),
    expectedDeliveryDate: String(r.expected_delivery_date || ''),
    expectedLabel: dayMonthLabel(String(r.expected_delivery_date || '')),
    deliveredAt: r.delivered_at ? String(r.delivered_at) : null,
    deliveredLabel: dayMonthTimeLabel(r.delivered_at),
    itemsSummary,
    itemCount,
    totalAmount: Number(r.total_amount || 0),
    billingMode: String(r.billing_mode || 'ROOM_CHARGE'),
    billingLabel: LAUNDRY_BILLING_LABEL[String(r.billing_mode || 'ROOM_CHARGE')] || String(r.billing_mode || ''),
    hasIncident: Boolean(r.has_incident),
    overdue: open && String(r.expected_delivery_date || '') !== '' && String(r.expected_delivery_date) < today,
    ageDays: daysBetween(String(r.received_date || today), today)
  };
}

async function loadServices(db: Db, propertyId: number): Promise<LaundryServiceRow[]> {
  return (await db.prepare(
    'SELECT code, name_ar, name_en, price FROM laundry_services WHERE property_id = ? ORDER BY id ASC'
  ).all(propertyId) as Array<{ code: string; name_ar: string; name_en: string; price: number }>).map((s) => ({
    code: String(s.code || ''),
    nameAr: String(s.name_ar || ''),
    nameEn: String(s.name_en || ''),
    price: Number(s.price || 0)
  }));
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`اللاندري — حالة الطلبات • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: LaundrySection, date: string, baseCurrency: string): LaundryRich {
  return {
    kind: 'laundry',
    section,
    date,
    dateLabel: dayMonthLabel(date),
    baseCurrency,
    order: null,
    orders: [],
    totalOpen: 0,
    byStatus: { RECEIVED: 0, PROCESSING: 0, READY: 0 },
    totalOpenAmount: 0,
    totalOverdue: 0,
    totalPendingCredit: 0,
    services: [],
    notFound: null,
    candidates: [],
    knownGuests: [],
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيغيّرش حالة أي طلب غسيل؛ تغيير المرحلة يتم من صفحة اللاندري.';
const BILLING_NOTE =
  'الدفع المباشر يُحصَّل عند الاستلام؛ طلبات «على حساب الغرفة» تُضاف للفاتورة عند الاستلام؛ وطلبات رصيد الضيف بانتظار اعتماد المدير — معلّقة، مش مدفوعة.';
const NO_PAGE_NOTE =
  'صفحة اللاندري هي لوحة Kanban: استلام → قيد الغسيل → جاهز → تم التسليم.';

function fillOpenCounts(common: LaundryRich, rows: LaundryOrderRow[]): void {
  const open = rows.filter((r) => r.status !== 'DELIVERED' && r.status !== 'CANCELLED');
  common.totalOpen = open.length;
  common.byStatus = {
    RECEIVED: open.filter((r) => r.status === 'RECEIVED').length,
    PROCESSING: open.filter((r) => r.status === 'PROCESSING').length,
    READY: open.filter((r) => r.status === 'READY').length
  };
  common.totalOpenAmount = open.reduce((sum, r) => sum + r.totalAmount, 0);
  common.totalOverdue = open.filter((r) => r.overdue).length;
  common.totalPendingCredit = open
    .filter((r) => r.billingMode === 'GUEST_CREDIT')
    .reduce((sum, r) => sum + r.totalAmount, 0);
}

function orderLine(r: LaundryOrderRow, baseCurrency: string): string {
  const who = r.guestNameAr ? r.guestNameAr : 'بلا ضيف مسجل';
  const where = r.roomNumber ? ` — غرفة ${r.roomNumber}` : ' — بلا غرفة';
  const flags = [
    r.overdue ? '⚠ متأخر عن موعد التسليم' : null,
    r.hasIncident ? '⚠ فيه ملاحظة / حادثة' : null,
    r.billingMode === 'GUEST_CREDIT' ? 'معلّق — بانتظار اعتماد المدير' : null
  ].filter((f): f is string => f !== null);
  const delivered = r.status === 'DELIVERED' && r.deliveredLabel ? ` — اتسلم ${r.deliveredLabel}` : '';
  return `• ${r.orderNumber} — ${who}${where} — ${LAUNDRY_STATUS_LABEL[r.status]} — ${r.itemsSummary} — ${fmt(r.totalAmount)} ${baseCurrency} (${r.billingLabel}) — التسليم المتوقع ${r.expectedLabel}${delivered}${flags.length > 0 ? ` — ${flags.join('، ')}` : ''}`;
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

/* ------------------------------------------------------------------ */
/* 1. «إيه الغسيل اللي لسه مخلصش؟» — unfinished orders, oldest    */
/*    first                                                           */
/* ------------------------------------------------------------------ */

export async function getLaundryOpenAnswer(db: Db, user: AuthUser): Promise<LaundryAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('open', today, base);
  const rows = await Promise.all((await loadOrderRows(db, pid, `AND lo.status IN ('RECEIVED','PROCESSING','READY')`, [])).map(async (r) => await orderRow(db, pid, r, today)));
  common.orders = rows;
  fillOpenCounts(common, rows);
  common.notes = [READONLY_NOTE, BILLING_NOTE, NO_PAGE_NOTE];

  if (rows.length === 0) {
    return {
      answer: 'مفيش غسيل لسه مخلصش — كل الطلبات يا اتسلمت يا اتلغت.',
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `الغسيل اللي لسه مخلصش: ${rows.length} طلب — مستلم: ${common.byStatus.RECEIVED}، قيد الغسيل: ${common.byStatus.PROCESSING}، جاهز: ${common.byStatus.READY} — إجمالي المبلغ: ${fmt(common.totalOpenAmount)} ${base}${common.totalPendingCredit > 0 ? ` (منه ${fmt(common.totalPendingCredit)} ${base} معلّق — رصيد ضيف بانتظار اعتماد المدير، مش مدفوع)` : ''}${common.totalOverdue > 0 ? ` — ⚠ متأخر عن موعده: ${common.totalOverdue}` : ''}`,
    ...rows.map((r) => orderLine(r, base)),
    ...common.notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «غسيل الغرفة 305 فين؟» — one room's / guest's orders        */
/* ------------------------------------------------------------------ */

export async function getLaundryRoomAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<LaundryAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('room', today, base);
  const allGuests = await listAllGuests(db, pid);
  const allOpen = await Promise.all((await loadOrderRows(db, pid, `AND lo.status IN ('RECEIVED','PROCESSING','READY')`, [])).map(async (r) => await orderRow(db, pid, r, today)));
  fillOpenCounts(common, allOpen);
  const seenGuestIds = new Set<number>();
  common.knownGuests = allOpen
    .filter((r) => r.guestId !== null && r.guestNameAr && !seenGuestIds.has(r.guestId as number) && seenGuestIds.add(r.guestId as number))
    .map((r) => ({ id: r.guestId as number, name: r.guestNameAr }));
  const notes = [READONLY_NOTE, BILLING_NOTE];
  common.notes = notes;

  const finishRows = (rows: LaundryOrderRow[], header: string): LaundryAnswer => {
    // Newest first — the current order is what the question asks about.
    const sorted = [...rows].sort((a, b) => b.receivedDate.localeCompare(a.receivedDate) || b.id - a.id);
    common.orders = sorted;
    const lines = [header, ...sorted.map((r) => orderLine(r, base)), ...notes];
    return { answer: lines.join('\n'), sources, refused: false, rich: common };
  };

  // --- Room lookup: that room's orders, newest first. ---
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
    const roomId = Number((await db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, room) as { id: number }).id);
    const rows = await Promise.all((await loadOrderRows(db, pid, 'AND lo.room_id = ?', [roomId])).map(async (r) => await orderRow(db, pid, r, today)));
    if (rows.length === 0) {
      return {
        answer: `الغرفة ${room} مفيش عليها أي طلب غسيل مسجل.`,
        sources,
        refused: false,
        rich: { ...common, notFound: `room-${room}` }
      };
    }
    return finishRows(rows, `غسيل الغرفة ${room} (${rows.length} طلب):`);
  }

  // --- Booking lookup: that booking's orders. ---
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
    const rows = await Promise.all((await loadOrderRows(db, pid, 'AND lo.booking_id = ?', [booking.id])).map(async (r) => await orderRow(db, pid, r, today)));
    if (rows.length === 0) {
      return {
        answer: `الحجز ${bk} مفيش عليه أي طلب غسيل مسجل.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    return finishRows(rows, `غسيل الحجز ${bk} (${rows.length} طلب):`);
  }

  // --- Name lookup (or no target at all). ---
  if (!opts.query) {
    common.orders = allOpen;
    return {
      answer: allOpen.length > 0
        ? `أنهي ضيف؟ قولي الغرفة أو الاسم — والغسيل اللي لسه مخلصش دلوقتي:\n${allOpen.map((r) => orderLine(r, base)).join('\n')}`
        : 'أنهي ضيف؟ قولي الغرفة أو الاسم — مثال: «غسيل الغرفة 101 فين؟».',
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
  const rows = await Promise.all((await loadOrderRows(db, pid, 'AND lo.guest_id = ?', [resolved.guest.id])).map(async (r) => await orderRow(db, pid, r, today)));
  if (rows.length === 0) {
    return {
      answer: `${resolved.guest.full_name_ar} مفيش عليه أي طلب غسيل مسجل.`,
      sources,
      refused: false,
      rich: { ...common, notFound: opts.query }
    };
  }
  return finishRows(rows, `غسيل ${resolved.guest.full_name_ar} (${rows.length} طلب):`);
}

/* ------------------------------------------------------------------ */
/* 3. «طلب الغسيل LND-2026-0001 فين؟» — one order by number       */
/* ------------------------------------------------------------------ */

export async function getLaundryOrderAnswer(
  db: Db,
  user: AuthUser,
  orderNumber: string
): Promise<LaundryAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('order', today, base);
  const notes = [READONLY_NOTE, BILLING_NOTE];
  common.notes = notes;
  const num = orderNumber.toUpperCase();
  const rows = await Promise.all((await loadOrderRows(db, pid, 'AND UPPER(lo.order_number) = ?', [num])).map(async (r) => await orderRow(db, pid, r, today)));
  if (rows.length === 0) {
    return {
      answer: `مفيش طلب غسيل بالرقم ${num} في النظام.`,
      sources,
      refused: false,
      rich: { ...common, notFound: num }
    };
  }
  const r = rows[0];
  common.order = r;
  common.orders = rows;
  const lines = [
    `طلب الغسيل ${r.orderNumber} — ${LAUNDRY_STATUS_LABEL[r.status]}${r.overdue ? ' ⚠ متأخر عن موعد التسليم' : ''}`,
    orderLine(r, base),
    r.status === 'DELIVERED' && r.deliveredLabel ? `اتسلم ${r.deliveredLabel}.` : null,
    r.hasIncident ? 'فيه ملاحظة / حادثة مسجلة على الطلب — راجعها من صفحة اللاندري.' : null,
    ...notes
  ].filter((l): l is string => l !== null);
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 4. «أسعار الغسيل إيه؟» — the live price list                    */
/* ------------------------------------------------------------------ */

export async function getLaundryPricesAnswer(
  db: Db,
  user: AuthUser,
  query?: string
): Promise<LaundryAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('prices', today, base);
  const all = await loadServices(db, pid);
  common.services = all;
  const notes = [READONLY_NOTE, 'الأسعار من قائمة خدمات اللاندري الحية — تغييرها من صفحة اللاندري (تعديل قائمة الأسعار).'];
  common.notes = notes;

  if (all.length === 0) {
    return {
      answer: 'مفيش خدمات غسيل مسجلة في قائمة الأسعار — أضفها من صفحة اللاندري.',
      sources,
      refused: false,
      rich: common
    };
  }
  if (query) {
    // «القميص» and «قميص» are the same service — strip the
    // definite article from both sides before matching.
    const stripDefinite = (s: string) => s.split(' ').map((w) => w.replace(/^ال/, '')).join(' ');
    const qNorm = stripDefinite(normAr(query));
    const hits = all.filter((s) =>
      stripDefinite(normAr(s.nameAr)).includes(qNorm) ||
      s.nameEn.toLowerCase().includes(String(query).toLowerCase())
    );
    if (hits.length === 0) {
      return {
        answer: `مفيش خدمة غسيل باسم «${query}» — دي قائمة الأسعار الحالية:\n${all.map((s) => `• ${s.nameAr} — ${fmt(s.price)} ${base}`).join('\n')}`,
        sources,
        refused: false,
        rich: { ...common, notFound: query }
      };
    }
    common.services = hits;
    return {
      answer: `أسعار الغسيل — «${query}»:\n${hits.map((s) => `• ${s.nameAr} — ${fmt(s.price)} ${base}`).join('\n')}\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  return {
    answer: `أسعار الغسيل الحالية (${all.length}):\n${all.map((s) => `• ${s.nameAr} — ${fmt(s.price)} ${base}`).join('\n')}\n${notes.join('\n')}`,
    sources,
    refused: false,
    rich: common
  };
}
