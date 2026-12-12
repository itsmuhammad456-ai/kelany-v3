/**
 * Corporate balances — AI assistant (wave-3 item 4).
 *
 * READ-ONLY. The assistant never posts, approves, or moves money and
 * never changes a balance: it reads the same live sources as the
 * booking card / folio (`getBookingFinancialSummary` per linked
 * booking + the `payments` rows themselves) and answers how much a
 * company owes, what all companies owe, and what one company paid in
 * a period.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `corporate_accounts` (migration 002): code / name / contact /
 *   credit_limit / discount_percent / payment_terms_days / is_active.
 * - Links: `bookings.corporate_account_id`, `booking_groups.corporate_account_id`
 *   (member bookings via `bookings.booking_group_id`), `guests.company_id`.
 * - GL 1202 «ذمم الشركات (City Ledger)» exists in the chart of
 *   accounts — but NOTHING in the code ever posts to it: no journal
 *   debit/credit and no `party_type = 'CORPORATE'` posting exists.
 *   The honest balance source is therefore the booking/folio live
 *   sources, NOT the GL — and the answers say so.
 * - `CORPORATE_AR` payment method («آجل شركات»): an APPROVED
 *   CORPORATE_AR payment is money formally charged to the company
 *   (the guest folio is settled by charging the company). There is
 *   NO corporate settlement flow in the system: a company cash
 *   settlement has no dedicated recording path — it lands as an
 *   ordinary payment on the booking. The answers report exactly what
 *   the live records show and label each figure for what it is.
 * - There is NO corporate page in the UI — only the booking
 *   wizard/edit corporate selectors, GroupsView and MethodButtons.
 *
 * Balance definition (per company, all in the hotel BASE currency):
 * - Linked bookings = bookings with `corporate_account_id` set
 *   directly, OR members of a group whose `corporate_account_id`
 *   is set. A guest whose `guests.company_id` points at the company
 *   does NOT by itself make his direct bookings company debt — the
 *   folio/debt lives on the booking, so only booking-linked stays
 *   count (the count of such guests is reported as a note when > 0).
 * - folioTotal = the folio total of the linked bookings
 *   (`(await getBookingFinancialSummary()).totalAmount`, posted + planned
 *   CONFIRMED stays − discount, same as the booking card).
 * - charged = APPROVED CORPORATE_AR inbound payments (minus
 *   CORPORATE_AR refunds) — the amount formally charged to the
 *   company. Real money that settles a charge is reported as paid.
 * - paid = APPROVED real-money inbound payments (minus refunds).
 * - pending = PENDING_APPROVAL inbound payments — shown separately,
 *   NEVER counted as paid and NEVER subtracted from the official due.
 * - balanceDue (official) = folio − charged − paid − creditSpend
 *   (the summary's `balanceDue`, converted to base); guestDue =
 *   balanceDue − pending (pending-as-paid, same as the folio).
 * - Credit limit: usage % = balanceDue / credit_limit; over-limit
 *   is flagged, never hidden.
 *
 * Rules (from the user's standing decisions):
 * - Gate `accounting.view` (SYSTEM_ADMIN, HOTEL_MANAGER,
 *   ACCOUNTING_MANAGER, ACCOUNTANT hold it). Reception / front-desk
 *   manager / housekeeping get the standard refusal with NO figures
 *   — the same gate as the deeper-money intents.
 * - FX via STORED rate only, never 1:1: folio/balance figures are
 *   converted with `sumInBaseCurrency` (stored rate, reverse-row
 *   inversion included). A booking in a currency with no stored rate
 *   is EXCLUDED from the base totals, listed with its own-currency
 *   figures, and its currency is named in `fxUnknownCurrencies` —
 *   the due is overstated rather than understated, never converted
 *   1:1. Payments need no conversion: `payments.amount` IS the
 *   base-currency accounting amount.
 * - Pending money is never counted as confirmed/collected.
 * - No salaries ever: nothing in this service reads a salary column.
 * - «دفعت كام في فترة؟» counts money that BECAME confirmed in the
 *   period: `COALESCE(approved_at, created_at)` by property date.
 *
 * Detection lives here too (detectCorpIntent): the assistant's
 * detectIntent calls it from block 0c16, AFTER the audit block
 * (0c15) and BEFORE availability (0d) — and the same result is
 * computed early as `corpWord` so the folio block (0c9), the
 * buffet-sales branch (0c6) and the natural-search block (0c11)
 * never steal a corporate question: «اشرح فاتورة شركة النيل»
 * is a corporate question, not a folio explanation, and «دوّر على
 * شركة النيل» is a corporate question, not a guest search.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import {
  getBaseCurrency,
  sumInBaseCurrency
} from './fxService.ts';
import {
  propertyTimezone,
  todayInPropertyTimezone,
  utcTimestampToTimezoneDate
} from './collectionService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { roundMoney } from '../utils/crypto.ts';


/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type CorpPeriod = 'today' | 'month' | 'last_month';

export type CorpSection = 'balance' | 'all' | 'paid';

export interface CorpDetected {
  intent: 'corp_balance' | 'corp_all' | 'corp_paid';
  /** Extracted company name/code (balance/paid only). */
  query?: string;
  /** Paid only: which period the question means. */
  period?: CorpPeriod;
}

export interface CorpAccount {
  id: number;
  code: string;
  name: string;
  contactPerson: string | null;
  creditLimit: number | null;
  discountPercent: number | null;
}

export interface CorpBookingRow {
  bookingNumber: string;
  guestName: string | null;
  rooms: string[];
  checkIn: string | null;
  checkOut: string | null;
  status: string;
  currency: string;
  /** Folio total in the booking currency (same as the booking card). */
  folioTotal: number;
  /** Folio total in base currency — null when no stored rate exists. */
  folioTotalBase: number | null;
  /** APPROVED CORPORATE_AR inbound − CORPORATE_AR refunds (base). */
  chargedBase: number;
  /** APPROVED real-money inbound − real-money refunds (base). */
  paidBase: number;
  /** PENDING_APPROVAL inbound (base) — never counted as paid. */
  pendingBase: number;
  /** Guest-credit settled against this folio (base). */
  creditSpendBase: number;
  /** Official due in base — null when unconvertible. */
  balanceDueBase: number | null;
  /** Guest view (pending-as-paid) in base — null when unconvertible. */
  guestDueBase: number | null;
  /** APPROVED inbound still awaiting the payment gateway (base). */
  awaitingGatewayBase: number;
  fxUnknown: boolean;
}

export interface CorpCompanyRow {
  id: number;
  code: string;
  name: string;
  contactPerson: string | null;
  creditLimit: number | null;
  discountPercent: number | null;
  bookingCount: number;
  /** Guests whose company_id points here (their direct bookings are
   * NOT company debt — reported as a note, never counted). */
  guestLinkedCount: number;
  folioTotalBase: number;
  chargedBase: number;
  paidBase: number;
  pendingBase: number;
  balanceDueBase: number;
  guestDueBase: number;
  creditUsagePct: number | null;
  overLimit: boolean;
  fxUnknownCurrencies: string[];
  bookings: CorpBookingRow[];
}

export interface CorpPaidRow {
  paymentNumber: string;
  bookingNumber: string;
  method: string;
  methodLabel: string;
  amountBase: number;
  currency: string;
  originalAmount: number;
  /** Property date the payment became confirmed (or was recorded). */
  date: string;
  kind: 'paid' | 'charged' | 'refund' | 'pending';
}

export interface CorpRich {
  kind: 'corp';
  section: CorpSection;
  baseCurrency: string;
  company: CorpCompanyRow | null;
  companies: CorpCompanyRow[];
  totalFolioBase: number | null;
  totalBalanceDueBase: number | null;
  totalPaidBase: number | null;
  totalPendingBase: number | null;
  paidTotalBase: number | null;
  chargedTotalBase: number | null;
  refundTotalBase: number | null;
  pendingTotalBase: number | null;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  paidRows: CorpPaidRow[];
  notFound: string | null;
  candidates: Array<{ id: number; code: string; name: string }>;
  knownCompanies: Array<{ id: number; code: string; name: string }>;
  fxUnknownCurrencies: string[];
  notes: string[];
}

export interface CorpAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: CorpRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Corporate balances — same gate as the deeper-money intents
 * (`accounting.view`): SYSTEM_ADMIN, HOTEL_MANAGER,
 * ACCOUNTING_MANAGER and ACCOUNTANT hold it. RECEPTIONIST,
 * FRONT_DESK_MANAGER and housekeeping do NOT (verified from the
 * seed roles) — they get the standard refusal with no figures,
 * exactly as the GL page refuses them. */
export function canSeeCorp(user: AuthUser): boolean {
  return user.permissions.includes('accounting.view');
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

const CORP_STOP_WORDS = new Set([
  'شركه', 'الشركه', 'شركات', 'الشركات', 'كوربوريت', 'corporate', 'corp',
  'عليها', 'عليه', 'عليهم', 'كام', 'كم', 'رصيد', 'الرصيد', 'ارصده',
  'الارصده', 'مستحق', 'المستحق', 'مديون', 'المديون', 'دفعت', 'دفعتوا',
  'دفعوا', 'دفعنا', 'دفعتم', 'سددت', 'سددتوا', 'سددوا', 'سددنا', 'اتدفع', 'دفعته', 'دفعتهم',
  'دفع', 'الدفع', 'دفعه', 'دفعة', 'فلوس', 'حساب', 'الحساب', 'حسابات',
  'كشف', 'الشهر', 'شهر', 'ده', 'دي', 'دا', 'اللي', 'فات', 'الماضي',
  'السابق', 'النهارده', 'النهاردة', 'اليوم', 'ايه', 'إيه', 'في', 'فى',
  'عن', 'من', 'الي', 'إلى', 'على', 'بقى', 'بقي', 'لسه', 'هل', 'مين',
  'فين', 'كل', 'ايه', 'هو', 'هي', 'كان', 'كانت', 'فيه', 'اسمه', 'اسم',
  'بتاع', 'بتاعت', 'دي', 'ده', 'ل', 'لل', 'و', 'يا', 'لو', 'سمحت',
  'ممكن', 'عايز', 'اعرف', 'قولي', 'قول', 'بتدفع', 'بتسدد'
]);

/** Company name/code out of the question — the company word, the
 * balance words and the period words are stripped, the rest is the
 * name («شركة النيل للسياحة والأعمال عليها كام؟» → «النيل للسياحه
 * والاعمال»). A CORP-… code is kept whole. */
export function extractCorpQuery(rawQuestion: string): string | undefined {
  const code = rawQuestion.match(/CORP-[A-Z0-9]+/i);
  if (code) return code[0].toUpperCase();
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (CORP_STOP_WORDS.has(t)) return false;
      const stripped = t.replace(/^[لب]/, '');
      if (stripped !== t && CORP_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t) && t.length < 7) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

export function detectCorpIntent(q: string, rawQuestion: string): CorpDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectAuditIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(w));
  const singularWord = q.includes('شركه') || q.includes('كوربوريت') || q.includes('corporate');
  const pluralWord = q.includes('شركات');
  const corpCode = rawQuestion.match(/CORP-[A-Z0-9]+/i)?.[0].toUpperCase();
  if (!singularWord && !pluralWord && !corpCode) return null;

  const moneyWord =
    hasTok('كام', 'كم') ||
    q.includes('رصيد') || q.includes('ارصده') ||
    q.includes('مستحق') || q.includes('عليه') || q.includes('عليها') ||
    q.includes('عليهم') || q.includes('مديون') || q.includes('حساب') ||
    // «اشرح فاتورة شركة النيل» asks for the company's invoice /
    // balance — «فاتورة» is a balance word when a company is named.
    q.includes('فاتوره');
  // Paid — past-tense payment verbs, TOKEN-matched: «دفع» alone is a
  // noun/stem («الدفع», «طريقة دفع») and must never trigger this,
  // and «دفعنا» (we paid — the hotel) is not the company paying.
  const paidWord = hasTok(
    'دفعت', 'دفعتوا', 'دفعوا', 'سددت', 'سددتوا', 'سددوا', 'اتدفع', 'دفعته', 'دفعتهم'
  );
  const todayWord = q.includes('النهارده') || q.includes('اليوم');
  const lastMonthWord =
    q.includes('الشهر اللي فات') || q.includes('الشهر الماضي') ||
    q.includes('الشهر الفائت') || q.includes('الشهر اللى فات') || q.includes('الشهر السابق');
  const period: CorpPeriod = lastMonthWord ? 'last_month' : todayWord ? 'today' : 'month';
  const query = extractCorpQuery(rawQuestion);

  // 1. PAID — «شركة النيل دفعت كام الشهر ده؟» / «الشركة دي دفعت
  //    كام الشهر اللي فات؟». A paid verb wins over the balance
  //    reading: «دفعت كام» asks what was paid, not what is due.
  if (paidWord) {
    return { intent: 'corp_paid', query, period };
  }
  // 1b. LOOKUP — «دوّر على شركة النيل»: a search verb naming a
  //    company is a company question, not a guest search — the
  //    company card the assistant can show IS its balance (there
  //    is no corporate page in the system). Plural → the list.
  const searchVerb =
    /(?:^|[\s؟?و])(?:ت|ي)?(دور|ابحث|بحث|لاقي|اوجد|فتش)(?:\s+(علي|عن|لي|لل|ضيف|نزيل|عميل|الضيف|النزيل|العميل))/.test(q);
  if (searchVerb && (singularWord || pluralWord || corpCode)) {
    return { intent: pluralWord ? 'corp_all' : 'corp_balance', query };
  }
  // 2. ALL — the plural with a balance/list word: «إيه أرصدة
  //    الشركات؟» / «الشركات عليها كام؟» / «كل الشركات وأرصدتها؟».
  //    A singular company word never lands here, so «شركة النيل
  //    عليها كام؟» stays a single-company balance.
  if (pluralWord && (moneyWord || hasTok('كل'))) {
    return { intent: 'corp_all' };
  }
  // 3. BALANCE — «شركة النيل عليها كام؟» / «إيه رصيد شركة
  //    النيل؟» / «الشركة دي مستحق عليها كام؟». No name → the
  //    handler asks which company, with the known list.
  if (moneyWord || corpCode) {
    return { intent: 'corp_balance', query };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* live data — same sources as the booking card / folio                */
/* ------------------------------------------------------------------ */

const METHOD_AR: Record<string, string> = {
  CASH: 'نقدي',
  CARD: 'بطاقة',
  BANK_TRANSFER: 'تحويل بنكي',
  CHEQUE: 'شيك',
  WALLET: 'محفظة',
  CORPORATE_AR: 'آجل — حساب شركة'
};

function methodLabel(method: string): string {
  return METHOD_AR[method] || method;
}

function fmt(n: number): string {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`أرصدة الشركات • ${await todayInPropertyTimezone(db, propertyId)}`];
}

async function baseRich(
  db: Db,
  propertyId: number,
  section: CorpSection
): Promise<CorpRich> {
  return {
    kind: 'corp',
    section,
    baseCurrency: await getBaseCurrency(db, propertyId),
    company: null,
    companies: [],
    totalFolioBase: null,
    totalBalanceDueBase: null,
    totalPaidBase: null,
    totalPendingBase: null,
    paidTotalBase: null,
    chargedTotalBase: null,
    refundTotalBase: null,
    pendingTotalBase: null,
    periodLabel: '',
    periodStart: '',
    periodEnd: '',
    paidRows: [],
    notFound: null,
    candidates: [],
    knownCompanies: [],
    fxUnknownCurrencies: [],
    notes: []
  };
}

/** All ACTIVE corporate accounts (few rows — resolved in JS so a
 * partial name («النيل») matches the stored full name). */
async function listAccounts(db: Db, propertyId: number): Promise<CorpAccount[]> {
  const rows = await db
    .prepare(
      `SELECT id, code, name, contact_person, credit_limit, discount_percent
       FROM corporate_accounts WHERE property_id = ? AND is_active ORDER BY name`
    )
    .all(propertyId) as Array<{
    id: number;
    code: string;
    name: string;
    contact_person: string | null;
    credit_limit: number | null;
    discount_percent: number | null;
  }>;
  return rows.map((r) => ({
    id: Number(r.id),
    code: String(r.code),
    name: String(r.name),
    contactPerson: r.contact_person,
    creditLimit: r.credit_limit === null ? null : Number(r.credit_limit),
    discountPercent: r.discount_percent === null ? null : Number(r.discount_percent)
  }));
}

/** Resolve the company the question names: exact code → exact name →
 * name contains the whole query → any query token (≥ 2 chars) in the
 * name. Exactly one match wins; several → candidates; none →
 * notFound. No match is ever invented. */
async function resolveCompany(
  db: Db,
  propertyId: number,
  query?: string
): Promise<{ company?: CorpAccount; candidates: CorpAccount[]; notFound: string | null; known: CorpAccount[] }> {
  const known = await listAccounts(db, propertyId);
  if (!query) return { candidates: [], notFound: null, known };
  const qNorm = normAr(query);
  const qUpper = String(query).toUpperCase();
  const byCode = known.find((a) => a.code.toUpperCase() === qUpper);
  if (byCode) return { company: byCode, candidates: [], notFound: null, known };
  const exact = known.find((a) => normAr(a.name) === qNorm);
  if (exact) return { company: exact, candidates: [], notFound: null, known };
  const contains = known.filter((a) => normAr(a.name).includes(qNorm));
  if (contains.length === 1) return { company: contains[0], candidates: [], notFound: null, known };
  if (contains.length > 1) return { candidates: contains, notFound: null, known };
  const qTokens = tokensOf(qNorm).filter((t) => t.length >= 2);
  const tokenHits = known.filter((a) => {
    const nameNorm = normAr(a.name);
    return qTokens.some((t) => nameNorm.includes(t));
  });
  if (tokenHits.length === 1) return { company: tokenHits[0], candidates: [], notFound: null, known };
  if (tokenHits.length > 1) return { candidates: tokenHits, notFound: null, known };
  return { candidates: [], notFound: query, known };
}

interface LinkedBookingRow {
  id: number;
  booking_number: string;
  currency: string;
  status: string;
  guestName: string | null;
  rooms: string[];
  checkIn: string | null;
  checkOut: string | null;
}

/** Bookings linked to the company — directly, or as members of a
 * group whose corporate_account_id is set. One row per booking
 * (a booking with several stays lists all its rooms). */
async function linkedBookings(db: Db, propertyId: number, accountId: number): Promise<LinkedBookingRow[]> {
  const rows = await db
    .prepare(
      `SELECT b.id, b.booking_number, b.currency, b.status,
              g.full_name AS guestName,
              rm.room_number AS roomNumber,
              s.check_in_date AS checkIn, s.check_out_date AS checkOut
       FROM bookings b
       LEFT JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN stays s ON s.booking_id = b.id
       LEFT JOIN rooms rm ON rm.id = s.room_id
       WHERE b.property_id = ?
         AND (b.corporate_account_id = ?
              OR b.booking_group_id IN (SELECT id FROM booking_groups WHERE property_id = ? AND corporate_account_id = ?))
       ORDER BY b.id, s.check_in_date`
    )
    .all(propertyId, accountId, propertyId, accountId) as Array<{
    id: number;
    booking_number: string;
    currency: string;
    status: string;
    guestName: string | null;
    roomNumber: string | null;
    checkIn: string | null;
    checkOut: string | null;
  }>;
  const byId = new Map<number, LinkedBookingRow>();
  const roomsById = new Map<number, string[]>();
  for (const r of rows) {
    if (!byId.has(r.id)) {
      byId.set(r.id, {
        id: Number(r.id),
        booking_number: String(r.booking_number),
        currency: String(r.currency),
        status: String(r.status),
        guestName: r.guestName,
        rooms: [],
        checkIn: r.checkIn,
        checkOut: r.checkOut
      });
    }
    if (r.roomNumber) {
      const list = roomsById.get(r.id) || [];
      if (!list.includes(r.roomNumber)) list.push(r.roomNumber);
      roomsById.set(r.id, list);
    }
  }
  for (const [id, rooms] of roomsById) {
    const bk = byId.get(id);
    if (bk) bk.rooms = rooms;
  }
  return [...byId.values()];
}

/** Per-booking figures in base currency: the folio total / dues come
 * from `getBookingFinancialSummary` (the booking card's own source,
 * converted at the STORED rate only); the payment splits come from
 * the payments rows themselves (`amount` IS the base amount). */
async function bookingCorpFigures(
  db: Db,
  propertyId: number,
  bk: LinkedBookingRow
): Promise<CorpBookingRow> {
  const summary = await getBookingFinancialSummary(db, bk.id);
  const base = summary.baseCurrency;
  const toBase = async (amount: number, currency: string): Promise<number | null> => {
    const r = await sumInBaseCurrency(db, propertyId, [{ amount, currency }]);
    return r.unconvertedCurrencies.length > 0 ? null : r.total;
  };
  const folioTotalBase = await toBase(summary.totalAmount, summary.currency);
  const balanceDueBase = await toBase(summary.balanceDue, summary.currency);
  const guestDueBase = await toBase(summary.guestDue, summary.currency);
  const fxUnknown =
    folioTotalBase === null || balanceDueBase === null || guestDueBase === null;

  const split = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY' AND payment_method = 'CORPORATE_AR' THEN amount ELSE 0 END), 0) AS charged_in,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' AND payment_method = 'CORPORATE_AR' THEN amount ELSE 0 END), 0) AS charged_ref,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY' AND payment_method != 'CORPORATE_AR' THEN amount ELSE 0 END), 0) AS paid_in,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' AND payment_method != 'CORPORATE_AR' THEN amount ELSE 0 END), 0) AS paid_ref,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS pending_in,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status = 'PENDING_GATEWAY' THEN amount ELSE 0 END), 0) AS awaiting_gateway
       FROM payments WHERE booking_id = ? AND property_id = ?`
    )
    .get(bk.id, propertyId) as {
    charged_in: number;
    charged_ref: number;
    paid_in: number;
    paid_ref: number;
    pending_in: number;
    awaiting_gateway: number;
  };

  return {
    bookingNumber: bk.booking_number,
    guestName: bk.guestName,
    rooms: bk.rooms,
    checkIn: bk.checkIn,
    checkOut: bk.checkOut,
    status: bk.status,
    currency: summary.currency,
    folioTotal: roundMoney(summary.totalAmount),
    folioTotalBase,
    chargedBase: roundMoney(Number(split.charged_in || 0) - Number(split.charged_ref || 0)),
    paidBase: roundMoney(Number(split.paid_in || 0) - Number(split.paid_ref || 0)),
    // The summary's base pending is the same figure (payments.amount
    // is already base) — use it so the two sources can never drift.
    pendingBase: roundMoney(summary.pendingApprovalAmountBase || 0),
    creditSpendBase: roundMoney(summary.creditSpendApprovedBase || 0),
    balanceDueBase,
    guestDueBase,
    awaitingGatewayBase: roundMoney(Number(split.awaiting_gateway || 0)),
    fxUnknown
  };
}

/** One company's full balance row (base currency). Bookings in a
 * currency with no stored rate are excluded from the base totals and
 * named in fxUnknownCurrencies — never converted 1:1. */
async function companyBalance(
  db: Db,
  propertyId: number,
  account: CorpAccount
): Promise<CorpCompanyRow> {
  const bookings = await Promise.all(
    (await linkedBookings(db, propertyId, account.id)).map(async (bk) => await bookingCorpFigures(db, propertyId, bk))
  );

  const fxUnknownCurrencies = [...new Set(bookings.filter((b) => b.fxUnknown).map((b) => b.currency))].sort();
  const convertible = bookings.filter((b) => !b.fxUnknown);
  const sum = (f: (b: CorpBookingRow) => number) =>
    roundMoney(convertible.reduce((acc, b) => acc + f(b), 0));
  const folioTotalBase = sum((b) => b.folioTotalBase || 0);
  const chargedBase = sum((b) => b.chargedBase);
  const paidBase = sum((b) => b.paidBase);
  const pendingBase = sum((b) => b.pendingBase);
  const balanceDueBase = sum((b) => b.balanceDueBase || 0);
  const guestDueBase = sum((b) => b.guestDueBase || 0);

  const guestLinked = await db
    .prepare('SELECT COUNT(*) AS cnt FROM guests WHERE property_id = ? AND company_id = ?')
    .get(propertyId, account.id) as { cnt: number };

  const creditUsagePct =
    account.creditLimit !== null && account.creditLimit > 0
      ? Math.round(((balanceDueBase / account.creditLimit) * 1000)) / 10
      : null;
  const overLimit =
    account.creditLimit !== null && account.creditLimit > 0 && balanceDueBase > account.creditLimit;

  return {
    id: account.id,
    code: account.code,
    name: account.name,
    contactPerson: account.contactPerson,
    creditLimit: account.creditLimit,
    discountPercent: account.discountPercent,
    bookingCount: bookings.length,
    guestLinkedCount: Number(guestLinked.cnt || 0),
    folioTotalBase,
    chargedBase,
    paidBase,
    pendingBase,
    balanceDueBase,
    guestDueBase,
    creditUsagePct,
    overLimit,
    fxUnknownCurrencies,
    bookings
  };
}

/** First day / last day of a property month, as ISO dates. */
function monthRange(year: number, month0: number): { start: string; end: string } {
  const start = `${year}-${String(month0 + 1).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
  const end = `${year}-${String(month0 + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}

async function periodRange(
  period: CorpPeriod,
  db: Db,
  propertyId: number
): Promise<{ start: string; end: string; label: string }> {
  const today = await todayInPropertyTimezone(db, propertyId);
  const [y, m] = today.split('-').map(Number);
  if (period === 'today') {
    return { start: today, end: today, label: `النهاردة (${today})` };
  }
  if (period === 'last_month') {
    const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
    const r = monthRange(prev.y, prev.m - 1);
    return { start: r.start, end: r.end, label: `الشهر اللي فات (${r.start} إلى ${r.end})` };
  }
  const r = monthRange(y, m - 1);
  return { start: r.start, end: r.end, label: `الشهر ده (${r.start} إلى ${r.end})` };
}

function periodLabelFor(period: CorpPeriod): string {
  return period === 'today' ? 'النهاردة' : period === 'last_month' ? 'الشهر اللي فات' : 'الشهر ده';
}

const GL_NOTE =
  'ملحوظة: النظام لسه ما بيرحّلش لحساب ذمم الشركات (1202) في دفتر الأستاذ — الرصيد ده محسوب من فواتير الحجوزات والمدفوعات نفسها، مش من الدفتر.';

/** Guests linked to the company by company_id whose bookings are
 * NOT linked to its account — their direct bookings are not company
 * debt, so they are reported as a note, never counted. */
function guestLinkedNote(count: number): string {
  return count === 1
    ? 'فيه ضيف واحد مسجَّل تبع الشركة، بس حجزه مش مربوط بحسابها — الرصيد ده للحجوزات المربوطة بس.'
    : `فيه ${count} ضيوف مسجلين تبع الشركة، بس حجوزاتهم مش مربوطة بحسابها — الرصيد ده للحجوزات المربوطة بس.`;
}

function companyHeaderLine(row: { name: string; code: string }): string {
  return `${row.name} (${row.code})`;
}

function bookingLine(b: CorpBookingRow, baseCurrency: string): string {
  const total = b.folioTotalBase === null
    ? `${fmt(b.folioTotal)} ${b.currency} (مفيش سعر صرف محفوظ — مش محسوب في الإجمالي)`
    : `${fmt(b.folioTotalBase)} ${baseCurrency}`;
  const due = b.balanceDueBase === null
    ? `المتبقي ${fmt(b.folioTotal)} ${b.currency} (بلا تحويل)`
    : `المتبقي ${fmt(b.balanceDueBase)} ${baseCurrency}`;
  const room = b.rooms.length > 0 ? ` — غرفة ${b.rooms.join('، ')}` : '';
  const guest = b.guestName ? ` — ${b.guestName}` : '';
  const dates = b.checkIn && b.checkOut ? ` (${b.checkIn} إلى ${b.checkOut})` : '';
  return `• ${b.bookingNumber}${guest}${room}${dates} — الفاتورة ${total} — ${due}${b.pendingBase > 0 ? ` — معلّق ${fmt(b.pendingBase)} ${baseCurrency}` : ''}`;
}

function fxNote(currencies: string[]): string | null {
  if (currencies.length === 0) return null;
  return `فيه حجوزات بعملة ${currencies.join('، ')} مفيش لها سعر صرف محفوظ — فواتيرها مش محسوبة في الإجمالي بالجنيه، والمتبقي عليها ممكن يكون أعلى من الرقم ده.`;
}

/* ------------------------------------------------------------------ */
/* 1. «شركة النيل عليها كام؟» — one company's balance                */
/* ------------------------------------------------------------------ */

export async function getCorpBalanceAnswer(
  db: Db,
  user: AuthUser,
  query?: string
): Promise<CorpAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'balance');
  const resolved = await resolveCompany(db, pid, query);
  common.knownCompanies = resolved.known.map((a) => ({ id: a.id, code: a.code, name: a.name }));

  if (resolved.known.length === 0) {
    return {
      answer: 'مفيش حسابات شركات مسجلة في النظام — سجّل شركة أولًا من صفحة الحجوزات (اختيار الشركة في الحجز) وبعدين اسألني عن رصيدها.',
      sources,
      refused: false,
      rich: { ...common, notFound: query || 'no-companies' }
    };
  }
  if (!query) {
    const list = resolved.known.map((a) => `• ${a.name} (${a.code})`).join('\n');
    return {
      answer: `أنهي شركة؟ الشركات المسجلة:\n${list}\nقولي اسمها — مثال: «شركة النيل عليها كام؟».`,
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }
  if (resolved.candidates.length > 1) {
    const list = resolved.candidates.map((a) => `• ${a.name} (${a.code})`).join('\n');
    return {
      answer: `الاسم «${query}» بيشاور على أكتر من شركة — أنهِي واحدة؟\n${list}`,
      sources,
      refused: false,
      rich: { ...common, candidates: resolved.candidates, notFound: query }
    };
  }
  if (!resolved.company) {
    const list = resolved.known.map((a) => `• ${a.name} (${a.code})`).join('\n');
    return {
      answer: `مفيش شركة بالاسم «${query}» في النظام. الشركات المسجلة:\n${list}`,
      sources,
      refused: false,
      rich: { ...common, notFound: query }
    };
  }

  const row = await companyBalance(db, pid, resolved.company);
  common.company = row;
  common.companies = [row];
  common.fxUnknownCurrencies = row.fxUnknownCurrencies;
  const notes: string[] = [GL_NOTE];
  const fx = fxNote(row.fxUnknownCurrencies);
  if (fx) notes.push(fx);
  if (row.guestLinkedCount > 0) {
    notes.push(guestLinkedNote(row.guestLinkedCount));
  }
  common.notes = notes;

  if (row.bookingCount === 0) {
    return {
      answer:
        `${companyHeaderLine(row)} — مفيش حجوزات مربوطة بحسابها، فمفيش رصيد مستحق عليها دلوقتي.` +
        `${row.creditLimit !== null ? ` حد الائتمان ${fmt(row.creditLimit)} ${base}.` : ''}` +
        `${row.guestLinkedCount > 0 ? ` (${guestLinkedNote(row.guestLinkedCount)})` : ''}` +
        `\n${GL_NOTE}`,
      sources,
      refused: false,
      rich: { ...common, totalFolioBase: 0, totalBalanceDueBase: 0, totalPaidBase: 0, totalPendingBase: 0 }
    };
  }

  const bookingWord = row.bookingCount === 1 ? 'حجز واحد' : row.bookingCount === 2 ? 'حجزين' : `${row.bookingCount} حجوزات`;
  const lines = [
    `${companyHeaderLine(row)} — عليها ${fmt(row.balanceDueBase)} ${base} (${bookingWord})`,
    `• إجمالي فواتير حجوزاتها: ${fmt(row.folioTotalBase)} ${base}`,
    `• اتدفع عليها (نقدي/بطاقة/تحويل): ${fmt(row.paidBase)} ${base}`,
    `• اتحمل عليها آجل شركات: ${fmt(row.chargedBase)} ${base}`,
    `• معلّق (لسه ما اتأكدش — مش محسوب مدفوع): ${fmt(row.pendingBase)} ${base}`,
    row.guestDueBase !== row.balanceDueBase
      ? `• المتبقي بعد المعلّق (اللي الضيف/الشركة شايفينه): ${fmt(row.guestDueBase)} ${base}`
      : null,
    row.creditLimit !== null
      ? `• حد الائتمان: ${fmt(row.creditLimit)} ${base} — الرصيد ${row.creditUsagePct === null ? '؟' : `${row.creditUsagePct.toLocaleString('en-US')}%`} من الحد${row.overLimit ? ' — ⚠ الرصيد تجاوز حد الائتمان!' : ''}`
      : null,
    row.discountPercent !== null && row.discountPercent > 0
      ? `• خصم الشركة على الأسعار: ${row.discountPercent}%`
      : null,
    `حجوزاتها:`,
    ...row.bookings.map((b) => bookingLine(b, base)),
    ...notes
  ].filter((l): l is string => l !== null);
  return {
    answer: lines.join('\n'),
    sources,
    refused: false,
    rich: {
      ...common,
      totalFolioBase: row.folioTotalBase,
      totalBalanceDueBase: row.balanceDueBase,
      totalPaidBase: row.paidBase,
      totalPendingBase: row.pendingBase
    }
  };
}

/* ------------------------------------------------------------------ */
/* 2. «إيه أرصدة الشركات؟» — every company and its balance           */
/* ------------------------------------------------------------------ */

export async function getCorpAllAnswer(db: Db, user: AuthUser): Promise<CorpAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'all');
  const accounts = await listAccounts(db, pid);
  common.knownCompanies = accounts.map((a) => ({ id: a.id, code: a.code, name: a.name }));

  if (accounts.length === 0) {
    return {
      answer: 'مفيش حسابات شركات مسجلة في النظام — سجّل شركة أولًا من صفحة الحجوزات (اختيار الشركة في الحجز) وبعدين اسألني عن الأرصدة.',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-companies' }
    };
  }

  const rows = await Promise.all(accounts.map(async (a) => await companyBalance(db, pid, a)));
  // Largest balance first — the manager sees the biggest debtor first.
  rows.sort((a, b) => b.balanceDueBase - a.balanceDueBase);
  common.companies = rows;
  common.company = null;
  const fxCurrencies = [...new Set(rows.flatMap((r) => r.fxUnknownCurrencies))].sort();
  common.fxUnknownCurrencies = fxCurrencies;
  const notes: string[] = [GL_NOTE];
  const fx = fxNote(fxCurrencies);
  if (fx) notes.push(fx);
  common.notes = notes;

  const totalFolio = roundMoney(rows.reduce((acc, r) => acc + r.folioTotalBase, 0));
  const totalDue = roundMoney(rows.reduce((acc, r) => acc + r.balanceDueBase, 0));
  const totalPaid = roundMoney(rows.reduce((acc, r) => acc + r.paidBase, 0));
  const totalPending = roundMoney(rows.reduce((acc, r) => acc + r.pendingBase, 0));
  common.totalFolioBase = totalFolio;
  common.totalBalanceDueBase = totalDue;
  common.totalPaidBase = totalPaid;
  common.totalPendingBase = totalPending;

  const companyWord = rows.length === 1 ? 'شركة واحدة' : rows.length === 2 ? 'شركتين' : `${rows.length} شركات`;
  const lines = [
    `أرصدة الشركات (${companyWord}) — المتبقي الإجمالي ${fmt(totalDue)} ${base} — إجمالي الفواتير ${fmt(totalFolio)} ${base} — اتدفع ${fmt(totalPaid)} ${base} — معلّق ${fmt(totalPending)} ${base}`,
    ...rows.map((r) => {
      const over = r.overLimit ? ' — ⚠ تجاوز حد الائتمان!' : '';
      const credit =
        r.creditLimit !== null
          ? ` — حد الائتمان ${fmt(r.creditLimit)} ${base} (${r.creditUsagePct === null ? '؟' : `${r.creditUsagePct.toLocaleString('en-US')}%`})`
          : '';
      const bookings =
        r.bookingCount === 0
          ? ' — مفيش حجوزات مربوطة'
          : r.bookingCount === 1
            ? ` — حجز واحد (${r.bookings[0].bookingNumber})`
            : ` — ${r.bookingCount} حجوزات`;
      return `• ${r.name} (${r.code}): المتبقي ${fmt(r.balanceDueBase)} ${base} — الفواتير ${fmt(r.folioTotalBase)} ${base} — اتدفع ${fmt(r.paidBase)} ${base} — اتحمل آجل ${fmt(r.chargedBase)} ${base} — معلّق ${fmt(r.pendingBase)} ${base}${bookings}${credit}${over}`;
    }),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 3. «شركة النيل دفعت كام الشهر ده؟» — what one company paid in a
 *    period. Real money only: a CORPORATE_AR approval is a CHARGE to
 *    the company, not a payment by it — it is shown on its own line.
 *    Pending is shown on its own line, never counted.               */
/* ------------------------------------------------------------------ */

export async function getCorpPaidAnswer(
  db: Db,
  user: AuthUser,
  query?: string,
  period: CorpPeriod = 'month'
): Promise<CorpAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'paid');
  const range = await periodRange(period, db, pid);
  common.periodLabel = periodLabelFor(period);
  common.periodStart = range.start;
  common.periodEnd = range.end;
  const resolved = await resolveCompany(db, pid, query);
  common.knownCompanies = resolved.known.map((a) => ({ id: a.id, code: a.code, name: a.name }));

  if (resolved.known.length === 0) {
    return {
      answer: 'مفيش حسابات شركات مسجلة في النظام.',
      sources,
      refused: false,
      rich: { ...common, notFound: query || 'no-companies' }
    };
  }
  if (!query) {
    const list = resolved.known.map((a) => `• ${a.name} (${a.code})`).join('\n');
    return {
      answer: `أنهي شركة؟ الشركات المسجلة:\n${list}\nقولي اسمها — مثال: «شركة النيل دفعت كام الشهر ده؟».`,
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }
  if (resolved.candidates.length > 1) {
    const list = resolved.candidates.map((a) => `• ${a.name} (${a.code})`).join('\n');
    return {
      answer: `الاسم «${query}» بيشاور على أكتر من شركة — أنهِي واحدة؟\n${list}`,
      sources,
      refused: false,
      rich: { ...common, candidates: resolved.candidates, notFound: query }
    };
  }
  if (!resolved.company) {
    const list = resolved.known.map((a) => `• ${a.name} (${a.code})`).join('\n');
    return {
      answer: `مفيش شركة بالاسم «${query}» في النظام. الشركات المسجلة:\n${list}`,
      sources,
      refused: false,
      rich: { ...common, notFound: query }
    };
  }

  const account = resolved.company;
  const tz = await propertyTimezone(db, pid);
  const linked = await linkedBookings(db, pid, account.id);
  const paidRows: CorpPaidRow[] = [];
  let paidIn = 0;
  let chargedIn = 0;
  let refundReal = 0;
  let refundCorp = 0;
  let pendingTotal = 0;

  if (linked.length > 0) {
    const placeholders = linked.map(() => '?').join(',');
    const payments = await db
      .prepare(
        `SELECT p.payment_number, p.booking_id, p.payment_method, p.direction, p.status,
                p.amount, p.currency, p.original_amount, p.created_at, p.approved_at, p.gateway_status,
                b.booking_number
         FROM payments p JOIN bookings b ON b.id = p.booking_id
         WHERE p.property_id = ? AND p.booking_id IN (${placeholders})
         ORDER BY p.id`
      )
      .all(pid, ...linked.map((b) => b.id)) as Array<{
      payment_number: string;
      booking_id: number;
      payment_method: string;
      direction: string;
      status: string;
      amount: number;
      currency: string;
      original_amount: number;
      created_at: string;
      approved_at: string | null;
      gateway_status: string;
      booking_number: string;
    }>;
    const inRange = (ts: string | null): boolean => {
      if (!ts) return false;
      const d = utcTimestampToTimezoneDate(ts, tz);
      return d >= range.start && d <= range.end;
    };
    for (const p of payments) {
      const amount = roundMoney(Number(p.amount || 0));
      if (p.status === 'APPROVED' && p.direction === 'INBOUND' && p.gateway_status !== 'PENDING_GATEWAY') {
        // The date the money BECAME confirmed: approval date, else
        // the recording date.
        if (!inRange(p.approved_at || p.created_at)) continue;
        const row: CorpPaidRow = {
          paymentNumber: String(p.payment_number),
          bookingNumber: String(p.booking_number),
          method: String(p.payment_method),
          methodLabel: methodLabel(String(p.payment_method)),
          amountBase: amount,
          currency: String(p.currency),
          originalAmount: roundMoney(Number(p.original_amount || 0)),
          date: utcTimestampToTimezoneDate(p.approved_at || p.created_at, tz),
          kind: p.payment_method === 'CORPORATE_AR' ? 'charged' : 'paid'
        };
        paidRows.push(row);
        if (row.kind === 'charged') chargedIn = roundMoney(chargedIn + amount);
        else paidIn = roundMoney(paidIn + amount);
      } else if (p.status === 'APPROVED' && p.direction === 'REFUND') {
        if (!inRange(p.approved_at || p.created_at)) continue;
        if (p.payment_method === 'CORPORATE_AR') refundCorp = roundMoney(refundCorp + amount);
        else refundReal = roundMoney(refundReal + amount);
        paidRows.push({
          paymentNumber: String(p.payment_number),
          bookingNumber: String(p.booking_number),
          method: String(p.payment_method),
          methodLabel: methodLabel(String(p.payment_method)),
          amountBase: amount,
          currency: String(p.currency),
          originalAmount: roundMoney(Number(p.original_amount || 0)),
          date: utcTimestampToTimezoneDate(p.approved_at || p.created_at, tz),
          kind: 'refund'
        });
      } else if (p.status === 'PENDING_APPROVAL' && p.direction === 'INBOUND') {
        if (!inRange(p.created_at)) continue;
        pendingTotal = roundMoney(pendingTotal + amount);
        paidRows.push({
          paymentNumber: String(p.payment_number),
          bookingNumber: String(p.booking_number),
          method: String(p.payment_method),
          methodLabel: methodLabel(String(p.payment_method)),
          amountBase: amount,
          currency: String(p.currency),
          originalAmount: roundMoney(Number(p.original_amount || 0)),
          date: utcTimestampToTimezoneDate(p.created_at, tz),
          kind: 'pending'
        });
      }
    }
  }

  // Net figures, like the folio's netCollected: real money received
  // minus real-money refunds; a CORPORATE_AR refund reduces the
  // charged total, not the paid total. The headline totals below are
  // the net sums; the answer names each component.
  const paidTotal = roundMoney(paidIn - refundReal);
  const chargedTotal = roundMoney(chargedIn - refundCorp);
  const refundTotal = roundMoney(refundReal + refundCorp);
  const row = await companyBalance(db, pid, account);
  common.company = row;
  common.companies = [row];
  common.paidRows = paidRows;
  common.paidTotalBase = paidTotal;
  common.chargedTotalBase = chargedTotal;
  common.refundTotalBase = refundTotal;
  common.pendingTotalBase = pendingTotal;
  common.fxUnknownCurrencies = row.fxUnknownCurrencies;

  const lines = [
    `${companyHeaderLine(account)} — دفعت في ${common.periodLabel} (${range.start} إلى ${range.end}): ${fmt(paidTotal)} ${base}`,
    paidRows.filter((r) => r.kind === 'paid').length > 0
      ? paidRows
          .filter((r) => r.kind === 'paid')
          .map((r) => `• ${r.date} — ${r.methodLabel} ${fmt(r.amountBase)} ${base} على الحجز ${r.bookingNumber} (${r.paymentNumber})`)
          .join('\n')
      : '• مفيش مدفوعات نقدية/بنكية معتمدة على حجوزاتها في الفترة دي.',
    chargedTotal > 0
      ? `• واتحمل عليها آجل شركات في نفس الفترة: ${fmt(chargedTotal)} ${base} — ده تحميل على حسابها مش دفع منها.`
      : null,
    refundTotal > 0 ? `• مرتجعات في نفس الفترة: ${fmt(refundTotal)} ${base}.` : null,
    pendingTotal > 0
      ? `• ومعلّق في نفس الفترة (مش محسوب مدفوع): ${fmt(pendingTotal)} ${base}.`
      : null,
    linked.length === 0 ? 'مفيش حجوزات مربوطة بحساب الشركة دي.' : null,
    `رصيدها المستحق دلوقتي: ${fmt(row.balanceDueBase)} ${base}.`
  ].filter((l): l is string => l !== null);
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
