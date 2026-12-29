import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getBaseCurrency, getSetting } from './fxService.ts';
import { cairoMinutesOfDay, cairoToday, getEmployeeOrThrow, getHrSettings, type EmployeeRow } from './hrService.ts';
import { computeMonthAttendance, resolveTodayStatus, type AttendanceEventRow } from './attendanceService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { computeCollections } from './collectionService.ts';
import { getPayslip } from './payrollRunService.ts';

function boardError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

/**
 * user ↔ employee link: employees.user_id (one login ↔ at most one
 * employee — partial unique index idx_emp_user_unique, migration 037).
 * Seeded links: reception → EMP-001, housekeeping → EMP-002,
 * maintenance → EMP-003, buffet → EMP-004. A login with no linked
 * employee file has no personal board.
 */
export async function getEmployeeForUser(db: Db, propertyId: number, userId: number): Promise<EmployeeRow | null> {
  const row = await db
    .prepare('SELECT * FROM employees WHERE property_id = ? AND user_id = ?')
    .get(propertyId, userId) as EmployeeRow | undefined;
  return row || null;
}

/** Setting hr_employee_sees_own_salary (migration 039, default '1'). */
export async function employeeSeesOwnSalary(db: Db, propertyId: number): Promise<boolean> {
  return await getSetting(db, propertyId, 'hr_employee_sees_own_salary', '1') === '1';
}

// ---------- GET /api/board/me ----------

export interface BoardStayRow {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  phone: string;
  checkInDate: string;
  checkOutDate: string;
  status: string;
  balanceDue: number;
  balanceCurrency: string;
}

/**
 * Today's arrivals / departures — the SAME base query and the SAME
 * balance rule as GET /frontdesk/board (pmsRoutes): CONFIRMED stays
 * arriving today, CHECKED_IN stays leaving today, balance_due from
 * getBookingFinancialSummary (approved payments only — pending never
 * reduces a due balance).
 */
async function todayStays(db: Db, propertyId: number, today: string): Promise<{ arrivals: BoardStayRow[]; departures: BoardStayRow[] }> {
  const baseCurrency = await getBaseCurrency(db, propertyId);
  const baseQuery = `
    SELECT s.id AS stay_id, s.booking_id, s.check_in_date, s.check_out_date, s.status,
           r.room_number, bk.booking_number, bk.currency AS booking_currency,
           g.full_name, g.full_name_ar, g.phone
    FROM stays s
    JOIN rooms r ON r.id = s.room_id
    JOIN bookings bk ON bk.id = s.booking_id
    JOIN guests g ON g.id = bk.primary_guest_id
    WHERE s.property_id = ?
  `;
  const balanceCache = new Map<number, number>();
  const balanceDueFor = async (bookingId: number): Promise<number> => {
    const hit = balanceCache.get(bookingId);
    if (hit !== undefined) return hit;
    const due = Math.max(0, roundMoney((await getBookingFinancialSummary(db, bookingId)).balanceDue));
    balanceCache.set(bookingId, due);
    return due;
  };
  const shape = async (rows: Array<Record<string, unknown>>): Promise<BoardStayRow[]> =>
    await Promise.all(rows.map(async (row) => ({
      stayId: Number(row.stay_id),
      bookingId: Number(row.booking_id),
      bookingNumber: String(row.booking_number),
      roomNumber: String(row.room_number),
      guestName: String(row.full_name_ar || row.full_name),
      phone: String(row.phone || ''),
      checkInDate: String(row.check_in_date),
      checkOutDate: String(row.check_out_date),
      status: String(row.status),
      balanceDue: await balanceDueFor(Number(row.booking_id)),
      balanceCurrency: String(row.booking_currency || baseCurrency)
    })));
  const arrivals = await db
    .prepare(`${baseQuery} AND s.check_in_date = ? AND s.status = 'CONFIRMED' ORDER BY r.room_number`)
    .all(propertyId, today) as Array<Record<string, unknown>>;
  const departures = await db
    .prepare(`${baseQuery} AND s.check_out_date = ? AND s.status = 'CHECKED_IN' ORDER BY r.room_number`)
    .all(propertyId, today) as Array<Record<string, unknown>>;
  return { arrivals: await shape(arrivals), departures: await shape(departures) };
}

export async function getMyBoard(
  db: Db, propertyId: number, employee: EmployeeRow,
  user?: { id: number; roleCode: string; permissions: string[] }
) {
  const today = formatDateISO();
  const hrSettings0 = await getHrSettings(db, propertyId);
  const cairo = cairoToday(hrSettings0.timezone);
  const { arrivals: rawArrivals, departures: rawDepartures } = await todayStays(db, propertyId, today);
  // QA29 roles: board.view is every employee's personal board, but
  // guest name/phone/balance and the collections list are front-desk
  // money data. Housekeeping/maintenance/buffet/laundry keep room
  // numbers + dates (their prep work) with guest identity and dues
  // redacted server-side; collections follow the monitor rule
  // (manager/admin/front-desk-manager full, receptionist own
  // bookings only, everyone else none).
  const perms = new Set(user?.permissions || []);
  const canGuestMoney = perms.has('reservations.view') || perms.has('frontdesk.operate')
    || perms.has('accounting.view') || perms.has('owner_reports.view');
  const redactStay = (r: BoardStayRow): BoardStayRow => canGuestMoney ? r : {
    ...r, bookingNumber: '', guestName: '', phone: '', balanceDue: 0, balanceCurrency: ''
  };
  const arrivals = rawArrivals.map(redactStay);
  const departures = rawDepartures.map(redactStay);
  const canMonitor = ['HOTEL_MANAGER', 'SYSTEM_ADMIN', 'FRONT_DESK_MANAGER'].includes(user?.roleCode || '');
  const collections = canGuestMoney
    ? await computeCollections(db, propertyId, today, canMonitor || !user ? undefined : { createdBy: user.id })
    : { rows: [], overdueRows: [], monitor: { dueTodayCount: 0, overdueCount: 0 }, baseCurrency: '', date: today };

  // ---- own attendance today + absence (source of truth:
  // computeMonthAttendance — attendance_events + APPROVED leaves.
  // A day with no IN event and no approved paid leave is ABSENT;
  // approved UNPAID leave also counts inside absentDays, §3.2) ----
  const periodMonth = cairo.slice(0, 7);
  const month = await computeMonthAttendance(db, propertyId, employee.id, periodMonth);
  const todayDay = month.days.find((d) => d.date === cairo);
  const lastEventToday = await db
    .prepare(
      `SELECT * FROM attendance_events WHERE property_id = ? AND employee_id = ? AND event_date = ? ORDER BY event_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, employee.id, cairo) as AttendanceEventRow | undefined;
  const hrSettings = hrSettings0;
  const resolvedToday = resolveTodayStatus({
    dayStatus: todayDay?.status || 'ABSENT',
    checkInAt: todayDay?.checkInAt || null,
    checkOutAt: todayDay?.checkOutAt || null,
    tpl: hrSettings.shiftTemplates?.[employee.shift_name],
    nowMinutes: cairoMinutesOfDay(new Date().toISOString(), hrSettings.timezone),
    fallbackGrace: hrSettings.lateGraceMinutes,
    restDayWorked: todayDay?.restDayWorked
  });
  // Today before the shift starts (or on weekly rest) is not an absence.
  const absentDates = month.days
    .filter((d) => d.status === 'ABSENT' && d.date <= cairo && !(d.date === cairo && resolvedToday.status !== 'ABSENT'))
    .map((d) => d.date);
  // absentDays counts ELAPSED days only: month.absentDays is
  // totalDays - presentDays, i.e. it counts the whole month INCLUDING
  // future days (a fresh December shows 31 on the 3rd) — wrong on a
  // board that says "أيام الغياب هذا الشهر". The count must match the
  // dates listed next to it. Payroll keeps using month.absentDays
  // (its own rule, untouched here).

  return {
    employee: {
      id: employee.id,
      employeeCode: employee.employee_code,
      fullName: employee.full_name,
      department: employee.department,
      jobTitle: employee.job_title,
      shiftName: employee.shift_name
    },
    date: today,
    arrivals,
    departures,
    counts: {
      arrivals: arrivals.length,
      departures: departures.length,
      collectionsDueToday: collections.monitor.dueTodayCount,
      collectionsOverdue: collections.monitor.overdueCount
    },
    collections: {
      rows: collections.rows,
      overdueRows: collections.overdueRows,
      monitor: collections.monitor,
      baseCurrency: collections.baseCurrency,
      date: collections.date
    },
    attendance: {
      date: cairo,
      status: resolvedToday.status,
      checkInAt: todayDay?.checkInAt || null,
      checkOutAt: todayDay?.checkOutAt || null,
      lateMinutes: todayDay?.lateMinutes || 0,
      missingCheckout: resolvedToday.missingCheckout,
      insideNow: resolvedToday.insideNow,
      lastEvent: lastEventToday
        ? { id: lastEventToday.id, eventType: lastEventToday.event_type, eventAt: lastEventToday.event_at, method: lastEventToday.method }
        : null
    },
    absence: {
      periodMonth,
      absentDays: absentDates.length,
      absentDates,
      presentDays: month.presentDays,
      workedDays: month.workedDays,
      restDays: month.restDays,
      paidLeaveDays: month.paidLeaveDays,
      unpaidLeaveDays: month.unpaidLeaveDays,
      lateDays: month.lateDays,
      lateMinutesTotal: month.lateMinutesTotal
    }
  };
}

// ---------- GET /api/board/me/payslip ----------

export interface OwnPayslip {
  run: { id: number; periodMonth: string; voucherNumber: string; status: string };
  employee: { id: number; employeeCode: string; fullName: string; department: string; jobTitle: string };
  line: Record<string, unknown>;
  advance: { voucher_number: string; amount: number; remaining: number } | null;
  baseCurrency: string;
  deductions: { advance: number; buffet: number; absence: number; late: number; total: number };
  salaryVisible: true;
}

/**
 * The employee's LATEST payslip line (latest period_month, any run
 * status — the run status is exposed so the frontend labels a DRAFT
 * run as unapproved). Server-side isolation: the line is always
 * fetched by the REQUESTER's own employee id; there is no parameter
 * that can address a colleague's payslip.
 */
export async function getLatestOwnPayslip(db: Db, propertyId: number, employeeId: number): Promise<OwnPayslip | null> {
  const latest = await db
    .prepare(
      `SELECT pe.run_id, pe.period_month FROM payroll_entries pe
       WHERE pe.property_id = ? AND pe.employee_id = ? AND pe.run_id IS NOT NULL
       ORDER BY pe.period_month DESC, pe.id DESC LIMIT 1`
    )
    .get(propertyId, employeeId) as { run_id: number; period_month: string } | undefined;
  if (!latest) return null;
  const slip = await getPayslip(db, propertyId, latest.run_id, employeeId);
  const line = slip.line as unknown as Record<string, number>;
  const advance = Number(line.advance_installment || 0);
  const buffet = Number(line.buffet_deduction || 0);
  const absence = Number(line.absence_deduction || 0);
  const late = Number(line.late_deduction || 0);
  return {
    run: slip.run,
    employee: slip.employee,
    line: slip.line as unknown as Record<string, unknown>,
    advance: slip.advance ?? null,
    baseCurrency: slip.baseCurrency,
    deductions: { advance, buffet, absence, late, total: roundMoney(advance + buffet + absence + late) },
    salaryVisible: true
  };
}
