import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getBaseCurrency, getSetting } from './fxService.ts';
import { cairoMinutesOfDay, cairoToday, getEmployeeOrThrow, getHrSettings, type EmployeeRow } from './hrService.ts';
import { computeMonthAttendance, recordAttendanceEvent, resolveTodayStatus, type AttendanceEventRow } from './attendanceService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { computeCollections } from './collectionService.ts';
import { checkGeofence, type GeofenceCheck } from './geofenceService.ts';
import { markTokenUsed, verifyQrToken } from './qrService.ts';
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

export async function getMyBoard(db: Db, propertyId: number, employee: EmployeeRow) {
  const today = formatDateISO();
  const cairo = cairoToday();
  const { arrivals, departures } = await todayStays(db, propertyId, today);
  // Collections for the shift: the same computeCollections() the
  // receptionist reminder window uses (due-today + overdue, never
  // trusted/pay-later — those are the manager follow-up list).
  const collections = await computeCollections(db, propertyId, today);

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
  const hrSettings = await getHrSettings(db, propertyId);
  const resolvedToday = resolveTodayStatus({
    dayStatus: todayDay?.status || 'ABSENT',
    checkInAt: todayDay?.checkInAt || null,
    checkOutAt: todayDay?.checkOutAt || null,
    tpl: hrSettings.shiftTemplates?.[employee.shift_name],
    nowMinutes: cairoMinutesOfDay(new Date().toISOString()),
    fallbackGrace: hrSettings.lateGraceMinutes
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

// ---------- POST /api/board/me/check-in | check-out ----------

export type BoardCheckKind = 'IN' | 'OUT';

export type BoardCheckResult =
  | { ok: true; status: 200; body: { event: AttendanceEventRow; employee: { id: number; fullName: string; employeeCode: string }; eventType: 'IN' | 'OUT'; isDuplicate: boolean; distanceM: number; geofence: { allowed: true; distanceM: number; radiusM: number } } }
  | { ok: false; status: number; body: { error: string; message: string; distanceM?: number | null; reason?: string } };

export interface BoardCheckInput {
  kind: BoardCheckKind;
  /** Resolved by the route: the authed user's linked employee (if any). */
  authedEmployeeId: number | null;
  actor: AuthUser | null;
  token?: string;
  latitude: unknown;
  longitude: unknown;
  deviceLabel?: string;
  userAgent?: string;
}

function parseCoord(v: unknown, name: string): number {
  const n = Number(v);
  if (!Number.isFinite(n)) throw boardError('VALIDATION_ERROR', `${name} غير صالح — أرسل إحداثيات رقمية`, 400);
  return n;
}

async function logGeofenceAttempt(
  db: Db,
  propertyId: number,
  employeeId: number,
  latitude: number,
  longitude: number,
  check: GeofenceCheck,
  deviceLabel: string,
  userAgent: string
): Promise<void> {
  await db.prepare(
    `INSERT INTO geofence_attempts (property_id, employee_id, latitude, longitude, distance_m, result, reason, device_label, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    propertyId, employeeId, latitude, longitude, check.distanceM,
    check.allowed ? 'ALLOWED' : 'DENIED', check.reason, deviceLabel || '', userAgent || ''
  );
}

/**
 * Board self check-in/out. Identity is the QR token (link issued at
 * reception) OR the logged-in user's linked employee — never both
 * disagreeing. The geofence is evaluated BEFORE any state check and
 * EVERY evaluated attempt is logged (ALLOWED and DENIED); a denial
 * returns 409 instead of throwing, so the logged row is committed
 * rather than rolled back.
 *
 * Event type is explicit (check-in = IN, check-out = OUT), validated
 * against the open session exactly like the scan's auto-detect
 * expects: check-in with an already-open IN → 409 ALREADY_CHECKED_IN;
 * check-out with no open IN → 409 NO_OPEN_SESSION. The duplicate
 * window, late flag and month sync all come from recordAttendanceEvent
 * (the same writer the scan and the manual desk entry use).
 *
 * NOTE: a token-based board check-in does NOT consult
 * hr_self_scan_enabled — the link is issued by reception for this
 * employee and the geofence is the gate. The /hr/attendance/scan
 * self-scan gate is untouched.
 */
export async function boardCheckInOut(db: Db, propertyId: number, input: BoardCheckInput): Promise<BoardCheckResult> {
  // ---- 1) identity ----
  let employeeId: number | null = input.authedEmployeeId;
  let tokenId: number | null = null;
  if (input.token) {
    const verified = await verifyQrToken(db, propertyId, String(input.token));
    if (employeeId !== null && employeeId !== verified.employeeId) {
      throw boardError('TOKEN_USER_MISMATCH', 'رابط الحضور يخص موظفًا آخر غير حساب الدخول الحالي', 403);
    }
    employeeId = verified.employeeId;
    tokenId = verified.tokenId;
  }
  if (employeeId === null) {
    throw boardError('EMPLOYEE_NOT_LINKED', 'حساب الدخول غير مرتبط بملف موظف — اطلب من المدير ربط حسابك بملف موظف', 404);
  }
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw boardError('EMPLOYEE_INACTIVE', 'الموظف غير نشط', 409);
  }

  // ---- 2) coordinates (validated BEFORE the geofence runs) ----
  const latitude = parseCoord(input.latitude, 'خط العرض');
  const longitude = parseCoord(input.longitude, 'خط الطول');
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw boardError('VALIDATION_ERROR', 'الإحداثيات خارج النطاق الجغرافي', 400);
  }

  // ---- 3) geofence — evaluated and logged, allow or deny ----
  const check = await checkGeofence(db, propertyId, latitude, longitude);
  await logGeofenceAttempt(db, propertyId, employeeId, latitude, longitude, check, input.deviceLabel || '', input.userAgent || '');
  if (!check.allowed) {
    return {
      ok: false,
      status: 409,
      body: { error: 'GEOFENCE_DENIED', message: check.messageAr, distanceM: check.distanceM, reason: check.reason }
    };
  }

  // ---- 4) open-session validation for the explicit endpoint ----
  const latest = await db
    .prepare(
      `SELECT * FROM attendance_events WHERE property_id = ? AND employee_id = ? ORDER BY event_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, employeeId) as AttendanceEventRow | undefined;
  if (input.kind === 'IN' && latest && latest.event_type === 'IN') {
    return {
      ok: false,
      status: 409,
      body: { error: 'ALREADY_CHECKED_IN', message: 'تم تسجيل حضورك بالفعل — سجّل خروجك أولًا قبل تسجيل حضور جديد' }
    };
  }
  if (input.kind === 'OUT' && (!latest || latest.event_type !== 'IN')) {
    return {
      ok: false,
      status: 409,
      body: { error: 'NO_OPEN_SESSION', message: 'لا يوجد حضور مفتوح لإغلاقه — سجّل حضورك أولًا' }
    };
  }

  // ---- 5) record the event (same writer as scan/manual) ----
  // Explicit board tap: skip the scan duplicate window (see
  // attendanceService RecordEventOpts) — the open-session validation
  // in step 4 already rejects a same-type repeat.
  const out = await recordAttendanceEvent(db, propertyId, employeeId, input.actor, {
    method: tokenId ? 'QR' : 'MANUAL',
    deviceId: 'BOARD',
    deviceLabel: input.deviceLabel || 'لوحة الموظف',
    tokenId,
    forcedEventType: input.kind,
    ignoreDuplicateWindow: true,
    notes: `تسجيل من لوحة الموظف — داخل نطاق الفندق (${check.distanceM} م)`
  });
  if (tokenId && !out.isDuplicate) await markTokenUsed(db, tokenId);
  return {
    ok: true,
    status: 200,
    body: {
      event: out.event,
      employee: out.employee,
      eventType: out.eventType,
      isDuplicate: out.isDuplicate,
      distanceM: check.distanceM ?? 0,
      geofence: { allowed: true, distanceM: check.distanceM ?? 0, radiusM: check.radiusM }
    }
  };
}

// ---------- GET /api/hr/attendance/geofence-attempts (manager) ----------

export async function listGeofenceAttempts(
  db: Db,
  propertyId: number,
  opts: { limit: number; offset: number; result?: string; employeeId?: number }
) {
  const where: string[] = ['ga.property_id = ?'];
  const params: Array<string | number> = [propertyId];
  if (opts.result === 'ALLOWED' || opts.result === 'DENIED') {
    where.push('ga.result = ?');
    params.push(opts.result);
  }
  if (opts.employeeId) {
    where.push('ga.employee_id = ?');
    params.push(opts.employeeId);
  }
  const rows = await db
    .prepare(
      `SELECT ga.*, e.full_name, e.employee_code
       FROM geofence_attempts ga JOIN employees e ON e.id = ga.employee_id
       WHERE ${where.join(' AND ')}
       ORDER BY ga.attempted_at DESC, ga.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, opts.limit, opts.offset);
  const total = (await db.prepare(`SELECT COUNT(*) AS c FROM geofence_attempts ga WHERE ${where.join(' AND ')}`).get(...params) as { c: number }).c;
  return { attempts: rows, total };
}
