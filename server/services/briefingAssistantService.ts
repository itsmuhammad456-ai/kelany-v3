import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency } from './fxService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { computeCollections, todayInPropertyTimezone } from './collectionService.ts';
import {
  formatDateAr,
  getDayAvailability,
  parseArabicDate,
  toWesternDigits
} from './availabilityAssistantService.ts';
import { addDaysISO, roundMoney } from '../utils/crypto.ts';


/**
 * Morning daily briefing for the Kelany assistant (read-only).
 *
 * One cohesive report for a date (default: today in the PROPERTY
 * timezone — Africa/Cairo unless the property says otherwise):
 * arrivals, departures, occupancy for the night, expected collections,
 * pending approvals, and (merged in by the handler, which owns the
 * housekeeping query) dirty rooms.
 *
 * Sources are the SAME queries the pages use — never a parallel
 * definition that could drift:
 * - Arrivals/departures: the frontdesk board's stays query
 *   (assistantService.getBoardData), parameterised by date; balances
 *   from getBookingFinancialSummary, the booking card's own source.
 * - Occupancy: the availability logic itself — getDayAvailability
 *   (getAvailableRooms: half-day aware + channel blocks). Occupied =
 *   total − free − maintenance (a maintenance room is not "occupied",
 *   it is out of service — same categories as the board's roomStats).
 * - Expected collections: await computeCollections (the daily collection
 *   reminders) with the requested date as todayOverride — the monitor
 *   (expected/collected/remaining/overdue) and every due-today/overdue
 *   row, not just the remindable ones the window shows.
 * - Pending approvals: the approval centre's own query
 *   (approval_requests PENDING_APPROVAL, oldest first). A user without
 *   approvals.view sees only their own requests — the same rule as the
 *   approvals_pending intent (mirrors getMyPending).
 *
 * The assistant executes nothing: this is a report only.
 */

export type BriefingDateKind = 'today' | 'tomorrow' | 'yesterday' | 'date';

export interface ResolvedBriefingDate {
  iso: string;
  /** e.g. 'next-month' when «يوم 20» already passed this month. */
  note?: string;
  kind: BriefingDateKind;
}

/**
 * Resolve the date a briefing question means. «أمس»/«امبارح»/«أول
 * أمس» are handled here — parseArabicDate does not cover yesterday
 * (it is built for future bookings, where a past date is an error);
 * everything else delegates to it, so the briefing accepts exactly
 * the same Arabic date forms as the availability questions. A
 * specific PAST date is valid for a briefing (the data exists) — only
 * the rollover notes ('next-month'/'next-year') are carried through
 * and stated in the answer, never silent.
 */
export function resolveBriefingDate(raw: string, todayISO: string): ResolvedBriefingDate {
  const q = toWesternDigits(raw);
  const words = q.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
  const yIdx = words.findIndex((w) => w === 'امس' || w === 'امبارح' || w === 'البارح');
  if (yIdx >= 0) {
    const dayBefore = yIdx > 0 && (words[yIdx - 1] === 'اول' || words[yIdx - 1] === 'أول');
    return { iso: addDaysISO(todayISO, dayBefore ? -2 : -1), kind: 'yesterday' };
  }
  const parsed = parseArabicDate(raw, todayISO);
  if (parsed) {
    const kind: BriefingDateKind =
      parsed.iso === todayISO
        ? 'today'
        : parsed.iso === addDaysISO(todayISO, 1)
          ? 'tomorrow'
          : 'date';
    return { iso: parsed.iso, note: parsed.note, kind };
  }
  return { iso: todayISO, kind: 'today' };
}

/** «اليوم» in the property timezone (Africa/Cairo by default). */
export async function briefingToday(db: Db, propertyId: number): Promise<string> {
  return await todayInPropertyTimezone(db, propertyId);
}

export interface BriefingStayItem {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  roomTypeNameAr: string;
  balanceDue: number;
  guestDue: number;
  pendingCoveredDue: number;
  currency: string;
  vipLevel: string;
}

export interface BriefingCollectionRow {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  currency: string;
  schedule: string;
  dueToday: number;
  overdue: number;
  totalDue: number;
  pendingAmount: number;
  daysLate: number;
}

export interface BriefingApprovalItem {
  requestNumber: string;
  typeLabel: string;
  amount: number;
  currency: string;
  requesterName: string;
  bookingNumber: string | null;
  requestedAt: string;
  ageDays: number;
}

/** Approval operation_type -> Arabic label (mirrors assistantService's map). */
const OPERATION_TYPE_LABELS: Record<string, string> = {
  PAYMENT_RECEIPT: 'دفعة',
  REFUND: 'استرداد',
  EXPENSE: 'مصروف',
  EXPENSE_PAYMENT: 'صرف مصروف',
  CASH_ADJUSTMENT: 'تسوية خزنة',
  CURRENCY_EXCHANGE: 'تحويل عملة',
  MANUAL_JOURNAL: 'قيد يدوي',
  INVOICE_VOID: 'إلغاء فاتورة',
  BOOKING_CANCEL_FEE: 'رسوم إلغاء حجز',
  EXCEPTIONAL_DISCOUNT: 'خصم استثنائي',
  RATE_OVERRIDE: 'تجاوز سعر الغرفة',
  FB_ORDER_DISCOUNT: 'خصم بوفيه'
};
function operationTypeLabel(op: unknown): string {
  const code = String(op || '');
  return OPERATION_TYPE_LABELS[code] || code || 'طلب';
}

const MAX_ITEMS = 10;

export interface DailyBriefing {
  date: string;
  dateLabel: string;
  dateKind: BriefingDateKind;
  baseCurrency: string;
  /** null when the caller may not see the board (frontdesk/reservations/dashboard). */
  arrivals: { count: number; done: number; items: BriefingStayItem[] } | null;
  departures: { count: number; done: number; items: BriefingStayItem[] } | null;
  occupancy: {
    totalRooms: number;
    occupiedRooms: number;
    freeRooms: number;
    maintenanceRooms: number;
    occupancyPct: number;
    freeByType: Array<{ typeName: string; count: number; nightlyFrom: number }>;
  } | null;
  collections: {
    expectedToday: number;
    collectedToday: number;
    remaining: number;
    overdueTotal: number;
    overdueCount: number;
    dueTodayCount: number;
    followUpCount: number;
    pendingAwaitingConfirmation: number;
    unconvertedCurrencies: string[];
    /** Detail rows (capped at 10) — every due-today/overdue booking. */
    rows: BriefingCollectionRow[];
    /** Total detail rows before the cap. */
    rowsTotal: number;
  } | null;
  approvals: { count: number; ownOnly: boolean; items: BriefingApprovalItem[] };
}

export async function getDailyBriefing(db: Db, user: AuthUser, date: string): Promise<DailyBriefing> {
  const pid = user.propertyId;
  const baseCurrency = await getBaseCurrency(db, pid);
  const dateLabel = formatDateAr(date);
  const todayCairo = await todayInPropertyTimezone(db, pid);
  const dateKind: BriefingDateKind =
    date === todayCairo ? 'today' : date === addDaysISO(todayCairo, 1) ? 'tomorrow' : date === addDaysISO(todayCairo, -1) ? 'yesterday' : 'date';
  // Split gates: guest names (arrivals/departures) are front-desk;
  // occupancy is aggregate; collections are front-desk or money-side.
  // dashboard.view alone (every role) opens none of the named/money
  // sections.
  const canStays =
    user.permissions.includes('frontdesk.operate') ||
    user.permissions.includes('reservations.view');
  const canOccupancy = canStays || user.permissions.includes('rooms.view');
  const canCollections =
    canStays ||
    user.permissions.includes('accounting.view') ||
    user.permissions.includes('payments.view');
  const canBoard = canStays || canOccupancy || canCollections;
  const canSeeAllApprovals = user.permissions.includes('approvals.view');

  // ---- Arrivals / departures: the board's stays query, by date. ----
  let arrivals: DailyBriefing['arrivals'] = null;
  let departures: DailyBriefing['departures'] = null;
  let occupancy: DailyBriefing['occupancy'] = null;
  let collections: DailyBriefing['collections'] = null;

  if (canBoard) {
    if (canStays) {
      const baseQuery = `
        SELECT s.*, r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, rt.name_ar AS room_type_name_ar,
               bk.booking_number, bk.currency AS booking_currency, g.id AS guest_id, g.full_name, g.full_name_ar, g.phone, g.vip_level
        FROM stays s
        JOIN rooms r ON r.id = s.room_id
        JOIN room_types rt ON rt.id = s.room_type_id
        JOIN bookings bk ON bk.id = s.booking_id
        JOIN guests g ON g.id = bk.primary_guest_id
        WHERE s.property_id = ?
      `;
      const finCache = new Map<number, { balanceDue: number; guestDue: number; pendingCoveredDue: number }>();
      const finFor = async (bookingId: number) => {
        const hit = finCache.get(bookingId);
        if (hit) return hit;
        const fin = await getBookingFinancialSummary(db, bookingId);
        const v = {
          balanceDue: Math.max(0, roundMoney(fin.balanceDue)),
          guestDue: Math.max(0, roundMoney(fin.guestDue)),
          pendingCoveredDue: roundMoney(fin.pendingCoveredDue)
        };
        finCache.set(bookingId, v);
        return v;
      };
      const toItem = async (row: Record<string, unknown>): Promise<BriefingStayItem> => {
        const fin = await finFor(Number(row.booking_id));
        return {
          bookingNumber: String(row.booking_number),
          roomNumber: String(row.room_number),
          guestName: String(row.full_name_ar || row.full_name),
          roomTypeNameAr: String(row.room_type_name_ar || ''),
          balanceDue: fin.balanceDue,
          guestDue: fin.guestDue,
          pendingCoveredDue: fin.pendingCoveredDue,
          currency: String(row.booking_currency || baseCurrency),
          vipLevel: String(row.vip_level || '')
        };
      };
      const arrivalRows = await db
        .prepare(`${baseQuery} AND s.check_in_date = ? AND s.status = 'CONFIRMED' ORDER BY r.room_number`)
        .all(pid, date) as Array<Record<string, unknown>>;
      const arrivalsDone = Number(
        (await db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_in_date = ? AND status = 'CHECKED_IN'").get(pid, date) as { cnt: number }).cnt
      );
      arrivals = {
        count: arrivalRows.length,
        done: arrivalsDone,
        items: await Promise.all(arrivalRows.slice(0, MAX_ITEMS).map(toItem))
      };
      const departureRows = await db
        .prepare(`${baseQuery} AND s.check_out_date = ? AND s.status = 'CHECKED_IN' ORDER BY r.room_number`)
        .all(pid, date) as Array<Record<string, unknown>>;
      const departuresDone = Number(
        (await db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_out_date = ? AND status = 'CHECKED_OUT'").get(pid, date) as { cnt: number }).cnt
      );
      departures = {
        count: departureRows.length,
        done: departuresDone,
        items: await Promise.all(departureRows.slice(0, MAX_ITEMS).map(toItem))
      };

    }
    if (canOccupancy) {
      // ---- Occupancy for the night [date, date+1): availability logic. ----
      const day = await getDayAvailability(db, pid, date, addDaysISO(date, 1));
      const maintenance = Number(
        (await db.prepare(
          `SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active AND status IN ('MAINTENANCE','OUT_OF_SERVICE')`
        ).get(pid) as { cnt: number }).cnt
      );
      const occupiedRooms = Math.max(0, day.totalRooms - day.freeCount - maintenance);
      occupancy = {
        totalRooms: day.totalRooms,
        occupiedRooms,
        freeRooms: day.freeCount,
        maintenanceRooms: maintenance,
        occupancyPct: day.totalRooms > 0 ? roundMoney((occupiedRooms / day.totalRooms) * 100) : 0,
        freeByType: day.freeByType
      };

    }
    if (canCollections) {
      // ---- Expected collections: the daily reminders, for this date. ----
      const coll = await computeCollections(db, pid, date);
      const dueRows = coll.allRows.filter((r) => r.dueToday > 0.005 || r.overdue > 0.005);
      collections = {
        expectedToday: coll.monitor.expectedToday,
        collectedToday: coll.monitor.collectedToday,
        remaining: coll.monitor.remaining,
        overdueTotal: coll.monitor.overdueTotal,
        overdueCount: coll.monitor.overdueCount,
        dueTodayCount: coll.monitor.dueTodayCount,
        followUpCount: coll.monitor.followUpCount,
        pendingAwaitingConfirmation: coll.monitor.pendingAwaitingConfirmation,
        unconvertedCurrencies: coll.monitor.unconvertedCurrencies,
        rows: dueRows
          .slice(0, MAX_ITEMS)
          .map((r) => ({
            bookingNumber: r.bookingNumber,
            roomNumber: r.roomNumber,
            guestName: String(r.guestNameAr || r.guestName),
            currency: r.currency,
            schedule: r.schedule,
            dueToday: roundMoney(r.dueToday),
            overdue: roundMoney(r.overdue),
            totalDue: roundMoney(r.totalDue),
            pendingAmount: roundMoney(r.pendingAmount),
            daysLate: r.daysLate
          })),
        rowsTotal: dueRows.length
      };
    }
  }

  // ---- Pending approvals: the centre's own query, oldest first. ----
  let approvals: DailyBriefing['approvals'];
  if (canSeeAllApprovals) {
    const rows = await db
      .prepare(
        `SELECT ar.*, u1.full_name AS requester_name, bk.booking_number
         FROM approval_requests ar JOIN users u1 ON u1.id = ar.requested_by
         LEFT JOIN bookings bk ON bk.id = ar.booking_id
         WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL'
         ORDER BY ar.requested_at ASC LIMIT ${MAX_ITEMS}`
      )
      .all(pid) as Array<Record<string, unknown>>;
    const total = Number(
      (await db.prepare(`SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'`).get(pid) as { cnt: number }).cnt
    );
    approvals = {
      count: total,
      ownOnly: false,
      items: rows.map((r) => ({
        requestNumber: String(r.request_number || ''),
        typeLabel: operationTypeLabel(r.operation_type),
        amount: roundMoney(Number(r.amount || 0)),
        currency: String(r.currency || baseCurrency),
        requesterName: String(r.requester_name),
        bookingNumber: r.booking_number ? String(r.booking_number) : null,
        requestedAt: String(r.requested_at || ''),
        ageDays: Math.max(0, daysBetweenISO(String(r.requested_at || date).slice(0, 10), date))
      }))
    };
  } else {
    // Own requests only — same visibility rule as getMyPending in
    // assistantService (requested_by = me), but ordered oldest first
    // like the centre view above: the oldest pending item is the one
    // that has waited longest for a decision.
    const rows = await db
      .prepare(
        `SELECT ar.*, bk.booking_number
         FROM approval_requests ar
         LEFT JOIN bookings bk ON bk.id = ar.booking_id
         WHERE ar.property_id = ? AND ar.requested_by = ? AND ar.status = 'PENDING_APPROVAL'
         ORDER BY ar.requested_at ASC LIMIT ${MAX_ITEMS}`
      )
      .all(pid, user.id) as Array<Record<string, unknown>>;
    const total = Number(
      (await db.prepare(`SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND requested_by = ? AND status = 'PENDING_APPROVAL'`).get(pid, user.id) as { cnt: number }).cnt
    );
    approvals = {
      count: total,
      ownOnly: true,
      items: rows.map((r) => ({
        requestNumber: String(r.request_number || ''),
        typeLabel: operationTypeLabel(r.operation_type),
        amount: roundMoney(Number(r.amount || 0)),
        currency: String(r.currency || baseCurrency),
        requesterName: user.fullName,
        bookingNumber: r.booking_number ? String(r.booking_number) : null,
        requestedAt: String(r.requested_at || ''),
        ageDays: Math.max(0, daysBetweenISO(String(r.requested_at || date).slice(0, 10), date))
      }))
    };
  }

  return { date, dateLabel, dateKind, baseCurrency, arrivals, departures, occupancy, collections, approvals };
}

function daysBetweenISO(a: string, b: string): number {
  const da = new Date(`${a}T12:00:00Z`).getTime();
  const db = new Date(`${b}T12:00:00Z`).getTime();
  return Math.round((db - da) / 86400000);
}

/* ------------------------- rich payload (server → panel) ------------------------- */

export interface BriefingRich {
  kind: 'briefing';
  date: string;
  dateLabel: string;
  dateKind: 'today' | 'tomorrow' | 'yesterday' | 'date';
  baseCurrency: string;
  arrivals: DailyBriefing['arrivals'];
  departures: DailyBriefing['departures'];
  occupancy: DailyBriefing['occupancy'];
  collections: DailyBriefing['collections'];
  approvals: DailyBriefing['approvals'];
  /** null when the caller may not see housekeeping (merged in by the handler). */
  housekeeping: {
    dirtyCount: number;
    dirtyRooms: string[];
    cleaningCount: number;
    inspectedCount: number;
    readyCount: number;
  } | null;
}
