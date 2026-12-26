import { roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser } from '../middleware/auth.ts';
import {
  cairoMinutesOfDay,
  cairoToday,
  getEmployeeOrThrow,
  getHrSettings,
  hrError,
  isValidDateString,
  logHrArabic,
  monthEnd,
  monthStart,
  nowSql,
  salaryOnDate,
  SHIFT_CODES,
  SHIFT_LABELS_AR,
  timeToMinutes,
  type HrSettings
} from './hrService.ts';

/**
 * Shift coverage (الوردية الإضافية) — migration 058.
 *
 * Muhammad's rule: an employee who covers an absent colleague's next
 * shift earns extra-shift pay for that shift; the absent colleague
 * still counts absent unless the day is his weekly rest / approved
 * leave. Coverage NEVER erases absence — attendance is untouched.
 *
 * Global practice (Deputy / When I Work / Homebase): coverage needs
 * manager approval with the cost shown BEFORE approval, and
 * overtime/rest risks are flagged, not silently paid. So every row
 * starts PENDING (auto-detected from punches or manually assigned),
 * the pay amount is snapshotted at creation, and only APPROVED rows
 * enter payroll as their own payslip line.
 */

export interface ExtraShiftRow {
  id: number;
  property_id: number;
  employee_id: number;
  covered_for_employee_id: number | null;
  work_date: string;
  shift_code: string;
  source: string;
  status: string;
  hours: number;
  pay_mode: string;
  pay_multiplier: number;
  pay_amount: number;
  reason: string;
  decided_by: number | null;
  decided_at: string | null;
  decision_reason: string;
  created_by: number | null;
  created_at: string;
  employee_name?: string;
  employee_code?: string;
  covered_for_name?: string | null;
  flags?: string[];
}

/** Pay for one covered shift from settings: flat, or multiplier × daily rate. */
export function extraShiftPayAmount(settings: HrSettings, baseSalary: number): number {
  if (settings.extraShiftPayMode === 'flat') return roundMoney(Math.max(0, settings.extraShiftFlatAmount));
  const daily = baseSalary / (settings.workdaysPerMonth || 30);
  return roundMoney(Math.max(0, daily * settings.extraShiftMultiplier));
}

/** Template length in hours (split shifts sum both periods). */
export function templateHours(settings: HrSettings, code: string): number {
  const tpl = settings.shiftTemplates?.[code];
  if (!tpl || !tpl.start || !tpl.end) return settings.standardShiftHours ?? 8;
  const span = (start: string, end: string) => {
    let mins = timeToMinutes(end) - timeToMinutes(start);
    if (mins <= 0) mins += 24 * 60;
    return mins / 60;
  };
  let hours = span(tpl.start, tpl.end);
  if (tpl.secondStart && tpl.secondEnd) hours += span(tpl.secondStart, tpl.secondEnd);
  return roundMoney(hours);
}

async function insertExtraShift(
  db: Db,
  propertyId: number,
  input: {
    employeeId: number;
    coveredForEmployeeId: number | null;
    workDate: string;
    shiftCode: string;
    source: 'AUTO' | 'MANUAL';
    hours: number;
    reason: string;
    createdBy: number | null;
    settings: HrSettings;
  }
): Promise<number | null> {
  const salary = await salaryOnDate(db, propertyId, input.employeeId, input.workDate);
  const payAmount = extraShiftPayAmount(input.settings, salary.baseSalary);
  const existing = await db
    .prepare(`SELECT id FROM extra_shifts WHERE property_id = ? AND employee_id = ? AND work_date = ? AND shift_code = ?`)
    .get(propertyId, input.employeeId, input.workDate, input.shiftCode) as { id: number } | undefined;
  if (existing) return null;
  const res = await db
    .prepare(
      `INSERT INTO extra_shifts
         (property_id, employee_id, covered_for_employee_id, work_date, shift_code, source, status,
          hours, pay_mode, pay_multiplier, pay_amount, reason, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      propertyId, input.employeeId, input.coveredForEmployeeId, input.workDate, input.shiftCode,
      input.source, input.hours, input.settings.extraShiftPayMode,
      input.settings.extraShiftPayMode === 'flat' ? 0 : input.settings.extraShiftMultiplier,
      payAmount, input.reason, input.createdBy
    );
  return Number(res.lastInsertRowid);
}

export async function createManualExtraShift(
  db: Db,
  propertyId: number,
  actor: AuthUser,
  input: { employeeId: number; coveredForEmployeeId?: number | null; workDate: string; shiftCode: string; reason: string }
): Promise<ExtraShiftRow> {
  // QA 2026-12-25: impossible (2026-02-31) and future coverage dates
  // were accepted and approvable into payroll money.
  if (!isValidDateString(input.workDate || '')) throw hrError('VALIDATION_ERROR', 'تاريخ الوردية الإضافية غير صحيح — اختر تاريخًا حقيقيًا', 400);
  const settings0 = await getHrSettings(db, propertyId);
  if (input.workDate > cairoToday(settings0.timezone)) {
    throw hrError('VALIDATION_ERROR', 'الوردية الإضافية تُسجَّل بعد حدوثها — لا يمكن تسجيل تغطية في المستقبل', 400);
  }
  if (!(SHIFT_CODES as readonly string[]).includes(input.shiftCode) || input.shiftCode === 'FLEXIBLE') {
    throw hrError('VALIDATION_ERROR', 'وردية التغطية غير صالحة', 400);
  }
  const reason = String(input.reason || '').trim();
  if (!reason) throw hrError('VALIDATION_ERROR', 'سبب التغطية مطلوب (مين غاب وليه)', 400);
  const emp = await getEmployeeOrThrow(db, propertyId, input.employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw hrError('EMPLOYEE_INACTIVE', 'الموظف غير نشط — لا يمكن تسجيل وردية إضافية له', 409);
  }
  if (isValidDateString(String(emp.hire_date || '').slice(0, 10)) && input.workDate < String(emp.hire_date).slice(0, 10)) {
    throw hrError('VALIDATION_ERROR', 'تاريخ الوردية الإضافية قبل تاريخ تعيين الموظف', 400);
  }
  let coveredFor: number | null = null;
  if (input.coveredForEmployeeId) {
    if (Number(input.coveredForEmployeeId) === emp.id) {
      throw hrError('VALIDATION_ERROR', 'الموظف لا يغطي نفسه', 400);
    }
    const other = await getEmployeeOrThrow(db, propertyId, Number(input.coveredForEmployeeId));
    coveredFor = other.id;
  }
  const settings = await getHrSettings(db, propertyId);
  const id = await insertExtraShift(db, propertyId, {
    employeeId: emp.id,
    coveredForEmployeeId: coveredFor,
    workDate: input.workDate,
    shiftCode: input.shiftCode,
    source: 'MANUAL',
    hours: templateHours(settings, input.shiftCode),
    reason,
    createdBy: actor.id,
    settings
  });
  if (id === null) {
    throw hrError('EXTRA_SHIFT_EXISTS', 'يوجد وردية إضافية مسجلة بالفعل لهذا الموظف في هذا اليوم وهذه الوردية', 409);
  }
  const row = await getExtraShift(db, propertyId, id);
  await logHrArabic(db, {
    propertyId, user: actor, action: 'EXTRA_SHIFT_CREATED', entityType: 'EXTRA_SHIFT', entityId: id,
    entityLabel: emp.full_name,
    messageAr: `وردية إضافية (${SHIFT_LABELS_AR[input.shiftCode] || input.shiftCode}) يوم ${input.workDate} للموظف ${emp.full_name} بقيمة ${row.pay_amount} — بانتظار الاعتماد. السبب: ${reason}`,
    after: { employeeId: emp.id, workDate: input.workDate, shiftCode: input.shiftCode, payAmount: row.pay_amount }
  });
  return row;
}

export async function getExtraShift(db: Db, propertyId: number, id: number): Promise<ExtraShiftRow> {
  const row = await db
    .prepare(
      `SELECT x.*, e.full_name AS employee_name, e.employee_code AS employee_code,
              c.full_name AS covered_for_name
       FROM extra_shifts x
       JOIN employees e ON e.id = x.employee_id
       LEFT JOIN employees c ON c.id = x.covered_for_employee_id
       WHERE x.id = ? AND x.property_id = ?`
    )
    .get(id, propertyId) as ExtraShiftRow | undefined;
  if (!row) throw hrError('NOT_FOUND', 'الوردية الإضافية غير موجودة', 404);
  return row;
}

export async function decideExtraShift(
  db: Db,
  propertyId: number,
  actor: AuthUser,
  id: number,
  approve: boolean,
  reason: string
): Promise<ExtraShiftRow> {
  const row = await getExtraShift(db, propertyId, id);
  if (row.status !== 'PENDING') {
    throw hrError('INVALID_STATE', `الوردية الإضافية حالتها ${row.status} — القرار للمعلّقة فقط`, 409);
  }
  const decisionReason = String(reason || '').trim();
  if (!approve && !decisionReason) throw hrError('VALIDATION_ERROR', 'سبب الرفض مطلوب', 400);
  // QA 2026-12-25 SoD: coverage is payroll money — its BENEFICIARY
  // must not approve it himself (fd_manager created + approved his
  // own coverage). A manager assigning coverage to others and
  // approving it is the normal flow and stays open. SYSTEM_ADMIN
  // exempt, same rule as approval requests; rejection stays open.
  if (approve && actor.roleCode !== 'SYSTEM_ADMIN') {
    const beneficiary = await db
      .prepare('SELECT user_id FROM employees WHERE id = ? AND property_id = ?')
      .get(row.employee_id, propertyId) as { user_id: number | null } | undefined;
    if (Number(beneficiary?.user_id || 0) === actor.id) {
      throw hrError('SOD_VIOLATION', 'فصل المهام: لا يمكنك اعتماد وردية إضافية تخصك — يحتاج مديرًا آخر', 403);
    }
  }
  const status = approve ? 'APPROVED' : 'REJECTED';
  const upd = await db
    .prepare(
      `UPDATE extra_shifts SET status = ?, decided_by = ?, decided_at = ?, decision_reason = ?
       WHERE id = ? AND property_id = ? AND status = 'PENDING'`
    )
    .run(status, actor.id, nowSql(), decisionReason, id, propertyId);
  if (upd.changes !== 1) throw hrError('INVALID_STATE', 'تغيّرت حالة الوردية الإضافية أثناء القرار', 409);
  await logHrArabic(db, {
    propertyId, user: actor, action: approve ? 'EXTRA_SHIFT_APPROVED' : 'EXTRA_SHIFT_REJECTED',
    entityType: 'EXTRA_SHIFT', entityId: id, entityLabel: row.employee_name,
    messageAr: approve
      ? `تم اعتماد وردية إضافية (${SHIFT_LABELS_AR[row.shift_code] || row.shift_code}) يوم ${row.work_date} للموظف ${row.employee_name} بقيمة ${row.pay_amount}`
      : `تم رفض وردية إضافية (${SHIFT_LABELS_AR[row.shift_code] || row.shift_code}) يوم ${row.work_date} للموظف ${row.employee_name}. السبب: ${decisionReason}`,
    reason: decisionReason,
    before: { status: 'PENDING' },
    after: { status, payAmount: row.pay_amount }
  });
  return await getExtraShift(db, propertyId, id);
}

/**
 * Guardrail flags for one employee around a date, from raw punches:
 * LONG_DAY (> maxDailyHoursFlag worked that day), SHORT_REST (<8h
 * between the previous OUT and this day's first IN, or between two
 * sessions the same day), NO_WEEKLY_REST (worked all 7 days ending
 * on the date). Warnings only — approval stays possible.
 */
export async function guardrailFlags(
  db: Db,
  propertyId: number,
  employeeId: number,
  workDate: string,
  settings: HrSettings
): Promise<string[]> {
  const from = new Date(`${workDate}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 7);
  const to = new Date(`${workDate}T00:00:00Z`);
  to.setUTCDate(to.getUTCDate() + 1);
  const events = await db
    .prepare(
      `SELECT event_at, event_date, event_type FROM attendance_events
       WHERE property_id = ? AND employee_id = ? AND event_date >= ? AND event_date <= ?
       ORDER BY event_at ASC, id ASC`
    )
    .all(propertyId, employeeId, from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)) as Array<{
      event_at: string; event_date: string; event_type: string;
    }>;
  interface Sess { inMs: number; outMs: number | null; inDate: string }
  const sessions: Sess[] = [];
  let open: Sess | null = null;
  for (const ev of events) {
    if (ev.event_type === 'IN') {
      if (open) sessions.push(open);
      open = { inMs: Date.parse(ev.event_at), outMs: null, inDate: ev.event_date };
    } else if (open) {
      open.outMs = Date.parse(ev.event_at);
      sessions.push(open);
      open = null;
    }
  }
  if (open) sessions.push(open);

  const flags: string[] = [];
  const daySessions = sessions.filter((s) => s.inDate === workDate);
  const workedHours = daySessions.reduce(
    (sum, s) => sum + (s.outMs ? Math.max(0, (s.outMs - s.inMs) / 3600000) : 0), 0
  );
  if (workedHours > (settings.maxDailyHoursFlag ?? 16)) flags.push('LONG_DAY');
  // Short rest: any OUT -> next IN gap under 8h touching this date
  // (previous evening into this morning, or between today's blocks).
  const sorted = [...sessions].sort((a, b) => a.inMs - b.inMs);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (!prev.outMs) continue;
    const gapHours = (cur.inMs - prev.outMs) / 3600000;
    if (gapHours >= 0 && gapHours < (settings.minRestHours ?? 8) && (cur.inDate === workDate || prev.inDate === workDate)) {
      // Back-to-back coverage (own shift then the covered one) is the
      // normal case here — a gap of minutes between the two blocks is
      // one continuous stretch, already judged by LONG_DAY. Flag only
      // a real break that was too short to rest (1h..8h).
      if (gapHours >= 1) flags.push('SHORT_REST');
      break;
    }
  }
  const workedDates = new Set(sessions.map((s) => s.inDate));
  let allSeven = true;
  for (let i = 0; i < (settings.noRestStreakDays ?? 7); i++) {
    const d = new Date(`${workDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    if (!workedDates.has(d.toISOString().slice(0, 10))) { allSeven = false; break; }
  }
  if (allSeven) flags.push('NO_WEEKLY_REST');
  return [...new Set(flags)];
}

export async function listExtraShifts(
  db: Db,
  propertyId: number,
  filter: { status?: string; month?: string }
): Promise<ExtraShiftRow[]> {
  const where = ['x.property_id = ?'];
  const params: Array<string | number> = [propertyId];
  if (filter.status && ['PENDING', 'APPROVED', 'REJECTED'].includes(filter.status)) {
    where.push('x.status = ?');
    params.push(filter.status);
  }
  if (filter.month && /^\d{4}-\d{2}$/.test(filter.month)) {
    where.push('x.work_date >= ? AND x.work_date <= ?');
    params.push(monthStart(filter.month), monthEnd(filter.month));
  }
  const rows = await db
    .prepare(
      `SELECT x.*, e.full_name AS employee_name, e.employee_code AS employee_code,
              c.full_name AS covered_for_name
       FROM extra_shifts x
       JOIN employees e ON e.id = x.employee_id
       LEFT JOIN employees c ON c.id = x.covered_for_employee_id
       WHERE ${where.join(' AND ')}
       ORDER BY x.work_date DESC, x.id DESC LIMIT 300`
    )
    .all(...params) as unknown as ExtraShiftRow[];
  const settings = await getHrSettings(db, propertyId);
  for (const row of rows) {
    row.flags = row.status === 'PENDING'
      ? await guardrailFlags(db, propertyId, row.employee_id, row.work_date, settings)
      : [];
  }
  return rows;
}

/**
 * Auto-detection: punches forming a second shift block that matches
 * ANOTHER template on the same day create a PENDING suggestion —
 * never auto-paid. A block counts when its IN falls within
 * [template start −45m, start +2h] and it lasts ≥2h (a real shift,
 * not a stray punch). The covered-for employee is guessed as a
 * colleague on that template with no punches that day.
 */
export async function detectExtraShifts(
  db: Db,
  propertyId: number,
  actor: AuthUser,
  periodMonth: string
): Promise<{ created: number; scannedEmployees: number }> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)) throw hrError('VALIDATION_ERROR', 'الشهر مطلوب بصيغة YYYY-MM', 400);
  const settings = await getHrSettings(db, propertyId);
  const start = monthStart(periodMonth);
  const end = monthEnd(periodMonth);
  const employees = await db
    .prepare(
      `SELECT id, full_name, shift_name FROM employees
       WHERE property_id = ? AND is_active = true AND employment_status = 'ACTIVE' ORDER BY id ASC`
    )
    .all(propertyId) as Array<{ id: number; full_name: string; shift_name: string }>;

  // Who punched IN on each date (for the covered-for guess).
  const punchRows = await db
    .prepare(
      `SELECT DISTINCT employee_id, event_date FROM attendance_events
       WHERE property_id = ? AND event_type = 'IN' AND event_date >= ? AND event_date <= ?`
    )
    .all(propertyId, start, end) as Array<{ employee_id: number; event_date: string }>;
  const punchedOn = new Set(punchRows.map((r) => `${r.employee_id}|${r.event_date}`));

  let created = 0;
  for (const emp of employees) {
    const ownCode = emp.shift_name || 'MORNING';
    if (ownCode === 'FLEXIBLE') continue;
    const events = await db
      .prepare(
        `SELECT event_at, event_date, event_type FROM attendance_events
         WHERE property_id = ? AND employee_id = ? AND event_date >= ? AND event_date <= ?
         ORDER BY event_at ASC, id ASC`
      )
      .all(propertyId, emp.id, start, end) as Array<{ event_at: string; event_date: string; event_type: string }>;
    interface Sess { inAt: string; inDate: string; outAt: string | null }
    const sessions: Sess[] = [];
    let open: Sess | null = null;
    for (const ev of events) {
      if (ev.event_type === 'IN') {
        if (open) sessions.push(open);
        open = { inAt: ev.event_at, inDate: ev.event_date, outAt: null };
      } else if (open) {
        open.outAt = ev.event_at;
        sessions.push(open);
        open = null;
      }
    }
    if (open) sessions.push(open);

    const byDay = new Map<string, Sess[]>();
    for (const s of sessions) {
      const list = byDay.get(s.inDate) || [];
      list.push(s);
      byDay.set(s.inDate, list);
    }
    for (const [date, daySessions] of byDay) {
      for (const sess of daySessions) {
        if (!sess.outAt) continue;
        const hours = (Date.parse(sess.outAt) - Date.parse(sess.inAt)) / 3600000;
        if (hours < (settings.extraShiftDetectMinHours ?? 2)) continue;
        const inMin = cairoMinutesOfDay(sess.inAt, settings.timezone);
        const clockDiff = (fromMin: number) => {
          let diff = inMin - fromMin;
          if (diff > 12 * 60) diff -= 24 * 60;
          if (diff < -12 * 60) diff += 24 * 60;
          return diff;
        };
        // A block starting at the employee's OWN template (or his
        // split second period) is his normal shift — never coverage.
        // Without this, MORNING 08:00 also "matches" DAY 09:00 and
        // SAHAR 00:00 also "matches" NIGHT 22:00.
        const ownTpl = settings.shiftTemplates?.[ownCode];
        if (ownTpl?.start) {
          const d = clockDiff(timeToMinutes(ownTpl.start));
          if (d >= -(settings.extraShiftWindowBeforeMinutes ?? 45) && d <= (settings.extraShiftWindowAfterMinutes ?? 120)) continue;
        }
        if (ownCode === 'SPLIT' && ownTpl?.secondStart) {
          const d = clockDiff(timeToMinutes(ownTpl.secondStart));
          if (d >= -(settings.extraShiftWindowBeforeMinutes ?? 45) && d <= (settings.extraShiftWindowAfterMinutes ?? 120)) continue;
        }
        for (const code of SHIFT_CODES) {
          if (code === ownCode || code === 'FLEXIBLE' || code === 'SPLIT') continue;
          const tpl = settings.shiftTemplates?.[code];
          if (!tpl || !tpl.start) continue;
          const diff = clockDiff(timeToMinutes(tpl.start));
          if (diff < -(settings.extraShiftWindowBeforeMinutes ?? 45) || diff > (settings.extraShiftWindowAfterMinutes ?? 120)) continue;
          const absentColleague = employees.find(
            (c) => c.id !== emp.id && (c.shift_name || 'MORNING') === code && !punchedOn.has(`${c.id}|${date}`)
          );
          const id = await insertExtraShift(db, propertyId, {
            employeeId: emp.id,
            coveredForEmployeeId: absentColleague?.id ?? null,
            workDate: date,
            shiftCode: code,
            source: 'AUTO',
            hours: roundMoney(hours),
            reason: 'اكتشاف تلقائي من البصمات — كتلة عمل ثانية تطابق وردية أخرى',
            createdBy: actor.id,
            settings
          });
          if (id !== null) created++;
          break; // one template match per block
        }
      }
    }
  }
  if (created > 0) {
    await logHrArabic(db, {
      propertyId, user: actor, action: 'EXTRA_SHIFTS_DETECTED', entityType: 'EXTRA_SHIFT', entityId: 0,
      messageAr: `تم اكتشاف ${created} وردية إضافية محتملة من بصمات شهر ${periodMonth} — بانتظار اعتماد المدير، لا تُصرف تلقائياً`,
      after: { periodMonth, created }
    });
  }
  return { created, scannedEmployees: employees.length };
}

/** Approved extra shifts for payroll: count, total, night hours. */
export async function approvedExtraShiftsForMonth(
  db: Db,
  propertyId: number,
  employeeId: number,
  periodMonth: string
): Promise<{ count: number; amount: number; hours: number; nightHours: number }> {
  let rows: Array<{ shift_code: string; hours: number; pay_amount: number }> = [];
  try {
    rows = await db
      .prepare(
        `SELECT shift_code, hours, pay_amount FROM extra_shifts
         WHERE property_id = ? AND employee_id = ? AND status = 'APPROVED'
           AND work_date >= ? AND work_date <= ?`
      )
      .all(propertyId, employeeId, monthStart(periodMonth), monthEnd(periodMonth)) as typeof rows;
  } catch {
    rows = [];
  }
  return {
    count: rows.length,
    amount: roundMoney(rows.reduce((sum, r) => sum + Number(r.pay_amount || 0), 0)),
    hours: roundMoney(rows.reduce((sum, r) => sum + Number(r.hours || 0), 0)),
    nightHours: roundMoney(
      rows.filter((r) => r.shift_code === 'NIGHT' || r.shift_code === 'SAHAR')
        .reduce((sum, r) => sum + Number(r.hours || 0), 0)
    )
  };
}

/** Batched twin of approvedExtraShiftsForMonth (QA 2026-12-26 perf):
 *  one grouped query for the whole payroll run. Identical totals —
 *  the per-employee rounding order is preserved by summing each
 *  employee's rows in JS exactly as the single version does. */
export async function approvedExtraShiftsForMonthBatch(
  db: Db,
  propertyId: number,
  employeeIds: number[],
  periodMonth: string
): Promise<Map<number, { count: number; amount: number; hours: number; nightHours: number }>> {
  const out = new Map<number, { count: number; amount: number; hours: number; nightHours: number }>();
  const ids = [...new Set(employeeIds.map(Number).filter((n) => n > 0))];
  for (const id of ids) out.set(id, { count: 0, amount: 0, hours: 0, nightHours: 0 });
  if (ids.length === 0) return out;
  let rows: Array<{ employee_id: number; shift_code: string; hours: number; pay_amount: number }> = [];
  try {
    rows = await db
      .prepare(
        `SELECT employee_id, shift_code, hours, pay_amount FROM extra_shifts
         WHERE property_id = ? AND employee_id IN (${ids.map(() => '?').join(',')}) AND status = 'APPROVED'
           AND work_date >= ? AND work_date <= ?`
      )
      .all(propertyId, ...ids, monthStart(periodMonth), monthEnd(periodMonth)) as typeof rows;
  } catch {
    rows = [];
  }
  const byEmp = new Map<number, typeof rows>();
  for (const r of rows) {
    const list = byEmp.get(Number(r.employee_id)) || [];
    list.push(r);
    byEmp.set(Number(r.employee_id), list);
  }
  for (const [id, list] of byEmp) {
    out.set(id, {
      count: list.length,
      amount: roundMoney(list.reduce((sum, r) => sum + Number(r.pay_amount || 0), 0)),
      hours: roundMoney(list.reduce((sum, r) => sum + Number(r.hours || 0), 0)),
      nightHours: roundMoney(
        list.filter((r) => r.shift_code === 'NIGHT' || r.shift_code === 'SAHAR')
          .reduce((sum, r) => sum + Number(r.hours || 0), 0)
      )
    });
  }
  return out;
}

/** Night differential amount: % of the hourly rate × night hours. */
export function nightDifferentialAmount(settings: HrSettings, baseSalary: number, nightHours: number): number {
  const pct = settings.nightDifferentialPercent ?? 0;
  if (pct <= 0 || nightHours <= 0) return 0;
  const hourly = baseSalary / (settings.workdaysPerMonth || 30) / (settings.standardShiftHours || 8);
  return roundMoney(hourly * nightHours * (pct / 100));
}
