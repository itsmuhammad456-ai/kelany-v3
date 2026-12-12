import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency, storedRateOrNull } from './fxService.ts';
import {
  daysBetween,
  propertyTimezone,
  todayInPropertyTimezone,
  utcTimestampToTimezoneDate
} from './collectionService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import {
  daysAr,
  getPendingAgingSettings,
  pendingOperationLabel
} from './pendingAgingService.ts';
import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';


/**
 * Anomaly / attention alerts for the Kelany assistant (read-only).
 *
 * «فيه حاجة غلط؟» / «إيه اللي محتاج انتباه؟» / «نبّهني» — one list
 * from live data, most severe first, calm («كل حاجة تمام») when clean.
 *
 * Every rule reuses the page's OWN source — never a parallel
 * definition that could drift:
 * - Odd price: stays.nightly_rate vs the effective base rate
 *   `COALESCE(rooms.base_rate_override, room_types.base_rate)`,
 *   rate-plan adjusted exactly like reservationService
 *   (`fixed_rate ?? base * multiplier`), converted to the booking
 *   currency at the latest STORED rate (skip when no rate is known —
 *   never convert 1:1); plus pending RATE_OVERRIDE approvals, whose
 *   payload carries requestedNightlyRate vs baseNightlyRate.
 *   Suite-split stays are skipped (`stays.suite_id IS NOT NULL`):
 *   a split rate is not a room price.
 * - Duplicate payment: payments INBOUND, APPROVED/PENDING_APPROVAL,
 *   last 30 days, grouped in JS by the CAIRO date (SQLite `date()` is
 *   UTC and would split one Cairo day across two UTC dates).
 * - Dirty room: rooms.hk_status = 'DIRTY' — the housekeeping board's
 *   own status — plus the oldest OPEN housekeeping task's created_at
 *   as the "dirty since" date. A DIRTY room with no open task has no
 *   date and is NOT flagged (no alarm without evidence).
 * - Pending aging: approval_requests PENDING_APPROVAL at/after the
 *   pending-aging service's own tier-2 threshold (settings-driven,
 *   default 5 days; off when aging is disabled or tier2 = 0), same
 *   property-timezone age as the escalation.
 * - No payment before arrival: stays CONFIRMED arriving within 3
 *   days, booking deposit_expected > 0, booking created before today,
 *   zero recorded payments, collection_mode ≠ CHANNEL_COLLECTED.
 *   Check-in is NOT conditional on payment in this hotel, so a
 *   FULL-schedule arrival with no deposit is normal business and is
 *   deliberately NOT flagged — only a deposit that was expected
 *   before arrival and never recorded.
 * - Unusual expense: APPROVED expenses this month per category vs the
 *   average of the prior 3 months that have data (≥1 prior month);
 *   flag when > 2× the average AND > 1000 in base currency.
 *
 * Permissions mirror the collections + briefing rules:
 * - Gate: board gate (frontdesk.operate / reservations.view /
 *   dashboard.view) OR housekeeping.view OR approvals.view. Without
 *   any of them the answer is refused.
 * - See-all: approvals.view. Without it, booking-linked rules are
 *   scoped to bookings the user created (pending-aging to requests
 *   they recorded — same as the briefing's own-only approvals).
 * - Dirty rooms need housekeeping.view (or see-all) — the briefing's
 *   housekeeping gate. Unusual expenses are see-all only.
 *
 * The assistant executes nothing: alerts only, never an action.
 */

export type AlertSeverity = 'high' | 'medium' | 'low';

export type AlertRule =
  | 'odd_price'
  | 'duplicate_payment'
  | 'dirty_room'
  | 'pending_aging'
  | 'no_payment_arrival'
  | 'unusual_expense';

export interface AlertItem {
  rule: AlertRule;
  severity: AlertSeverity;
  title: string;
  /** Full Arabic sentence, numbers included (the handler reuses it verbatim). */
  text: string;
  amount?: number;
  currency?: string;
  /** Record id shown with the alert (booking / request / payment / room / category). */
  ref: string;
  /** Page to open for this alert (a valid RouteKey on the client). */
  linkRoute: string;
  linkLabel: string;
  ageDays?: number;
  deviationPct?: number;
  roomNumber?: string;
  bookingNumber?: string;
}

export interface AlertsRich {
  kind: 'alerts';
  date: string;
  dateLabel: string;
  baseCurrency: string;
  /** True when the answer is scoped to the user's own bookings/requests. */
  ownOnly: boolean;
  /** Total alerts before the cap. */
  total: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  /** Most severe first (capped at 10). */
  items: AlertItem[];
  /** Sections the caller could see (bookings / housekeeping / expenses). */
  sections: string[];
}

const MAX_ITEMS = 10;
/** A nightly rate is "far" from base when it deviates by more than this. */
const ODD_PRICE_DEVIATION = 0.25;
/** At/above this deviation an odd price is high severity, below it medium. */
const ODD_PRICE_HIGH = 0.4;
/** A dirty room is high severity at/above this age in days. */
const DIRTY_HIGH_DAYS = 7;
/** Arrival window for the no-payment alert, in days from today. */
const NO_PAYMENT_WINDOW_DAYS = 3;
/** An expense category "jumped" when this month exceeds this multiple of its prior average. */
const EXPENSE_JUMP_MULTIPLE = 2;
/** …and the month total must also exceed this in base currency (noise floor). */
const EXPENSE_MIN_BASE = 1000;

const RULE_TITLES: Record<AlertRule, string> = {
  odd_price: 'سعر غريب',
  duplicate_payment: 'دفعة مكررة محتملة',
  dirty_room: 'غرفة متسخة منذ أيام',
  pending_aging: 'معاملة معلقة منذ أيام',
  no_payment_arrival: 'حجز بلا أي دفعة والوصول قريب',
  unusual_expense: 'مصروف غير عادي'
};

const LINK_LABELS: Record<string, string> = {
  reservations: 'الحجوزات',
  housekeeping: 'النظافة',
  approvals: 'مركز الموافقات',
  expenses: 'المصروفات'
};

/** The board gate — same as the daily briefing's board sections. */
export function canSeeAlerts(user: AuthUser): boolean {
  return (
    user.permissions.includes('frontdesk.operate') ||
    user.permissions.includes('reservations.view') ||
    user.permissions.includes('dashboard.view') ||
    user.permissions.includes('housekeeping.view') ||
    user.permissions.includes('approvals.view')
  );
}

/** Manager sees all; a receptionist sees only bookings/requests of his own. */
export function alertsSeeAll(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

/** Money as «1,000.00 EGP» — same rendering as the assistant's fmtMoney. */
function fmt(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function monthShift(ym: string, delta: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const SEVERITY_RANK: Record<AlertSeverity, number> = { high: 0, medium: 1, low: 2 };

function sortAlerts(items: AlertItem[]): AlertItem[] {
  return [...items].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (b.ageDays ?? -1) - (a.ageDays ?? -1) ||
      (b.amount ?? 0) - (a.amount ?? 0)
  );
}

interface StayPriceRow {
  stay_id: number;
  nightly_rate: number;
  check_in_date: string;
  check_out_date: string;
  rate_plan_id: number | null;
  booking_number: string;
  currency: string;
  created_by: number;
  room_number: string;
  base_rate: number;
  fixed_rate: number | null;
  multiplier: number | null;
  guest_name: string;
}

async function oddPriceFromStays(db: Db, pid: number, today: string, base: string, seeAll: boolean, userId: number): Promise<AlertItem[]> {
  const rows = await db
    .prepare(
      `SELECT s.id AS stay_id, s.nightly_rate, s.check_in_date, s.check_out_date, s.rate_plan_id,
              b.booking_number, b.currency, b.created_by,
              r.room_number, COALESCE(r.base_rate_override, rt.base_rate) AS base_rate,
              rp.fixed_rate, rp.multiplier,
              COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       JOIN room_types rt ON rt.id = s.room_type_id
       JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN rate_plans rp ON rp.id = s.rate_plan_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN')
         AND s.check_out_date >= ? AND s.suite_id IS NULL
         AND b.status NOT IN ('CANCELLED','NO_SHOW')
       ORDER BY s.check_in_date ASC`
    )
    .all(pid, today) as unknown as StayPriceRow[];
  const out: AlertItem[] = [];
  for (const r of rows) {
    if (!seeAll && Number(r.created_by) !== userId) continue;
    // Rate-plan adjusted base, exactly like reservationService: a fixed
    // plan rate replaces the base, a multiplier scales it.
    let effBase = Number(r.base_rate || 0);
    if (r.fixed_rate !== null && r.fixed_rate !== undefined) effBase = Number(r.fixed_rate);
    else if (r.multiplier !== null && r.multiplier !== undefined) effBase = roundMoney(effBase * Number(r.multiplier));
    if (!(effBase > 0)) continue;
    const cur = String(r.currency || base).toUpperCase();
    let effInBooking = effBase;
    if (cur !== base.toUpperCase()) {
      const rate = await storedRateOrNull(db, pid, base, cur);
      if (rate === null) continue; // no stored rate — never convert 1:1
      effInBooking = roundMoney(effBase * rate);
    }
    const nightly = Number(r.nightly_rate || 0);
    const deviation = Math.abs(nightly - effInBooking) / effInBooking;
    if (!(deviation > ODD_PRICE_DEVIATION)) continue;
    const pct = Math.round(deviation * 100);
    const dir = nightly < effInBooking ? 'أقل من السعر الأساسي' : 'أعلى من السعر الأساسي';
    out.push({
      rule: 'odd_price',
      severity: deviation >= ODD_PRICE_HIGH ? 'high' : 'medium',
      title: RULE_TITLES.odd_price,
      text: `سعر غريب: غرفة ${r.room_number} — الحجز ${r.booking_number} (${r.guest_name}) — الليلة ${fmt(nightly, cur)} مقابل السعر الأساسي ${fmt(effInBooking, cur)} (${dir} بنسبة ${pct}%).`,
      amount: nightly,
      currency: cur,
      ref: String(r.booking_number),
      linkRoute: 'reservations',
      linkLabel: LINK_LABELS.reservations,
      deviationPct: pct,
      roomNumber: String(r.room_number),
      bookingNumber: String(r.booking_number)
    });
  }
  return out;
}

interface RateOverrideRow {
  request_number: string;
  amount: number;
  currency: string;
  payload_json: string | null;
  requested_by: number;
  booking_number: string | null;
  guest_name: string;
}

async function oddPriceFromOverrides(db: Db, pid: number, seeAll: boolean, userId: number): Promise<AlertItem[]> {
  const rows = await db
    .prepare(
      `SELECT ar.request_number, ar.amount, ar.currency, ar.payload_json, ar.requested_by,
              b.booking_number, COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM approval_requests ar
       LEFT JOIN bookings b ON b.id = ar.booking_id
       LEFT JOIN guests g ON g.id = ar.guest_id
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL' AND ar.operation_type = 'RATE_OVERRIDE'
       ORDER BY ar.requested_at ASC`
    )
    .all(pid) as unknown as RateOverrideRow[];
  const out: AlertItem[] = [];
  for (const r of rows) {
    if (!seeAll && Number(r.requested_by) !== userId) continue;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const req = Number(payload.requestedNightlyRate ?? 0);
    const baseRate = Number(payload.baseNightlyRate ?? 0);
    if (!(req > 0) || !(baseRate > 0)) continue;
    const deviation = Math.abs(req - baseRate) / baseRate;
    if (!(deviation > ODD_PRICE_DEVIATION)) continue;
    const pct = Math.round(deviation * 100);
    const cur = String(r.currency || 'EGP');
    out.push({
      rule: 'odd_price',
      severity: 'medium',
      title: RULE_TITLES.odd_price,
      text: `تجاوز سعر بانتظار القرار: الحجز ${r.booking_number || ''} (${r.guest_name}) — الليلة المطلوبة ${fmt(req, cur)} مقابل السعر الأساسي ${fmt(baseRate, cur)} (فرق ${pct}%) — الطلب ${r.request_number}.`,
      amount: req,
      currency: cur,
      ref: String(r.request_number),
      linkRoute: 'approvals',
      linkLabel: LINK_LABELS.approvals,
      deviationPct: pct,
      bookingNumber: r.booking_number ? String(r.booking_number) : undefined
    });
  }
  return out;
}

interface PaymentRow {
  id: number;
  payment_number: string;
  amount: number;
  currency: string;
  created_at: string;
  booking_id: number;
  guest_id: number | null;
  booking_number: string;
  created_by: number;
  primary_guest_id: number;
  guest_name: string;
}

async function duplicatePayments(db: Db, pid: number, tz: string, seeAll: boolean, userId: number): Promise<AlertItem[]> {
  const rows = await db
    .prepare(
      `SELECT p.id, p.payment_number, p.amount, p.currency, p.created_at, p.booking_id, p.guest_id,
              b.booking_number, b.created_by, b.primary_guest_id,
              COALESCE(g2.full_name_ar, g2.full_name, g.full_name_ar, g.full_name, '') AS guest_name
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       LEFT JOIN guests g ON g.id = p.guest_id
       LEFT JOIN guests g2 ON g2.id = b.primary_guest_id
       WHERE p.property_id = ? AND p.direction = 'INBOUND'
         AND p.status IN ('APPROVED','PENDING_APPROVAL')
         AND p.created_at >= ?
       ORDER BY p.created_at ASC`
    )
    .all(pid, addDaysISO(formatDateISO(), -32)) as unknown as PaymentRow[];
  const groups = new Map<string, PaymentRow[]>();
  for (const p of rows) {
    const guestKey = Number(p.guest_id ?? p.primary_guest_id);
    const day = utcTimestampToTimezoneDate(String(p.created_at), tz) || String(p.created_at).slice(0, 10);
    const key = `${guestKey}|${Number(p.amount)}|${String(p.currency).toUpperCase()}|${day}`;
    const g = groups.get(key) || [];
    g.push(p);
    groups.set(key, g);
  }
  const out: AlertItem[] = [];
  const dupGroups = [...groups.values()].filter((g) => g.length > 1).sort((a, b) => String(b[0].created_at).localeCompare(String(a[0].created_at)));
  for (const g of dupGroups.slice(0, 5)) {
    // A receptionist sees a group only when EVERY booking in it is his
    // own — otherwise the group would leak another receptionist's
    // booking numbers into his answer.
    if (!seeAll && !g.every((p) => Number(p.created_by) === userId)) continue;
    const first = g[0];
    const day = utcTimestampToTimezoneDate(String(first.created_at), tz) || String(first.created_at).slice(0, 10);
    const cur = String(first.currency || 'EGP');
    const payNums = g.map((p) => String(p.payment_number)).join('، ');
    const bkNums = [...new Set(g.map((p) => String(p.booking_number)))].join('، ');
    out.push({
      rule: 'duplicate_payment',
      severity: 'medium',
      title: RULE_TITLES.duplicate_payment,
      text: `دفعة مكررة محتملة: ${first.guest_name} دفع ${fmt(Number(first.amount), cur)} ${g.length} مرات في ${day} — ${payNums} على الحجز ${bkNums}. قد يكون إدخالًا مكررًا — راجع الإيصالات.`,
      amount: Number(first.amount),
      currency: cur,
      ref: String(first.payment_number),
      linkRoute: 'reservations',
      linkLabel: LINK_LABELS.reservations,
      bookingNumber: String(first.booking_number)
    });
  }
  return out;
}

async function dirtyRooms(db: Db, pid: number, today: string, tz: string): Promise<AlertItem[]> {
  const rooms = await db
    .prepare(
      `SELECT room_number, id FROM rooms WHERE property_id = ? AND is_active AND hk_status = 'DIRTY' ORDER BY room_number`
    )
    .all(pid) as Array<{ room_number: string; id: number }>;
  const out: AlertItem[] = [];
  for (const room of rooms) {
    const task = await db
      .prepare(
        `SELECT MIN(created_at) AS first_created FROM housekeeping_tasks
         WHERE property_id = ? AND room_id = ?
           AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
      )
      .get(pid, room.id) as { first_created: string | null } | undefined;
    if (!task || !task.first_created) continue; // no date — no alarm
    const since = utcTimestampToTimezoneDate(String(task.first_created), tz);
    if (!since) continue;
    const ageDays = daysBetween(since, today);
    if (ageDays < 3) continue;
    out.push({
      rule: 'dirty_room',
      severity: ageDays >= DIRTY_HIGH_DAYS ? 'high' : 'medium',
      title: RULE_TITLES.dirty_room,
      text: `غرفة ${room.room_number} متسخة منذ ${daysAr(ageDays)} — لم تُنظَّف بعد.`,
      ref: String(room.room_number),
      linkRoute: 'housekeeping',
      linkLabel: LINK_LABELS.housekeeping,
      ageDays,
      roomNumber: String(room.room_number)
    });
  }
  return out;
}

interface PendingRow {
  request_number: string;
  operation_type: string;
  amount: number;
  currency: string;
  requested_at: string;
  requested_by: number;
  requester_name: string;
  booking_number: string | null;
}

async function pendingAging(db: Db, pid: number, today: string, tz: string, base: string, seeAll: boolean, userId: number): Promise<AlertItem[]> {
  const settings = await getPendingAgingSettings(db, pid);
  if (!settings.enabled || settings.tier2Days <= 0) return [];
  const rows = await db
    .prepare(
      `SELECT ar.request_number, ar.operation_type, ar.amount, ar.currency, ar.requested_at, ar.requested_by,
              COALESCE(u.full_name, '') AS requester_name, b.booking_number
       FROM approval_requests ar
       LEFT JOIN users u ON u.id = ar.requested_by
       LEFT JOIN bookings b ON b.id = ar.booking_id
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL'
       ORDER BY ar.requested_at ASC`
    )
    .all(pid) as unknown as PendingRow[];
  const out: AlertItem[] = [];
  for (const r of rows) {
    if (!seeAll && Number(r.requested_by) !== userId) continue;
    const reqDate = utcTimestampToTimezoneDate(String(r.requested_at), tz);
    if (!reqDate) continue;
    const ageDays = daysBetween(reqDate, today);
    if (ageDays < settings.tier2Days) continue;
    const cur = String(r.currency || base);
    out.push({
      rule: 'pending_aging',
      severity: 'high',
      title: RULE_TITLES.pending_aging,
      text: `معاملة معلقة منذ ${daysAr(ageDays)}: ${pendingOperationLabel(r.operation_type)} بقيمة ${fmt(Number(r.amount || 0), cur)} — الطلب ${r.request_number}${r.requester_name ? ` (سجّلها ${r.requester_name})` : ''} — تحتاج قرار مدير.`,
      amount: Number(r.amount || 0),
      currency: cur,
      ref: String(r.request_number),
      linkRoute: 'approvals',
      linkLabel: LINK_LABELS.approvals,
      ageDays,
      bookingNumber: r.booking_number ? String(r.booking_number) : undefined
    });
  }
  return out;
}

interface ArrivalRow {
  booking_id: number;
  booking_number: string;
  deposit_expected: number;
  currency: string;
  created_by: number;
  created_at: string;
  stay_mode: string | null;
  booking_mode: string | null;
  check_in_date: string;
  room_number: string;
  guest_name: string;
}

async function noPaymentArrivals(db: Db, pid: number, today: string, tz: string, seeAll: boolean, userId: number): Promise<AlertItem[]> {
  const lastDay = addDaysISO(today, NO_PAYMENT_WINDOW_DAYS);
  const rows = await db
    .prepare(
      `SELECT b.id AS booking_id, b.booking_number, b.deposit_expected, b.currency, b.created_by, b.created_at,
              s.collection_mode AS stay_mode, b.collection_mode AS booking_mode,
              s.check_in_date, r.room_number,
              COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.status = 'CONFIRMED'
         AND s.check_in_date >= ? AND s.check_in_date <= ?
         AND b.status = 'CONFIRMED' AND b.deposit_expected > 0
       ORDER BY s.check_in_date ASC, r.room_number ASC`
    )
    .all(pid, today, lastDay) as unknown as ArrivalRow[];
  // One alert per booking (a multi-room booking lists its rooms once).
  const byBooking = new Map<number, ArrivalRow[]>();
  for (const r of rows) {
    const list = byBooking.get(r.booking_id) || [];
    list.push(r);
    byBooking.set(r.booking_id, list);
  }
  const out: AlertItem[] = [];
  for (const [, stays] of byBooking) {
    const first = stays[0];
    if (!seeAll && Number(first.created_by) !== userId) continue;
    if (stays.some((s) => s.stay_mode === 'CHANNEL_COLLECTED' || s.booking_mode === 'CHANNEL_COLLECTED')) continue;
    const createdDate = utcTimestampToTimezoneDate(String(first.created_at), tz) || String(first.created_at).slice(0, 10);
    if (createdDate >= today) continue; // created today — the recorder still has today to record the deposit
    const paid = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM payments WHERE property_id = ? AND booking_id = ? AND status IN ('APPROVED','PENDING_APPROVAL')`
      )
      .get(pid, first.booking_id) as { n: number };
    if (Number(paid.n) > 0) continue;
    const rooms = [...new Set(stays.map((s) => String(s.room_number)))];
    const checkIn = String(first.check_in_date);
    const severity: AlertSeverity = checkIn <= addDaysISO(today, 1) ? 'high' : 'medium';
    const cur = String(first.currency || 'EGP');
    const roomsPart = rooms.length > 1 ? `غرف ${rooms.join('، ')}` : `غرفة ${rooms[0]}`;
    out.push({
      rule: 'no_payment_arrival',
      severity,
      title: RULE_TITLES.no_payment_arrival,
      text: `حجز بلا أي دفعة والوصول ${checkIn === today ? 'النهاردة' : checkIn === addDaysISO(today, 1) ? 'بكرة' : `يوم ${checkIn}`}: ${roomsPart} — ${first.guest_name} — الحجز ${first.booking_number} — كان متوقعًا عربون ${fmt(Number(first.deposit_expected || 0), cur)} ولم يُسجَّل أي دفع.`,
      amount: Number(first.deposit_expected || 0),
      currency: cur,
      ref: String(first.booking_number),
      linkRoute: 'reservations',
      linkLabel: LINK_LABELS.reservations,
      roomNumber: rooms[0],
      bookingNumber: String(first.booking_number)
    });
  }
  return out;
}

interface ExpenseMonthRow {
  category_id: number;
  category_name: string;
  currency: string;
  expense_date: string;
  total: number;
}

async function unusualExpenses(db: Db, pid: number, today: string, base: string): Promise<AlertItem[]> {
  const thisMonth = today.slice(0, 7);
  const fromMonth = monthShift(thisMonth, -3);
  const rows = await db
    .prepare(
      `SELECT ec.id AS category_id, ec.name_ar AS category_name, e.currency,
              e.expense_date AS expense_date, COALESCE(SUM(e.amount), 0) AS total
       FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id
       WHERE e.property_id = ? AND e.status = 'APPROVED'
         AND e.expense_date >= ? AND e.expense_date < ?
       GROUP BY ec.id, e.currency, e.expense_date
       ORDER BY e.expense_date ASC`
    )
    .all(pid, `${fromMonth}-01`, `${monthShift(thisMonth, 1)}-01`) as unknown as ExpenseMonthRow[];
  const byCat = new Map<string, { name: string; currency: string; months: Map<string, number> }>();
  for (const r of rows) {
    const key = `${r.category_id}|${String(r.currency).toUpperCase()}`;
    const entry = byCat.get(key) || { name: String(r.category_name), currency: String(r.currency).toUpperCase(), months: new Map<string, number>() };
    entry.months.set(String(r.expense_date).slice(0, 7), Number(r.total || 0));
    byCat.set(key, entry);
  }
  const out: AlertItem[] = [];
  for (const entry of byCat.values()) {
    const thisTotal = entry.months.get(thisMonth);
    if (thisTotal === undefined || !(thisTotal > 0)) continue;
    const priors: number[] = [];
    for (let d = 1; d <= 3; d += 1) {
      const v = entry.months.get(monthShift(thisMonth, -d));
      if (v !== undefined && v > 0) priors.push(v);
    }
    if (priors.length === 0) continue; // no baseline — cannot judge
    const avg = priors.reduce((s, v) => s + v, 0) / priors.length;
    if (!(thisTotal > EXPENSE_JUMP_MULTIPLE * avg)) continue;
    // Noise floor, in base currency.
    let thisBase = thisTotal;
    if (entry.currency !== base.toUpperCase()) {
      const rate = await storedRateOrNull(db, pid, entry.currency, base);
      if (rate === null) continue;
      thisBase = roundMoney(thisTotal * rate);
    }
    if (!(thisBase > EXPENSE_MIN_BASE)) continue;
    const ratio = Math.round((thisTotal / avg) * 10) / 10;
    out.push({
      rule: 'unusual_expense',
      severity: 'medium',
      title: RULE_TITLES.unusual_expense,
      text: `مصروف غير عادي: فئة «${entry.name}» هذا الشهر ${fmt(thisTotal, entry.currency)} مقابل متوسط ${fmt(avg, entry.currency)} في الأشهر الماضية (×${ratio}).`,
      amount: roundMoney(thisTotal),
      currency: entry.currency,
      ref: entry.name,
      linkRoute: 'expenses',
      linkLabel: LINK_LABELS.expenses
    });
  }
  return out;
}

/**
 * The alerts answer for today (property timezone). Returns null when
 * the caller may not see any section — the handler refuses then.
 * Otherwise always returns a payload, even when nothing is wrong.
 */
export async function getAlertsAnswer(db: Db, user: AuthUser): Promise<AlertsRich | null> {
  if (!canSeeAlerts(user)) return null;
  const pid = user.propertyId;
  const baseCurrency = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const tz = await propertyTimezone(db, pid);
  const seeAll = alertsSeeAll(user);
  const canBoard =
    user.permissions.includes('frontdesk.operate') ||
    user.permissions.includes('reservations.view') ||
    user.permissions.includes('dashboard.view');
  const canHk = user.permissions.includes('housekeeping.view') || seeAll;

  const sections: string[] = [];
  const all: AlertItem[] = [];
  if (canBoard) {
    sections.push('bookings');
    all.push(...await oddPriceFromStays(db, pid, today, baseCurrency, seeAll, user.id));
    all.push(...await oddPriceFromOverrides(db, pid, seeAll, user.id));
    all.push(...await duplicatePayments(db, pid, tz, seeAll, user.id));
    all.push(...await pendingAging(db, pid, today, tz, baseCurrency, seeAll, user.id));
    all.push(...await noPaymentArrivals(db, pid, today, tz, seeAll, user.id));
  }
  if (canHk) {
    sections.push('housekeeping');
    all.push(...await dirtyRooms(db, pid, today, tz));
  }
  if (seeAll) {
    sections.push('expenses');
    all.push(...await unusualExpenses(db, pid, today, baseCurrency));
  }

  const sorted = sortAlerts(all);
  return {
    kind: 'alerts',
    date: today,
    dateLabel: formatDateAr(today),
    baseCurrency,
    ownOnly: !seeAll,
    total: sorted.length,
    highCount: sorted.filter((i) => i.severity === 'high').length,
    mediumCount: sorted.filter((i) => i.severity === 'medium').length,
    lowCount: sorted.filter((i) => i.severity === 'low').length,
    items: sorted.slice(0, MAX_ITEMS),
    sections
  };
}
