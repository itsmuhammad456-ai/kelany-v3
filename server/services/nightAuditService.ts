import { roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getBaseCurrency } from './fxService.ts';
import { propertyTimezone, todayInPropertyTimezone } from './collectionService.ts';
import { cairoDayWindowUtc } from './hrService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { latestClose, lockingClose, lockDayExclusive } from './dayLockService.ts';

/**
 * Night audit / day close (إقفال اليوم الليلي, migration 071).
 *
 * The review is the evidence shown before the close — revenue, dues,
 * pending payments, cash per container, arrivals / departures /
 * no-shows and occupancy, all from the same live sources as the
 * pages that own them (folio summary = getBookingFinancialSummary,
 * pending never counts as collected). The close freezes that review
 * as a snapshot with the manager's sign-off and locks the day
 * (dayLockService): backdated money edits are refused, corrections
 * go through reversal only, and reopen is manager-only with a
 * recorded reason (the row stays, marked REOPENED).
 *
 * Blockers: an OPEN front-desk shift or a future/already-closed day
 * can never close. Pending payments/approvals block too, unless the
 * manager explicitly overrides with a written reason — the pending
 * list is then frozen into the snapshot, never silently absorbed.
 */

export interface NightAuditCheck {
  code: string;
  labelAr: string;
  ok: boolean;
  /** hard = can never close; soft = manager override with reason; warn = attention only */
  level: 'hard' | 'soft' | 'warn';
  detailAr: string;
}

export interface NightAuditRow {
  id: number;
  property_id: number;
  audit_date: string;
  status: 'CLOSED' | 'REOPENED';
  revenue_total: number;
  collected_total: number;
  pending_total: number;
  dues_total: number;
  occupancy_pct: number;
  snapshot_json: string;
  checklist_json: string;
  override_reason: string;
  notes: string;
  closed_by: number | null;
  closed_by_name?: string | null;
  closed_at: string | null;
  reopened_by: number | null;
  reopened_by_name?: string | null;
  reopened_at: string | null;
  reopen_reason: string;
  created_at: string;
  updated_at: string;
}

export interface NightAuditReview {
  date: string;
  today: string;
  baseCurrency: string;
  status: 'OPEN' | 'CLOSED' | 'REOPENED';
  close: NightAuditRow | null;
  revenue: {
    roomNightByCurrency: Array<{ currency: string; rooms: number; amount: number }>;
    folioByType: Array<{ chargeType: string; currency: string; count: number; amount: number }>;
    folioTotalByCurrency: Array<{ currency: string; amount: number }>;
  };
  collected: {
    byMethod: Array<{ method: string; direction: string; currency: string; count: number; amount: number }>;
    inboundByCurrency: Array<{ currency: string; amount: number }>;
    refundByCurrency: Array<{ currency: string; amount: number }>;
    expensesBySection: Array<{ section: string; currency: string; count: number; amount: number }>;
  };
  pending: {
    paymentsCount: number;
    byCurrency: Array<{ currency: string; count: number; amount: number }>;
    approvalsCount: number;
    items: Array<{ paymentNumber: string; direction: string; amount: number; currency: string; method: string; createdAt: string; bookingNumber: string | null }>;
  };
  dues: {
    byCurrency: Array<{ currency: string; bookings: number; balanceDue: number; guestDue: number; pendingCovered: number }>;
    items: Array<{ bookingId: number; bookingNumber: string; roomNumber: string | null; guestName: string | null; currency: string; balanceDue: number; guestDue: number; pendingCovered: number }>;
  };
  containers: Array<{
    id: number; code: string; nameAr: string; kind: string; currency: string;
    currentBalance: number; todayIn: number; todayOut: number; todayNet: number;
  }>;
  movement: {
    arrivals: Array<{ roomNumber: string; guestName: string | null; status: string; bookingNumber: string }>;
    departures: Array<{ roomNumber: string; guestName: string | null; status: string; bookingNumber: string }>;
    noShows: Array<{ roomNumber: string; guestName: string | null; bookingNumber: string }>;
    arrivalsPending: number;
    departuresPending: number;
  };
  occupancy: { totalRooms: number; occupiedRooms: number; inHouseRooms: number; occupancyPct: number; adr: number; revPar: number };
  checks: NightAuditCheck[];
  canClose: boolean;
  requiresOverride: boolean;
}

export const NIGHT_AUDIT_CONFIRMATIONS = ['cashCounted', 'arrivalsReviewed', 'duesReviewed'] as const;
export type NightAuditConfirmations = Record<(typeof NIGHT_AUDIT_CONFIRMATIONS)[number], boolean>;

const CONFIRMATION_AR: Record<string, string> = {
  cashCounted: 'تم عدّ النقدية في الحاويات ومطابقتها',
  arrivalsReviewed: 'تمت مراجعة الوصول والمغادرة وعدم الحضور',
  duesReviewed: 'تمت مراجعة المستحقات على النزلاء'
};

function naError(code: string, message: string, status = 400): AccountingError {
  return new AccountingError(code, message, status);
}

export function assertValidAuditDate(date: string): void {
  // Round-trip check: Date.parse rolls 2026-02-31 over to Mar 3
  // instead of failing, so a fake calendar day used to be closable.
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!m || !d || d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw naError('VALIDATION_ERROR', 'التاريخ مطلوب بصيغة YYYY-MM-DD ويومًا حقيقيًا في التقويم', 400);
  }
}

export async function getNightAudit(db: Db, propertyId: number, date: string): Promise<NightAuditRow | null> {
  const row = await db
    .prepare(
      `SELECT na.*, cu.full_name AS closed_by_name, ru.full_name AS reopened_by_name
       FROM night_audits na
       LEFT JOIN users cu ON cu.id = na.closed_by
       LEFT JOIN users ru ON ru.id = na.reopened_by
       WHERE na.property_id = ? AND na.audit_date = ?`
    )
    .get(propertyId, date) as NightAuditRow | undefined;
  return row ?? null;
}

export async function listNightAudits(db: Db, propertyId: number, limit = 31): Promise<NightAuditRow[]> {
  return await db
    .prepare(
      `SELECT na.*, cu.full_name AS closed_by_name, ru.full_name AS reopened_by_name
       FROM night_audits na
       LEFT JOIN users cu ON cu.id = na.closed_by
       LEFT JOIN users ru ON ru.id = na.reopened_by
       WHERE na.property_id = ? ORDER BY na.audit_date DESC LIMIT ?`
    )
    .all(propertyId, Math.min(Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 31, 1), 92)) as NightAuditRow[];
}

const sumByCurrency = (rows: Array<{ currency: string; amount: number }>) => {
  const map = new Map<string, number>();
  for (const r of rows) map.set(r.currency, roundMoney((map.get(r.currency) || 0) + Number(r.amount || 0)));
  return [...map.entries()].map(([currency, amount]) => ({ currency, amount })).sort((a, b) => a.currency.localeCompare(b.currency));
};

export async function nightAuditReview(db: Db, propertyId: number, date: string): Promise<NightAuditReview> {
  assertValidAuditDate(date);
  const today = await todayInPropertyTimezone(db, propertyId);
  const timezone = await propertyTimezone(db, propertyId);
  // Business-day window in the property timezone (QA 2026-12-26):
  // created_at is UTC, so date(created_at) = audit date was the UTC
  // day — 00:00-02:00 Cairo money fell into the previous close and
  // the snapshot froze the wrong collected/pending/container totals.
  const dayWin = cairoDayWindowUtc(date, date, timezone);
  const baseCurrency = await getBaseCurrency(db, propertyId);
  const close = await getNightAudit(db, propertyId, date);
  const status: NightAuditReview['status'] = close ? close.status : 'OPEN';

  // --- Revenue: room-night value (nightly rate of stays actually in
  // house that night) + folio charges posted that day, per currency.
  const roomNightByCurrency = await db
    .prepare(
      `SELECT b.currency AS currency, COUNT(*) AS rooms, COALESCE(SUM(s.nightly_rate), 0) AS amount
       FROM stays s JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.status IN ('CHECKED_IN', 'CHECKED_OUT')
         AND s.check_in_date <= ? AND s.check_out_date > ?
       GROUP BY b.currency ORDER BY b.currency`
    )
    .all(propertyId, date, date) as Array<{ currency: string; rooms: number; amount: number }>;
  const folioByType = await db
    .prepare(
      `SELECT fc.charge_type AS "chargeType", b.currency AS currency, COUNT(*) AS count,
              COALESCE(SUM(fc.total_amount), 0) AS amount
       FROM folio_charges fc JOIN bookings b ON b.id = fc.booking_id
       WHERE fc.property_id = ? AND fc.status = 'POSTED' AND fc.charge_date = ?
       GROUP BY fc.charge_type, b.currency ORDER BY amount DESC`
    )
    .all(propertyId, date) as NightAuditReview['revenue']['folioByType'];

  // --- Collected that day (approved only; pending is never collected).
  const collectedByMethod = await db
    .prepare(
      `SELECT payment_method AS method, direction, currency, COUNT(*) AS count,
              COALESCE(SUM(amount), 0) AS amount
       FROM payments
       WHERE property_id = ? AND status = 'APPROVED' AND created_at >= ? AND created_at < ?
       GROUP BY payment_method, direction, currency ORDER BY amount DESC`
    )
    .all(propertyId, dayWin.startSql, dayWin.endSql) as NightAuditReview['collected']['byMethod'];
  const expensesBySection = await db
    .prepare(
      `SELECT section, currency, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount
       FROM expenses
       WHERE property_id = ? AND status = 'APPROVED' AND expense_date = ?
       GROUP BY section, currency ORDER BY amount DESC`
    )
    .all(propertyId, date) as NightAuditReview['collected']['expensesBySection'];

  // --- Pending up to end of the audit day.
  const pendingByCurrency = await db
    .prepare(
      `SELECT currency, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount
       FROM payments
       WHERE property_id = ? AND status = 'PENDING_APPROVAL' AND created_at < ?
       GROUP BY currency ORDER BY currency`
    )
    .all(propertyId, dayWin.endSql) as Array<{ currency: string; count: number; amount: number }>;
  const pendingItems = await db
    .prepare(
      `SELECT p.payment_number AS "paymentNumber", p.direction, p.amount, p.currency,
              p.payment_method AS method, p.created_at AS "createdAt", b.booking_number AS "bookingNumber"
       FROM payments p LEFT JOIN bookings b ON b.id = p.booking_id
       WHERE p.property_id = ? AND p.status = 'PENDING_APPROVAL' AND p.created_at < ?
       ORDER BY p.created_at ASC LIMIT 20`
    )
    .all(propertyId, dayWin.endSql) as NightAuditReview['pending']['items'];
  const pendingApprovals = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM approval_requests
       WHERE property_id = ? AND status = 'PENDING_APPROVAL' AND requested_at < ?`
    )
    .get(propertyId, dayWin.endSql) as { c: number };
  const pendingPaymentsCount = pendingByCurrency.reduce((n, r) => n + Number(r.count || 0), 0);

  // --- Dues: in-house + arriving today + departing today bookings,
  // official due from the same summary the booking card shows.
  const dueBookings = await db
    .prepare(
      `SELECT DISTINCT b.id AS booking_id, b.booking_number, r.room_number, g.full_name_ar AS guest_name
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       LEFT JOIN stay_guests sg ON sg.stay_id = s.id AND sg.is_primary = true
       LEFT JOIN guests g ON g.id = sg.guest_id
       WHERE s.property_id = ? AND (
         s.status = 'CHECKED_IN'
         OR (s.status = 'CONFIRMED' AND s.check_in_date = ?)
         OR (s.status = 'CHECKED_OUT' AND s.check_out_date = ?)
       )
       ORDER BY r.room_number ASC LIMIT 60`
    )
    .all(propertyId, date, date) as Array<{ booking_id: number; booking_number: string; room_number: string; guest_name: string | null }>;
  const dueItems: NightAuditReview['dues']['items'] = [];
  const seenBooking = new Set<number>();
  const uniqueDue = dueBookings.filter((row) => {
    if (seenBooking.has(row.booking_id)) return false;
    seenBooking.add(row.booking_id);
    return true;
  });
  // QA 2026-12-24 perf: financial summaries are independent reads —
  // run them concurrently instead of one awaited round-trip per
  // booking (274 SQL statements sequentially on Postgres).
  const dueFins = await Promise.all(
    uniqueDue.map(async (row) => ({ row, fin: await getBookingFinancialSummary(db, row.booking_id) }))
  );
  for (const { row, fin } of dueFins) {
    if (fin.balanceDue <= 0.005 && fin.pendingCoveredDue <= 0.005) continue;
    dueItems.push({
      bookingId: row.booking_id,
      bookingNumber: row.booking_number,
      roomNumber: row.room_number,
      guestName: row.guest_name,
      currency: fin.currency,
      balanceDue: roundMoney(fin.balanceDue),
      guestDue: roundMoney(fin.guestDue),
      pendingCovered: roundMoney(fin.pendingCoveredDue)
    });
  }
  dueItems.sort((a, b) => b.balanceDue - a.balanceDue);
  const duesByCurrencyMap = new Map<string, { currency: string; bookings: number; balanceDue: number; guestDue: number; pendingCovered: number }>();
  for (const d of dueItems) {
    const cur = duesByCurrencyMap.get(d.currency) || { currency: d.currency, bookings: 0, balanceDue: 0, guestDue: 0, pendingCovered: 0 };
    cur.bookings += 1;
    cur.balanceDue = roundMoney(cur.balanceDue + d.balanceDue);
    cur.guestDue = roundMoney(cur.guestDue + d.guestDue);
    cur.pendingCovered = roundMoney(cur.pendingCovered + d.pendingCovered);
    duesByCurrencyMap.set(d.currency, cur);
  }

  // --- Cash per container (mirrors excluded — they duplicate a box).
  const containers = await db
    .prepare(
      `SELECT c.id, c.code, c.name_ar AS "nameAr", c.kind, c.currency,
              c.current_balance AS "currentBalance",
              COALESCE(SUM(CASE WHEN t.signed_amount > 0 THEN t.signed_amount ELSE 0 END), 0) AS "todayIn",
              COALESCE(SUM(CASE WHEN t.signed_amount < 0 THEN -t.signed_amount ELSE 0 END), 0) AS "todayOut",
              COALESCE(SUM(t.signed_amount), 0) AS "todayNet"
       FROM cash_containers c
       LEFT JOIN cash_container_transactions t
         ON t.container_id = c.id AND t.property_id = c.property_id AND t.created_at >= ? AND t.created_at < ?
       WHERE c.property_id = ? AND c.is_active = true AND (c.is_mirror = false OR c.is_mirror IS NULL)
       GROUP BY c.id, c.code, c.name_ar, c.kind, c.currency, c.current_balance
       ORDER BY c.code ASC`
    )
    .all(dayWin.startSql, dayWin.endSql, propertyId) as NightAuditReview['containers'];
  for (const c of containers) {
    c.currentBalance = roundMoney(Number(c.currentBalance || 0));
    c.todayIn = roundMoney(Number(c.todayIn || 0));
    c.todayOut = roundMoney(Number(c.todayOut || 0));
    c.todayNet = roundMoney(Number(c.todayNet || 0));
  }

  // --- Movement of the day.
  const movementRows = async (where: string) =>
    await db
      .prepare(
        `SELECT r.room_number AS "roomNumber", g.full_name_ar AS "guestName", s.status, b.booking_number AS "bookingNumber"
         FROM stays s
         JOIN rooms r ON r.id = s.room_id
         JOIN bookings b ON b.id = s.booking_id
         LEFT JOIN stay_guests sg ON sg.stay_id = s.id AND sg.is_primary = true
         LEFT JOIN guests g ON g.id = sg.guest_id
         WHERE s.property_id = ? AND ${where}
         ORDER BY r.room_number ASC LIMIT 100`
      )
      .all(propertyId, date) as Array<{ roomNumber: string; guestName: string | null; status: string; bookingNumber: string }>;
  const arrivals = await movementRows(`s.check_in_date = ? AND s.status IN ('CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT')`);
  const departures = await movementRows(`s.check_out_date = ? AND s.status IN ('CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT')`);
  const noShows = (await movementRows(`s.check_in_date = ? AND s.status = 'NO_SHOW'`)).map((r) => ({
    roomNumber: r.roomNumber, guestName: r.guestName, bookingNumber: r.bookingNumber
  }));
  const arrivalsPending = arrivals.filter((a) => a.status === 'CONFIRMED').length;
  const departuresPending = departures.filter((d) => d.status === 'CHECKED_IN').length;

  // --- Occupancy of the night.
  const totalRooms = Number(
    ((await db.prepare(`SELECT COUNT(*) AS c FROM rooms WHERE property_id = ? AND is_active = true`).get(propertyId)) as { c: number }).c || 0
  );
  const occupiedRooms = roomNightByCurrency.reduce((n, r) => n + Number(r.rooms || 0), 0);
  const inHouseRooms = Number(
    ((await db.prepare(`SELECT COUNT(*) AS c FROM stays WHERE property_id = ? AND status = 'CHECKED_IN'`).get(propertyId)) as { c: number }).c || 0
  );
  const roomRevenueBase = roundMoney(
    roomNightByCurrency.filter((r) => r.currency === baseCurrency).reduce((n, r) => n + Number(r.amount || 0), 0)
  );
  const occupancy = {
    totalRooms,
    occupiedRooms,
    inHouseRooms,
    occupancyPct: totalRooms > 0 ? roundMoney((occupiedRooms / totalRooms) * 100) : 0,
    adr: occupiedRooms > 0 ? roundMoney(roomRevenueBase / occupiedRooms) : 0,
    revPar: totalRooms > 0 ? roundMoney(roomRevenueBase / totalRooms) : 0
  };

  // --- Checklist.
  const checks: NightAuditCheck[] = [];
  if (date > today) {
    checks.push({ code: 'FUTURE_DATE', labelAr: 'تاريخ مستقبلي', ok: false, level: 'hard', detailAr: `لا يمكن إقفال يوم ${date} لأنه لم يأتِ بعد (اليوم ${today})` });
  }
  if (status === 'CLOSED') {
    checks.push({ code: 'ALREADY_CLOSED', labelAr: 'اليوم مقفول بالفعل', ok: false, level: 'hard', detailAr: `أُقفل بواسطة ${close?.closed_by_name || '—'} في ${String(close?.closed_at || '').slice(0, 16)} — إعادة الفتح للمدير فقط وبسبب موثّق` });
  }
  const covering = status !== 'CLOSED' ? await lockingClose(db, propertyId, date) : null;
  if (covering && covering.audit_date > date) {
    checks.push({ code: 'COVERED_BY_LATER_CLOSE', labelAr: 'مغطى بإقفال لاحق', ok: false, level: 'hard', detailAr: `يوم ${covering.audit_date} مقفول بالفعل، وهو يقفل كل ما قبله — لا حاجة لإقفال ${date} منفصلًا` });
  }
  const openShifts = await db
    .prepare(`SELECT shift_number, shift_name, shift_date FROM fd_shifts WHERE property_id = ? AND status = 'OPEN' ORDER BY opened_at ASC`)
    .all(propertyId) as Array<{ shift_number: string; shift_name: string; shift_date: string }>;
  checks.push({
    code: 'OPEN_SHIFT', labelAr: 'ورديات الاستقبال مغلقة', ok: openShifts.length === 0, level: 'hard',
    detailAr: openShifts.length === 0
      ? 'لا توجد وردية مفتوحة'
      : openShifts.map((s) => `وردية ${s.shift_number} (${s.shift_date}) ما زالت مفتوحة — أغلقها من صفحة الورديات أولًا`).join('، ')
  });
  const pendingTotalCount = pendingPaymentsCount + Number(pendingApprovals.c || 0);
  checks.push({
    code: 'PENDING', labelAr: 'لا عمليات معلّقة', ok: pendingTotalCount === 0, level: 'soft',
    detailAr: pendingTotalCount === 0
      ? 'لا دفعات ولا موافقات معلّقة'
      : `${pendingPaymentsCount} دفعة معلّقة و${pendingApprovals.c} طلب موافقة معلّق — المعلّق لا يُحسب محصّلًا. اعتمدها أو ارفضها، أو تجاوزها المدير بسبب مكتوب وتُجمَّد في لقطة الإقفال`
  });
  const unreceived = await db
    .prepare(`SELECT COUNT(*) AS c FROM fd_shifts WHERE property_id = ? AND status = 'CLOSED' AND received_by IS NULL AND shift_date <= ?`)
    .get(propertyId, date) as { c: number };
  checks.push({
    code: 'UNRECEIVED_SHIFTS', labelAr: 'الورديات المغلقة مُستلَمة', ok: Number(unreceived.c || 0) === 0, level: 'warn',
    detailAr: Number(unreceived.c || 0) === 0 ? 'كل الورديات المغلقة تم استلامها' : `${unreceived.c} وردية مغلقة بانتظار استلام المدير`
  });
  checks.push({
    code: 'ARRIVALS', labelAr: 'وصول اليوم مكتمل', ok: arrivalsPending === 0, level: 'warn',
    detailAr: arrivalsPending === 0 ? `وصل ${arrivals.length} وسجّلوا دخولهم` : `${arrivalsPending} وصول متوقع لم يسجّل دخول بعد — تأكد أنه ليس عدم حضور (No-show)`
  });
  checks.push({
    code: 'DEPARTURES', labelAr: 'مغادرة اليوم مكتملة', ok: departuresPending === 0, level: 'warn',
    detailAr: departuresPending === 0 ? `غادر ${departures.length} وسجّلوا خروجهم` : `${departuresPending} مغادرة متوقعة لم تسجّل خروج بعد`
  });
  checks.push({
    code: 'DUES', labelAr: 'المستحقات مراجعة', ok: dueItems.length === 0, level: 'warn',
    detailAr: dueItems.length === 0
      ? 'لا مستحقات مفتوحة على نزلاء اليوم'
      : `${dueItems.length} حجز عليه مستحق رسمي — راجعها في قائمة المستحقات قبل التوقيع`
  });

  const hardFailed = checks.some((c) => c.level === 'hard' && !c.ok);
  const softFailed = checks.some((c) => c.level === 'soft' && !c.ok);
  return {
    date, today, baseCurrency, status, close,
    revenue: {
      roomNightByCurrency: roomNightByCurrency.map((r) => ({ currency: r.currency, rooms: Number(r.rooms || 0), amount: roundMoney(Number(r.amount || 0)) })),
      folioByType: folioByType.map((r) => ({ ...r, count: Number(r.count || 0), amount: roundMoney(Number(r.amount || 0)) })),
      folioTotalByCurrency: sumByCurrency(folioByType)
    },
    collected: {
      byMethod: collectedByMethod.map((r) => ({ ...r, count: Number(r.count || 0), amount: roundMoney(Number(r.amount || 0)) })),
      inboundByCurrency: sumByCurrency(collectedByMethod.filter((r) => r.direction === 'INBOUND')),
      refundByCurrency: sumByCurrency(collectedByMethod.filter((r) => r.direction === 'REFUND')),
      expensesBySection: expensesBySection.map((r) => ({ ...r, count: Number(r.count || 0), amount: roundMoney(Number(r.amount || 0)) }))
    },
    pending: {
      paymentsCount: pendingPaymentsCount,
      byCurrency: pendingByCurrency.map((r) => ({ currency: r.currency, count: Number(r.count || 0), amount: roundMoney(Number(r.amount || 0)) })),
      approvalsCount: Number(pendingApprovals.c || 0),
      items: pendingItems.map((r) => ({ ...r, amount: roundMoney(Number(r.amount || 0)), createdAt: String(r.createdAt || '') }))
    },
    dues: { byCurrency: [...duesByCurrencyMap.values()], items: dueItems },
    containers,
    movement: { arrivals, departures, noShows, arrivalsPending, departuresPending },
    occupancy,
    checks,
    canClose: !hardFailed,
    requiresOverride: softFailed
  };
}

export async function closeNightAudit(
  db: Db,
  propertyId: number,
  input: { date: string; confirmations: Partial<NightAuditConfirmations>; overrideReason?: string; notes?: string },
  actor: AuthUser
): Promise<{ close: NightAuditRow; review: NightAuditReview }> {
  assertValidAuditDate(input.date);
  // Exclusive day lock FIRST (QA 2026-12-25): wait out in-flight
  // money transactions (shared lock) before freezing the review, and
  // hold money arriving during the close until commit — it then
  // re-checks and is refused DAY_CLOSED. Must precede any shared
  // lock in this transaction (lock-order rule, db/dayLockGuard.ts).
  // Effective inside the caller's transaction (runIdempotent route).
  await lockDayExclusive(db, propertyId);
  const review = await nightAuditReview(db, propertyId, input.date);
  const missing = NIGHT_AUDIT_CONFIRMATIONS.filter((k) => input.confirmations?.[k] !== true);
  if (missing.length > 0) {
    throw naError(
      'CHECKLIST_INCOMPLETE',
      `قائمة الإقفال غير مكتملة — أكّد أولًا: ${missing.map((k) => CONFIRMATION_AR[k]).join('؛ ')}`,
      400
    );
  }
  const hardFailed = review.checks.filter((c) => c.level === 'hard' && !c.ok);
  if (hardFailed.length > 0) {
    const already = hardFailed.find((c) => c.code === 'ALREADY_CLOSED');
    throw naError(
      already ? 'ALREADY_CLOSED' : 'NIGHT_AUDIT_BLOCKED',
      `لا يمكن إقفال يوم ${input.date}: ${hardFailed.map((c) => c.detailAr).join('؛ ')}`,
      409
    );
  }
  const overrideReason = String(input.overrideReason || '').trim();
  if (overrideReason.length > 2000 || String(input.notes || '').length > 2000) {
    throw naError('VALIDATION_ERROR', 'سبب التجاوز والملاحظات بحد أقصى 2000 حرف', 400);
  }
  if (review.requiresOverride && overrideReason.length < 10) {
    throw naError(
      'PENDING_OVERRIDE_REQUIRED',
      'توجد عمليات معلّقة — اعتمدها أو ارفضها أولًا، أو اكتب سبب تجاوز واضحًا (10 أحرف على الأقل) ليُسجَّل بتوقيعك في لقطة الإقفال',
      409
    );
  }
  const base = review.baseCurrency;
  const baseAmount = (rows: Array<{ currency: string; amount: number }>) =>
    roundMoney(rows.filter((r) => r.currency === base).reduce((n, r) => n + Number(r.amount || 0), 0));
  const revenueTotal = roundMoney(baseAmount(review.revenue.roomNightByCurrency) + baseAmount(review.revenue.folioTotalByCurrency));
  const collectedTotal = baseAmount(review.collected.inboundByCurrency);
  const pendingTotal = baseAmount(review.pending.byCurrency);
  const duesTotal = roundMoney(
    review.dues.byCurrency.filter((d) => d.currency === base).reduce((n, d) => n + d.balanceDue, 0)
  );
  const now = new Date().toISOString();
  const snapshot = {
    ...review,
    close: undefined,
    confirmations: input.confirmations,
    overrideReason,
    signOff: { by: actor.id, name: actor.fullName, username: actor.username, at: now }
  };
  const upsert = await db.prepare(
    `INSERT INTO night_audits
       (property_id, audit_date, status, revenue_total, collected_total, pending_total, dues_total,
        occupancy_pct, snapshot_json, checklist_json, override_reason, notes, closed_by, closed_at, updated_at)
     VALUES (?, ?, 'CLOSED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(property_id, audit_date) DO UPDATE SET
       status = 'CLOSED', revenue_total = excluded.revenue_total,
       collected_total = excluded.collected_total, pending_total = excluded.pending_total,
       dues_total = excluded.dues_total, occupancy_pct = excluded.occupancy_pct,
       snapshot_json = excluded.snapshot_json, checklist_json = excluded.checklist_json,
       override_reason = excluded.override_reason, notes = excluded.notes,
       closed_by = excluded.closed_by, closed_at = excluded.closed_at,
       reopened_by = NULL, reopened_at = NULL, reopen_reason = '',
       updated_at = excluded.updated_at
     WHERE night_audits.status = 'REOPENED'`
  ).run(
    propertyId, input.date, revenueTotal, collectedTotal, pendingTotal, duesTotal,
    review.occupancy.occupancyPct, JSON.stringify(snapshot),
    JSON.stringify({ checks: review.checks, confirmations: input.confirmations }),
    overrideReason, String(input.notes || ''), actor.id, now, now
  );
  // Concurrent double close (Postgres): the review above can pass in
  // two transactions at once; the upsert's WHERE makes exactly one
  // win — the loser updates 0 rows instead of overwriting the
  // winner's snapshot/sign-off and double-auditing.
  if (upsert.changes !== 1) {
    throw naError('ALREADY_CLOSED', `يوم ${input.date} مقفول بالفعل — إعادة الفتح للمدير فقط وبسبب موثّق`, 409);
  }
  const close = (await getNightAudit(db, propertyId, input.date))!;
  await writeArabicAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'NIGHT_AUDIT_CLOSED', entityType: 'NIGHT_AUDIT', entityId: close.id, entityLabel: input.date,
    messageAr: `تم إقفال يوم ${input.date} (إقفال ليلي) بتوقيع ${actor.fullName} — إيراد ${revenueTotal} ${base}، محصّل ${collectedTotal} ${base}، معلّق ${pendingTotal} ${base}، مستحقات ${duesTotal} ${base}، إشغال ${review.occupancy.occupancyPct}٪${overrideReason ? ` — تجاوز معلّقات بسبب: ${overrideReason}` : ''}`,
    reason: overrideReason,
    after: { status: 'CLOSED', revenueTotal, collectedTotal, pendingTotal, duesTotal, occupancyPct: review.occupancy.occupancyPct }
  });
  return { close, review: await nightAuditReview(db, propertyId, input.date) };
}

export async function reopenNightAudit(
  db: Db,
  propertyId: number,
  input: { date: string; reason: string },
  actor: AuthUser
): Promise<NightAuditRow> {
  assertValidAuditDate(input.date);
  const reason = String(input.reason || '').trim();
  if (reason.length < 10 || reason.length > 2000) {
    throw naError('VALIDATION_ERROR', 'سبب إعادة الفتح مطلوب وواضح (10 أحرف على الأقل وبحد أقصى 2000 حرف) — يُسجَّل في التدقيق', 400);
  }
  // Exclusive day lock first, same protocol as close: a reopen must
  // not interleave with money movements checking the closed day.
  await lockDayExclusive(db, propertyId);
  const row = await getNightAudit(db, propertyId, input.date);
  if (!row || row.status !== 'CLOSED') {
    throw naError('NOT_CLOSED', `يوم ${input.date} ليس مقفولًا — لا شيء يُعاد فتحه`, 409);
  }
  // A later close covers this day: reopening it now changes nothing
  // (still locked) yet silently unlocks it when the later day is
  // reopened. Force reverse order: latest closed day first.
  const covering = await latestClose(db, propertyId);
  if (covering && covering.audit_date > input.date) {
    throw naError(
      'COVERED_BY_LATER_CLOSE',
      `يوم ${covering.audit_date} مقفول وهو يقفل كل ما قبله — أعد فتح يوم ${covering.audit_date} أولًا، ثم ${input.date}`,
      409
    );
  }
  const now = new Date().toISOString();
  const upd = await db.prepare(
    `UPDATE night_audits SET status = 'REOPENED', reopened_by = ?, reopened_at = ?,
       reopen_reason = ?, updated_at = ? WHERE id = ? AND property_id = ? AND status = 'CLOSED'`
  ).run(actor.id, now, reason, now, row.id, propertyId);
  if (upd.changes !== 1) {
    throw naError('NOT_CLOSED', `يوم ${input.date} ليس مقفولًا — لا شيء يُعاد فتحه`, 409);
  }
  const reopened = (await getNightAudit(db, propertyId, input.date))!;
  await writeArabicAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'NIGHT_AUDIT_REOPENED', entityType: 'NIGHT_AUDIT', entityId: row.id, entityLabel: input.date,
    messageAr: `تمت إعادة فتح يوم ${input.date} بعد الإقفال الليلي بواسطة ${actor.fullName} — السبب: ${reason}`,
    reason,
    after: { status: 'REOPENED' }
  });
  return reopened;
}
