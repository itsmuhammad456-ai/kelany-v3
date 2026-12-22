import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { getBaseCurrency, getSetting, sumInBaseCurrency } from './fxService.ts';
import { getBookingFinancialSummary, getBookingFinancialSummaries, normalizePaymentSchedule, clampReminderInterval } from './reservationService.ts';
import type { PaymentSchedule } from './reservationService.ts';

/**
 * Daily collection reminders — the computation core.
 *
 * Real case: a guest books 4 days and pays DAY BY DAY.
 *
 * MONEY RULES (no loopholes):
 * - Installments are per-night amounts: the stay's room total
 *   (total_room_amount, booking currency) split across its nights,
 *   remainder on the last night. Half-day / services / buffet are NOT
 *   installments — they live in the booking's balance due.
 * - Approved, settled payments only reduce the OFFICIAL due
 *   (getBookingFinancialSummary.balanceDue — the same source as the
 *   booking card). Pending-approval payments NEVER reduce the official
 *   due — BUT they DO count as paid on the guest's account (guestDue):
 *   a recorded payment the guest already handed over must not be
 *   collected a second time. FIFO: approved net paid is allocated to the
 *   earliest unpaid installments first, then pending-approval money
 *   allocates FIFO over what approved money did not cover. A row fully
 *   covered by pending moves to `pendingRows` (manager-visible, no
 *   reminder); a partially covered row stays with its dueToday/overdue
 *   REDUCED to the uncovered remainder.
 * - due_today = today's installment minus approved payments not already
 *   allocated to earlier installments, minus pending covering it. Past
 *   unpaid installments = overdue. Both are capped by the booking's real
 *   GUEST due (discounts respected; a fully-paid booking shows 0 even if
 *   an installment looks unpaid in isolation).
 * - Channel-collected stays are excluded (the channel owes, not the
 *   guest). Trusted / pay-later bookings are excluded from the
 *   receptionist rows — they become a MANAGER follow-up instead, but
 *   their balance stays in the monitor's remaining total.
 *
 * "Today" is the HOTEL date (property timezone, Africa/Cairo default),
 * the same convention as the notification digests. "Collected today"
 * matches payments by their UTC created_at converted into the property
 * timezone, so a payment at 01:00 Cairo counts for the Cairo day.
 */

export type { PaymentSchedule } from './reservationService.ts';
export { normalizePaymentSchedule, clampReminderInterval } from './reservationService.ts';

/** Management frequency setting: how many times the window appears. */
export type CollectionFrequency = { mode: 'day' | 'shift'; times: number; raw: string };

export async function getCollectionReminderFrequency(db: Db, propertyId: number): Promise<CollectionFrequency> {
  const raw = (await getSetting(db, propertyId, 'collection_reminder_frequency', 'day2')).trim();
  const m = /^(day|shift)([123])$/.exec(raw);
  if (!m) return { mode: 'day', times: 2, raw: 'day2' };
  return { mode: m[1] as 'day' | 'shift', times: Number(m[2]), raw };
}

export const COLLECTION_FREQUENCY_OPTIONS: Array<{ value: string; labelAr: string; labelEn: string }> = [
  { value: 'day1', labelAr: 'مرة في اليوم', labelEn: 'Once per day' },
  { value: 'day2', labelAr: 'مرتين في اليوم', labelEn: 'Twice per day' },
  { value: 'day3', labelAr: '٣ مرات في اليوم', labelEn: '3 times per day' },
  { value: 'shift1', labelAr: 'مرة كل وردية', labelEn: 'Once per shift' },
  { value: 'shift2', labelAr: 'مرتين كل وردية', labelEn: 'Twice per shift' }
];

export function collectionFrequencyLabel(raw: string, lang: 'ar' | 'en'): string {
  const opt = COLLECTION_FREQUENCY_OPTIONS.find((o) => o.value === raw);
  if (!opt) return lang === 'ar' ? 'مرتين في اليوم' : 'Twice per day';
  return lang === 'ar' ? opt.labelAr : opt.labelEn;
}

export async function todayInPropertyTimezone(db: Db, propertyId: number): Promise<string> {
  const prop = await db.prepare('SELECT timezone FROM properties WHERE id = ?').get(propertyId) as
    | { timezone: string }
    | undefined;
  const timezone = prop?.timezone || 'Africa/Cairo';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export async function propertyTimezone(db: Db, propertyId: number): Promise<string> {
  const prop = await db.prepare('SELECT timezone FROM properties WHERE id = ?').get(propertyId) as
    | { timezone: string }
    | undefined;
  return prop?.timezone || 'Africa/Cairo';
}

/** UTC 'YYYY-MM-DD HH:MM:SS' -> calendar date in the given timezone. */
export function utcTimestampToTimezoneDate(utcTs: string, timezone: string): string {
  const d = new Date(`${utcTs.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function daysBetween(a: string, b: string): number {
  const da = new Date(`${a}T12:00:00Z`).getTime();
  const db = new Date(`${b}T12:00:00Z`).getTime();
  return Math.round((db - da) / 86400000);
}

/** Split a total across N nights: equal shares, remainder on the last night. */
export function splitAcrossNights(total: number, nights: number): number[] {
  if (nights <= 0) return [];
  const per = Math.floor((Math.round(total * 100) / nights) * 1) / 100;
  const amounts = Array.from({ length: nights }, () => per);
  const remainder = roundMoney(total - per * nights);
  amounts[amounts.length - 1] = roundMoney(amounts[amounts.length - 1] + remainder);
  return amounts;
}

export interface CollectionRow {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  currency: string;
  schedule: PaymentSchedule;
  /** Amount due for today's installment (booking currency). */
  dueToday: number;
  /** Unpaid installments whose day already passed (booking currency). */
  overdue: number;
  /** dueToday + overdue. */
  totalDue: number;
  /** Amount of dueToday+overdue already covered by pending-approval
      payments (guest view — paid on the guest's account, awaiting
      internal confirmation). 0 when nothing is pending. */
  pendingAmount: number;
  /** Days since the earliest unpaid installment (0 = not overdue). */
  daysLate: number;
  /** Whole-booking balance due (approved only) — the official cap. */
  balanceDue: number;
  checkInDate: string;
  checkOutDate: string;
  /** Date of the earliest unpaid installment, '' when none. */
  earliestUnpaidDate: string;
  remindable: boolean;
  lastReminderAt: string | null;
  intervalDays: number;
  payLater: boolean;
  payLaterNote: string;
}

export interface FollowUpRow {
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  currency: string;
  schedule: PaymentSchedule;
  balanceDue: number;
  /** Amount of the balance already covered by pending-approval payments
      (guest view — paid on the guest's account, awaiting confirmation). */
  pendingAmount: number;
  checkInDate: string;
  checkOutDate: string;
  payLaterNote: string;
}

export interface CollectionsResult {
  date: string;
  baseCurrency: string;
  /** Receptionist rows: remindable due-today + ALL overdue, never trusted. */
  rows: CollectionRow[];
  overdueRows: CollectionRow[];
  /** Rows whose dueToday+overdue is FULLY covered by pending-approval
      payments: dueToday/overdue here are the COVERED amounts and
      pendingAmount is their sum. They are in NEITHER rows nor
      overdueRows — no reminder, no window count — but the manager still
      sees them (and the monitor's pendingAwaitingConfirmation). */
  pendingRows: CollectionRow[];
  /** Every collection row BEFORE the receptionist remindable filter
      (due-today rows that already showed once today are still due).
      The daily briefing lists from here so its headline (monitor
      expectedToday, computed over all rows) and its detail list can
      never disagree. */
  allRows: CollectionRow[];
  /** Trusted / pay-later bookings with a balance — manager follow-up only. */
  followUpRows: FollowUpRow[];
  monitor: {
    expectedToday: number;
    collectedToday: number;
    remaining: number;
    overdueTotal: number;
    overdueCount: number;
    dueTodayCount: number;
    followUpCount: number;
    /** Base-currency sum of the official due covered by pending-approval
        payments across in-scope bookings (guest view — NOT collected). */
    pendingAwaitingConfirmation: number;
    /** In-scope bookings with a pending-covered amount. */
    pendingCount: number;
    unconvertedCurrencies: string[];
  };
  frequency: CollectionFrequency;
}

interface StayRow {
  id: number;
  booking_id: number;
  check_in_date: string;
  check_out_date: string;
  total_room_amount: number;
  status: string;
  room_number: string;
  booking_number: string;
  currency: string;
  payment_schedule: string;
  reminder_interval_days: number;
  last_reminder_at: string | null;
  pay_later: number;
  pay_later_note: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
}

export async function computeCollections(
  db: Db,
  propertyId: number,
  todayOverride?: string,
  opts?: { createdBy?: number }
): Promise<CollectionsResult> {
  const today = todayOverride || await todayInPropertyTimezone(db, propertyId);
  const baseCurrency = await getBaseCurrency(db, propertyId);
  const timezone = await propertyTimezone(db, propertyId);
  const frequency = await getCollectionReminderFrequency(db, propertyId);

  // Optional scope: a receptionist sees only bookings HE created
  // (created_by = me) — the same own-only rule as the pending-approval
  // visibility (approvals.view gates see-all). Everything below flows
  // from this stays query, so scoped monitor totals can never disagree
  // with the scoped rows. A manager calls without the scope and sees
  // all. bookings.created_by is nullable: NULL means nobody's booking
  // (hidden from receptionists, visible to managers) — the safe
  // direction, never a leak.
  const scoped = opts?.createdBy != null;
  const stays = await db
    .prepare(
      `SELECT s.id, s.booking_id, s.check_in_date, s.check_out_date, s.total_room_amount, s.status,
              r.room_number, b.booking_number, b.currency, b.payment_schedule,
              b.reminder_interval_days, b.last_reminder_at, b.pay_later, b.pay_later_note,
              g.full_name, g.full_name_ar, g.phone
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED', 'CHECKED_IN')
         AND b.payment_schedule IN ('PER_DAY', 'DEPOSIT_BALANCE')
         AND s.collection_mode != 'CHANNEL_COLLECTED'
         ${scoped ? 'AND b.created_by = ?' : ''}
       ORDER BY r.room_number ASC`
    )
    .all(propertyId, ...(scoped ? [opts.createdBy as number] : [])) as unknown as StayRow[];

  // Booking-level money, cached: approved-only summary, the same source
  // as the booking card — pending payments never reduce the OFFICIAL due
  // (balanceDue), but they do reduce the GUEST due (guestDue).
  const finCache = new Map<number, { netCollected: number; balanceDue: number; guestDue: number; pendingApprovalAmount: number; pendingCoveredDue: number }>();
  // Speed batch B: preload every candidate booking's financials in
  // grouped queries instead of one summary call per booking.
  for (const [bid, fin] of await getBookingFinancialSummaries(db, stays.map((s) => s.booking_id))) {
    finCache.set(bid, { netCollected: fin.netCollected, balanceDue: fin.balanceDue, guestDue: fin.guestDue, pendingApprovalAmount: fin.pendingApprovalAmount, pendingCoveredDue: fin.pendingCoveredDue });
  }
  const finFor = async (bookingId: number) => {
    const hit = finCache.get(bookingId);
    if (hit) return hit;
    const fin = await getBookingFinancialSummary(db, bookingId);
    const v = { netCollected: fin.netCollected, balanceDue: fin.balanceDue, guestDue: fin.guestDue, pendingApprovalAmount: fin.pendingApprovalAmount, pendingCoveredDue: fin.pendingCoveredDue };
    finCache.set(bookingId, v);
    return v;
  };

  const isRemindable = (lastReminderAt: string | null, intervalDays: number): boolean => {
    if (!lastReminderAt) return true;
    // Same-day: the per-booking interval throttles ACROSS days, not
    // within a day — the management window frequency governs same-day
    // repeats (e.g. 2x/day shows the same due rows twice). Without this,
    // stamping last_reminder_at on the first showing would hide the row
    // from the second showing of the same day and the frequency setting
    // could never take effect for that booking.
    if (lastReminderAt === today) return true;
    return daysBetween(lastReminderAt, today) >= clampReminderInterval(intervalDays);
  };

  // Per-booking FIFO allocation for PER_DAY stays: all installments of
  // the booking (every stay), earliest due date first, net approved paid
  // covers them in order.
  const perDayByBooking = new Map<number, StayRow[]>();
  for (const s of stays) {
    if (normalizePaymentSchedule(s.payment_schedule) !== 'PER_DAY') continue;
    const list = perDayByBooking.get(s.booking_id) || [];
    list.push(s);
    perDayByBooking.set(s.booking_id, list);
  }

  interface Inst {
    stayId: number;
    dueDate: string;
    amount: number;
    covered: number;
    /** Covered by pending-approval payments (guest view), FIFO after `covered`. */
    pendingCovered: number;
  }
  const installmentsByStay = new Map<number, Inst[]>();
  for (const [bookingId, bookingStays] of perDayByBooking) {
    const all: Inst[] = [];
    for (const s of bookingStays) {
      const nights = daysBetween(s.check_in_date, s.check_out_date);
      if (nights <= 0) continue;
      const amounts = splitAcrossNights(roundMoney(Number(s.total_room_amount || 0)), nights);
      const list: Inst[] = amounts.map((amount, i) => ({
        stayId: s.id,
        dueDate: addDaysISO(s.check_in_date, i),
        amount,
        covered: 0,
        pendingCovered: 0
      }));
      installmentsByStay.set(s.id, list);
      all.push(...list);
    }
    all.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.stayId - b.stayId));
    let remaining = Math.max(0, (await finFor(bookingId)).netCollected);
    for (const inst of all) {
      if (remaining <= 0) break;
      inst.covered = Math.min(inst.amount, roundMoney(remaining));
      remaining = roundMoney(remaining - inst.covered);
    }
    // Pending-approval money allocates FIFO AFTER approved money, over the
    // installments approved money did not cover: on the guest's account
    // the recorded payment already counts as paid, so the receptionist
    // must not be asked to collect the same night twice. `covered` stays
    // approved-only (the official view); `pendingCovered` is the guest view.
    let pendingRemaining = Math.max(0, (await finFor(bookingId)).pendingApprovalAmount);
    for (const inst of all) {
      if (pendingRemaining <= 0) break;
      const unpaid = roundMoney(Math.max(0, inst.amount - inst.covered));
      inst.pendingCovered = Math.min(unpaid, roundMoney(pendingRemaining));
      pendingRemaining = roundMoney(pendingRemaining - inst.pendingCovered);
    }
  }

  const rows: CollectionRow[] = [];
  const pendingRows: CollectionRow[] = [];
  const followUpRows: FollowUpRow[] = [];
  /** In-scope bookings for the monitor totals (see the PER_DAY note in
      the stays loop): every collection-cycle booking, even one with no
      due today, so "remaining" and "collected today" survive a cleared day. */
  const monitorBookings = new Map<number, { amount: number; currency: string }>();
  const seenFollowUpBookings = new Set<number>();

  for (const s of stays) {
    const schedule = normalizePaymentSchedule(s.payment_schedule);
    const fin = await finFor(s.booking_id);
    const balanceDue = roundMoney(fin.balanceDue);
    const intervalDays = clampReminderInterval(s.reminder_interval_days);
    const remindable = isRemindable(s.last_reminder_at, intervalDays);
    const payLater = Boolean(s.pay_later);

    // Trusted / pay-later: never a receptionist collection row. It
    // becomes a manager follow-up (balance stays real and visible).
    if (payLater) {
      if (balanceDue > 0.01 && !seenFollowUpBookings.has(s.booking_id)) {
        seenFollowUpBookings.add(s.booking_id);
        followUpRows.push({
          bookingId: s.booking_id,
          bookingNumber: s.booking_number,
          roomNumber: s.room_number,
          guestName: s.full_name || '',
          guestNameAr: s.full_name_ar || '',
          phone: s.phone || '',
          currency: s.currency,
          schedule,
          balanceDue,
          pendingAmount: roundMoney(fin.pendingCoveredDue),
          checkInDate: s.check_in_date,
          checkOutDate: s.check_out_date,
          payLaterNote: s.pay_later_note || ''
        });
      }
      continue;
    }

    let dueToday = 0;
    let overdue = 0;
    let pendingToday = 0;
    let pendingOverdue = 0;
    let earliestUnpaidDate = '';

    if (schedule === 'PER_DAY') {
      const insts = installmentsByStay.get(s.id) || [];
      // A CONFIRMED stay only joins on its arrival day (first night due
      // at arrival). A CHECKED_IN stay joins once it started.
      if (s.status === 'CONFIRMED' && s.check_in_date !== today) continue;
      if (s.status === 'CHECKED_IN' && s.check_in_date > today) continue;
      for (const inst of insts) {
        const unpaid = roundMoney(Math.max(0, inst.amount - inst.covered));
        if (unpaid <= 0.005) continue;
        const pendingCovered = roundMoney(Math.min(unpaid, inst.pendingCovered || 0));
        if (inst.dueDate < today) {
          overdue = roundMoney(overdue + unpaid);
          pendingOverdue = roundMoney(pendingOverdue + pendingCovered);
          if (!earliestUnpaidDate || inst.dueDate < earliestUnpaidDate) earliestUnpaidDate = inst.dueDate;
        } else if (inst.dueDate === today) {
          dueToday = roundMoney(dueToday + unpaid);
          pendingToday = roundMoney(pendingToday + pendingCovered);
        }
      }
    } else {
      // DEPOSIT_BALANCE: the balance falls due on checkout day; past
      // checkout day with a balance still CHECKED_IN, it is overdue.
      if (s.status !== 'CHECKED_IN') continue;
      if (balanceDue <= 0.01) continue;
      const pendingCovered = roundMoney(fin.pendingCoveredDue);
      if (s.check_out_date === today) {
        dueToday = balanceDue;
        pendingToday = pendingCovered;
      } else if (s.check_out_date < today) {
        overdue = balanceDue;
        pendingOverdue = pendingCovered;
        earliestUnpaidDate = s.check_out_date;
      } else {
        continue;
      }
    }

    // Monitor scope (not the same as rows): a PER_DAY stay that is in its
    // collection cycle stays in the monitor even on a day it has nothing
    // due — it still owes future nights, and today's collections on it
    // still count. Without this, paying the last due of the day made the
    // booking vanish from the monitor: "remaining" lost its future
    // balance and "collected today" read 0 on a day money was collected.
    // (DEPOSIT_BALANCE stays only join on/after checkout day, so they
    // never reach here with a balance and no due.) The monitor's
    // "remaining" is the GUEST due (guestDue): money already recorded as
    // pending is not still owed by the guest.
    if (schedule === 'PER_DAY') {
      monitorBookings.set(s.booking_id, { amount: roundMoney(fin.guestDue), currency: s.currency });
    }

    if (dueToday <= 0.005 && overdue <= 0.005) continue;

    // Pending-covered part of this row (guest view): it is already paid on
    // the guest's account, so it leaves dueToday/overdue — only the
    // UNCOVERED remainder is collectable. The cap is the guest due
    // (guestDue), not the official balanceDue.
    const pendingAmount = roundMoney(pendingToday + pendingOverdue);
    const overdueUncovered = roundMoney(Math.max(0, overdue - pendingOverdue));
    const dueTodayUncovered = roundMoney(Math.max(0, dueToday - pendingToday));
    let budget = roundMoney(fin.guestDue);
    const overdueCapped = Math.min(overdueUncovered, Math.max(0, budget));
    budget = roundMoney(Math.max(0, budget - overdueCapped));
    const dueTodayCapped = Math.min(dueTodayUncovered, Math.max(0, budget));

    const row: CollectionRow = {
      stayId: s.id,
      bookingId: s.booking_id,
      bookingNumber: s.booking_number,
      roomNumber: s.room_number,
      guestName: s.full_name || '',
      guestNameAr: s.full_name_ar || '',
      phone: s.phone || '',
      currency: s.currency,
      schedule,
      dueToday: roundMoney(dueTodayCapped),
      overdue: roundMoney(overdueCapped),
      totalDue: roundMoney(dueTodayCapped + overdueCapped),
      pendingAmount,
      daysLate: earliestUnpaidDate ? Math.max(0, daysBetween(earliestUnpaidDate, today)) : 0,
      balanceDue,
      checkInDate: s.check_in_date,
      checkOutDate: s.check_out_date,
      earliestUnpaidDate,
      remindable,
      lastReminderAt: s.last_reminder_at,
      intervalDays,
      payLater: false,
      payLaterNote: ''
    };
    if (overdueCapped <= 0.005 && dueTodayCapped <= 0.005) {
      // Fully covered by pending: no collection row, no reminder, no
      // window count — the manager still sees it in pendingRows, with
      // dueToday/overdue holding the COVERED amounts.
      pendingRows.push({
        ...row,
        dueToday: roundMoney(pendingToday),
        overdue: roundMoney(pendingOverdue),
        totalDue: pendingAmount
      });
      continue;
    }
    rows.push(row);
  }

  // The receptionist window/list: overdue ALWAYS shows (lateness
  // escalates — the per-booking interval never silences it); a due-today
  // row shows only when the booking is remindable per its own rhythm.
  const receptionRows = rows.filter((r) => r.overdue > 0.005 || r.remindable);
  const overdueRows = rows.filter((r) => r.overdue > 0.005);

  // --- Manager monitor (base currency, stored rates only) ---
  const toBase = async (items: Array<{ amount: number; currency: string }>) => await sumInBaseCurrency(db, propertyId, items);
  const expectedConv = await toBase(rows.map((r) => ({ amount: r.dueToday, currency: r.currency })));
  const overdueConv = await toBase(rows.map((r) => ({ amount: r.overdue, currency: r.currency })));
  // Remaining = whole GUEST due on every in-scope booking (collection
  // rows + trusted follow-ups + PER_DAY bookings with no due today),
  // each booking once. A pending-covered booking owes nothing more on
  // the guest's account, so its guestDue (not the official balanceDue)
  // is what remains.
  const remainingBookings = new Map<number, { amount: number; currency: string }>();
  for (const [bid, v] of monitorBookings) remainingBookings.set(bid, v);
  for (const r of rows) remainingBookings.set(r.bookingId, { amount: roundMoney((await finFor(r.bookingId)).guestDue), currency: r.currency });
  for (const p of pendingRows) {
    if (!remainingBookings.has(p.bookingId)) remainingBookings.set(p.bookingId, { amount: roundMoney((await finFor(p.bookingId)).guestDue), currency: p.currency });
  }
  for (const f of followUpRows) {
    if (!remainingBookings.has(f.bookingId)) remainingBookings.set(f.bookingId, { amount: roundMoney((await finFor(f.bookingId)).guestDue), currency: f.currency });
  }
  const remainingConv = await toBase([...remainingBookings.values()]);
  // Pending awaiting confirmation (guest view): the official due already
  // covered by pending-approval payments on in-scope bookings, in base
  // currency. This is NOT collected money — collectedToday stays
  // approved-only below.
  const pendingConv = await toBase(
    await Promise.all(
      await Promise.all([...remainingBookings.entries()].map(async ([bid, v]) => ({ amount: roundMoney((await finFor(bid)).pendingCoveredDue), currency: v.currency })))
    )
  );
  // NOTE: an async filter predicate would keep every row (a Promise is
  // truthy) — resolve the dues first, then filter synchronously.
  const pendingCoveredDues = await Promise.all(
    await Promise.all([...remainingBookings.keys()].map(async (bid) => (await finFor(bid)).pendingCoveredDue))
  );
  const pendingCount = pendingCoveredDues.filter((d) => d > 0.01).length;
  const unconverted = [...new Set([...expectedConv.unconvertedCurrencies, ...overdueConv.unconvertedCurrencies, ...remainingConv.unconvertedCurrencies, ...pendingConv.unconvertedCurrencies])];

  // Collected today: APPROVED, settled, INBOUND payments created today
  // (property timezone) on in-scope bookings. Pending never counts.
  const inScopeBookingIds = [...remainingBookings.keys()];
  let collectedToday = 0;
  if (inScopeBookingIds.length > 0) {
    const utcToday = formatDateISO();
    const placeholders = inScopeBookingIds.map(() => '?').join(',');
    const pays = await db
      .prepare(
        `SELECT p.original_amount, p.amount_booking_currency, p.currency, p.created_at, b.currency AS booking_currency
         FROM payments p JOIN bookings b ON b.id = p.booking_id
         WHERE p.property_id = ? AND p.booking_id IN (${placeholders})
           AND p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.gateway_status != 'PENDING_GATEWAY'
           AND p.created_at >= ? AND p.created_at < ?`
      )
      // +/-1 day is a loose prefilter only (created_at is UTC; the
      // precise property-timezone filter runs in JS below). Range
      // form of date(p.created_at) BETWEEN utcToday-1 AND utcToday+1
      // (date() wrapping is not portable).
      .all(propertyId, ...inScopeBookingIds, addDaysISO(utcToday, -1), addDaysISO(utcToday, 2)) as Array<{
      original_amount: number | null;
      amount_booking_currency: number | null;
      currency: string;
      created_at: string;
      booking_currency: string;
    }>;
    const todays = pays.filter((p) => utcTimestampToTimezoneDate(p.created_at, timezone) === today);
    // Prefer the frozen booking-currency amount (migration 007). A
    // legacy row without one is valued at its original amount ONLY when
    // the payment currency matches the booking currency — otherwise it
    // is excluded (never converted 1:1, never guessed).
    const items = todays
      .map((p) => ({
        amount:
          p.amount_booking_currency != null
            ? Number(p.amount_booking_currency)
            : String(p.currency).toUpperCase() === String(p.booking_currency).toUpperCase()
              ? Number(p.original_amount || 0)
              : 0,
        currency: p.booking_currency
      }))
      .filter((i) => i.amount > 0);
    const collectedConv = await toBase(items);
    collectedToday = roundMoney(collectedConv.total);
    for (const c of collectedConv.unconvertedCurrencies) if (!unconverted.includes(c)) unconverted.push(c);
  }

  return {
    date: today,
    baseCurrency,
    rows: receptionRows,
    overdueRows,
    pendingRows,
    allRows: rows,
    followUpRows,
    monitor: {
      expectedToday: roundMoney(expectedConv.total),
      collectedToday,
      remaining: roundMoney(remainingConv.total),
      overdueTotal: roundMoney(overdueConv.total),
      overdueCount: overdueRows.length,
      dueTodayCount: rows.filter((r) => r.dueToday > 0.005).length,
      followUpCount: followUpRows.length,
      pendingAwaitingConfirmation: roundMoney(pendingConv.total),
      pendingCount,
      unconvertedCurrencies: unconverted
    },
    frequency
  };
}

/** Currently open front-desk shift id (fd_shifts), or null. */
export async function getCurrentOpenShiftId(db: Db, propertyId: number): Promise<number | null> {
  try {
    const row = await db
      .prepare(`SELECT id FROM fd_shifts WHERE property_id = ? AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`)
      .get(propertyId) as { id: number } | undefined;
    return row ? Number(row.id) : null;
  } catch {
    return null;
  }
}

/** Period key the management count is tracked against. */
export async function currentPeriodKey(db: Db, propertyId: number, today: string): Promise<string> {
  const freq = await getCollectionReminderFrequency(db, propertyId);
  if (freq.mode === 'shift') {
    const shiftId = await getCurrentOpenShiftId(db, propertyId);
    if (shiftId !== null) return `SHIFT:${shiftId}`;
  }
  return `DAY:${today}`;
}

export interface WindowState {
  show: boolean;
  periodKey: string;
  shownCount: number;
  times: number;
  mode: 'day' | 'shift';
  rowsCount: number;
}

export async function getWindowState(db: Db, propertyId: number, rowsCount: number, todayOverride?: string): Promise<WindowState> {
  const today = todayOverride || await todayInPropertyTimezone(db, propertyId);
  const freq = await getCollectionReminderFrequency(db, propertyId);
  const periodKey = await currentPeriodKey(db, propertyId, today);
  const row = await db.prepare('SELECT period_key, shown_count FROM collection_reminder_state WHERE property_id = ?').get(propertyId) as
    | { period_key: string; shown_count: number }
    | undefined;
  const shownCount = row && row.period_key === periodKey ? Number(row.shown_count || 0) : 0;
  return {
    show: rowsCount > 0 && shownCount < freq.times,
    periodKey,
    shownCount,
    times: freq.times,
    mode: freq.mode,
    rowsCount
  };
}

/**
 * Record one window showing for the current period (called by the client
 * when the window actually renders). Resets the count when the period
 * changed. Also stamps last_reminder_at = today on the shown bookings,
 * which drives their per-booking reminder interval.
 */
export async function recordWindowShown(db: Db, propertyId: number, bookingIds: number[], todayOverride?: string): Promise<WindowState> {
  const today = todayOverride || await todayInPropertyTimezone(db, propertyId);
  const periodKey = await currentPeriodKey(db, propertyId, today);
  const freq = await getCollectionReminderFrequency(db, propertyId);
  const row = await db.prepare('SELECT period_key, shown_count FROM collection_reminder_state WHERE property_id = ?').get(propertyId) as
    | { period_key: string; shown_count: number }
    | undefined;
  const nextCount = row && row.period_key === periodKey ? Number(row.shown_count || 0) + 1 : 1;
  await db.prepare(
    `INSERT INTO collection_reminder_state (property_id, period_key, shown_count, last_shown_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(property_id) DO UPDATE
       SET period_key = excluded.period_key, shown_count = excluded.shown_count,
           last_shown_at = excluded.last_shown_at, updated_at = excluded.updated_at
     RETURNING property_id`
  ).run(propertyId, periodKey, nextCount, new Date().toISOString(), new Date().toISOString());
  const uniqueIds = [...new Set(bookingIds.map(Number).filter((n) => Number.isFinite(n)))];
  for (const bid of uniqueIds) {
    await db.prepare('UPDATE bookings SET last_reminder_at = ? WHERE id = ? AND property_id = ?').run(today, bid, propertyId);
  }
  return { show: nextCount < freq.times, periodKey, shownCount: nextCount, times: freq.times, mode: freq.mode, rowsCount: 0 };
}
