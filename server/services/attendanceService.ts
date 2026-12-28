import { roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import {
  cairoDateString,
  isValidDateString,
  cairoMinutesOfDay,
  cairoToday,
  cairoWallTimeToUtc,
  parseCairoTimestamp,
  daysInMonth,
  getEmployeeOrThrow,
  getHrSettings,
  monthEnd,
  monthStart,
  timeToMinutes,
  type HrSettings,
  type ShiftTemplate
} from './hrService.ts';
import { assertMonthOpen } from './monthCloseService.ts';
import { emitNotification } from './notificationService.ts';

function attError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

// ---------- today display status (pure, unit-tested) ----------
// The month computation answers "what does payroll count"; the today
// board must not call an evening/night/flexible employee «غائب»
// before his shift even starts, nor flag «نسي الخروج» while he is
// still inside his shift. These helpers are the single place that
// decides that, shared by todayBoard and the team matrix.

/** Buffer after shift end before an open session is «نسي الخروج». */
export const MISSING_CHECKOUT_BUFFER_MINUTES = 60;

export type TodayDisplayStatus =
  | 'PRESENT' | 'LATE' | 'ABSENT' | 'LEAVE' | 'REST' | 'NOT_STARTED';

/** True while the shift has not started yet (start + grace). */
export function isNotStartedYet(
  tpl: Pick<ShiftTemplate, 'start' | 'flexible' | 'graceMinutes'> | undefined,
  nowMinutes: number,
  fallbackGrace = 15
): boolean {
  // Flexible (غير محدد) has no start to be absent from: until he
  // punches he is «لسه ما بدأش», never «غائب».
  if (!tpl || tpl.flexible || !tpl.start) return true;
  return nowMinutes < timeToMinutes(tpl.start) + (tpl.graceMinutes ?? fallbackGrace);
}

/**
 * Open session (in, no out): insideNow while within the shift plus
 * the buffer; missingCheckout only once the buffer has passed.
 * Shifts crossing midnight (EVENING 16:00-00:00, NIGHT 22:00-06:00)
 * end on the next calendar day.
 */
export function openSessionState(
  tpl: Pick<ShiftTemplate, 'start' | 'end' | 'secondEnd' | 'flexible'> | undefined,
  nowMinutes: number
): { insideNow: boolean; missingCheckout: boolean } {
  if (!tpl || tpl.flexible || !tpl.end) return { insideNow: true, missingCheckout: false };
  const startMin = tpl.start ? timeToMinutes(tpl.start) : 0;
  let endMin = timeToMinutes(tpl.secondEnd || tpl.end);
  if (endMin <= startMin) endMin += 24 * 60;
  // After midnight on a wrapping shift, "now" is on the next day.
  const nowEff = endMin > 24 * 60 && nowMinutes < startMin ? nowMinutes + 24 * 60 : nowMinutes;
  const missing = nowEff > endMin + MISSING_CHECKOUT_BUFFER_MINUTES;
  return { insideNow: !missing, missingCheckout: missing };
}

export function resolveTodayStatus(input: {
  dayStatus: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  tpl?: ShiftTemplate;
  nowMinutes: number;
  fallbackGrace?: number;
  /** Punched in on his weekly rest day (covering / extra shift): he IS
   * inside now even outside his normal shift window — never hidden
   * behind «راحة أسبوعية» and never «نسي الخروج» by the shift clock. */
  restDayWorked?: boolean;
}): { status: TodayDisplayStatus; missingCheckout: boolean; insideNow: boolean } {
  const { dayStatus, checkInAt, checkOutAt, tpl, nowMinutes } = input;
  if (checkInAt && !checkOutAt && (input.restDayWorked || dayStatus === 'REST')) {
    return { status: dayStatus === 'REST' ? 'REST' : 'PRESENT', missingCheckout: false, insideNow: true };
  }
  if (dayStatus === 'REST') return { status: 'REST', missingCheckout: false, insideNow: false };
  if (dayStatus === 'LEAVE' && !checkInAt) return { status: 'LEAVE', missingCheckout: false, insideNow: false };
  if (checkInAt && !checkOutAt) {
    const s = openSessionState(tpl, nowMinutes);
    // Keep PRESENT/LATE visible alongside «نسي الخروج»/«داخل الآن»:
    // a late employee who forgot to check out is both.
    return {
      status: dayStatus === 'LATE' ? 'LATE' : 'PRESENT',
      missingCheckout: s.missingCheckout,
      insideNow: s.insideNow
    };
  }
  if (checkInAt) return { status: dayStatus === 'LATE' ? 'LATE' : 'PRESENT', missingCheckout: false, insideNow: false };
  if (isNotStartedYet(tpl, nowMinutes, input.fallbackGrace)) {
    return { status: 'NOT_STARTED', missingCheckout: false, insideNow: false };
  }
  return { status: 'ABSENT', missingCheckout: false, insideNow: false };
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

function leaveSetsFromRows(
  rows: Array<{ leave_type: string; start_date: string; end_date: string }>,
  startDate: string,
  endDate: string
): { paid: Set<string>; unpaid: Set<string> } {
  const paid = new Set<string>();
  const unpaid = new Set<string>();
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

export async function getApprovedLeaveDays(
  db: Db,
  propertyId: number,
  employeeId: number,
  startDate: string,
  endDate: string
): Promise<{ paid: Set<string>; unpaid: Set<string> }> {
  const rows = await db
    .prepare(
      `SELECT leave_type, start_date, end_date FROM leave_requests
       WHERE property_id = ? AND employee_id = ? AND status = 'APPROVED'
         AND start_date <= ? AND end_date >= ?`
    )
    .all(propertyId, employeeId, endDate, startDate) as Array<{ leave_type: string; start_date: string; end_date: string }>;
  return leaveSetsFromRows(rows, startDate, endDate);
}

/** Batched twin of getApprovedLeaveDays: one query for the whole team
 *  (QA 2026-12-26 perf — payroll/matrix/today board were paying one
 *  leave query per employee). Identical sets per employee. */
export async function getApprovedLeaveDaysBatch(
  db: Db,
  propertyId: number,
  employeeIds: number[],
  startDate: string,
  endDate: string
): Promise<Map<number, { paid: Set<string>; unpaid: Set<string> }>> {
  const out = new Map<number, { paid: Set<string>; unpaid: Set<string> }>();
  const ids = [...new Set(employeeIds.map(Number).filter((n) => n > 0))];
  for (const id of ids) out.set(id, { paid: new Set(), unpaid: new Set() });
  if (ids.length === 0) return out;
  const rows = await db
    .prepare(
      `SELECT employee_id, leave_type, start_date, end_date FROM leave_requests
       WHERE property_id = ? AND employee_id IN (${ids.map(() => '?').join(',')}) AND status = 'APPROVED'
         AND start_date <= ? AND end_date >= ?`
    )
    .all(propertyId, ...ids, endDate, startDate) as Array<{ employee_id: number; leave_type: string; start_date: string; end_date: string }>;
  const byEmp = new Map<number, typeof rows>();
  for (const r of rows) {
    const list = byEmp.get(Number(r.employee_id)) || [];
    list.push(r);
    byEmp.set(Number(r.employee_id), list);
  }
  for (const [id, list] of byEmp) out.set(id, leaveSetsFromRows(list, startDate, endDate));
  return out;
}

// ---------- month computation ----------

export interface DayAttendance {
  date: string;
  status: 'PRESENT' | 'LATE' | 'ABSENT' | 'LEAVE' | 'REST' | 'NOT_EMPLOYED';
  workedHours: number;
  shiftName: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  lateMinutes: number;
  overtimeHours: number;
  missingCheckout: boolean;
  /** Punched in, not out yet, and still inside the shift (+1h buffer). */
  insideNow: boolean;
  autoCheckout: boolean;
  /** Worked on his weekly rest day: present, never late, «داخل الآن» while open. */
  restDayWorked?: boolean;
  method: string;
  /** Guardrail warnings (warn, never block): LONG_DAY | SHORT_REST | NO_WEEKLY_REST. */
  flags: string[];
}

export interface MonthAttendance {
  employeeId: number;
  periodMonth: string;
  days: DayAttendance[];
  /** PAID days: actually-worked + weekly rest + paid leave. The name is
   * historical (payroll present_days); UI labels must say so, and
   * workedDays below is the actually-attended split. */
  presentDays: number;
  /** Days actually attended (PRESENT/LATE sessions, incl. rest-day work). */
  workedDays: number;
  absentDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  lateDays: Array<{ date: string; minutes: number }>;
  earlyDays: Array<{ date: string; minutes: number }>;
  earlyMinutesTotal: number;
  lateMinutesTotal: number;
  overtimeHoursTotal: number;
  restDays: number;
  workedHoursTotal: number;
  /** Hours worked on night/سهر templates (night differential base). */
  nightHoursTotal: number;
  leavePolicy: string;
  shiftName: string;
  /** MONTHLY_DAYS balance: allowance used / remaining this month. */
  leaveAllowance: number;
  leaveUsed: number;
  leaveRemaining: number;
  /** Calendar days of this month inside the employment window
   * (hire_date .. termination day). Payroll prorates a partial
   * month by employedDays/30; a full month is never prorated. */
  employedDays: number;
  totalDays: number;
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
 * Month computation from the event log + approved leaves + the
 * employee's leave policy and shift template (migration 057):
 * - WEEKLY: weekly rest day(s) are paid, never absence.
 * - MONTHLY_DAYS: up to N non-attendance days/month are paid leave
 *   (N per employee, set by management — e.g. 4 or 8); beyond N is
 *   absence. Approved paid leave consumes the same allowance.
 * - NONE: every non-attendance day is absence.
 * Approved unpaid leave is always absence-deducted. Night shifts
 * crossing midnight attribute post-midnight punches to the shift
 * start date; split shifts merge two sessions; flexible (غير محدد)
 * counts hours with no late deduction. Schedule history rows make
 * mid-period shift/policy changes apply from their effective date.
 */
type EmployeeRowT = Awaited<ReturnType<typeof getEmployeeOrThrow>>;

interface MonthAttendanceInputs {
  emp: EmployeeRowT;
  paidLeave: Set<string>;
  unpaidLeave: Set<string>;
  historyRows: Array<Record<string, unknown>>;
  events: AttendanceEventRow[];
}

/**
 * Pure core of computeMonthAttendance (QA 2026-12-26 perf): the exact
 * same computation, fed by prefetched rows so a whole team / payroll
 * run pays 3 grouped queries instead of 4 per employee.
 */
function computeMonthAttendanceFromData(
  employeeId: number,
  periodMonth: string,
  s: HrSettings,
  inputs: MonthAttendanceInputs
): MonthAttendance {
  const emp = inputs.emp;
  const totalDays = daysInMonth(periodMonth);
  const start = monthStart(periodMonth);
  const end = monthEnd(periodMonth);
  const { paidLeave, unpaidLeave } = inputs;

  interface Sched {
    shiftName: string; leavePolicy: string; weeklyRestDays: number;
    restWeekday: number; restRotating: number; monthlyDays: number;
  }
  const current: Sched = {
    shiftName: emp.shift_name || 'MORNING',
    leavePolicy: emp.leave_policy || 'WEEKLY',
    weeklyRestDays: Number(emp.leave_weekly_rest_days ?? 1),
    restWeekday: Number(emp.leave_rest_weekday ?? 5),
    restRotating: Number(emp.leave_rest_rotating || 0),
    monthlyDays: Number(emp.leave_monthly_days ?? 4)
  };
  const history: Array<Sched & { effectiveFrom: string }> = inputs.historyRows.map((r) => ({
    shiftName: String(r.shift_name || 'MORNING'),
    leavePolicy: String(r.leave_policy || 'WEEKLY'),
    weeklyRestDays: Number(r.leave_weekly_rest_days ?? 1),
    restWeekday: Number(r.leave_rest_weekday ?? 5),
    restRotating: Number(r.leave_rest_rotating || 0),
    monthlyDays: Number(r.leave_monthly_days ?? 4),
    effectiveFrom: String(r.effective_from)
  }));
  const schedOn = (date: string): Sched => {
    let chosen: Sched = history.length && history[0].effectiveFrom > date ? history[0] : current;
    for (const h of history) if (h.effectiveFrom <= date) chosen = h;
    return chosen;
  };
  const templateOn = (date: string) => {
    const code = schedOn(date).shiftName;
    return s.shiftTemplates?.[code] || {
      code, labelAr: code, start: s.shiftStarts[code] || '08:00', end: s.shiftEnds[code] || '16:00',
      secondStart: '', secondEnd: '', graceMinutes: s.lateGraceMinutes, flexible: code === 'FLEXIBLE'
    };
  };

  const isRestDay = (date: string): boolean => {
    const sch = schedOn(date);
    if (sch.leavePolicy !== 'WEEKLY' || sch.weeklyRestDays <= 0) return false;
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    let base = sch.restWeekday;
    if (sch.restRotating) {
      const weekIndex = Math.floor(Date.parse(`${date}T00:00:00Z`) / (7 * 86400000));
      base = ((sch.restWeekday + weekIndex) % 7 + 7) % 7;
    }
    for (let i = 0; i < sch.weeklyRestDays; i++) {
      if (dow === (base + i) % 7) return true;
    }
    return false;
  };

  const events = inputs.events;
  interface Session { inEvent: AttendanceEventRow; outEvent: AttendanceEventRow | null }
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

  // Attribute a session to its shift-start date: a night shift that
  // starts in the evening and a punch in after midnight belongs to
  // the previous date.
  const sessionDay = (sess: Session): string => {
    const date = sess.inEvent.event_date;
    const tpl = templateOn(date);
    if (!tpl.flexible && tpl.start && tpl.end) {
      const startMin = timeToMinutes(tpl.start);
      let endMin = timeToMinutes(tpl.end);
      if (endMin <= startMin) endMin += 24 * 60;
      const inMin = cairoMinutesOfDay(sess.inEvent.event_at, s.timezone);
      // QA 2026-12-25: a shift crossing midnight is counted to its
      // START day. EVENING 16:00-00:00 ends exactly at midnight
      // (endMin == 1440), so an 00:10 punch-in is that shift starting
      // late, not next-day presence. The 2h window after the wrapped
      // end keeps a genuinely next-day early punch on its own day.
      if (endMin >= 24 * 60 && startMin >= 12 * 60 && inMin < endMin - 24 * 60 + 2 * 60) {
        return addDays(date, -1);
      }
      // SAHAR 00:00-08:00: punching in the evening before (23:58) is
      // arriving early for tomorrow's shift — previously it landed
      // on the evening day as 1423 late minutes AND absent on the
      // real shift day. Within 4h before a near-midnight start, the
      // session belongs to the next day.
      if (startMin < 4 * 60 && inMin >= startMin + 20 * 60) {
        return addDays(date, 1);
      }
    }
    return date;
  };

  const byDay = new Map<string, DayAttendance & { sessionCount: number }>();
  const lateDays: Array<{ date: string; minutes: number }> = [];
  const earlyDays: Array<{ date: string; minutes: number }> = [];
  let overtimeHoursTotal = 0;
  let nightHoursTotal = 0;
  for (const sess of sessions) {
    const day = sessionDay(sess);
    if (day < start || day > end) continue;
    const tpl = templateOn(day);
    const inMinRaw = cairoMinutesOfDay(sess.inEvent.event_at, s.timezone);
    // Session attributed across midnight: after-midnight IN counts
    // +1440 against yesterday's start; evening-before IN for a
    // near-midnight (SAHAR) start counts negative (early, not late).
    const dayOffset = sess.inEvent.event_date > day ? 24 * 60 : sess.inEvent.event_date < day ? -24 * 60 : 0;
    const inMin = inMinRaw + dayOffset;
    const existing = byDay.get(day);
    // Late: first session vs first period start; a split shift's
    // second session vs the second period start. Flexible: never.
    const restDayWorked = isRestDay(day);
    let lateMinutes = 0;
    // Working your rest day is never "late" against your normal shift.
    if (!restDayWorked && !tpl.flexible && tpl.start) {
      const grace = tpl.graceMinutes ?? s.lateGraceMinutes;
      if (!existing) {
        lateMinutes = Math.max(0, inMin - (timeToMinutes(tpl.start) + grace));
      } else if (tpl.secondStart) {
        lateMinutes = Math.max(0, inMin - (timeToMinutes(tpl.secondStart) + grace));
      }
    }
    let earlyMinutes = 0;
    let overtimeHours = 0;
    let autoCheckout = false;
    let checkOutAt: string | null = null;
    let workedHours = 0;
    if (sess.outEvent) {
      checkOutAt = sess.outEvent.event_at;
      autoCheckout = sess.outEvent.notes === 'AUTO_CHECKOUT';
      workedHours = roundMoney(Math.max(0, (Date.parse(sess.outEvent.event_at) - Date.parse(sess.inEvent.event_at)) / 3600000));
      if (!restDayWorked && s.earlyDepartureEnabled && !autoCheckout && !tpl.flexible && tpl.end) {
        const endTpl2 = tpl.secondEnd || tpl.end;
        let endMin2 = timeToMinutes(endTpl2);
        if (endMin2 <= timeToMinutes(tpl.start)) endMin2 += 24 * 60;
        const outDayDiff2 = Math.round((Date.parse(`${sess.outEvent.event_date}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86400000);
        const outMin2 = cairoMinutesOfDay(sess.outEvent.event_at, s.timezone) + outDayDiff2 * 24 * 60;
        earlyMinutes = Math.max(0, endMin2 - (s.earlyDepartureGraceMinutes ?? 15) - outMin2);
      }
      if (s.overtimeEnabled && !autoCheckout && !tpl.flexible && tpl.end) {
        const endTpl = tpl.secondEnd || tpl.end;
        let endMin = timeToMinutes(endTpl);
        if (endMin <= timeToMinutes(tpl.start)) endMin += 24 * 60;
        const outDayDiff = Math.round((Date.parse(`${sess.outEvent.event_date}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86400000);
        const outMin = cairoMinutesOfDay(sess.outEvent.event_at, s.timezone) + outDayDiff * 24 * 60;
        const otMinutes = Math.max(0, outMin - endMin - (s.overtimeThresholdMinutes ?? 0));
        const otRounded = (s.overtimeRoundingMinutes ?? 0) > 0
          ? Math.floor(otMinutes / s.overtimeRoundingMinutes) * s.overtimeRoundingMinutes : otMinutes;
        overtimeHours = roundMoney(otRounded / 60);
      }
    }
    overtimeHoursTotal = roundMoney(overtimeHoursTotal + overtimeHours);
    // Night differential base: hours on the employee's own night/سهر
    // template. Approved extra night shifts add theirs in payroll.
    if (tpl.code === 'NIGHT' || tpl.code === 'SAHAR') {
      nightHoursTotal = roundMoney(nightHoursTotal + workedHours);
    }
    if (lateMinutes > 0) lateDays.push({ date: day, minutes: lateMinutes });
    if (earlyMinutes > 0) earlyDays.push({ date: day, minutes: earlyMinutes });
    if (existing) {
      existing.checkOutAt = checkOutAt ?? existing.checkOutAt;
      existing.lateMinutes += lateMinutes;
      existing.overtimeHours = roundMoney(existing.overtimeHours + overtimeHours);
      existing.workedHours = roundMoney(existing.workedHours + workedHours);
      existing.missingCheckout = !sess.outEvent;
      existing.autoCheckout = autoCheckout;
      existing.restDayWorked = existing.restDayWorked || restDayWorked;
      existing.sessionCount++;
      if (existing.lateMinutes > 0) existing.status = 'LATE';
    } else {
      byDay.set(day, {
        date: day,
        status: lateMinutes > 0 ? 'LATE' : 'PRESENT',
        checkInAt: sess.inEvent.event_at,
        checkOutAt,
        lateMinutes,
        overtimeHours,
        workedHours,
        shiftName: tpl.code,
        missingCheckout: !sess.outEvent,
        insideNow: false,
        restDayWorked,
        autoCheckout,
        method: sess.inEvent.method,
        flags: [],
        sessionCount: 1
      });
    }
  }

  // Employment window (QA 2026-12-26): days before hire_date / after
  // the termination day are NOT absence and NOT paid weekly rest.
  // Hired Dec 28 and working Dec 28-31 used to read absent 23 +
  // rest 4, netting 700 for 4 days at 3000/30; the Fridays before he
  // was hired were paid rest. Termination day itself is employed
  // (terminated_at is a UTC timestamp; its Cairo date is the last day).
  const hireDate = isValidDateString(String(emp.hire_date || '').slice(0, 10))
    ? String(emp.hire_date).slice(0, 10) : null;
  let terminatedDate: string | null = null;
  if (emp.employment_status === 'TERMINATED' && emp.terminated_at) {
    const raw = String(emp.terminated_at).trim();
    const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
    if (Number.isFinite(ms)) terminatedDate = cairoDateString(new Date(ms), s.timezone);
  }
  const inEmployment = (date: string): boolean =>
    (!hireDate || date >= hireDate) && (!terminatedDate || date <= terminatedDate);
  let employedDays = 0;

  const days: DayAttendance[] = [];
  let presentDays = 0;
  let workedDays = 0;
  let restDays = 0;
  let absentDays = 0;
  let paidLeaveUsed = 0;
  let workedHoursTotal = 0;
  // MONTHLY_DAYS allowance is per calendar month; use the schedule
  // in force at month end for the allowance number.
  const monthSched = schedOn(end);
  const allowance = monthSched.leavePolicy === 'MONTHLY_DAYS' ? monthSched.monthlyDays : 0;
  for (let d = 1; d <= totalDays; d++) {
    const date = `${periodMonth}-${String(d).padStart(2, '0')}`;
    const sch = schedOn(date);
    if (inEmployment(date)) employedDays++;
    const sess = byDay.get(date);
    const blank = { checkInAt: null, checkOutAt: null, lateMinutes: 0, overtimeHours: 0, workedHours: 0, shiftName: sch.shiftName, missingCheckout: false, insideNow: false, autoCheckout: false, method: '', flags: [] as string[] };
    if (!inEmployment(date) && !sess) {
      days.push({ date, status: 'NOT_EMPLOYED', ...blank });
    } else if (sess && (s.minWorkedHoursPresent ?? 0) > 0 && sess.workedHours < s.minWorkedHoursPresent && !sess.missingCheckout) {
      days.push({ date, status: 'ABSENT', ...blank, checkInAt: sess.checkInAt, checkOutAt: sess.checkOutAt, workedHours: sess.workedHours });
      absentDays++;
    } else if (sess) {
      const { sessionCount: _sc, ...day } = sess;
      days.push(day);
      presentDays++;
      workedDays++;
      workedHoursTotal = roundMoney(workedHoursTotal + day.workedHours);
    } else if (unpaidLeave.has(date)) {
      days.push({ date, status: 'LEAVE', ...blank });
      absentDays++;
    } else if (isRestDay(date)) {
      days.push({ date, status: 'REST', ...blank });
      restDays++;
      presentDays++;
    } else if (sch.leavePolicy === 'MONTHLY_DAYS') {
      // Approved paid leave and plain non-attendance both draw on
      // the employee's own monthly allowance; beyond it = absence.
      if (paidLeaveUsed < allowance) {
        days.push({ date, status: 'LEAVE', ...blank });
        paidLeaveUsed++;
        presentDays++;
      } else {
        days.push({ date, status: 'ABSENT', ...blank });
        absentDays++;
      }
    } else if (paidLeave.has(date)) {
      days.push({ date, status: 'LEAVE', ...blank });
      paidLeaveUsed++;
      presentDays++;
    } else {
      days.push({ date, status: 'ABSENT', ...blank });
      absentDays++;
    }
  }
  // Today, still inside the shift: an open session is «داخل الآن»,
  // not «نسي الخروج» — that flag only starts after shift end + buffer.
  // (Past days keep missingCheckout as computed; payroll is unaffected
  // either way, this only stops the live views crying wolf.)
  const todayStr = cairoToday(s.timezone);
  for (const day of days) {
    if (day.date === todayStr && day.checkInAt && !day.checkOutAt) {
      if (day.restDayWorked) {
        day.missingCheckout = false;
        day.insideNow = true;
      } else {
        const st = openSessionState(templateOn(day.date), cairoMinutesOfDay(new Date().toISOString(), s.timezone));
        day.missingCheckout = st.missingCheckout;
        day.insideNow = st.insideNow;
      }
    }
  }
  // Guardrail flags (warn, never block — Egypt Labor Law 14/2025:
  // 8h/day, 48h/week, 24h consecutive weekly rest; global scheduling
  // systems flag these for the manager instead of silently paying).
  const maxDaily = s.maxDailyHoursFlag ?? 16;
  let workedStreak = 0;
  let prevOutMs: number | null = null;
  for (const day of days) {
    if (day.workedHours > maxDaily) day.flags.push('LONG_DAY');
    if (day.checkInAt && prevOutMs !== null) {
      const restHours = (Date.parse(day.checkInAt) - prevOutMs) / 3600000;
      if (restHours >= 0 && restHours < (s.minRestHours ?? 8)) day.flags.push('SHORT_REST');
    }
    if (day.checkOutAt) prevOutMs = Date.parse(day.checkOutAt);
    else if (!day.checkInAt) prevOutMs = null;
    if (day.checkInAt) {
      workedStreak++;
      if (workedStreak >= (s.noRestStreakDays ?? 7)) day.flags.push('NO_WEEKLY_REST');
    } else {
      workedStreak = 0;
    }
  }
  return {
    employeeId,
    periodMonth,
    days,
    presentDays,
    workedDays,
    absentDays,
    paidLeaveDays: paidLeaveUsed,
    unpaidLeaveDays: [...unpaidLeave].filter((d) => d >= start && d <= end && inEmployment(d)).length,
    lateDays,
    lateMinutesTotal: lateDays.reduce((sum, l) => sum + l.minutes, 0),
    earlyDays,
    earlyMinutesTotal: earlyDays.reduce((sum, l) => sum + l.minutes, 0),
    overtimeHoursTotal,
    restDays,
    workedHoursTotal,
    nightHoursTotal,
    leavePolicy: monthSched.leavePolicy,
    shiftName: monthSched.shiftName,
    leaveAllowance: allowance,
    leaveUsed: paidLeaveUsed,
    leaveRemaining: Math.max(0, allowance - paidLeaveUsed),
    employedDays,
    totalDays
  };
}

export async function computeMonthAttendance(
  db: Db,
  propertyId: number,
  employeeId: number,
  periodMonth: string,
  settings?: HrSettings
): Promise<MonthAttendance> {
  const s = settings || await getHrSettings(db, propertyId);
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  const start = monthStart(periodMonth);
  const end = monthEnd(periodMonth);
  const { paid: paidLeave, unpaid: unpaidLeave } = await getApprovedLeaveDays(db, propertyId, employeeId, start, end);
  let historyRows: Array<Record<string, unknown>> = [];
  try {
    historyRows = await db.prepare(
      `SELECT * FROM employee_schedule_history WHERE property_id = ? AND employee_id = ? ORDER BY effective_from ASC, id ASC`
    ).all(propertyId, employeeId) as Array<Record<string, unknown>>;
  } catch { historyRows = []; }
  const events = await eventsInRange(db, propertyId, employeeId, addDays(start, -1), addDays(end, 1));
  return computeMonthAttendanceFromData(employeeId, periodMonth, s, { emp, paidLeave, unpaidLeave, historyRows, events });
}

/**
 * Batched twin of computeMonthAttendance for a whole team: leaves,
 * schedule history and events in 3 grouped queries total (QA
 * 2026-12-26 perf), then the identical pure core per employee.
 * `employees` must be full employee rows (shift/policy fields).
 */
export async function computeMonthAttendanceBatch(
  db: Db,
  propertyId: number,
  employees: EmployeeRowT[],
  periodMonth: string,
  settings?: HrSettings
): Promise<Map<number, MonthAttendance>> {
  const s = settings || await getHrSettings(db, propertyId);
  const out = new Map<number, MonthAttendance>();
  if (employees.length === 0) return out;
  const ids = employees.map((e) => Number(e.id));
  const ph = ids.map(() => '?').join(',');
  const start = monthStart(periodMonth);
  const end = monthEnd(periodMonth);
  const leaveByEmp = await getApprovedLeaveDaysBatch(db, propertyId, ids, start, end);
  let historyRows: Array<Record<string, unknown>> = [];
  try {
    historyRows = await db.prepare(
      `SELECT * FROM employee_schedule_history WHERE property_id = ? AND employee_id IN (${ph}) ORDER BY employee_id ASC, effective_from ASC, id ASC`
    ).all(propertyId, ...ids) as Array<Record<string, unknown>>;
  } catch { historyRows = []; }
  const eventRows = await db.prepare(
    `SELECT * FROM attendance_events
     WHERE property_id = ? AND employee_id IN (${ph}) AND event_date >= ? AND event_date <= ?
     ORDER BY employee_id ASC, event_at ASC, id ASC`
  ).all(propertyId, ...ids, addDays(start, -1), addDays(end, 1)) as unknown as AttendanceEventRow[];
  const histByEmp = new Map<number, Array<Record<string, unknown>>>();
  for (const r of historyRows) {
    const list = histByEmp.get(Number(r.employee_id)) || [];
    list.push(r);
    histByEmp.set(Number(r.employee_id), list);
  }
  const eventsByEmp = new Map<number, AttendanceEventRow[]>();
  for (const ev of eventRows) {
    const list = eventsByEmp.get(Number(ev.employee_id)) || [];
    list.push(ev);
    eventsByEmp.set(Number(ev.employee_id), list);
  }
  for (const emp of employees) {
    const leaves = leaveByEmp.get(Number(emp.id)) || { paid: new Set<string>(), unpaid: new Set<string>() };
    out.set(Number(emp.id), computeMonthAttendanceFromData(Number(emp.id), periodMonth, s, {
      emp,
      paidLeave: leaves.paid,
      unpaidLeave: leaves.unpaid,
      historyRows: histByEmp.get(Number(emp.id)) || [],
      events: eventsByEmp.get(Number(emp.id)) || []
    }));
  }
  return out;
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
  await syncAttendanceLogsBatch(db, propertyId, [{ employeeId, shiftNameFallback: emp.shift_name, att }]);
}

/**
 * Batched attendance_logs sync (QA 2026-12-26 perf): one multi-row
 * upsert per chunk instead of one statement per employee per day
 * (~30 x headcount inside every payroll run — the bulk of its
 * ~2,837 statements). Same rows, same conflict update.
 */
export async function syncAttendanceLogsBatch(
  db: Db,
  propertyId: number,
  entries: Array<{ employeeId: number; shiftNameFallback?: string; att: MonthAttendance }>
): Promise<void> {
  const rows: unknown[][] = [];
  const staleDeletes: Array<[number, string]> = [];
  for (const { employeeId, shiftNameFallback, att } of entries) {
    for (const day of att.days) {
      if (day.status === 'NOT_EMPLOYED') {
        // No derived row outside the employment window (QA 2026-12-26
        // time): a stale ABSENT row would still count in month-close /
        // assistant aggregates.
        staleDeletes.push([employeeId, day.date]);
        continue;
      }
      const notes = day.status === 'REST'
        ? 'راحة أسبوعية'
        : day.autoCheckout
        ? 'خروج تلقائي — لم يسجل الموظف خروجه'
        : day.missingCheckout
          ? 'لم يسجل خروجًا'
          : day.status === 'LATE'
            ? `متأخر ${day.lateMinutes} دقيقة`
            : '';
      rows.push([
        propertyId, employeeId, day.date, day.shiftName || shiftNameFallback,
        day.checkInAt, day.checkOutAt, day.status === 'REST' ? 'LEAVE' : day.status, notes
      ]);
    }
  }
  // 400 rows x 8 params = 3,200 bind params — well inside both
  // Postgres (65,535) and SQLite limits; (employee_id, work_date) is
  // unique within the batch, so ON CONFLICT never sees a row twice.
  for (let i = 0; i < staleDeletes.length; i += 400) {
    const chunk = staleDeletes.slice(i, i + 400);
    const pairs = chunk.map(() => '(?, ?)').join(', ');
    await db.prepare(
      `DELETE FROM attendance_logs WHERE (employee_id, work_date) IN (VALUES ${pairs})`
    ).run(...chunk.flat());
  }
  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400);
    const values = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    await db.prepare(
      `INSERT INTO attendance_logs (property_id, employee_id, work_date, shift_name, check_in_at, check_out_at, status, notes)
       VALUES ${values}
       ON CONFLICT(employee_id, work_date) DO UPDATE SET
         check_in_at = excluded.check_in_at, check_out_at = excluded.check_out_at,
         status = excluded.status, notes = excluded.notes, shift_name = excluded.shift_name`
    ).run(...chunk.flat());
  }
}

/**
 * Months whose derived logs an event on `eventDate` can change. A
 * session is attributed at most one day from its punch date (night
 * shift crossing midnight), so an event on the 1st can rewrite the
 * previous month's last day and one on the last day the next
 * month's 1st. QA 2026-12-26: an EVENING punch-in Jan 1 00:10 Cairo
 * belongs to Dec 31, but only January was synced — Dec 31 stayed
 * ABSENT in attendance_logs while the live computation said LATE.
 */
export function syncMonthsForEventDate(eventDate: string): string[] {
  const months = new Set([eventDate.slice(0, 7)]);
  const day = Number(eventDate.slice(8, 10));
  if (day === 1) months.add(addDays(eventDate, -1).slice(0, 7));
  if (eventDate === monthEnd(eventDate.slice(0, 7))) months.add(addDays(eventDate, 1).slice(0, 7));
  return [...months];
}

// ---------- scan ----------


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
 * Used by device punches and the manual fallback — the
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
  const eventDate = cairoDateString(eventAt, settings.timezone);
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
    if (gapMin >= 0 && gapMin <= settings.duplicateWindowMinutes) {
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
    const tpl = settings.shiftTemplates?.[emp.shift_name];
    if (tpl && !tpl.flexible && tpl.start) {
      lateMinutes = Math.max(0, cairoMinutesOfDay(eventAtIso, settings.timezone) - (timeToMinutes(tpl.start) + (tpl.graceMinutes ?? settings.lateGraceMinutes)));
    } else if (!tpl) {
      const shiftStart = settings.shiftStarts[emp.shift_name] || settings.shiftStarts.MORNING || '08:00';
      lateMinutes = Math.max(0, cairoMinutesOfDay(eventAtIso, settings.timezone) - (timeToMinutes(shiftStart) + settings.lateGraceMinutes));
    }
  }
  // Sync the event's month — and, for an OUT closing yesterday's IN,
  // the IN's month too (a 02:00 OUT belongs to the previous day).
  const months = new Set(syncMonthsForEventDate(eventDate));
  if (latest && latest.event_type === 'IN') {
    for (const m of syncMonthsForEventDate(latest.event_date)) months.add(m);
  }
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
 * Manual fallback: a fingerprint punch is missing, so a manager
 * records it by employee code. Same auto-detect,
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
  if (!employeeId) throw attError('VALIDATION_ERROR', 'الموظف مطلوب', 400);
  // QA28 role-tampering: recording your OWN attendance manually (FD
  // manager / HR with a linked employee file) fabricates presence
  // that feeds payroll. Own record = fingerprint, or a manager.
  if (!['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(actor.roleCode)) {
    const self = await db.prepare(
      'SELECT user_id FROM employees WHERE id = ? AND property_id = ?'
    ).get(employeeId, propertyId) as { user_id: number | null } | undefined;
    if (self && Number(self.user_id) === Number(actor.id)) {
      throw attError('SELF_ATTENDANCE_FORBIDDEN', 'لا يمكنك تسجيل حضورك يدويًا لنفسك — بصمتك أو مدير الفندق', 403);
    }
  }
  let forcedEventType: 'IN' | 'OUT' | undefined;
  if (input.eventType !== undefined && input.eventType !== null && input.eventType !== '') {
    const t = String(input.eventType).toUpperCase();
    if (t !== 'IN' && t !== 'OUT') throw attError('VALIDATION_ERROR', 'نوع التسجيل لازم يكون دخول أو خروج', 400);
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

// ---------- today board ----------

export async function todayBoard(db: Db, propertyId: number) {
  const settings0 = await getHrSettings(db, propertyId);
  const today = cairoToday(settings0.timezone);
  const periodMonth = today.slice(0, 7);
  const employees = await db
    .prepare(
      `SELECT * FROM employees WHERE property_id = ? AND is_active = true AND employment_status = 'ACTIVE' ORDER BY full_name`
    )
    .all(propertyId) as Array<{ id: number; full_name: string; employee_code: string; department: string; job_title: string; shift_name: string }>;
  const settings = settings0;
  const nowMinutes = cairoMinutesOfDay(new Date().toISOString(), settings.timezone);
  // QA 2026-12-26 (perf): whole-team batch (was 5 queries/employee).
  const attByEmp = await computeMonthAttendanceBatch(
    db, propertyId, employees as unknown as EmployeeRowT[], periodMonth, settings
  );
  const leaveByEmp = await getApprovedLeaveDaysBatch(db, propertyId, employees.map((e) => e.id), today, today);
  const rows = employees.map((emp) => {
    const month = attByEmp.get(emp.id)!;
    const day = month.days.find((d) => d.date === today)!;
    const { paid } = leaveByEmp.get(emp.id) || { paid: new Set<string>() };
    const onLeave = paid.size > 0 || day.status === 'LEAVE';
    const tpl = settings.shiftTemplates?.[emp.shift_name];
    // «لسه ما بدأش» before shift start, «راحة أسبوعية» on a rest day,
    // «داخل الآن» while inside the shift, «نسي الخروج» only after
    // shift end + buffer — never «غائب» for a shift that has not begun.
    const resolved = resolveTodayStatus({
      dayStatus: onLeave && !day.checkInAt ? 'LEAVE' : day.status,
      checkInAt: day.checkInAt,
      checkOutAt: day.checkOutAt,
      tpl,
      nowMinutes,
      fallbackGrace: settings.lateGraceMinutes,
      restDayWorked: day.restDayWorked
    });
    return {
      employeeId: emp.id,
      fullName: emp.full_name,
      employeeCode: emp.employee_code,
      department: emp.department,
      jobTitle: emp.job_title,
      shiftName: emp.shift_name,
      scheduledStart: tpl && !tpl.flexible ? tpl.start : '',
      status: resolved.status,
      checkInAt: day.checkInAt,
      checkOutAt: day.checkOutAt,
      lateMinutes: day.lateMinutes,
      missingCheckout: resolved.missingCheckout,
      insideNow: resolved.insideNow,
      restDayWorked: Boolean(day.restDayWorked),
      method: day.method
    };
  });
  const counts = {
    present: rows.filter((r) => r.status === 'PRESENT' || r.status === 'LATE').length,
    late: rows.filter((r) => r.status === 'LATE').length,
    absent: rows.filter((r) => r.status === 'ABSENT').length,
    onLeave: rows.filter((r) => r.status === 'LEAVE').length,
    rest: rows.filter((r) => r.status === 'REST').length,
    notStarted: rows.filter((r) => r.status === 'NOT_STARTED').length,
    insideNow: rows.filter((r) => r.insideNow).length,
    missingCheckout: rows.filter((r) => r.missingCheckout).length
  };
  // Pending badges ride along so the attendance page opens with ONE
  // request instead of also fetching leaves + extra shifts upfront.
  const pendingLeaves = await db.prepare(`SELECT COUNT(*) AS c FROM leave_requests WHERE property_id = ? AND status = 'PENDING'`).get(propertyId) as { c: number } | undefined;
  const pendingExtra = await db.prepare(`SELECT COUNT(*) AS c FROM extra_shifts WHERE property_id = ? AND status = 'PENDING'`).get(propertyId) as { c: number } | undefined;
  return { date: today, counts, rows, pending: { leaves: Number(pendingLeaves?.c || 0), extraShifts: Number(pendingExtra?.c || 0) } };
}

// ---------- manual correction ----------

export async function correctAttendance(
  db: Db,
  propertyId: number,
  input: { employeeId: number; eventDate: string; eventType: 'IN' | 'OUT'; eventAt: string; reason: string; correctsEventId?: number | null },
  verifier: AuthUser
): Promise<AttendanceEventRow> {
  const emp = await getEmployeeOrThrow(db, propertyId, input.employeeId);
  // QA28: correcting your OWN attendance is the same fabrication
  // door as manual self-punch — manager/admin only.
  if (!['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(verifier.roleCode)
      && Number((emp as { user_id?: number | null }).user_id) === Number(verifier.id)) {
    throw attError('SELF_ATTENDANCE_FORBIDDEN', 'لا يمكنك تصحيح حضورك لنفسك — مدير الفندق يصححه بسبب موثّق', 403);
  }
  if (!input.reason || !String(input.reason).trim()) {
    throw attError('VALIDATION_ERROR', 'سبب التصحيح مطلوب', 400);
  }
  if (!isValidDateString(input.eventDate)) throw attError('VALIDATION_ERROR', 'تاريخ التصحيح لازم يكون يومًا حقيقيًا في التقويم بصيغة سنة-شهر-يوم', 400);
  // A closed month (migration 044) never takes corrections: reopen
  // it first (manager, reason required, audited).
  await assertMonthOpen(db, propertyId, input.eventDate.slice(0, 7));
  if (input.eventType !== 'IN' && input.eventType !== 'OUT') throw attError('VALIDATION_ERROR', 'نوع التسجيل لازم يكون دخول أو خروج', 400);
  // A naive timestamp from the correction form means Cairo wall time,
  // never the server's timezone (UTC on Vercel shifted it two hours).
  const hrSettings = await getHrSettings(db, propertyId);
  const at = parseCairoTimestamp(input.eventAt, hrSettings.timezone);
  if (!Number.isFinite(at.getTime())) throw attError('VALIDATION_ERROR', 'وقت التصحيح غير صحيح', 400);
  if (at.getTime() > Date.now() + 5 * 60_000) {
    throw attError('VALIDATION_ERROR', 'وقت التصحيح في المستقبل — اختر وقتًا فات فعلًا', 400);
  }
  if (input.eventDate > cairoToday(hrSettings.timezone)) {
    throw attError('VALIDATION_ERROR', 'تاريخ التصحيح في المستقبل — اختر يومًا فات فعلًا', 400);
  }
  // QA 2026-12-25: eventDate and eventAt were independent — a
  // correction could file today's punch under an absent day last
  // month and manufacture presence. The work date must be the
  // punch's own Cairo date, or the day before it (night shift
  // crossing midnight counts to its start day).
  const atDate = cairoDateString(at, hrSettings.timezone);
  const dayBeforeAt = addDays(atDate, -1);
  if (input.eventDate !== atDate && input.eventDate !== dayBeforeAt) {
    throw attError('VALIDATION_ERROR', 'تاريخ التصحيح لا يطابق وقت التسجيل — التاريخ لازم يكون يوم التسجيل نفسه (أو اليوم اللي قبله لوردية ليلية عابرة منتصف الليل)', 400);
  }
  if (input.correctsEventId) {
    const target = await db
      .prepare('SELECT id FROM attendance_events WHERE id = ? AND property_id = ? AND employee_id = ?')
      .get(Number(input.correctsEventId), propertyId, emp.id) as { id: number } | undefined;
    if (!target) {
      throw attError('VALIDATION_ERROR', 'الحدث المراد تصحيحه لا يخص هذا الموظف', 400);
    }
  }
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
  for (const m of syncMonthsForEventDate(input.eventDate)) {
    await syncAttendanceLogs(db, propertyId, emp.id, m);
  }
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
  const today = cairoDateString(now, settings.timezone);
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
    const shiftEnd = settings.autoCheckoutMode === 'fixed_time'
      ? (settings.autoCheckoutTime || '23:59')
      : (settings.shiftEnds[row.shift_name] || settings.shiftEnds.MORNING || '16:00');
    // Auto OUT uses the scheduled shift end, never midnight-plus-overtime.
    // A shift ending at/before its start (e.g. NIGHT 22:00–06:00, EVENING
    // 16:00–00:00) ends the NEXT calendar day.
    const endDate = new Date(`${row.in_date}T00:00:00Z`);
    if (timeToMinutes(shiftEnd) <= timeToMinutes(shiftStart)) endDate.setUTCDate(endDate.getUTCDate() + 1);
    // Shift end is a Cairo wall time, not UTC: 16:00 Cairo = 14:00Z
    // (13:00Z in summer DST). Date.UTC here closed sessions 2-3h late.
    const outAt = cairoWallTimeToUtc(endDate.toISOString().slice(0, 10), shiftEnd, settings.timezone);
    await db.prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, recorded_by, verification_note, is_correction, notes)
       VALUES (?, ?, ?, ?, 'OUT', 'MANUAL', ?, ?, true, 'AUTO_CHECKOUT')`
    ).run(
      propertyId, row.employee_id, outAt.toISOString(), row.in_date,
      actor ? actor.id : null, 'خروج تلقائي — لم يسجل الموظف خروجه'
    );
    for (const m of syncMonthsForEventDate(row.in_date)) {
      await syncAttendanceLogs(db, propertyId, row.employee_id, m);
    }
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
