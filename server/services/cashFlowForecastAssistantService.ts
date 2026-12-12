/**
 * Wave 3, item 19 — cash-flow forecast (read-only assistant capability).
 *
 * Answers cash-flow FORECAST questions from LIVE data, using the same
 * sources as the cash / collections pages — never a trend invented from
 * thin air:
 * - Expected collections per day: the collections cycle (collectionService
 *   computeCollections rules — PER_DAY installments split across nights
 *   with approved-then-pending FIFO allocation, capped by the booking's
 *   guest due; DEPOSIT_BALANCE due on checkout day; FULL due on arrival
 *   day), extended to FUTURE days and to FULL bookings (the monitor only
 *   shows today and only PER_DAY/DEPOSIT_BALANCE).
 * - Scheduled / recurring expenses: expense_templates (base currency
 *   only) on their day_of_month, unless an expense was already generated
 *   for that (template, month) and APPROVED (money moved) or REJECTED
 *   (manager refused it). A still-PENDING generated expense is still
 *   expected on its expense_date.
 * - Supplier payables: GL 2101 (suppliers) + 2110 (channel commission),
 *   the same query as the deeper-money payables answer (0c8) — no due
 *   date exists for payables, so they count as due NOW (day 0).
 * - Current cash-box balances: the cash page's own grand total
 *   (computeCashTotals over enrichCashBoxes) as the opening position.
 *
 * DESIGN DECISIONS (recorded, not assumed):
 * - Payroll runs: the brief lists them as an outflow source AND says
 *   "no salaries". The binding system rule (deeperMoney header) is that
 *   salaries NEVER appear in assistant answers (account 5301 excluded,
 *   2302 never read), and the payroll read endpoint is gated hr.view —
 *   which the ACCOUNTANT role (an accounting.view holder) does NOT have.
 *   So unpaid runs (DRAFT / PENDING_APPROVAL / APPROVED) appear by
 *   period month + status ONLY, never with amounts, never per employee,
 *   and their amounts are EXCLUDED from the projected position — with a
 *   prominent note in every answer and in the rich payload. If Muhammad
 *   wants payroll amounts in the forecast, that is his call.
 * - Gate: accounting.view — the same gate as the deeper-money answers
 *   and the month-comparison capability. The forecast combines cash
 *   balances (cash.view) with supplier payables (accounting.view) and
 *   payroll timing (hr.view), so the strictest combined source wins.
 *   Receptionists / storekeepers are refused with the standard text and
 *   no figures.
 * - Overdue installments (due date before today, unpaid) collapse to
 *   day 0 (today) as catch-up, labelled separately — the same convention
 *   as the collections monitor, whose expectedToday includes overdue.
 * - Pay-later (trusted) bookings are excluded from the per-day
 *   expectations (no scheduled date); their total is shown only as a
 *   note — the balance stays real and visible, never hidden.
 * - CHANNEL_COLLECTED stays are excluded entirely (the channel owes,
 *   not the guest). CHECKED_OUT stays are out of scope.
 * - Pending-approval payments never count as collected; pending-approval
 *   expenses never count as committed outflows (shown only as a note).
 * - Every figure is labelled a forecast / estimate (توقع / تقدير),
 *   never a promise; the answer names its live sources; with no data
 *   it says so honestly instead of inventing a trend.
 *
 * PRIVACY (binding):
 * - NO salaries ever — payroll_runs gross_total / net_total are never
 *   selected; no employee row is read at all.
 * - NO national IDs — no id_number column is read anywhere.
 * - Dates are day + month labels only («9 ديسمبر»); booking numbers
 *   (BK-YYYY-NNNN) are operational numbers, shown like ticket numbers.
 * - Guest names appear only for the named-guest question itself (the
 *   user asked about that guest); the forecast day detail shows booking
 *   numbers + room numbers, never guest names or phones.
 *
 * Window: default today + next 6 days (7 days, including today).
 * «الأسبوع الجاي» = the 7 days after that (offset 7). «أسبوعين» /
 * «14 يوم» = 14 days. «الشهر الجاي» = 30 days. «بكره» = tomorrow
 * only. The answer always shows the resolved date range explicitly.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';
import { getBaseCurrency, sumInBaseCurrency } from './fxService.ts';
import { todayInPropertyTimezone, daysBetween, splitAcrossNights } from './collectionService.ts';
import { getBookingFinancialSummary, normalizePaymentSchedule } from './reservationService.ts';
import { enrichCashBoxes, computeCashTotals } from '../routes/financeRoutes.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { parseChannelCode } from './channelsAssistantService.ts';
import { findGuestCandidates, guestCrmSeeAll } from './guestCrmAssistantService.ts';

// ---------------------------------------------------------------- types

export type CashFlowForecastSection =
  | 'forecast'
  | 'collections'
  | 'outflows'
  | 'shortage'
  | 'channel'
  | 'guest';

export interface CashFlowForecastItem {
  /** Collection from a booking, a scheduled expense, or a payable. */
  kind: 'collection' | 'expense_template' | 'payable' | 'commission';
  /** Booking number + room, template name, or supplier/channel name. */
  label: string;
  /** Original-currency amount (the day totals are base currency). */
  amount: number;
  /** Original currency of the amount. */
  currency: string;
  /** True when the due date already passed (catch-up on day 0). */
  overdue?: boolean;
  /** Collection items only: the booking / room behind the amount. */
  bookingNumber?: string;
  roomNumber?: string;
}

export interface CashFlowForecastDay {
  date: string;
  /** Day + month label only («9 ديسمبر»). */
  label: string;
  expectedIn: number;
  expectedOut: number;
  /** Opening + cumulative in − cumulative out (base currency). */
  projected: number;
  /** Gap size when projected < 0, else 0. */
  shortage: number;
  /** Portion of expectedIn that is overdue catch-up. */
  overdueIn: number;
  items: CashFlowForecastItem[];
}

export interface CashFlowForecastRich {
  kind: 'cashflow_forecast';
  section: CashFlowForecastSection;
  baseCurrency: string;
  /** «9 ديسمبر — 15 ديسمبر». */
  rangeLabel: string;
  openingBalance: number;
  days: CashFlowForecastDay[];
  totalIn: number;
  totalOut: number;
  shortageDays: Array<{ date: string; label: string; gap: number }>;
  /** Payroll runs are NOT in the figures — this note says so. */
  payrollNote: string | null;
  /** Unpaid payroll runs by period + status only (no amounts). */
  payrollRuns: Array<{ periodMonth: string; status: string }>;
  /** Pending-approval expenses total (not committed — note only). */
  pendingExpensesTotal: number;
  /** Trusted / pay-later balances (no scheduled date — note only). */
  payLaterTotal: number;
  /** Expected collections after the window ends (note only). */
  beyondWindowTotal: number;
  channelDueNow: number | null;
  channelDueLater: number | null;
  channelName: string | null;
  guestName: string | null;
  guestCode: string | null;
  /** Named-guest question: the guest's expected collection days. */
  guestSchedule: Array<{ date: string; label: string; amount: number; currency: string; bookingNumber: string; roomNumber: string }>;
  unconvertedCurrencies: string[];
  notes: string[];
  hasData: boolean;
}

export interface CashFlowForecastDetected {
  intent:
    | 'cashflow_forecast'
    | 'cashflow_collections'
    | 'cashflow_outflows'
    | 'cashflow_shortage'
    | 'cashflow_channel'
    | 'cashflow_guest';
  /** Window length in days: 1 | 7 | 14 | 30. */
  days: number;
  /** Window start offset from today: 0 | 1 | 7. */
  startOffset: number;
  channelCode: 'BOOKING_COM' | 'AIRBNB' | null;
  guestQuery?: string;
}

// ---------------------------------------------------------------- gate

/** The forecast gate — the strictest of its combined sources (see header). */
export function canSeeCashFlowForecast(user: AuthUser): boolean {
  return user.permissions.includes('accounting.view');
}

// ---------------------------------------------------------------- detect

/** Stop words stripped when extracting a guest name from a forecast question. */
const CF_GUEST_STOP = [
  // Guest words themselves (the base extractGuestName list, condensed).
  'ضيف', 'الضيف', 'نزيل', 'النزيل', 'عميل', 'العميل', 'ده', 'دي', 'دا',
  'جه', 'جاي', 'كام', 'كم', 'مره', 'المره', 'مرات', 'ايه', 'هو', 'هي',
  'كان', 'كانت', 'فيه', 'لسه', 'موجود', 'بقي', 'اسمه', 'اسم', 'مين',
  'معلومات', 'عنه', 'عن', 'هل', 'سنه', 'فاتوره', 'حجز', 'الحجز',
  'غرفه', 'الغرفه', 'دفع', 'دفعه', 'رصيد', 'مستحق', 'فلوس', 'الدفع',
  // Cash-flow filler words.
  'هيدفع', 'هيدفعوا', 'يدفع', 'متوقع', 'المتوقع', 'توقع', 'توقعات',
  'الاسبوع', 'الجاي', 'الايام', 'الجايه', 'بكره', 'تحصيل',
  'التحصيل', 'تحصيلات', 'هتكفي', 'هنحتاج', 'اسبوعين',
  'الشهر', 'يوم', 'ايام', 'امتي', 'هييجي', 'هيدخل', 'هيخرج',
  'مصروف', 'مصروفات', 'عجز', 'تدفق', 'سيوله', 'خزنه',
  'كاش', 'ايراد', 'ايرادات', 'داخل', 'خارج', 'متي', 'من', 'الي',
  'بعد', 'قبل', 'كام', 'عليه', 'عليها', 'لسه', 'هيبقي'
];

/** Extract a guest-name query from the (already normalised) question. */
function extractCashFlowGuestQuery(q: string): string | undefined {
  const stop = new Set(CF_GUEST_STOP);
  const words = q
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean)
    .map((t) => t.replace(/[؟?]/g, ''))
    .filter((t) => t.length > 0 && !stop.has(t) && !/^\d+$/.test(t));
  return words.length > 0 ? words.join(' ') : undefined;
}

/**
 * Cash-flow forecast detector. `q` is the normalised question
 * (normalizeArabic: أ→ا، ة→ه، ى→ي) — every word below is written in
 * normalised form.
 *
 * Fires only on a cash-flow noun + a future/forecast marker, so the
 * actual-money questions stay with their owners: «الفلوس الداخلة
 * والخارجة النهاردة؟» is 0c8 (today), «مين عليه فلوس؟» is the
 * collections rule, «علينا كام للموردين؟» is 0c8 payables, and a bare
 * «فيه عجز في الوردية؟» is shift reconciliation (shift words are
 * excluded here). The 0c8 block is guarded with !cashFlowForecastWord
 * and the 0c10 occupancy-forecast line with the same guard, mirroring
 * the !monthCompareWord guards.
 */
export function detectCashFlowIntent(q: string, rawQuestion: string): CashFlowForecastDetected | null {
  const nq = q;
  const has = (...ws: string[]) => ws.some((w) => nq.includes(w));
  const hasTok = (...ws: string[]) => {
    const toks = nq.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
    return ws.some((w) => toks.includes(w));
  };

  // Never steal: shift / staffing questions, drafts, documents,
  // approvals, inventory shortages, price questions.
  if (has('ورديه', 'ورديات', 'شيفت', 'شيفتات')) return null;
  if (has('مخزون', 'مخزن', 'بوفيه', 'صنف', 'اصناف', 'مكون', 'مكونات')) return null;
  if (has('مستند', 'مستندات', 'جواز', 'باسبور')) return null;
  if (has('موافقه', 'موافقات', 'اعتماد')) return null;
  if (has('عيد ميلاد')) return null;
  if (has('تقييم', 'ريفيو', 'review')) return null;
  if (/سعر.*(غرف|دبل|سنجل|سويت|نوع)|سعر الدولار|سعر اليورو/.test(nq)) return null;

  const cashNoun = has(
    'تدفق', 'تدفقات', 'سيوله', 'رصيد', 'عجز', 'فلوس', 'كاش', 'خزنه',
    'تحصيل', 'تحصيلات', 'مصروف', 'مصروفات', 'مصاريف', 'ايراد', 'ايرادات'
  );
  const flowNoun = has('داخل', 'داخله', 'الداخله', 'خارج', 'خارجه', 'الخارجه');
  const futureMarker = has(
    'متوقع', 'توقع', 'توقعات', 'هتكفي', 'هيكفي', 'هتكفينا', 'هنحتاج',
    'هحتاج', 'هيدخل', 'هيدخلوا', 'هيخرج', 'هيخرجوا', 'هييجي', 'هيدفع',
    'هيدفعوا', 'هتدفع', 'الاسبوع الجاي', 'الاسبوع ده', 'الايام الجايه',
    'اسبوعين', '14 يوم', 'الشهر الجاي', 'بكره', 'بعد اسبوع', 'امتي'
  );
  // «فيه عجز؟» with no other marker is still a forecast question
  // (no other block owns a bare cash shortage — recon needs a shift
  // word, staffing needs a shift/staff word). It gets the default
  // 7-day window.
  const bareShortage = hasTok('عجز') && !has('ورديه', 'شيفت');
  // Named channel / guest: the question carries no cash noun of its
  // own («بوكينج هيدفع امتى؟» / «الضيف طارق هيدفع امتى؟») — the
  // channel name / guest word + a future marker is the trigger.
  // These are computed BEFORE the fire check so they can fire it.
  const channelCode = parseChannelCode(rawQuestion);
  const guestQuery = extractCashFlowGuestQuery(nq);
  const namedFuture = has('هيدفع', 'هيدفعوا', 'هتدفع', 'امتي', 'متوقع', 'الاسبوع', 'بكره', 'هييجي');
  const namedChannel = channelCode !== null && namedFuture;
  const namedGuest = guestQuery !== undefined && namedFuture && has('ضيف', 'نزيل', 'عميل');

  if (!((cashNoun || flowNoun) && futureMarker) && !bareShortage && !namedChannel && !namedGuest) return null;
  // A flow question («الداخل والخارج») needs a money word too —
  // «اللي داخل واللي خارج من المخزن» is inventory, not cash.
  if (flowNoun && !cashNoun && !namedChannel && !namedGuest && !has('فلوس', 'جنيه', 'دولار', 'يورو', 'كاش', 'خزنه', 'رصيد')) return null;

  // --- window ------------------------------------------------------
  // «الأسبوع الجاي» is the coming week (today + 6) — the same as
  // «الأسبوع ده» in everyday use. Only «الأسبوع اللي بعد الجاي»
  // skips a week.
  let days = 7;
  let startOffset = 0;
  if (has('اسبوعين') || has('14 يوم')) {
    days = 14;
    startOffset = 0;
  } else if (has('الشهر الجاي')) {
    days = 30;
    startOffset = 0;
  } else if (has('الاسبوع اللي بعد الجاي') || has('الاسبوع اللي بعد كده')) {
    days = 7;
    startOffset = 7;
  } else if (has('بكره')) {
    days = 1;
    startOffset = 1;
  } else if (has('النهارده') && has('متوقع')) {
    days = 1;
    startOffset = 0;
  }

  // --- named channel / guest (forecast-flavoured only) -------------
  if (namedChannel) {
    return { intent: 'cashflow_channel', days, startOffset, channelCode };
  }
  if (namedGuest) {
    return { intent: 'cashflow_guest', days, startOffset, channelCode: null, guestQuery };
  }

  // --- intent ------------------------------------------------------
  if (hasTok('عجز')) return { intent: 'cashflow_shortage', days, startOffset, channelCode: null };
  const collectWord = has('تحصيل', 'تحصيلات', 'هيدخل', 'هييجي');
  const outflowWord = has('مصروف', 'مصروفات', 'مصاريف', 'هيخرج', 'مورد', 'موردين');
  if (collectWord && !outflowWord) return { intent: 'cashflow_collections', days, startOffset, channelCode: null };
  if (outflowWord && !collectWord) return { intent: 'cashflow_outflows', days, startOffset, channelCode: null };
  return { intent: 'cashflow_forecast', days, startOffset, channelCode: null };
}

// ---------------------------------------------------------------- engine

interface ForecastStayRow {
  id: number;
  booking_id: number;
  booking_number: string;
  room_number: string;
  currency: string;
  payment_schedule: string;
  check_in_date: string;
  check_out_date: string;
  total_room_amount: number;
  status: string;
  pay_later: number | boolean;
  pay_later_note: string;
  full_name: string;
  full_name_ar: string;
}

interface ExpectedIn {
  date: string;
  amount: number;
  currency: string;
  bookingNumber: string;
  roomNumber: string;
  overdue: boolean;
}

export interface CashFlowForecastData {
  baseCurrency: string;
  today: string;
  startDate: string;
  endDate: string;
  days: CashFlowForecastDay[];
  openingBalance: number;
  totalIn: number;
  totalOut: number;
  shortageDays: Array<{ date: string; label: string; gap: number }>;
  payrollRuns: Array<{ periodMonth: string; status: string }>;
  pendingExpensesTotal: number;
  payLaterTotal: number;
  beyondWindowTotal: number;
  /** Flows between today and the window start (0 when the window starts today). */
  carryIn: number;
  carryOut: number;
  unconvertedCurrencies: string[];
  fxUnconvertedBoxNames: string[];
  hasData: boolean;
}

function daysInMonthOf(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function monthOf(iso: string): string {
  return iso.slice(0, 7);
}

function payrollStatusAr(status: string): string {
  if (status === 'DRAFT') return 'مسودة';
  if (status === 'PENDING_APPROVAL') return 'بانتظار الموافقة';
  if (status === 'APPROVED') return 'معتمد — لسه ما اتدفعش';
  return status;
}

/**
 * The forecast computation — pure data, no text. The answer builders
 * below render it. `todayOverride` exists for tests (planted scenarios
 * are computed against a fixed hotel date).
 */
export async function computeCashFlowForecast(
  db: Db,
  pid: number,
  days: number,
  startOffset: number,
  todayOverride?: string
): Promise<CashFlowForecastData> {
  const today = todayOverride || (await todayInPropertyTimezone(db, pid));
  const base = await getBaseCurrency(db, pid);
  const startDate = addDaysISO(today, startOffset);
  const endDate = addDaysISO(today, startOffset + days - 1);

  // --- opening position: the cash page's own grand total --------------
  const boxes = await enrichCashBoxes(db, pid);
  const totals = computeCashTotals(boxes, base);
  const openingBalance = roundMoney(Number(totals.grand_total || 0));
  const fxUnconvertedBoxNames = boxes
    .filter((b) => b.is_active && totals.fx_unconverted_box_ids.includes(b.id))
    .map((b) => String(b.name_ar || b.code || b.id));

  // --- expected collections per day ----------------------------------
  // Same stay scope as the collections cycle (CONFIRMED / CHECKED_IN,
  // not channel-collected), but INCLUDING FULL bookings and CONFIRMED
  // stays before arrival — the monitor only shows today, the forecast
  // shows every day of the window.
  const stays = await db
    .prepare(
      `SELECT s.id, s.booking_id, s.check_in_date, s.check_out_date, s.total_room_amount, s.status,
              r.room_number, b.booking_number, b.currency, b.payment_schedule, b.pay_later, b.pay_later_note,
              g.full_name, g.full_name_ar
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED', 'CHECKED_IN')
         AND b.status NOT IN ('CANCELLED', 'NO_SHOW')
         AND s.collection_mode != 'CHANNEL_COLLECTED'
       ORDER BY s.check_in_date ASC, r.room_number ASC`
    )
    .all(pid) as unknown as ForecastStayRow[];

  const byBooking = new Map<number, ForecastStayRow[]>();
  for (const s of stays) {
    const list = byBooking.get(s.booking_id) || [];
    list.push(s);
    byBooking.set(s.booking_id, list);
  }
  const finCache = new Map<number, { netCollected: number; guestDue: number; pendingApprovalAmount: number }>();
  const finFor = async (bookingId: number) => {
    const hit = finCache.get(bookingId);
    if (hit) return hit;
    const fin = await getBookingFinancialSummary(db, bookingId);
    const v = {
      netCollected: fin.netCollected,
      guestDue: fin.guestDue,
      pendingApprovalAmount: fin.pendingApprovalAmount
    };
    finCache.set(bookingId, v);
    return v;
  };

  const expected: ExpectedIn[] = [];
  const payLaterItems: Array<{ amount: number; currency: string }> = [];
  for (const [bookingId, bookingStays] of byBooking) {
    const fin = await finFor(bookingId);
    const guestDue = roundMoney(fin.guestDue);
    if (guestDue <= 0.005) continue;
    const currency = String(bookingStays[0]?.currency || base);
    const schedule = normalizePaymentSchedule(bookingStays[0]?.payment_schedule || '');
    const payLater = Boolean(bookingStays[0]?.pay_later);
    const minCheckIn = bookingStays.reduce((m, s) => (s.check_in_date < m ? s.check_in_date : m), bookingStays[0].check_in_date);
    const maxCheckOut = bookingStays.reduce((m, s) => (s.check_out_date > m ? s.check_out_date : m), bookingStays[0].check_out_date);
    const roomOf = (stayId: number) => bookingStays.find((s) => s.id === stayId)?.room_number || bookingStays[0].room_number;

    // Trusted / pay-later: no scheduled date — note only, never a day.
    if (payLater) {
      payLaterItems.push({ amount: guestDue, currency });
      continue;
    }
    // FULL: the whole unpaid balance is due on arrival day.
    if (schedule === 'FULL') {
      expected.push({
        date: minCheckIn,
        amount: guestDue,
        currency,
        bookingNumber: bookingStays[0].booking_number,
        roomNumber: bookingStays.find((s) => s.check_in_date === minCheckIn)?.room_number || bookingStays[0].room_number,
        overdue: minCheckIn < today
      });
      continue;
    }
    // DEPOSIT_BALANCE: the balance falls due on checkout day (per
    // booking, not per stay — a multi-stay booking must not count its
    // whole balance once per stay).
    if (schedule === 'DEPOSIT_BALANCE') {
      expected.push({
        date: maxCheckOut,
        amount: guestDue,
        currency,
        bookingNumber: bookingStays[0].booking_number,
        roomNumber: bookingStays.find((s) => s.check_out_date === maxCheckOut)?.room_number || bookingStays[0].room_number,
        overdue: maxCheckOut < today
      });
      continue;
    }
    // PER_DAY: installments across every stay of the booking, earliest
    // due first — the computeCollections FIFO, verbatim in spirit:
    // approved net paid covers the earliest installments, then
    // pending-approval money covers what approved money did not.
    interface Inst {
      stayId: number;
      dueDate: string;
      amount: number;
      covered: number;
      pendingCovered: number;
    }
    const all: Inst[] = [];
    for (const s of bookingStays) {
      const nights = daysBetween(s.check_in_date, s.check_out_date);
      if (nights <= 0) continue;
      const amounts = splitAcrossNights(roundMoney(Number(s.total_room_amount || 0)), nights);
      amounts.forEach((amount, i) =>
        all.push({ stayId: s.id, dueDate: addDaysISO(s.check_in_date, i), amount, covered: 0, pendingCovered: 0 })
      );
    }
    all.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.stayId - b.stayId));
    let remaining = Math.max(0, fin.netCollected);
    for (const inst of all) {
      if (remaining <= 0) break;
      inst.covered = Math.min(inst.amount, roundMoney(remaining));
      remaining = roundMoney(remaining - inst.covered);
    }
    let pendingRemaining = Math.max(0, fin.pendingApprovalAmount);
    for (const inst of all) {
      if (pendingRemaining <= 0) break;
      const unpaid = roundMoney(Math.max(0, inst.amount - inst.covered));
      inst.pendingCovered = Math.min(unpaid, roundMoney(pendingRemaining));
      pendingRemaining = roundMoney(pendingRemaining - inst.pendingCovered);
    }
    // Collectable per installment, capped cumulatively by the guest due
    // in date order (overdue first — discounts respected).
    let budget = guestDue;
    for (const inst of all) {
      const collectable = roundMoney(Math.max(0, inst.amount - inst.covered - inst.pendingCovered));
      if (collectable <= 0.005) continue;
      const capped = Math.min(collectable, Math.max(0, budget));
      budget = roundMoney(Math.max(0, budget - capped));
      if (capped <= 0.005) continue;
      expected.push({
        date: inst.dueDate,
        amount: capped,
        currency,
        bookingNumber: bookingStays[0].booking_number,
        roomNumber: roomOf(inst.stayId),
        overdue: inst.dueDate < today
      });
    }
    // Remainder (services / half-day / discount residual): due on the
    // latest checkout day of the booking.
    const remainder = roundMoney(budget);
    if (remainder > 0.005) {
      expected.push({
        date: maxCheckOut,
        amount: remainder,
        currency,
        bookingNumber: bookingStays[0].booking_number,
        roomNumber: bookingStays.find((s) => s.check_out_date === maxCheckOut)?.room_number || bookingStays[0].room_number,
        overdue: maxCheckOut < today
      });
    }
  }

  // --- expected outflows per day -------------------------------------
  // Scheduled expenses (templates, base currency only).
  const templates = await db
    .prepare(
      `SELECT id, name_ar, amount, day_of_month FROM expense_templates
       WHERE property_id = ? AND active = true ORDER BY day_of_month ASC, id ASC`
    )
    .all(pid) as Array<{ id: number; name_ar: string; amount: number; day_of_month: number }>;
  interface Outflow {
    date: string;
    amount: number;
    kind: CashFlowForecastItem['kind'];
    label: string;
  }
  const outflows: Outflow[] = [];
  // Months overlapping [today, endDate]: the projection always
  // accumulates from TODAY (even when the window starts later), so a
  // template due before the window still counts toward the projected
  // position — it just is not a row of the requested window.
  const months = new Set<string>();
  for (let i = 0; i < startOffset + days; i++) months.add(monthOf(addDaysISO(today, i)));
  for (const tpl of templates) {
    for (const month of months) {
      const day = Math.min(Number(tpl.day_of_month || 1), daysInMonthOf(month));
      const dueDate = `${month}-${String(day).padStart(2, '0')}`;
      if (dueDate > endDate) continue;
      const gen = await db
        .prepare(
          `SELECT id, amount, expense_date, status FROM expenses
           WHERE property_id = ? AND generated_from_template_id = ? AND generated_month = ?
           ORDER BY id ASC LIMIT 1`
        )
        .get(pid, tpl.id, month) as { id: number; amount: number; expense_date: string; status: string } | undefined;
      // Already approved = money moved; rejected = manager refused it.
      if (gen && (gen.status === 'APPROVED' || gen.status === 'REJECTED')) continue;
      outflows.push({
        date: gen ? String(gen.expense_date || dueDate) : dueDate,
        amount: roundMoney(Number(gen ? gen.amount : tpl.amount)),
        kind: 'expense_template',
        label: String(tpl.name_ar || 'مصروف شهري')
      });
    }
  }

  // Supplier payables (2101) + channel commission payable (2110) — the
  // deeper-money payables query, verbatim. No due date exists, so they
  // count as due NOW (day 0), itemised by party.
  const payableRows = await db
    .prepare(
      `SELECT coa.code AS code, jl.party_type AS party_type, jl.party_id AS party_id,
              COALESCE(SUM(jl.credit - jl.debit), 0) AS bal
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED') AND coa.code IN ('2101','2110')
       GROUP BY coa.code, jl.party_type, jl.party_id`
    )
    .all(pid) as Array<{ code: string; party_type: string | null; party_id: number | null; bal: number }>;
  const supplierNames = new Map<number, string>();
  for (const s of await db.prepare('SELECT id, name FROM suppliers WHERE property_id = ?').all(pid) as Array<{ id: number; name: string }>) {
    supplierNames.set(Number(s.id), String(s.name));
  }
  const channelNames = new Map<number, string>();
  for (const c of await db.prepare('SELECT id, name_ar FROM channels WHERE property_id = ?').all(pid) as Array<{ id: number; name_ar: string }>) {
    channelNames.set(Number(c.id), String(c.name_ar));
  }
  for (const r of payableRows) {
    const bal = roundMoney(Number(r.bal || 0));
    if (!(bal > 0.005)) continue;
    const party =
      r.party_type === 'SUPPLIER' && r.party_id !== null && supplierNames.has(Number(r.party_id))
        ? supplierNames.get(Number(r.party_id))!
        : r.party_type === 'CHANNEL' && r.party_id !== null && channelNames.has(Number(r.party_id))
          ? channelNames.get(Number(r.party_id))!
          : 'بدون طرف محدد';
    outflows.push({
      date: today,
      amount: bal,
      kind: r.code === '2101' ? 'payable' : 'commission',
      label: r.code === '2101' ? `مورد: ${party}` : `عمولة قناة: ${party}`
    });
  }

  // Pending-approval expenses that are NOT template-generated: not
  // committed, may be rejected — note only, never in the figures.
  const pendingRow = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM expenses
       WHERE property_id = ? AND status = 'PENDING_APPROVAL' AND generated_from_template_id IS NULL`
    )
    .get(pid) as { t: number };
  const pendingExpensesTotal = roundMoney(Number(pendingRow?.t || 0));

  // Payroll runs: period + status ONLY — amounts are never read.
  const payrollRuns = await db
    .prepare(
      `SELECT period_month, status FROM payroll_runs
       WHERE property_id = ? AND status IN ('DRAFT','PENDING_APPROVAL','APPROVED')
       ORDER BY period_month ASC`
    )
    .all(pid) as Array<{ period_month: string; status: string }>;

  // --- assemble days ---------------------------------------------------
  // The projection accumulates from TODAY through endDate — even when
  // the requested window starts later («بكره» / «الأسبوع اللي بعد
  // الجاي»): the projected position on a window day must include the
  // flows of the days before the window, or it would understate the
  // cash. Only the window days are exposed; the pre-window flows are
  // reported as a carry-in note.
  const unconverted = new Set<string>();
  const allDates: string[] = [];
  for (let i = 0; i < startOffset + days; i++) allDates.push(addDaysISO(today, i));
  const allDays: CashFlowForecastDay[] = [];
  let cumIn = 0;
  let cumOut = 0;
  let carryIn = 0;
  let carryOut = 0;
  const beyondItems: Array<{ amount: number; currency: string }> = [];
  for (const date of allDates) {
    // Overdue (due date before today) collapses to today — day 0 of
    // the accumulation, the same convention as the collections monitor.
    const dayExpected = expected.filter((e) => (e.date < today ? date === today : e.date === date));
    const dayOutflows = outflows.filter((o) => (o.date < today ? date === today : o.date === date));
    const inConv = await sumInBaseCurrency(db, pid, dayExpected.map((e) => ({ amount: e.amount, currency: e.currency })));
    const outConv = await sumInBaseCurrency(db, pid, dayOutflows.map((o) => ({ amount: o.amount, currency: base })));
    for (const c of inConv.unconvertedCurrencies) unconverted.add(c);
    for (const c of outConv.unconvertedCurrencies) unconverted.add(c);
    const expectedIn = roundMoney(inConv.total);
    const expectedOut = roundMoney(outConv.total);
    cumIn = roundMoney(cumIn + expectedIn);
    cumOut = roundMoney(cumOut + expectedOut);
    const projected = roundMoney(openingBalance + cumIn - cumOut);
    const overdueIn = roundMoney(
      (
        await sumInBaseCurrency(
          db,
          pid,
          dayExpected.filter((e) => e.overdue).map((e) => ({ amount: e.amount, currency: e.currency }))
        )
      ).total
    );
    if (date < startDate) {
      carryIn = roundMoney(carryIn + expectedIn);
      carryOut = roundMoney(carryOut + expectedOut);
    }
    allDays.push({
      date,
      label: formatDateAr(date),
      expectedIn,
      expectedOut,
      projected,
      shortage: projected < 0 ? roundMoney(-projected) : 0,
      overdueIn,
      items: [
        ...dayExpected.map((e) => ({
          kind: 'collection' as const,
          label: `حجز ${e.bookingNumber} — غرفة ${e.roomNumber}`,
          amount: roundMoney(e.amount),
          currency: e.currency,
          overdue: e.overdue,
          bookingNumber: e.bookingNumber,
          roomNumber: e.roomNumber
        })),
        ...dayOutflows.map((o) => ({
          kind: o.kind,
          label: o.label,
          amount: roundMoney(o.amount),
          currency: base
        }))
      ]
    });
  }
  // Collections due after the window ends (note only).
  for (const e of expected) {
    if (e.date > endDate && e.date >= today) beyondItems.push({ amount: e.amount, currency: e.currency });
  }
  const beyondConv = await sumInBaseCurrency(db, pid, beyondItems);
  const beyondWindowTotal = roundMoney(beyondConv.total);
  for (const c of beyondConv.unconvertedCurrencies) unconverted.add(c);

  const payLaterConv = await sumInBaseCurrency(db, pid, payLaterItems);
  for (const c of payLaterConv.unconvertedCurrencies) unconverted.add(c);

  const daysOut = allDays.slice(startOffset);
  const totalIn = roundMoney(daysOut.reduce((s, d) => s + d.expectedIn, 0));
  const totalOut = roundMoney(daysOut.reduce((s, d) => s + d.expectedOut, 0));
  const shortageDays = daysOut
    .filter((d) => d.shortage > 0)
    .map((d) => ({ date: d.date, label: d.label, gap: d.shortage }));

  return {
    baseCurrency: base,
    today,
    startDate,
    endDate,
    days: daysOut,
    openingBalance,
    totalIn,
    totalOut,
    shortageDays,
    payrollRuns: payrollRuns.map((r) => ({ periodMonth: String(r.period_month), status: String(r.status) })),
    pendingExpensesTotal,
    payLaterTotal: roundMoney(payLaterConv.total),
    beyondWindowTotal,
    carryIn,
    carryOut,
    unconvertedCurrencies: [...unconverted].sort(),
    fxUnconvertedBoxNames,
    hasData: totalIn > 0.005 || totalOut > 0.005
  };
}

// ---------------------------------------------------------------- answers

function fmtMoney(n: number, currency: string): string {
  return `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function payrollNoteText(runs: Array<{ periodMonth: string; status: string }>): string | null {
  if (runs.length === 0) return null;
  const parts = runs.map((r) => `${r.periodMonth} (${payrollStatusAr(r.status)})`).join('، ');
  return `ملحوظة مهمة: التوقع ده مش شامل الرواتب — فيه ${runs.length === 1 ? 'كشف مرتبات' : `${runs.length} كشوف مرتبات`} لسه ما اتدفعش (${parts}). راجع صفحة الرواتب قبل ما تعتمد على الرصيد المتوقع.`;
}

function sharedNotes(data: CashFlowForecastData): string[] {
  const notes: string[] = [];
  const pn = payrollNoteText(data.payrollRuns);
  if (pn) notes.push(pn);
  if (data.pendingExpensesTotal > 0.005) {
    notes.push(
      `وفيه مصروفات معلقة بانتظار الموافقة بإجمالي ${fmtMoney(data.pendingExpensesTotal, data.baseCurrency)} (غير القوالب الشهرية) — مش داخلة في التوقع لأنها لسه ما اتوافقش عليها.`
    );
  }
  if (data.payLaterTotal > 0.005) {
    notes.push(
      `وفيه ${fmtMoney(data.payLaterTotal, data.baseCurrency)} دفع آجل (ضيوف موثوقين) من غير تاريخ محدد — مش داخل في التوقع اليومي، لكن الرصيد لسه مستحق.`
    );
  }
  if (data.beyondWindowTotal > 0.005) {
    notes.push(`وبعد الفترة دي فيه ${fmtMoney(data.beyondWindowTotal, data.baseCurrency)} تحصيلات متوقعة بعد كده.`);
  }
  if (data.carryIn > 0.005 || data.carryOut > 0.005) {
    notes.push(
      `الرصيد المتوقع في أول يوم من الفترة يشمل تحصيلات ومصروفات الأيام اللي قبله (من النهارده لحد بداية الفترة): داخل ${fmtMoney(data.carryIn, data.baseCurrency)} — خارج ${fmtMoney(data.carryOut, data.baseCurrency)}.`
    );
  }
  if (data.unconvertedCurrencies.length > 0) {
    notes.push(
      `تنبيه: فيه مبالغ بعملة (${data.unconvertedCurrencies.join('، ')}) من غير سعر صرف محفوظ — ما دخلتش في التوقع.`
    );
  }
  if (data.fxUnconvertedBoxNames.length > 0) {
    notes.push(
      `تنبيه: فيه خزنة (${data.fxUnconvertedBoxNames.join('، ')}) بعملة بلا سعر صرف محفوظ — رصيدها ما دخلش في الرصيد الحالي.`
    );
  }
  return notes;
}

function emptyRich(section: CashFlowForecastSection, data: CashFlowForecastData): CashFlowForecastRich {
  return {
    kind: 'cashflow_forecast',
    section,
    baseCurrency: data.baseCurrency,
    rangeLabel: `${formatDateAr(data.startDate)} — ${formatDateAr(data.endDate)}`,
    openingBalance: data.openingBalance,
    days: data.days,
    totalIn: data.totalIn,
    totalOut: data.totalOut,
    shortageDays: data.shortageDays,
    payrollNote: payrollNoteText(data.payrollRuns),
    payrollRuns: data.payrollRuns,
    pendingExpensesTotal: data.pendingExpensesTotal,
    payLaterTotal: data.payLaterTotal,
    beyondWindowTotal: data.beyondWindowTotal,
    channelDueNow: null,
    channelDueLater: null,
    channelName: null,
    guestName: null,
    guestCode: null,
    guestSchedule: [],
    unconvertedCurrencies: data.unconvertedCurrencies,
    notes: sharedNotes(data),
    hasData: data.hasData
  };
}

const FORECAST_SOURCES = (start: string, end: string) =>
  `المصادر: جدول التحصيلات (حجوزات قادمة) • قوالب المصروفات الشهرية • ذمم الموردين (2101) وعمولات القنوات (2110) • رصيد الخزنة الحالي — الفترة ${formatDateAr(start)} لحد ${formatDateAr(end)}`;

/** The main forecast / collections / outflows / shortage answer. */
export async function getCashFlowForecastAnswer(
  db: Db,
  pid: number,
  detected: CashFlowForecastDetected,
  todayOverride?: string
): Promise<{ answer: string; rich: CashFlowForecastRich; sources: string[] }> {
  const data = await computeCashFlowForecast(db, pid, detected.days, detected.startOffset, todayOverride);
  const section: CashFlowForecastSection =
    detected.intent === 'cashflow_collections'
      ? 'collections'
      : detected.intent === 'cashflow_outflows'
        ? 'outflows'
        : detected.intent === 'cashflow_shortage'
          ? 'shortage'
          : 'forecast';
  const sources = [FORECAST_SOURCES(data.startDate, data.endDate)];
  const rich = emptyRich(section, data);
  const range = `${formatDateAr(data.startDate)} — ${formatDateAr(data.endDate)}`;
  const notes = sharedNotes(data);

  if (!data.hasData) {
    const answer =
      `مفيش تحصيلات ولا مصروفات متوقعة في الفترة من ${range} — لا حجوزات قادمة عليها مستحق، ولا قوالب شهرية، ولا ذمم موردين. ` +
      `الرصيد الحالي في الخزنة ${fmtMoney(data.openingBalance, data.baseCurrency)} (تقدير — ده الرصيد الحالي، مش توقع).` +
      (notes.length > 0 ? ` ${notes.join(' ')}` : '');
    return { answer, rich, sources };
  }

  const dayLine = (d: CashFlowForecastDay) => {
    const parts = [`${d.label}: داخل ${fmtMoney(d.expectedIn, data.baseCurrency)} — خارج ${fmtMoney(d.expectedOut, data.baseCurrency)} — الرصيد المتوقع ${fmtMoney(d.projected, data.baseCurrency)}`];
    if (d.overdueIn > 0.005) parts.push(`(منها متأخر: ${fmtMoney(d.overdueIn, data.baseCurrency)})`);
    if (d.shortage > 0) parts.push(`⚠️ عجز متوقع ${fmtMoney(d.shortage, data.baseCurrency)}`);
    return parts.join(' ');
  };

  if (section === 'shortage') {
    if (data.shortageDays.length === 0) {
      const minDay = data.days.reduce((m, d) => (d.projected < m.projected ? d : m), data.days[0]);
      const answer =
        `مفيش يوم متوقع فيه عجز في الفترة من ${range} — أقل رصيد متوقع ${fmtMoney(minDay.projected, data.baseCurrency)} يوم ${minDay.label}. ` +
        `ده توقع مبني على التحصيلات والمصروفات المتوقعة بس، ومش شامل الرواتب.` +
        (notes.length > 0 ? ` ${notes.join(' ')}` : '');
      return { answer, rich, sources };
    }
    const lines = data.shortageDays
      .map((s) => `⚠️ يوم ${s.label}: الرصيد المتوقع سالب — العجز ${fmtMoney(s.gap, data.baseCurrency)}`)
      .join(' — ');
    const answer =
      `فيه عجز متوقع في ${data.shortageDays.length === 1 ? 'يوم واحد' : `${data.shortageDays.length} أيام`} في الفترة من ${range}: ${lines}. ` +
      `ده توقع (تقدير) مبني على التحصيلات والمصروفات المتوقعة، ومش شامل الرواتب — راجع الأيام دي قبل ما تعتمد على الرصيد.` +
      (notes.length > 0 ? ` ${notes.join(' ')}` : '');
    return { answer, rich, sources };
  }

  if (section === 'collections') {
    const lines = data.days
      .filter((d) => d.expectedIn > 0.005)
      .map((d) => {
        const items = d.items.filter((i) => i.kind === 'collection').slice(0, 5);
        const detail = items.map((i) => `${i.label} (${fmtMoney(i.amount, i.currency)}${i.overdue ? ' — متأخر' : ''})`).join('، ');
        const extra = d.items.filter((i) => i.kind === 'collection').length - items.length;
        return `${d.label}: ${fmtMoney(d.expectedIn, data.baseCurrency)} — ${detail}${extra > 0 ? ` (+${extra} غيرهم)` : ''}`;
      })
      .join(' — ');
    const answer =
      (lines.length > 0
        ? `التحصيلات المتوقعة في الفترة من ${range} (تقدير): إجمالي ${fmtMoney(data.totalIn, data.baseCurrency)}. ${lines}.`
        : `مفيش تحصيلات متوقعة في الفترة من ${range}.`) +
      (notes.length > 0 ? ` ${notes.join(' ')}` : '');
    return { answer, rich, sources };
  }

  if (section === 'outflows') {
    const lines = data.days
      .filter((d) => d.expectedOut > 0.005)
      .map((d) => {
        const items = d.items.filter((i) => i.kind !== 'collection').slice(0, 5);
        const detail = items.map((i) => `${i.label} (${fmtMoney(i.amount, i.currency)})`).join('، ');
        const extra = d.items.filter((i) => i.kind !== 'collection').length - items.length;
        return `${d.label}: ${fmtMoney(d.expectedOut, data.baseCurrency)} — ${detail}${extra > 0 ? ` (+${extra} غيرهم)` : ''}`;
      })
      .join(' — ');
    const answer =
      (lines.length > 0
        ? `المصروفات المتوقعة في الفترة من ${range} (تقدير): إجمالي ${fmtMoney(data.totalOut, data.baseCurrency)}. ${lines}.`
        : `مفيش مصروفات متوقعة في الفترة من ${range}.`) +
      (notes.length > 0 ? ` ${notes.join(' ')}` : '');
    return { answer, rich, sources };
  }

  // Full forecast: day-by-day projected position.
  const lines = data.days.map(dayLine).join(' — ');
  const worst = data.shortageDays.length > 0
    ? ` ⚠️ فيه عجز متوقع في ${data.shortageDays.length === 1 ? 'يوم واحد' : `${data.shortageDays.length} أيام`}: ${data.shortageDays.map((s) => `${s.label} (${fmtMoney(s.gap, data.baseCurrency)})`).join('، ')}.`
    : '';
  const answer =
    `توقع التدفق النقدي من ${range} (تقدير، مش وعد): الرصيد الحالي في الخزنة ${fmtMoney(data.openingBalance, data.baseCurrency)}. ` +
    `متوقع يدخل ${fmtMoney(data.totalIn, data.baseCurrency)} ومتوقع يخرج ${fmtMoney(data.totalOut, data.baseCurrency)}. ` +
    `يوم بيوم: ${lines}.${worst}` +
    (notes.length > 0 ? ` ${notes.join(' ')}` : '');
  return { answer, rich, sources };
}

/** What is due from a named channel (Booking.com / Airbnb) — no demand for payment. */
export async function getCashFlowChannelAnswer(
  db: Db,
  pid: number,
  channelCode: 'BOOKING_COM' | 'AIRBNB'
): Promise<{ answer: string; rich: CashFlowForecastRich; sources: string[] }> {
  const base = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const channel = await db
    .prepare('SELECT id, name_ar FROM channels WHERE property_id = ? AND code = ?')
    .get(pid, channelCode) as { id: number; name_ar: string } | undefined;
  const channelName = channel?.name_ar || (channelCode === 'AIRBNB' ? 'Airbnb' : 'Booking.com');
  const data = await computeCashFlowForecast(db, pid, 7, 0);
  const rich = emptyRich('channel', data);
  rich.days = [];
  rich.channelName = channelName;
  const sources = [`ذمم القنوات • ${formatDateAr(today)}`];

  if (!channel) {
    return {
      answer: `مفيش قناة مسجلة بالاسم ده في النظام. القنوات المسجلة هي اللي تظهر في صفحة القنوات.`,
      rich,
      sources
    };
  }
  // Same formula as getChannelOutstanding, aggregated per channel and
  // split by stay state: checked-out stays are settlement-due now,
  // stays still in house are not due yet.
  const rows = await db
    .prepare(
      `SELECT s.id AS stay_id, s.status AS stay_status, s.channel_net_receivable, b.currency
       FROM stays s JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND b.channel_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
         AND s.extension_of_stay_id IS NULL AND s.status NOT IN ('CANCELLED','NO_SHOW')`
    )
    .all(pid, channel.id) as Array<{ stay_id: number; stay_status: string; channel_net_receivable: number; currency: string }>;
  let dueNow = 0;
  let dueLater = 0;
  const unconverted = new Set<string>();
  for (const r of rows) {
    const received = ((await db.prepare('SELECT COALESCE(SUM(received),0) AS t FROM channel_settlement_lines WHERE stay_id = ?').get(r.stay_id)) as { t: number }).t;
    const outstanding = Math.max(0, roundMoney(Number(r.channel_net_receivable || 0) - Number(received || 0)));
    if (outstanding <= 0.005) continue;
    const conv = await sumInBaseCurrency(db, pid, [{ amount: outstanding, currency: String(r.currency || base) }]);
    for (const c of conv.unconvertedCurrencies) unconverted.add(c);
    if (String(r.stay_status) === 'CHECKED_OUT') dueNow = roundMoney(dueNow + conv.total);
    else dueLater = roundMoney(dueLater + conv.total);
  }
  const total = roundMoney(dueNow + dueLater);
  rich.channelDueNow = dueNow;
  rich.channelDueLater = dueLater;
  rich.unconvertedCurrencies = [...unconverted].sort();
  if (total <= 0.005) {
    return {
      answer: `مفيش مستحق من ${channelName} دلوقتي — كل التسويات المتسجلة واصلة.`,
      rich,
      sources
    };
  }
  const warn = unconverted.size > 0 ? ` تنبيه: فيه مبالغ بعملة (${[...unconverted].join('، ')}) من غير سعر صرف محفوظ — ما دخلتش في الإجمالي.` : '';
  return {
    answer:
      `المستحق من ${channelName} (تقدير من التسويات المسجلة): إجمالي ${fmtMoney(total, base)} — ` +
      `منها ${fmtMoney(dueNow, base)} مستحقة دلوقتي (حجوزات غادرت) و${fmtMoney(dueLater, base)} لسه (نزلاء لسه مقيمين أو حجوزات قادمة). ` +
      `ملحوظة: فلوس القنوات مالهاش تاريخ استحقاق ثابت — بتتحصل حسب تسوية القناة، وده مش مطالبة بالدفع.${warn}`,
    rich,
    sources
  };
}

/** What is due from a named guest — the expected days, without demanding payment. */
export async function getCashFlowGuestAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  guestQuery: string,
  detected: CashFlowForecastDetected,
  todayOverride?: string
): Promise<{ answer: string; rich: CashFlowForecastRich; sources: string[] }> {
  const base = await getBaseCurrency(db, pid);
  const today = todayOverride || (await todayInPropertyTimezone(db, pid));
  const data = await computeCashFlowForecast(db, pid, detected.days, detected.startOffset, todayOverride);
  const rich = emptyRich('guest', data);
  rich.days = [];
  const sources = [`حساب الضيف • ${formatDateAr(today)}`];

  const candidates = await findGuestCandidates(db, pid, guestQuery, guestCrmSeeAll(user), user.id);
  if (candidates.length === 0) {
    return {
      answer: `مش لاقي ضيف بالاسم «${guestQuery}» — اتأكد من الاسم أو جرّب رقم التليفون.`,
      rich,
      sources
    };
  }
  if (candidates.length > 1) {
    const list = candidates.map((c) => `${c.nameAr || c.name} (${c.code})`).join('، ');
    return {
      answer: `لقيت أكتر من ضيف بالاسم ده: ${list} — حدد مين فيهم؟`,
      rich,
      sources
    };
  }
  const guest = candidates[0];
  rich.guestName = guest.nameAr || guest.name;
  rich.guestCode = guest.code;

  // The guest's bookings (primary guest = the payer) and their dues.
  const bookings = await db
    .prepare(
      `SELECT id, booking_number, currency, payment_schedule, pay_later, pay_later_note FROM bookings
       WHERE property_id = ? AND primary_guest_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')
       ORDER BY id ASC`
    )
    .all(pid, guest.id) as Array<{ id: number; booking_number: string; currency: string; payment_schedule: string; pay_later: number | boolean; pay_later_note: string }>;
  if (bookings.length === 0) {
    return {
      answer: `الضيف ${rich.guestName} (${guest.code}) معندوش أي حجوزات عليها مستحق.`,
      rich,
      sources
    };
  }
  const bookingNumbers = new Set(bookings.map((b) => b.booking_number));
  let totalDue = 0;
  let payLaterDue = 0;
  const unconverted = new Set<string>();
  for (const b of bookings) {
    const fin = await getBookingFinancialSummary(db, b.id);
    const due = roundMoney(fin.guestDue);
    if (due <= 0.005) continue;
    const conv = await sumInBaseCurrency(db, pid, [{ amount: due, currency: String(b.currency || base) }]);
    for (const c of conv.unconvertedCurrencies) unconverted.add(c);
    totalDue = roundMoney(totalDue + conv.total);
    if (Boolean(b.pay_later)) payLaterDue = roundMoney(payLaterDue + conv.total);
  }
  // The expected days for this guest: the forecast's day items, filtered
  // to this guest's booking numbers.
  const schedule: Array<{ date: string; label: string; amount: number; currency: string; bookingNumber: string; roomNumber: string }> = [];
  for (const d of data.days) {
    for (const item of d.items) {
      if (item.kind !== 'collection' || !item.bookingNumber) continue;
      if (!bookingNumbers.has(item.bookingNumber)) continue;
      schedule.push({
        date: d.date,
        label: d.label,
        amount: roundMoney(item.amount),
        currency: item.currency,
        bookingNumber: item.bookingNumber,
        roomNumber: item.roomNumber || ''
      });
    }
  }
  rich.guestSchedule = schedule;
  if (totalDue <= 0.005) {
    return {
      answer: `الضيف ${rich.guestName} (${guest.code}) معندوش أي مستحق — حسابه متصفر.`,
      rich,
      sources
    };
  }
  const range = `${formatDateAr(data.startDate)} — ${formatDateAr(data.endDate)}`;
  const schedText =
    schedule.length > 0
      ? ` متوقع تحصيلها في الفترة من ${range}: ${schedule.map((s) => `${s.label} ${fmtMoney(s.amount, s.currency)} (حجز ${s.bookingNumber}${s.roomNumber ? ` — غرفة ${s.roomNumber}` : ''})`).join('، ')}.`
      : ` مفيش تحصيلات مجدولة ليه في الفترة من ${range}.`;
  const payLaterText =
    payLaterDue > 0.005
      ? ` منها ${fmtMoney(payLaterDue, base)} دفع آجل (ضيف موثوق) من غير تاريخ محدد — للمتابعة مع الإدارة، مش للتحصيل اليومي.`
      : '';
  const warn = unconverted.size > 0 ? ` تنبيه: فيه مبالغ بعملة (${[...unconverted].join('، ')}) من غير سعر صرف محفوظ — ما دخلتش في الإجمالي.` : '';
  return {
    answer:
      `الضيف ${rich.guestName} (${guest.code}) عليه إجمالي ${fmtMoney(totalDue, base)} (تقدير من حسابه الحالي).${schedText}${payLaterText}${warn}`,
    rich,
    sources
  };
}
