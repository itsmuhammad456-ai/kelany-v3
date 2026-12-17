import { roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import {
  cairoDateString,
  cairoMinutesOfDay,
  cairoToday,
  daysInMonth,
  getEmployeeOrThrow,
  getHrSettings,
  monthEnd,
  monthStart,
  timeToMinutes,
  type HrSettings
} from './hrService.ts';
import { markTokenUsed, verifyQrToken } from './qrService.ts';
import { assertMonthOpen } from './monthCloseService.ts';
import { emitNotification } from './notificationService.ts';

function attError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

export interface AttendanceEventRow {
  id: number;
  property_id: number;
  employee_id: number;
  event_at: string;
  received_at: string;
  event_date: string;
  event_type: 'IN' | 'OUT';
  method: string;
  device_id: string;
  device_label: string;
  token_id: number | null;
  recorded_by: number | null;
  verified_by: number | null;
  verification_note: string;
  is_correction: number;
  corrects_event_id: number | null;
  notes: string;
  created_at: string;
}

// ---------- approved leave days ----------

export async function getApprovedLeaveDays(
  db: Db,
  propertyId: number,
  employeeId: number,
  startDate: string,
  endDate: string
): Promise<{ paid: Set<string>; unpaid: Set<string> }> {
  const paid = new Set<string>();
  const unpaid = new Set<string>();
  const rows = await db
    .prepare(
      `SELECT leave_type, start_date, end_date FROM leave_requests
       WHERE property_id = ? AND employee_id = ? AND status = 'APPROVED'
         AND start_date <= ? AND end_date >= ?`
    )
    .all(propertyId, employeeId, endDate, startDate) as Array<{ leave_type: string; start_date: string; end_date: string }>;
  for (const r of rows) {
    const start = new Date(`${r.start_date}T00:00:00Z`);
    const end = new Date(`${r.end_date}T00:00:00Z`);
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      const iso = d.toISOString().slice(0, 10);
      if (iso < startDate || iso > endDate) continue;
      if (r.leave_type === 'UNPAID') unpaid.add(iso);
      else paid.add(iso);
    }
  }
  return { paid, unpaid };
}

// ---------- month computation ----------

export interface DayAttendance {
  date: string;
  status: 'PRESENT' | 'LATE' | 'ABSENT' | 'LEAVE';
  checkInAt: string | null;
  checkOutAt: string | null;
  lateMinutes: number;
  overtimeHours: number;
  missingCheckout: boolean;
  autoCheckout: boolean;
  method: string;
}

export interface MonthAttendance {
  employeeId: number;
  periodMonth: string;
  days: DayAttendance[];
  presentDays: number;
  absentDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  lateDays: Array<{ date: string; minutes: number }>;
  lateMinutesTotal: number;
  overtimeHoursTotal: number;
}

async function eventsInRange(
  db: Db,
  propertyId: number,
  employeeId: number,
  fromDate: string,
  toDate: string
): Promise<AttendanceEventRow[]> {
  return await db
    .prepare(
      `SELECT * FROM attendance_events
       WHERE property_id = ? AND employee_id = ? AND event_date >= ? AND event_date <= ?
       ORDER BY event_at ASC, id ASC`
    )
    .all(propertyId, employeeId, fromDate, toDate) as unknown as AttendanceEventRow[];
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Month computation from the event log (source of truth) + approved
 * leaves. Scheduled workdays = every calendar day of the month
 * (design §3.2: absent = scheduled − present − paid-leave; there is
 * no weekly-off calendar in the system yet, so the month itself is
 * the schedule — divisor hr_workdays_per_month stays 30 by default).
 */
export async function computeMonthAttendance(
  db: Db,
  propertyId: number,
  employeeId: number,
  periodMonth: string,
  settings?: HrSettings
): Promise<MonthAttendance> {
  const s = settings || await getHrSettings(db, propertyId);
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  const totalDays = daysInMonth(periodMonth);
  const start = monthStart(periodMonth);
  const end = monthEnd(periodMonth);
  const { paid: paidLeave, unpaid: unpaidLeave } = await getApprovedLeaveDays(db, propertyId, employeeId, start, end);
  // Sessions: pair each IN with the next OUT (an OUT at 02:00 closes
  // the previous day's IN — the summary day is the IN's day).
  const events = await eventsInRange(db, propertyId, employeeId, addDays(start, -1), addDays(end, 1));
  interface Session {
    inEvent: AttendanceEventRow;
    outEvent: AttendanceEventRow | null;
  }
  const sessions: Session[] = [];
  let open: AttendanceEventRow | null = null;
  for (const ev of events) {
    if (ev.event_type === 'IN') {
      if (open) sessions.push({ inEvent: open, outEvent: null });
      open = ev;
    } else if (open) {
      sessions.push({ inEvent: open, outEvent: ev });
      open = null;
    }
  }
  if (open) sessions.push({ inEvent: open, outEvent: null });

  const shiftStart = s.shiftStarts[emp.shift_name] || s.shiftStarts.MORNING || '08:00';
  const shiftEnd = s.shiftEnds[emp.shift_name] || s.shiftEnds.MORNING || '16:00';
  const startMin = timeToMinutes(shiftStart);
  let endMin = timeToMinutes(shiftEnd);
  if (endMin <= startMin) endMin += 24 * 60; // night shift ends next morning

  const byDay = new Map<string, DayAttendance>();
  const lateDays: Array<{ date: string; minutes: number }> = [];
  let overtimeHoursTotal = 0;
  for (const sess of sessions) {
    const day = sess.inEvent.event_date;
    if (day < start || day > end) continue;
    const inMin = cairoMinutesOfDay(sess.inEvent.event_at);
    const lateMinutes = Math.max(0, inMin - (startMin + s.lateGraceMinutes));
    let overtimeHours = 0;
    let autoCheckout = false;
    let checkOutAt: string | null = null;
    if (sess.outEvent) {
      checkOutAt = sess.outEvent.event_at;
      autoCheckout = sess.outEvent.notes === 'AUTO_CHECKOUT';
      if (s.overtimeEnabled && !autoCheckout) {
        const outDay = sess.outEvent.event_date;
        const dayDiff = Math.round((Date.parse(`${outDay}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86400000);
        const outMin = cairoMinutesOfDay(sess.outEvent.event_at) + dayDiff * 24 * 60;
        overtimeHours = roundMoney(Math.max(0, (outMin - endMin) / 60));
      }
    }
    overtimeHoursTotal = roundMoney(overtimeHoursTotal + overtimeHours);
    if (lateMinutes > 0) lateDays.push({ date: day, minutes: lateMinutes });
    byDay.set(day, {
      date: day,
      status: lateMinutes > 0 ? 'LATE' : 'PRESENT',
      checkInAt: sess.inEvent.event_at,
      checkOutAt,
      lateMinutes,
      overtimeHours,
      missingCheckout: !sess.outEvent,
      autoCheckout,
      method: sess.inEvent.method
    });
  }

  const days: DayAttendance[] = [];
  let presentDays = 0;
  for (let d = 1; d <= totalDays; d++) {
    const date = `${periodMonth}-${String(d).padStart(2, '0')}`;
    const sess = byDay.get(date);
    if (sess) {
      days.push(sess);
      presentDays++;
    } else if (paidLeave.has(date)) {
      days.push({ date, status: 'LEAVE', checkInAt: null, checkOutAt: null, lateMinutes: 0, overtimeHours: 0, missingCheckout: false, autoCheckout: false, method: '' });
      presentDays++;
    } else if (unpaidLeave.has(date)) {
      days.push({ date, status: 'LEAVE', checkInAt: null, checkOutAt: null, lateMinutes: 0, overtimeHours: 0, missingCheckout: false, autoCheckout: false, method: '' });
    } else {
      days.push({ date, status: 'ABSENT', checkInAt: null, checkOutAt: null, lateMinutes: 0, overtimeHours: 0, missingCheckout: false, autoCheckout: false, method: '' });
    }
  }
  // Unpaid-leave days sit inside absentDays (deduction applies, §3.2);
  // paid-leave days are inside presentDays.
  const absentDays = totalDays - presentDays;
  return {
    employeeId,
    periodMonth,
    days,
    presentDays,
    absentDays,
    paidLeaveDays: [...paidLeave].filter((d) => d >= start && d <= end).length,
    unpaidLeaveDays: [...unpaidLeave].filter((d) => d >= start && d <= end).length,
    lateDays,
    lateMinutesTotal: lateDays.reduce((sum, l) => sum + l.minutes, 0),
    overtimeHoursTotal
  };
}

/** Keep the derived daily summary (attendance_logs) in sync with the event log. */
export async function syncAttendanceLogs(
  db: Db,
  propertyId: number,
  employeeId: number,
  periodMonth: string,
  computed?: MonthAttendance
): Promise<void> {
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  const att = computed || await computeMonthAttendance(db, propertyId, employeeId, periodMonth);
  const upsert = db.prepare(
    `INSERT INTO attendance_logs (property_id, employee_id, work_date, shift_name, check_in_at, check_out_at, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(employee_id, work_date) DO UPDATE SET
       check_in_at = excluded.check_in_at, check_out_at = excluded.check_out_at,
       status = excluded.status, notes = excluded.notes, shift_name = excluded.shift_name`
  );
  for (const day of att.days) {
    const notes = day.autoCheckout
      ? 'خروج تلقائي — لم يسجل الموظف خروجه'
      : day.missingCheckout
        ? 'لم يسجل خروجًا'
        : day.status === 'LATE'
          ? `متأخر ${day.lateMinutes} دقيقة`
          : '';
    await upsert.run(propertyId, employeeId, day.date, emp.shift_name, day.checkInAt, day.checkOutAt, day.status, notes);
  }
}

// ---------- scan ----------

export interface ScanInput {
  token?: string;
  employeeId?: number;
  method?: string;
  deviceId?: string;
  deviceLabel?: string;
  eventAt?: string;
}

// ---------- shared event recording (scan + manual) ----------

export interface ScanResult {
  event: AttendanceEventRow;
  employee: { id: number; fullName: string; employeeCode: string };
  eventType: 'IN' | 'OUT';
  lateMinutes: number;
  isDuplicate: boolean;
}

interface RecordEventOpts {
  method: string;
  deviceId?: string;
  deviceLabel?: string;
  tokenId?: number | null;
  /** Resolved event time (server clock unless the caller supplied a sane time). */
  eventAt?: Date;
  /** Explicit type (manual desk entry). Omitted = auto-detect from the open session. */
  forcedEventType?: 'IN' | 'OUT';
  notes?: string;
  /**
   * Explicit check-in/out (the employee board's own حضور/انصراف
   * buttons): the caller already declared the type AND the caller
   * validated the open session (IN when open → ALREADY_CHECKED_IN,
   * OUT when none open → NO_OPEN_SESSION), so the scan-oriented
   * duplicate window must NOT swallow the tap — a deliberate OUT two
   * minutes after IN (sent home early, wrong button corrected) is a
   * real record, and swallowing it would answer 200 with the old IN
   * event while nothing was recorded. The scan/manual flows keep the
   * window (their taps carry no explicit type).
   */
  ignoreDuplicateWindow?: boolean;
}

/**
 * The single place an attendance event is written: the employee must
 * be ACTIVE, IN/OUT auto-detects (an open IN closes with OUT) unless
 * the caller forced a type, a re-tap inside the duplicate window
 * returns the first event instead of writing a second one, an IN gets
 * its chargeable late minutes, and the affected month summaries sync.
 * Used by the QR/device scan and by the manual desk fallback — the
 * only difference is the method recorded on the row.
 */
export async function recordAttendanceEvent(
  db: Db,
  propertyId: number,
  employeeId: number,
  actor: AuthUser | null,
  opts: RecordEventOpts
): Promise<ScanResult> {
  const settings = await getHrSettings(db, propertyId);
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw attError('EMPLOYEE_INACTIVE', 'الموظف غير نشط', 409);
  }
  const eventAt = opts.eventAt ?? new Date();
  const eventDate = cairoDateString(eventAt);
  const eventAtIso = eventAt.toISOString();

  // IN/OUT auto-detect: an open IN (latest event is IN) closes with OUT.
  const latest = await db
    .prepare(
      `SELECT * FROM attendance_events WHERE property_id = ? AND employee_id = ? ORDER BY event_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, employeeId) as AttendanceEventRow | undefined;
  const eventType: 'IN' | 'OUT' = opts.forcedEventType ?? (latest && latest.event_type === 'IN' ? 'OUT' : 'IN');

  // Double tap: a re-tap inside the duplicate window is ignored and
  // returns the first event ("تم تسجيله بالفعل الساعة X"). The check is
  // on ANY re-tap, not just same-type: with IN/OUT auto-detect the
  // next tap would otherwise flip to the opposite type, so a hasty
  // second tap of the same card would wrongly clock the employee out.
  // Explicit board taps skip this (see ignoreDuplicateWindow above).
  if (latest && !opts.ignoreDuplicateWindow) {
    const gapMin = (Date.parse(eventAtIso) - Date.parse(latest.event_at)) / 60000;
    if (gapMin >= 0 && gapMin < settings.duplicateWindowMinutes) {
      return {
        event: latest,
        employee: { id: emp.id, fullName: emp.full_name, employeeCode: emp.employee_code },
        eventType: latest.event_type,
        lateMinutes: 0,
        isDuplicate: true
      };
    }
  }

  const res = await db
    .prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id, device_label, token_id, recorded_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(propertyId, employeeId, eventAtIso, eventDate, eventType, opts.method, opts.deviceId || '', opts.deviceLabel || '', opts.tokenId ?? null, actor ? actor.id : null, opts.notes || '');
  const eventId = Number(res.lastInsertRowid);

  // Late flag for an IN (chargeable minutes beyond start + grace).
  let lateMinutes = 0;
  if (eventType === 'IN') {
    const shiftStart = settings.shiftStarts[emp.shift_name] || settings.shiftStarts.MORNING || '08:00';
    lateMinutes = Math.max(0, cairoMinutesOfDay(eventAtIso) - (timeToMinutes(shiftStart) + settings.lateGraceMinutes));
  }
  // Sync the event's month — and, for an OUT closing yesterday's IN,
  // the IN's month too (a 02:00 OUT belongs to the previous day).
  const months = new Set([eventDate.slice(0, 7)]);
  if (latest && latest.event_type === 'IN') months.add(latest.event_date.slice(0, 7));
  for (const m of months) await syncAttendanceLogs(db, propertyId, employeeId, m);
  const event = await db.prepare('SELECT * FROM attendance_events WHERE id = ?').get(eventId) as unknown as AttendanceEventRow;
  return {
    event,
    employee: { id: emp.id, fullName: emp.full_name, employeeCode: emp.employee_code },
    eventType,
    lateMinutes,
    isDuplicate: false
  };
}

/**
 * Manual desk fallback (design §11.2 Q10): the camera/QR fails, so
 * the receptionist types the employee code. Same auto-detect,
 * duplicate window and late-flag logic as the scan endpoint; the row
 * is written with method='MANUAL' and recorded_by = the receptionist.
 * An explicit eventType is honoured when given (the desk knows
 * whether the employee is coming or going); omitted = auto-detect.
 * This is NOT a correction — waiving lateness or rewriting history
 * stays in POST /hr/attendance/correct (manager/HR only).
 */
export async function manualCheckIn(
  db: Db,
  propertyId: number,
  input: { employeeId?: unknown; eventType?: unknown; reason?: unknown },
  actor: AuthUser | null
): Promise<ScanResult> {
  if (!actor) throw attError('UNAUTHENTICATED', 'التسجيل اليدوي يتطلب مستخدمًا مسجلًا دخوله', 401);
  const employeeId = Number(input.employeeId);
  if (!employeeId) throw attError('VALIDATION_ERROR', 'employeeId مطلوب', 400);
  let forcedEventType: 'IN' | 'OUT' | undefined;
  if (input.eventType !== undefined && input.eventType !== null && input.eventType !== '') {
    const t = String(input.eventType).toUpperCase();
    if (t !== 'IN' && t !== 'OUT') throw attError('VALIDATION_ERROR', 'eventType must be IN or OUT', 400);
    forcedEventType = t;
  }
  const reason = String(input.reason || '').trim();
  const out = await recordAttendanceEvent(db, propertyId, employeeId, actor, {
    method: 'MANUAL',
    deviceId: 'MANUAL',
    forcedEventType,
    notes: reason ? `تسجيل يدوي: ${reason}` : 'تسجيل يدوي من مكتب الاستقبال'
  });
  // Audit (item 6): the row already carries recorded_by + notes, but
  // the audit trail needs a searchable audit_logs entry — who recorded
  // whom, when, and why.
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'ATTENDANCE_MANUAL_RECORDED', entityType: 'ATTENDANCE_EVENT', entityId: out.event.id,
    reason,
    after: { employeeId, eventType: out.eventType, eventAt: out.event.event_at, method: 'MANUAL', isDuplicate: out.isDuplicate }
  });
  return out;
}

export async function scanAttendance(
  db: Db,
  propertyId: number,
  input: ScanInput,
  actor: AuthUser | null
): Promise<ScanResult> {
  const settings = await getHrSettings(db, propertyId);
  let employeeId: number;
  let method: string;
  let tokenId: number | null = null;
  const deviceId = String(input.deviceId || '');
  const deviceLabel = String(input.deviceLabel || '');

  if (input.token) {
    // QR path: the signed token IS the credential. Self-scan (no
    // logged-in operator) is allowed only while hr_self_scan_enabled=1;
    // the reception desk (logged-in) always may scan.
    if (!actor && !settings.selfScanEnabled) {
      throw attError('SELF_SCAN_DISABLED', 'المسح الذاتي معطّل — يتم تسجيل الحضور من مكتب الاستقبال', 403);
    }
    const verified = await verifyQrToken(db, propertyId, input.token);
    employeeId = verified.employeeId;
    tokenId = verified.tokenId;
    method = 'QR';
  } else if (input.employeeId) {
    // Device path (fingerprint / kiosk PIN): a logged-in operator is
    // always required — the device secret alone never clocks anyone in.
    if (!actor) throw attError('UNAUTHENTICATED', 'تسجيل الحضور من جهاز يتطلب مستخدمًا مسجلًا دخوله', 401);
    const m = String(input.method || '').toUpperCase();
    if (m !== 'FINGERPRINT' && m !== 'KIOSK_PIN') {
      throw attError('VALIDATION_ERROR', 'method must be FINGERPRINT or KIOSK_PIN for device scans', 400);
    }
    employeeId = Number(input.employeeId);
    method = m;
  } else {
    throw attError('VALIDATION_ERROR', 'token أو employeeId مطلوب', 400);
  }

  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw attError('EMPLOYEE_INACTIVE', 'الموظف غير نشط', 409);
  }

  // Event time: server clock, unless the device supplied a sane time.
  let eventAt = new Date();
  let clockNote = '';
  if (input.eventAt) {
    const supplied = new Date(input.eventAt);
    if (Number.isFinite(supplied.getTime())) {
      const diffMs = supplied.getTime() - Date.now();
      if (diffMs > 10 * 60_000 || diffMs < -24 * 3600_000) {
        clockNote = 'تم تجاهل ساعة الجهاز (خارج النطاق) واستُخدم وقت الخادم';
      } else {
        eventAt = supplied;
      }
    }
  }
  const out = await recordAttendanceEvent(db, propertyId, employeeId, actor, {
    method,
    deviceId,
    deviceLabel,
    tokenId,
    eventAt,
    notes: clockNote
  });
  if (tokenId && !out.isDuplicate) await markTokenUsed(db, tokenId);
  return out;
}

// ---------- today board ----------

export async function todayBoard(db: Db, propertyId: number) {
  const today = cairoToday();
  const periodMonth = today.slice(0, 7);
  const employees = await db
    .prepare(
      `SELECT * FROM employees WHERE property_id = ? AND is_active = true AND employment_status = 'ACTIVE' ORDER BY full_name`
    )
    .all(propertyId) as Array<{ id: number; full_name: string; employee_code: string; department: string; job_title: string; shift_name: string }>;
  const settings = await getHrSettings(db, propertyId);
  const rows = await Promise.all(employees.map(async (emp) => {
    const month = await computeMonthAttendance(db, propertyId, emp.id, periodMonth, settings);
    const day = month.days.find((d) => d.date === today)!;
    const { paid } = await getApprovedLeaveDays(db, propertyId, emp.id, today, today);
    const onLeave = paid.size > 0 || day.status === 'LEAVE';
    return {
      employeeId: emp.id,
      fullName: emp.full_name,
      employeeCode: emp.employee_code,
      department: emp.department,
      jobTitle: emp.job_title,
      shiftName: emp.shift_name,
      status: onLeave ? 'LEAVE' : day.status,
      checkInAt: day.checkInAt,
      checkOutAt: day.checkOutAt,
      lateMinutes: day.lateMinutes,
      missingCheckout: day.missingCheckout,
      method: day.method
    };
  }));
  const counts = {
    present: rows.filter((r) => r.status === 'PRESENT' || r.status === 'LATE').length,
    late: rows.filter((r) => r.status === 'LATE').length,
    absent: rows.filter((r) => r.status === 'ABSENT').length,
    onLeave: rows.filter((r) => r.status === 'LEAVE').length,
    missingCheckout: rows.filter((r) => r.missingCheckout).length
  };
  return { date: today, counts, rows };
}

// ---------- manual correction ----------

export async function correctAttendance(
  db: Db,
  propertyId: number,
  input: { employeeId: number; eventDate: string; eventType: 'IN' | 'OUT'; eventAt: string; reason: string; correctsEventId?: number | null },
  verifier: AuthUser
): Promise<AttendanceEventRow> {
  const emp = await getEmployeeOrThrow(db, propertyId, input.employeeId);
  if (!input.reason || !String(input.reason).trim()) {
    throw attError('VALIDATION_ERROR', 'سبب التصحيح مطلوب', 400);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.eventDate)) throw attError('VALIDATION_ERROR', 'eventDate must be YYYY-MM-DD', 400);
  // A closed month (migration 044) never takes corrections: reopen
  // it first (manager, reason required, audited).
  await assertMonthOpen(db, propertyId, input.eventDate.slice(0, 7));
  if (input.eventType !== 'IN' && input.eventType !== 'OUT') throw attError('VALIDATION_ERROR', 'eventType must be IN or OUT', 400);
  const at = new Date(input.eventAt);
  if (!Number.isFinite(at.getTime())) throw attError('VALIDATION_ERROR', 'eventAt is not a valid timestamp', 400);
  const res = await db
    .prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, recorded_by, verified_by, verification_note, is_correction, corrects_event_id, notes)
       VALUES (?, ?, ?, ?, ?, 'MANUAL', ?, ?, ?, true, ?, ?)`
    )
    .run(
      propertyId, emp.id, at.toISOString(), input.eventDate, input.eventType,
      verifier.id, verifier.id, String(input.reason).trim(),
      input.correctsEventId ? Number(input.correctsEventId) : null, 'تصحيح يدوي'
    );
  const id = Number(res.lastInsertRowid);
  // Audit (item 6): the row carries verified_by + verification_note +
  // is_correction + corrects_event_id, but the searchable audit trail
  // also needs an audit_logs entry — who corrected whom, when, why.
  await writeAuditLog(db, {
    propertyId, userId: verifier.id, username: verifier.username,
    action: 'ATTENDANCE_CORRECTED', entityType: 'ATTENDANCE_EVENT', entityId: id,
    reason: String(input.reason).trim(),
    before: { correctsEventId: input.correctsEventId ? Number(input.correctsEventId) : null },
    after: { employeeId: emp.id, eventType: input.eventType, eventDate: input.eventDate, eventAt: at.toISOString() }
  });
  await syncAttendanceLogs(db, propertyId, emp.id, input.eventDate.slice(0, 7));
  return await db.prepare('SELECT * FROM attendance_events WHERE id = ?').get(id) as unknown as AttendanceEventRow;
}

// ---------- auto-checkout (nightly job, same pattern as fbAutoArchive) ----------

export async function autoCheckoutOpenSessions(
  db: Db,
  propertyId: number,
  actor: AuthUser | null,
  now: Date = new Date()
): Promise<{ closed: number; employeeIds: number[] }> {
  const settings = await getHrSettings(db, propertyId);
  const today = cairoDateString(now);
  // Employees whose latest event is an open IN from a previous day.
  const rows = await db
    .prepare(
      `SELECT e.id AS employee_id, e.shift_name, ev.event_at AS in_at, ev.event_date AS in_date
       FROM employees e
       JOIN attendance_events ev ON ev.id = (
         SELECT id FROM attendance_events WHERE property_id = ? AND employee_id = e.id ORDER BY event_at DESC, id DESC LIMIT 1
       )
       WHERE e.property_id = ? AND e.is_active = true AND ev.event_type = 'IN' AND ev.event_date < ?`
    )
    .all(propertyId, propertyId, today) as Array<{ employee_id: number; shift_name: string; in_at: string; in_date: string }>;
  const closedIds: number[] = [];
  for (const row of rows) {
    const shiftStart = settings.shiftStarts[row.shift_name] || settings.shiftStarts.MORNING || '08:00';
    const shiftEnd = settings.shiftEnds[row.shift_name] || settings.shiftEnds.MORNING || '16:00';
    // Auto OUT uses the scheduled shift end, never midnight-plus-overtime.
    // A shift ending at/before its start (e.g. NIGHT 22:00–06:00, EVENING
    // 16:00–00:00) ends the NEXT calendar day.
    const [hh, mm] = shiftEnd.split(':').map(Number);
    const endDate = new Date(`${row.in_date}T00:00:00Z`);
    if (timeToMinutes(shiftEnd) <= timeToMinutes(shiftStart)) endDate.setUTCDate(endDate.getUTCDate() + 1);
    const outAt = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate(), hh, mm, 0));
    await db.prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, recorded_by, verification_note, is_correction, notes)
       VALUES (?, ?, ?, ?, 'OUT', 'MANUAL', ?, ?, true, 'AUTO_CHECKOUT')`
    ).run(
      propertyId, row.employee_id, outAt.toISOString(), row.in_date,
      actor ? actor.id : null, 'خروج تلقائي — لم يسجل الموظف خروجه'
    );
    await syncAttendanceLogs(db, propertyId, row.employee_id, row.in_date.slice(0, 7));
    closedIds.push(row.employee_id);
  }
  if (closedIds.length > 0) {
    await emitNotification(db, {
      propertyId,
      type: 'HR_ATTENDANCE_MISSING_CHECKOUT',
      severity: 'warning',
      audience: { roleCode: 'HR_STAFF' },
      titleAr: `خروج تلقائي — ${closedIds.length} موظف لم يسجلوا خروجهم`,
      titleEn: `${closedIds.length} employees auto-checked-out`,
      bodyAr: `تم إغلاق حضور ${closedIds.length} موظف تلقائيًا بنهاية وردية أمس — راجع الحضور للتصحيح إن لزم.`,
      bodyEn: `${closedIds.length} employees were auto-checked-out at shift end — review attendance to correct if needed.`,
      linkRoute: '/hr/attendance',
      entityType: 'ATTENDANCE',
      entityId: today,
      data: { date: today, count: closedIds.length, employeeIds: closedIds },
      dedupKey: `HR_AUTO_CHECKOUT:${today}`
    });
  }
  return { closed: closedIds.length, employeeIds: closedIds };
}
