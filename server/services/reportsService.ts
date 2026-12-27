/**
 * Reports Center service — professional reports (comparison program item 1).
 *
 * READ-ONLY: every figure comes from one live v3 source, never from a
 * second computation:
 * - Money (revenue / expense / net / cash flow / trial balance) comes
 *   from getTrialBalance + getFinancialStatements — the exact functions
 *   the GL page uses, over the same date range, so report money matches
 *   the GL page number-for-number.
 * - Room revenue / occupancy / ADR / RevPAR come from `stays` + `rooms`
 *   with the same overlap rule the existing /reports/summary uses
 *   (check_in_date <= end AND check_out_date >= start, statuses
 *   CONFIRMED / CHECKED_IN / CHECKED_OUT). QA 2026-12-27: a stay's
 *   revenue is prorated by the nights inside the range (cumulative
 *   piastre rounding, so adjacent ranges sum to the stay total
 *   exactly) — before, the FULL total was attributed to every range
 *   it overlapped, so a Dec 30–Jan 2 stay counted 3,000 in December
 *   AND 3,000 in January. The per-room table still sums exactly to
 *   total room revenue.
 * - Expenses come from the `expenses` table (APPROVED only in the tab,
 *   with a pending counter), grouped by section / category / currency —
 *   currencies are never mixed 1:1.
 * - Payments come from the `payments` table (APPROVED), transfers from
 *   `cash_box_transactions` (TRANSFER_IN / TRANSFER_OUT), attendance
 *   from `attendance_events`, payroll as run-level aggregates only
 *   (no per-employee pay figures — salary visibility rules apply).
 *
 * No migration, no package.json change, no money movement.
 */
import { roundMoney } from '../utils/crypto.ts';
import { csvCellSafe } from '../utils/spreadsheet.ts';
import { cairoDateString, cairoDayWindowUtc, cairoToday } from './hrService.ts';
import { propertyTimezone } from './collectionService.ts';
import type { Db } from '../db/database.ts';
import {
  getFinancialStatements,
  getTrialBalance
} from './accountingService.ts';

export type ReportPreset = '7d' | '30d' | '90d' | '365d' | 'custom';

export const REPORT_PRESETS: ReportPreset[] = ['7d', '30d', '90d', '365d', 'custom'];

const PRESET_DAYS: Record<Exclude<ReportPreset, 'custom'>, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '365d': 365
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(start: string, end: string): number {
  return Math.round(
    (new Date(`${end}T00:00:00Z`).getTime() - new Date(`${start}T00:00:00Z`).getTime()) / 86400000
  ) + 1;
}

export interface ReportRange {
  preset: ReportPreset;
  startDate: string;
  endDate: string;
  days: number;
}

export class ReportRangeError extends Error {}

/**
 * Resolve the reporting range. Defaults to the last 30 days ending
 * today. An explicit startDate/endDate pair wins over `preset`.
 * Max span is 366 days; start must not be after end.
 */
export function parseReportRange(query: Record<string, unknown>): ReportRange {
  // Cairo today, not UTC: at 00:30 Cairo on Jan 1 a preset range
  // still ended Dec 31 (QA 2026-12-26).
  const today = cairoToday();
  const rawPreset = typeof query.preset === 'string' ? query.preset : '30d';
  const startRaw = typeof query.startDate === 'string' ? query.startDate : '';
  const endRaw = typeof query.endDate === 'string' ? query.endDate : '';

  if (startRaw || endRaw) {
    if (!isValidDate(startRaw) || !isValidDate(endRaw)) {
      throw new ReportRangeError('تاريخا بداية التقرير ونهايته لازم يكونا يومين حقيقيين بصيغة YYYY-MM-DD (ولا يوجد 29 فبراير إلا في السنة الكبيسة)');
    }
    if (Number(startRaw.slice(0, 4)) < 2000 || Number(endRaw.slice(0, 4)) > 2100) {
      throw new ReportRangeError('سنة التقرير يجب أن تكون بين 2000 و 2100');
    }
    if (startRaw > endRaw) {
      throw new ReportRangeError('تاريخ بداية التقرير بعد تاريخ نهايته — راجع التواريخ');
    }
    const days = daysBetween(startRaw, endRaw);
    if (days > 366) {
      throw new ReportRangeError('مدى التقرير لا يتجاوز سنة واحدة (366 يومًا) — قسّمه على فترتين');
    }
    return { preset: 'custom', startDate: startRaw, endDate: endRaw, days };
  }

  if (!(REPORT_PRESETS as string[]).includes(rawPreset) || rawPreset === 'custom') {
    throw new ReportRangeError('فترة التقرير الجاهزة يجب أن تكون: 7 أو 30 أو 90 أو 365 يومًا، أو فترة مخصصة بتاريخين');
  }
  const days = PRESET_DAYS[rawPreset as Exclude<ReportPreset, 'custom'>];
  return { preset: rawPreset as ReportPreset, startDate: addDays(today, -(days - 1)), endDate: today, days };
}

interface StayOverlapRow {
  /** Revenue of the nights inside the range only (prorated, piastre-exact). */
  rangeRevenue: number;
  stay_id: number;
  room_id: number;
  room_number: string;
  room_type_id: number;
  type_name_ar: string;
  check_in_date: string;
  check_out_date: string;
  nights: number;
  total_room_amount: number;
  nightly_rate: number;
  status: string;
}

async function overlappingStays(
  db: Db,
  pid: number,
  startDate: string,
  endDate: string
): Promise<StayOverlapRow[]> {
  const rows = await db
    .prepare(
      `SELECT s.id AS stay_id, s.room_id, r.room_number, s.room_type_id,
              COALESCE(rt.name_ar, '') AS type_name_ar,
              s.check_in_date, s.check_out_date,
              s.total_room_amount, s.nightly_rate, s.status
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       LEFT JOIN room_types rt ON rt.id = s.room_type_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
         AND s.check_in_date <= ? AND s.check_out_date >= ?`
    )
    .all(pid, endDate, startDate) as unknown as StayOverlapRow[];
  // Nights of a stay overlapping [startDate, endDate] (inclusive):
  // overlap nights = days between max(check_in, start) and
  // min(check_out, end + 1 day). daysBetween() is INCLUSIVE (+1),
  // so subtract 1. (Computed in JS — julianday is SQLite-only.)
  const endPlus1 = addDays(endDate, 1);
  return rows.map((r) => {
    const from = r.check_in_date > startDate ? r.check_in_date : startDate;
    const to = r.check_out_date < endPlus1 ? r.check_out_date : endPlus1;
    const nights = Math.max(0, daysBetween(from, to) - 1);
    // Prorate total_room_amount over the stay's nights with
    // cumulative rounding: revenue for nights [a, a+nights) =
    // round(total*(a+nights)/N) - round(total*a/N), so a partition
    // of the stay across Dec/Jan sums to the total to the piastre.
    const totalNights = Math.max(1, daysBetween(r.check_in_date, r.check_out_date) - 1);
    const nightsBefore = Math.max(0, daysBetween(r.check_in_date, from) - 1);
    const totalMinor = Math.round(Number(r.total_room_amount || 0) * 100);
    const cum = (k: number) => Math.round((totalMinor * k) / totalNights);
    const rangeRevenue = (cum(nightsBefore + nights) - cum(nightsBefore)) / 100;
    return { ...r, nights, rangeRevenue };
  });
}

export interface RoomRevenueRow {
  roomId: number;
  roomNumber: string;
  roomType: string;
  nights: number;
  revenue: number;
  adr: number;
}

export interface RoomTypePerformanceRow {
  roomTypeId: number;
  roomType: string;
  rooms: number;
  nights: number;
  revenue: number;
  occupancyPct: number;
  adr: number;
  revPar: number;
}

export interface ReportsData {
  period: ReportRange;
  today: {
    date: string;
    roomRevenue: number;
    collectedIn: number;
    expensesApproved: number;
    occupancyPct: number;
    arrivals: number;
    departures: number;
    occupiedRooms: number;
    totalRooms: number;
  };
  hotelKpis: {
    totalRooms: number;
    staysCount: number;
    roomNights: number;
    occupancyPct: number;
    adr: number;
    revPar: number;
    totalRoomRevenue: number;
  };
  revenueByRoom: RoomRevenueRow[];
  roomPerformance: RoomTypePerformanceRow[];
  occupancyDaily: Array<{ date: string; occupied: number; totalRooms: number; occupancyPct: number }>;
  financial: {
    totalRevenue: number;
    totalExpense: number;
    netIncome: number;
    trialBalance: Awaited<ReturnType<typeof getTrialBalance>>;
    cashFlow: { cashInflows: number; cashOutflows: number; netCashFlow: number; fxUnconvertedCurrencies: string[] };
  };
  expenses: {
    byCategory: Array<{ section: string; category: string; currency: string; count: number; total: number }>;
    bySection: Array<{ section: string; currency: string; count: number; total: number }>;
    pending: { count: number; total: number };
    glExpenseTotal: number;
  };
  payments: {
    byMethod: Array<{ paymentMethod: string; direction: string; currency: string; count: number; total: number }>;
    byStatus: Array<{ status: string; count: number; total: number }>;
    pending: { count: number; total: number };
  };
  transfers: {
    byBox: Array<{ boxCode: string; boxName: string; currency: string; inCount: number; inTotal: number; outCount: number; outTotal: number }>;
    rows: Array<{ id: number; date: string; boxCode: string; boxName: string; txType: string; amount: number; description: string }>;
  };
  cashBoxes: Array<{ code: string; nameAr: string; currency: string; currentBalance: number }>;
  roomStatus: {
    byStatus: Array<{ status: string; count: number }>;
    totalRooms: number;
  };
  staff: {
    attendance: Array<{ employeeId: number; fullName: string; department: string; presentDays: number; inEvents: number; missingCheckoutDays: number }>;
    payrollRuns: Array<{ periodMonth: string; voucherNumber: string; status: string; employeeCount: number; grossTotal: number; netTotal: number }>;
    openAdvances: { count: number; remainingTotal: number };
  };
  fbSummary: { orders_count: number; total_sales: number; total_cost: number };
  laundrySummary: { orders_count: number; total_sales: number; total_cost: number };
  toursSummary: { bookings_count: number; participants: number; total_sales: number; total_cost: number; total_commission: number };
  fbRange: { orders_count: number; total_sales: number; total_cost: number };
  laundryRange: { orders_count: number; total_sales: number; total_cost: number };
  toursRange: { bookings_count: number; participants: number; total_sales: number; total_cost: number; total_commission: number };
  approvalStats: Array<{ status: string; count: number; total_amount: number; avg_hours: number }>;
  rejections: Array<{ request_number: string; operation_type: string; amount: number; rejection_reason: string }>;
  bookingsBySource: Array<{ source_name: string; count: number }>;
}

export async function getReportsData(
  db: Db,
  pid: number,
  range: ReportRange
): Promise<ReportsData> {
  const { startDate, endDate, days } = range;
  const timezone = await propertyTimezone(db, pid);
  const today = cairoToday(timezone);
  // created_at is UTC: range filters must be the Cairo-day window,
  // not date(created_at) (the UTC day) — 00:00-02:00 Cairo payments
  // fell into the previous day/month (QA 2026-12-26).
  const rangeWin = cairoDayWindowUtc(startDate, endDate, timezone);
  const todayWin = cairoDayWindowUtc(today, today, timezone);

  const totalRooms = (
    await db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active = true').get(pid) as { cnt: number }
  ).cnt || 0;

  const stays = await overlappingStays(db, pid, startDate, endDate);
  const roomNights = stays.reduce((s, x) => s + Math.max(0, x.nights), 0);
  const totalRoomRevenue = roundMoney(stays.reduce((s, x) => s + x.rangeRevenue, 0));
  const roomNightsAvailable = totalRooms * days;
  const occupancyPct =
    roomNightsAvailable > 0 ? roundMoney((roomNights / roomNightsAvailable) * 100) : 0;
  const adr = roomNights > 0 ? roundMoney(totalRoomRevenue / roomNights) : 0;
  const revPar = roomNightsAvailable > 0 ? roundMoney(totalRoomRevenue / roomNightsAvailable) : 0;

  // --- Revenue by room (sums exactly to totalRoomRevenue) ---
  const byRoom = new Map<number, RoomRevenueRow>();
  for (const s of stays) {
    const cur = byRoom.get(s.room_id) || {
      roomId: s.room_id,
      roomNumber: s.room_number,
      roomType: s.type_name_ar,
      nights: 0,
      revenue: 0,
      adr: 0
    };
    cur.nights += Math.max(0, s.nights);
    cur.revenue = roundMoney(cur.revenue + s.rangeRevenue);
    byRoom.set(s.room_id, cur);
  }
  const revenueByRoom = [...byRoom.values()]
    .map((r) => ({ ...r, adr: r.nights > 0 ? roundMoney(r.revenue / r.nights) : 0 }))
    .sort((a, b) => b.revenue - a.revenue || a.roomNumber.localeCompare(b.roomNumber));

  // --- Room-type performance ---
  // QA 2026-12-27 (perf): independent reads in parallel (Postgres round-trips).
  const [typeIds, roomsPerType] = await Promise.all([
    db
      .prepare('SELECT id, name_ar FROM room_types WHERE property_id = ?')
      .all(pid) as Promise<Array<{ id: number; name_ar: string }>>,
    db
      .prepare('SELECT room_type_id, COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active = true GROUP BY room_type_id')
      .all(pid) as Promise<Array<{ room_type_id: number; cnt: number }>>
  ]);

  const roomsByType = new Map(roomsPerType.map((r) => [r.room_type_id, r.cnt]));
  const perfByType = new Map<number, { nights: number; revenue: number }>();
  for (const s of stays) {
    const cur = perfByType.get(s.room_type_id) || { nights: 0, revenue: 0 };
    cur.nights += Math.max(0, s.nights);
    cur.revenue = roundMoney(cur.revenue + s.rangeRevenue);
    perfByType.set(s.room_type_id, cur);
  }
  const roomPerformance: RoomTypePerformanceRow[] = typeIds.map((t) => {
    const rooms = roomsByType.get(t.id) || 0;
    const p = perfByType.get(t.id) || { nights: 0, revenue: 0 };
    const available = rooms * days;
    return {
      roomTypeId: t.id,
      roomType: t.name_ar,
      rooms,
      nights: p.nights,
      revenue: p.revenue,
      occupancyPct: available > 0 ? roundMoney((p.nights / available) * 100) : 0,
      adr: p.nights > 0 ? roundMoney(p.revenue / p.nights) : 0,
      revPar: available > 0 ? roundMoney(p.revenue / available) : 0
    };
  });

  // --- Daily occupancy series (from the same stays list — one source) ---
  // QA 2026-12-27 (perf): difference-array sweep instead of
  // days x stays filtering (365 x 9k = 3.3M comparisons at a year).
  // A stay occupies date d iff check_in <= d < check_out; clamp to
  // the range and add +1/-1 at the edges. Identical counts.
  const occDiff = new Array<number>(days + 1).fill(0);
  const endPlus1Occ = addDays(endDate, 1);
  // Date -> day-index cache: stay dates repeat heavily, and
  // daysBetween() builds two Date objects per call.
  const dayIndex = new Map<string, number>();
  const idxOf = (date: string): number => {
    let v = dayIndex.get(date);
    if (v === undefined) { v = daysBetween(startDate, date) - 1; dayIndex.set(date, v); }
    return v;
  };
  for (const s of stays) {
    const lo = s.check_in_date > startDate ? s.check_in_date : startDate;
    const hi = s.check_out_date < endPlus1Occ ? s.check_out_date : endPlus1Occ;
    if (lo < hi) {
      occDiff[idxOf(lo)]++;
      occDiff[idxOf(hi)]--;
    }
  }
  const occupancyDaily: ReportsData['occupancyDaily'] = [];
  let occupiedRun = 0;
  for (let i = 0; i < days; i++) {
    occupiedRun += occDiff[i];
    occupancyDaily.push({
      date: addDays(startDate, i),
      occupied: occupiedRun,
      totalRooms,
      occupancyPct: totalRooms > 0 ? roundMoney((occupiedRun / totalRooms) * 100) : 0
    });
  }

  // --- Today strip (owner daily report) ---
  // QA 2026-12-27 (perf): when today is inside the range, today's
  // overlapping stays are a subset of the range stays already loaded
  // (same status/date predicate) — no second stays query.
  const todayStays = today >= startDate && today <= endDate
    ? stays.filter((s) => s.check_in_date <= today && s.check_out_date >= today)
    : await overlappingStays(db, pid, today, today);
  const todayRoomRevenue = roundMoney(
    todayStays.reduce((s, x) => s + x.rangeRevenue, 0)
  );
  const todayOccupied = todayStays.filter(
    (s) => s.check_in_date <= today && s.check_out_date > today
  ).length;
  const collectedIn = (
    await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM payments
         WHERE property_id = ? AND status = 'APPROVED' AND direction = 'INBOUND'
           AND created_at >= ? AND created_at < ?`
      )
      .get(pid, todayWin.startSql, todayWin.endSql) as { total: number }
  ).total;
  const expensesToday = (
    await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM expenses
         WHERE property_id = ? AND status = 'APPROVED' AND expense_date = ?`
      )
      .get(pid, today) as { total: number }
  ).total;
  const arrivals = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_in_date = ?
         AND status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')`
      )
      .get(pid, today) as { cnt: number }
  ).cnt;
  const departures = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_out_date = ?
         AND status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')`
      )
      .get(pid, today) as { cnt: number }
  ).cnt;

  // --- Financial — the GL page's own functions, same range ---
  const trialBalance = await getTrialBalance(db, pid, startDate, endDate);
  const statements = await getFinancialStatements(db, pid, startDate, endDate);
  const glExpenseTotal = roundMoney(
    statements.incomeStatement.expenses.reduce(
      (s, a) => s + (Number(a.total_debit || 0) - Number(a.total_credit || 0)),
      0
    )
  );

  // --- Expenses (approved) by section / category / currency ---
  // QA 2026-12-27 (perf): independent reads in parallel (Postgres round-trips).
  const [expensesByCategory, expensesBySection, expensesPending, paymentsByMethod, paymentsByStatus, paymentsPending] = await Promise.all([
    db
      .prepare(
        `SELECT e.section AS section, COALESCE(ec.name_ar, '') AS category, e.currency AS currency,
                COUNT(*) AS count, COALESCE(SUM(e.amount), 0) AS total
         FROM expenses e LEFT JOIN expense_categories ec ON ec.id = e.category_id
         WHERE e.property_id = ? AND e.status = 'APPROVED' AND e.expense_date >= ? AND e.expense_date <= ?
         GROUP BY e.section, ec.name_ar, e.currency ORDER BY total DESC`
      )
      .all(pid, startDate, endDate) as Promise<ReportsData['expenses']['byCategory']>,
    db
      .prepare(
        `SELECT section, currency, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
         FROM expenses WHERE property_id = ? AND status = 'APPROVED'
           AND expense_date >= ? AND expense_date <= ?
         GROUP BY section, currency ORDER BY total DESC`
      )
      .all(pid, startDate, endDate) as Promise<ReportsData['expenses']['bySection']>,
    db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM expenses
         WHERE property_id = ? AND status = 'PENDING_APPROVAL' AND expense_date >= ? AND expense_date <= ?`
      )
      .get(pid, startDate, endDate) as Promise<{ count: number; total: number }>,
    db
      .prepare(
        `SELECT payment_method AS paymentMethod, direction, currency,
                COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
         FROM payments WHERE property_id = ? AND status = 'APPROVED'
           AND created_at >= ? AND created_at < ?
         GROUP BY payment_method, direction, currency ORDER BY total DESC`
      )
      .all(pid, rangeWin.startSql, rangeWin.endSql) as Promise<ReportsData['payments']['byMethod']>,
    db
      .prepare(
        `SELECT status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
         FROM payments WHERE property_id = ? AND created_at >= ? AND created_at < ?
         GROUP BY status ORDER BY total DESC`
      )
      .all(pid, rangeWin.startSql, rangeWin.endSql) as Promise<ReportsData['payments']['byStatus']>,
    db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM payments
         WHERE property_id = ? AND status = 'PENDING_APPROVAL' AND created_at >= ? AND created_at < ?`
      )
      .get(pid, rangeWin.startSql, rangeWin.endSql) as Promise<{ count: number; total: number }>
  ]);


  // --- Cashbox transfers in range + live box balances ---
  const transferRows = await db
    .prepare(
      `SELECT cbt.id, cbt.created_at AS "createdAt", cb.code AS boxCode, cb.name_ar AS boxName,
              cbt.tx_type AS txType, cbt.amount, cbt.description
       FROM cash_box_transactions cbt JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       WHERE cbt.property_id = ? AND cbt.tx_type IN ('TRANSFER_IN','TRANSFER_OUT')
         AND cbt.created_at >= ? AND cbt.created_at < ?
       ORDER BY cbt.id DESC`
    )
    .all(pid, rangeWin.startSql, rangeWin.endSql) as Array<ReportsData['transfers']['rows'][number] & { createdAt: string }>;
  for (const row of transferRows) {
    const raw = String(row.createdAt || '').trim();
    const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
    row.date = Number.isFinite(ms) ? cairoDateString(new Date(ms), timezone) : raw.slice(0, 10);
    delete (row as { createdAt?: string }).createdAt;
  }
  const transfersByBox = await db
    .prepare(
      `SELECT cb.code AS boxCode, cb.name_ar AS boxName, cb.currency AS currency,
              COALESCE(SUM(CASE WHEN cbt.tx_type = 'TRANSFER_IN' THEN 1 ELSE 0 END), 0) AS inCount,
              COALESCE(SUM(CASE WHEN cbt.tx_type = 'TRANSFER_IN' THEN cbt.amount ELSE 0 END), 0) AS inTotal,
              COALESCE(SUM(CASE WHEN cbt.tx_type = 'TRANSFER_OUT' THEN 1 ELSE 0 END), 0) AS outCount,
              COALESCE(SUM(CASE WHEN cbt.tx_type = 'TRANSFER_OUT' THEN cbt.amount ELSE 0 END), 0) AS outTotal
       FROM cash_box_transactions cbt JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       WHERE cbt.property_id = ? AND cbt.tx_type IN ('TRANSFER_IN','TRANSFER_OUT')
         AND cbt.created_at >= ? AND cbt.created_at < ?
       GROUP BY cb.id ORDER BY cb.code`
    )
    .all(pid, rangeWin.startSql, rangeWin.endSql) as ReportsData['transfers']['byBox'];
  const cashBoxes = await db
    .prepare(
      'SELECT code, name_ar AS nameAr, currency, current_balance AS currentBalance FROM cash_boxes WHERE property_id = ? AND is_active = true ORDER BY code'
    )
    .all(pid) as ReportsData['cashBoxes'];

  // --- Room status snapshot (live) ---
  const roomStatus = await db
    .prepare(
      'SELECT status, COUNT(*) AS count FROM rooms WHERE property_id = ? AND is_active = true GROUP BY status ORDER BY count DESC'
    )
    .all(pid) as ReportsData['roomStatus']['byStatus'];

  // --- Staff: attendance counts + payroll-run aggregates (no per-employee pay) ---
  // QA 2026-12-27 (perf): independent reads in parallel (Postgres round-trips).
  const [attendance, payrollRuns, openAdvances] = await Promise.all([
    db
      .prepare(
        `SELECT e.id AS employeeId, e.full_name AS fullName, e.department AS department,
                COUNT(DISTINCT CASE WHEN ae.event_type = 'IN' THEN ae.event_date END) AS presentDays,
                COUNT(CASE WHEN ae.event_type = 'IN' THEN 1 END) AS inEvents,
                COUNT(DISTINCT CASE WHEN ae.event_type = 'IN' THEN ae.event_date END)
                  - COUNT(DISTINCT CASE WHEN ae.event_type = 'OUT' THEN ae.event_date END) AS missingCheckoutDays
         FROM employees e
         LEFT JOIN attendance_events ae
           ON ae.employee_id = e.id AND ae.property_id = e.property_id
           AND ae.event_date >= ? AND ae.event_date <= ?
         WHERE e.property_id = ? AND e.is_active = true
         GROUP BY e.id ORDER BY e.full_name`
      )
      .all(startDate, endDate, pid) as Promise<ReportsData['staff']['attendance']>,
    db
      .prepare(
        `SELECT period_month AS periodMonth, voucher_number AS voucherNumber, status,
                employee_count AS employeeCount, gross_total AS grossTotal, net_total AS netTotal
         FROM payroll_runs WHERE property_id = ? AND period_month >= ? AND period_month <= ?
         ORDER BY period_month DESC`
      )
      .all(pid, startDate.slice(0, 7), endDate.slice(0, 7)) as Promise<ReportsData['staff']['payrollRuns']>,
    db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(remaining), 0) AS remainingTotal FROM employee_advances
         WHERE property_id = ? AND status IN ('APPROVED','DISBURSED','RECOVERING')`
      )
      .get(pid) as Promise<{ count: number; remainingTotal: number }>
  ]);


  // --- Departments: all-time summaries (kept for backward compat) + in-range ---
  // QA 2026-12-27 (perf): independent reads in parallel (Postgres round-trips).
  const [fbSummary, laundrySummary, toursSummary, fbRange, laundryRange, toursRange] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS orders_count, COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost
         FROM pos_orders WHERE property_id = ? AND payment_status != 'VOIDED'`
      )
      .get(pid) as Promise<ReportsData['fbSummary']>,
    db
      .prepare(
        `SELECT COUNT(*) AS orders_count, COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost
         FROM laundry_orders WHERE property_id = ? AND status != 'CANCELLED'`
      )
      .get(pid) as Promise<ReportsData['laundrySummary']>,
    db
      .prepare(
        `SELECT COUNT(*) AS bookings_count, COALESCE(SUM(adults + children), 0) AS participants,
                COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost,
                COALESCE(SUM(commission_amount), 0) AS total_commission
         FROM tour_bookings WHERE property_id = ? AND status != 'CANCELLED'`
      )
      .get(pid) as Promise<ReportsData['toursSummary']>,
    db
      .prepare(
        `SELECT COUNT(*) AS orders_count, COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost
         FROM pos_orders WHERE property_id = ? AND payment_status != 'VOIDED' AND created_at >= ? AND created_at < ?`
      )
      .get(pid, rangeWin.startSql, rangeWin.endSql) as Promise<ReportsData['fbRange']>,
    db
      .prepare(
        `SELECT COUNT(*) AS orders_count, COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost
         FROM laundry_orders WHERE property_id = ? AND status != 'CANCELLED' AND received_date >= ? AND received_date <= ?`
      )
      .get(pid, startDate, endDate) as Promise<ReportsData['laundryRange']>,
    db
      .prepare(
        `SELECT COUNT(*) AS bookings_count, COALESCE(SUM(adults + children), 0) AS participants,
                COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost,
                COALESCE(SUM(commission_amount), 0) AS total_commission
         FROM tour_bookings WHERE property_id = ? AND status != 'CANCELLED' AND tour_date >= ? AND tour_date <= ?`
      )
      .get(pid, startDate, endDate) as Promise<ReportsData['toursRange']>
  ]);


  const bookingsBySource = await db
    .prepare(
      `SELECT COALESCE(bs.name_ar, 'غير محدد') AS source_name, COUNT(bk.id) AS count
       FROM bookings bk LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
       WHERE bk.property_id = ? GROUP BY bs.id`
    )
    .all(pid) as ReportsData['bookingsBySource'];
  const approvalStatsBase = await db
    .prepare(
      `SELECT status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total_amount
       FROM approval_requests WHERE property_id = ? GROUP BY status`
    )
    .all(pid) as Array<{ status: string; count: number; total_amount: number }>;
  const approvalDecisions = await db
    .prepare(
      `SELECT status, requested_at, final_decision_at FROM approval_requests
       WHERE property_id = ? AND requested_at IS NOT NULL AND final_decision_at IS NOT NULL`
    )
    .all(pid) as Array<{ status: string; requested_at: string; final_decision_at: string }>;
  // Average decision time in hours per status, computed in JS
  // (julianday is SQLite-only). AVG ignores NULLs in SQL, so only
  // rows with both timestamps count; a status with no decided rows
  // averages 0. Timestamps arrive as ISO (pg) or legacy SQLite
  // space-format (UTC) — normalise like rateAgeHours in fxService.
  const parseTsMs = (s: string): number => {
    let t = String(s || '').trim();
    if (!t.includes('T')) t = t.replace(' ', 'T');
    if (!/[Zz]$/.test(t) && !/[+-]\d{2}:?\d{2}$/.test(t)) t += 'Z';
    return new Date(t).getTime();
  };
  const hoursByStatus = new Map<string, { sum: number; n: number }>();
  for (const r of approvalDecisions) {
    const ms = parseTsMs(r.final_decision_at) - parseTsMs(r.requested_at);
    if (!Number.isFinite(ms)) continue;
    const acc = hoursByStatus.get(r.status) || { sum: 0, n: 0 };
    acc.sum += ms / 3600000;
    acc.n += 1;
    hoursByStatus.set(r.status, acc);
  }
  const approvalStats = approvalStatsBase.map((r) => {
    const acc = hoursByStatus.get(r.status);
    return { ...r, avg_hours: acc && acc.n > 0 ? acc.sum / acc.n : 0 };
  }) as ReportsData['approvalStats'];
  const rejections = await db
    .prepare(
      `SELECT request_number, operation_type, amount, rejection_reason, final_decision_at
       FROM approval_requests WHERE property_id = ? AND status = 'REJECTED' ORDER BY id DESC LIMIT 20`
    )
    .all(pid) as ReportsData['rejections'];

  return {
    period: range,
    today: {
      date: today,
      roomRevenue: todayRoomRevenue,
      collectedIn: roundMoney(Number(collectedIn || 0)),
      expensesApproved: roundMoney(Number(expensesToday || 0)),
      occupancyPct: totalRooms > 0 ? roundMoney((todayOccupied / totalRooms) * 100) : 0,
      arrivals,
      departures,
      occupiedRooms: todayOccupied,
      totalRooms
    },
    hotelKpis: {
      totalRooms,
      staysCount: stays.length,
      roomNights,
      occupancyPct,
      adr,
      revPar,
      totalRoomRevenue
    },
    revenueByRoom,
    roomPerformance,
    occupancyDaily,
    financial: {
      totalRevenue: statements.incomeStatement.totalRevenue,
      totalExpense: statements.incomeStatement.totalExpense,
      netIncome: statements.incomeStatement.netIncome,
      trialBalance,
      cashFlow: statements.cashFlow
    },
    expenses: {
      byCategory: expensesByCategory,
      bySection: expensesBySection,
      pending: expensesPending,
      glExpenseTotal
    },
    payments: { byMethod: paymentsByMethod, byStatus: paymentsByStatus, pending: paymentsPending },
    transfers: { byBox: transfersByBox, rows: transferRows },
    cashBoxes,
    roomStatus: { byStatus: roomStatus, totalRooms },
    staff: { attendance, payrollRuns, openAdvances },
    fbSummary,
    laundrySummary,
    toursSummary,
    fbRange,
    laundryRange,
    toursRange,
    approvalStats,
    rejections,
    bookingsBySource
  };
}

/* ================= CSV export (one CSV per tab) ================= */

export type ReportTab =
  | 'overview'
  | 'financial'
  | 'cashflow'
  | 'expenses'
  | 'payments'
  | 'staff'
  | 'transfers'
  | 'rooms'
  | 'occupancy'
  | 'room-performance';

export const REPORT_TABS: ReportTab[] = [
  'overview',
  'financial',
  'cashflow',
  'expenses',
  'payments',
  'staff',
  'transfers',
  'rooms',
  'occupancy',
  'room-performance'
];

function csvEscape(value: string | number): string {
  // QA 2026-12-27: shared rule — also %/bidi/;-delimiter (spreadsheet.ts).
  return csvCellSafe(value);
}

function toCsv(headers: string[], rows: Array<Array<string | number>>): string {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) lines.push(row.map(csvEscape).join(','));
  // BOM so Excel opens Arabic correctly.
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

const money = (n: number): number => Math.round(Number(n || 0) * 100) / 100;

/** Build the CSV for one tab from already-computed report data. */
export function buildReportCsv(tab: ReportTab, data: ReportsData): string {
  const { period } = data;
  switch (tab) {
    case 'overview':
      return toCsv(
        ['البند', 'القيمة'],
        [
          ['الفترة من', period.startDate],
          ['الفترة إلى', period.endDate],
          ['عدد الغرف', data.hotelKpis.totalRooms],
          ['عدد الإقامات', data.hotelKpis.staysCount],
          ['الليالي المباعة', data.hotelKpis.roomNights],
          ['نسبة الإشغال %', data.hotelKpis.occupancyPct],
          ['متوسط سعر الليلة ADR', data.hotelKpis.adr],
          ['RevPAR', data.hotelKpis.revPar],
          ['إجمالي إيراد الغرف', data.hotelKpis.totalRoomRevenue],
          ['إيراد اليوم', data.today.roomRevenue],
          ['محصّل اليوم', data.today.collectedIn],
          ['مصروفات اليوم المعتمدة', data.today.expensesApproved],
          ['إشغال اليوم %', data.today.occupancyPct],
          ['وصول اليوم', data.today.arrivals],
          ['مغادرة اليوم', data.today.departures],
          ['مبيعات البوفيه (الفترة)', data.fbRange.total_sales],
          ['مبيعات اللاندري (الفترة)', data.laundryRange.total_sales],
          ['مبيعات الرحلات (الفترة)', data.toursRange.total_sales],
          ['عمولات الرحلات (الفترة)', data.toursRange.total_commission]
        ]
      );
    case 'financial':
      return toCsv(
        ['الحساب', 'الكود', 'النوع', 'مدين الفترة', 'دائن الفترة', 'صافي الفترة'],
        [
          ...data.financial.trialBalance.accounts.map((a) => [
            a.name_ar,
            a.code,
            a.account_type,
            money(a.period_debit),
            money(a.period_credit),
            money(a.period_net_balance)
          ]),
          ['إجمالي الإيراد', '', 'TOTAL', '', '', data.financial.totalRevenue],
          ['إجمالي المصروف', '', 'TOTAL', '', '', data.financial.totalExpense],
          ['صافي الدخل', '', 'TOTAL', '', '', data.financial.netIncome],
          [
            'الميزان متوازن؟',
            '',
            '',
            money(data.financial.trialBalance.totals.period_debit),
            money(data.financial.trialBalance.totals.period_credit),
            data.financial.trialBalance.totals.period_is_balanced ? 'نعم' : 'لا — فرق!'
          ]
        ]
      );
    case 'cashflow':
      return toCsv(
        ['البند', 'القيمة'],
        [
          ['الفترة من', period.startDate],
          ['الفترة إلى', period.endDate],
          ['تدفقات داخلة', data.financial.cashFlow.cashInflows],
          ['تدفقات خارجة', data.financial.cashFlow.cashOutflows],
          ['صافي التدفق النقدي', data.financial.cashFlow.netCashFlow],
          ['عملات بلا سعر صرف (مستبعدة من الإجمالي)', data.financial.cashFlow.fxUnconvertedCurrencies.join(' / ') || 'لا يوجد'],
          ...data.cashBoxes.map((b) => [`رصيد خزينة ${b.nameAr} (${b.code})`, `${money(b.currentBalance)} ${b.currency}`]),
          ...data.transfers.byBox.map((b) => [
            `تحويلات ${b.boxName} (${b.boxCode}) — وارد`,
            `${b.inCount} عملية / ${money(b.inTotal)} ${b.currency}`
          ]),
          ...data.transfers.byBox.map((b) => [
            `تحويلات ${b.boxName} (${b.boxCode}) — صادر`,
            `${b.outCount} عملية / ${money(b.outTotal)} ${b.currency}`
          ])
        ]
      );
    case 'expenses':
      return toCsv(
        ['القسم', 'الفئة', 'العملة', 'عدد السندات', 'الإجمالي'],
        [
          ...data.expenses.byCategory.map((r) => [r.section, r.category, r.currency, r.count, money(r.total)]),
          ['معلّقة بانتظار الاعتماد (عدد)', '', '', data.expenses.pending.count, money(data.expenses.pending.total)],
          ['إجمالي مصروف الدفتر GL (للمقارنة)', '', '', '', data.expenses.glExpenseTotal]
        ]
      );
    case 'payments':
      return toCsv(
        ['طريقة الدفع', 'الاتجاه', 'العملة', 'عدد المدفوعات', 'الإجمالي'],
        [
          ...data.payments.byMethod.map((r) => [r.paymentMethod, r.direction, r.currency, r.count, money(r.total)]),
          ...data.payments.byStatus.map((r) => [`حالة: ${r.status}`, '', '', r.count, money(r.total)]),
          ['معلّقة بانتظار الاعتماد (عدد)', '', '', data.payments.pending.count, money(data.payments.pending.total)]
        ]
      );
    case 'staff':
      return toCsv(
        ['الموظف', 'القسم', 'أيام الحضور', 'أحداث دخول', 'أيام بلا تسجيل خروج'],
        [
          ...data.staff.attendance.map((r) => [r.fullName, r.department, r.presentDays, r.inEvents, Math.max(0, r.missingCheckoutDays)]),
          ...data.staff.payrollRuns.map((r) => [
            `مسير ${r.periodMonth} (${r.voucherNumber} — ${r.status})`,
            `${r.employeeCount} موظف`,
            '',
            '',
            ''
          ]),
          ['سلف مفتوحة (عدد)', '', data.staff.openAdvances.count, '', ''],
          ['سلف مفتوحة (متبقٍ)', '', '', '', money(data.staff.openAdvances.remainingTotal)]
        ]
      );
    case 'transfers':
      return toCsv(
        ['التاريخ', 'الخزينة', 'النوع', 'المبلغ', 'البيان'],
        data.transfers.rows.map((r) => [r.date, `${r.boxName} (${r.boxCode})`, r.txType, money(r.amount), r.description || ''])
      );
    case 'rooms':
      return toCsv(
        ['الحالة', 'عدد الغرف'],
        [
          ...data.roomStatus.byStatus.map((r) => [r.status, r.count]),
          ['إجمالي الغرف', data.roomStatus.totalRooms],
          ['إشغال اليوم %', data.today.occupancyPct],
          ['غرف مشغولة اليوم', data.today.occupiedRooms]
        ]
      );
    case 'occupancy':
      return toCsv(
        ['التاريخ', 'غرف مشغولة', 'إجمالي الغرف', 'نسبة الإشغال %'],
        data.occupancyDaily.map((r) => [r.date, r.occupied, r.totalRooms, r.occupancyPct])
      );
    case 'room-performance':
      return toCsv(
        ['الغرفة', 'نوع الغرفة', 'الليالي المباعة', 'الإيراد', 'متوسط سعر الليلة ADR'],
        data.revenueByRoom.map((r) => [r.roomNumber, r.roomType, r.nights, money(r.revenue), r.adr])
      );
    default:
      throw new ReportRangeError(`UNKNOWN_TAB: ${String(tab)}`);
  }
}
