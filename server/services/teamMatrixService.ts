import type { Db } from '../db/database.ts';
import {
  cairoMinutesOfDay,
  cairoToday,
  daysInMonth,
  getHrSettings,
  isValidPeriodMonth,
  monthEnd,
  monthStart
} from './hrService.ts';
import { computeMonthAttendanceBatch, getApprovedLeaveDaysBatch, isNotStartedYet, type DayAttendance } from './attendanceService.ts';

// ---------- team month matrix (GAP item 2) ----------
// Operational view OVER the existing attendance data (migration
// 037) — the matrix reads the same event log computeMonthAttendance
// reads, so the numbers here and on the per-employee month view can
// never disagree. No weekly-off calendar exists in v3 yet, so there
// Rest days (REST from the leave policy) get their own R cell and
// never count as absence; today's not-yet-started shift gets N
// («لسه ما بدأش») instead of a false absence.

export type MatrixCellCode = 'P' | 'L' | 'A' | 'V' | 'U' | 'F' | 'R' | 'N';

export interface MatrixCell {
  date: string;
  code: MatrixCellCode;
  status: string;
  lateMinutes: number;
  missingCheckout: boolean;
  autoCheckout: boolean;
}

export interface MatrixRow {
  employeeId: number;
  fullName: string;
  employeeCode: string;
  department: string;
  shiftName: string;
  days: MatrixCell[];
  presentDays: number;
  lateDays: number;
  absentDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  restDays: number;
  lateMinutesTotal: number;
  overtimeHoursTotal: number;
}

export interface TeamMonthMatrix {
  periodMonth: string;
  daysInMonth: number;
  today: string;
  employees: MatrixRow[];
  dayTotals: Array<{ date: string; present: number; late: number; absent: number; leave: number; rest: number; notStarted: number }>;
}

export async function teamMonthMatrix(
  db: Db,
  propertyId: number,
  periodMonth: string
): Promise<TeamMonthMatrix> {
  if (!isValidPeriodMonth(periodMonth)) {
    throw new Error('الشهر لازم يكون بصيغة سنة-شهر');
  }
  const settings = await getHrSettings(db, propertyId);
  const today = cairoToday(settings.timezone);
  const totalDays = daysInMonth(periodMonth);
  const start = monthStart(periodMonth);
  const end = monthEnd(periodMonth);
  const employees = await db
    .prepare(
      `SELECT * FROM employees
       WHERE property_id = ? AND is_active = true AND employment_status = 'ACTIVE' ORDER BY full_name`
    )
    .all(propertyId) as Array<{ id: number; full_name: string; employee_code: string; department: string; shift_name: string } & Record<string, unknown>>;

  const nowMinutes = cairoMinutesOfDay(new Date().toISOString(), settings.timezone);
  // QA 2026-12-26 (perf): whole-team batch (was 5 queries/employee).
  const attByEmp = await computeMonthAttendanceBatch(
    db, propertyId, employees as never[], periodMonth, settings
  );
  const leaveByEmp = await getApprovedLeaveDaysBatch(db, propertyId, employees.map((e) => e.id), start, end);
  const rows: MatrixRow[] = employees.map((emp) => {
    const att = attByEmp.get(emp.id)!;
    const tpl = settings.shiftTemplates?.[emp.shift_name];
    const { unpaid } = leaveByEmp.get(emp.id) || { unpaid: new Set<string>() };
    const days: MatrixCell[] = att.days.map((d: DayAttendance) => {
      if (d.date > today) {
        return { date: d.date, code: 'F' as const, status: 'FUTURE', lateMinutes: 0, missingCheckout: false, autoCheckout: false };
      }
      let code: MatrixCellCode;
      let status: string = d.status;
      if (d.status === 'LATE') code = 'L';
      else if (d.status === 'PRESENT') code = 'P';
      else if (d.status === 'REST') code = 'R';
      else if (d.status === 'LEAVE') code = unpaid.has(d.date) ? 'U' : 'V';
      else if (d.date === today && isNotStartedYet(tpl, nowMinutes, settings.lateGraceMinutes)) {
        code = 'N';
        status = 'NOT_STARTED';
      } else code = 'A';
      return {
        date: d.date,
        code,
        status,
        lateMinutes: d.lateMinutes,
        missingCheckout: d.missingCheckout,
        autoCheckout: d.autoCheckout
      };
    });
    // Totals count PAST days only — future days are not absences.
    const past = days.filter((d) => d.code !== 'F');
    return {
      employeeId: emp.id,
      fullName: emp.full_name,
      employeeCode: emp.employee_code,
      department: emp.department,
      shiftName: emp.shift_name,
      days,
      presentDays: past.filter((d) => d.code === 'P' || d.code === 'L').length,
      lateDays: past.filter((d) => d.code === 'L').length,
      absentDays: past.filter((d) => d.code === 'A').length,
      paidLeaveDays: past.filter((d) => d.code === 'V').length,
      unpaidLeaveDays: past.filter((d) => d.code === 'U').length,
      restDays: past.filter((d) => d.code === 'R').length,
      lateMinutesTotal: past.reduce((s, d) => s + d.lateMinutes, 0),
      overtimeHoursTotal: att.overtimeHoursTotal
    };
  });

  const dayTotals: TeamMonthMatrix['dayTotals'] = [];
  for (let d = 1; d <= totalDays; d++) {
    const date = `${periodMonth}-${String(d).padStart(2, '0')}`;
    const cells = rows.map((r) => r.days[d - 1]);
    dayTotals.push({
      date,
      present: cells.filter((c) => c.code === 'P').length,
      late: cells.filter((c) => c.code === 'L').length,
      absent: cells.filter((c) => c.code === 'A').length,
      leave: cells.filter((c) => c.code === 'V' || c.code === 'U').length,
      rest: cells.filter((c) => c.code === 'R').length,
      notStarted: cells.filter((c) => c.code === 'N').length
    });
  }
  return { periodMonth, daysInMonth: totalDays, today, employees: rows, dayTotals };
}

// ---------- risk list (GAP item 2) ----------
// Computed live from the same matrix + the leave/approval tables —
// no stored risk rows to go stale. Thresholds are the V1 "متابعة
// جماعية ذكية" rules as the gap analysis describes them: repeated
// absence / repeated lateness / days with no registration at all.

export const RISK_ABSENT_THRESHOLD = 3;
export const RISK_LATE_THRESHOLD = 3;

export type RiskSeverity = 'high' | 'warning' | 'info';
export type RiskKind =
  | 'REPEATED_ABSENCE'
  | 'REPEATED_LATE'
  | 'MISSING_CHECKOUT'
  | 'NO_REGISTRATION_DAY'
  | 'ABSENT_TODAY'
  | 'PENDING_LEAVES'
  | 'UNPAID_LEAVE';

export interface RiskItem {
  kind: RiskKind;
  severity: RiskSeverity;
  employeeId?: number;
  fullName?: string;
  employeeCode?: string;
  date?: string;
  dates?: string[];
  count: number;
  detailAr: string;
}

export async function attendanceRisks(
  db: Db,
  propertyId: number,
  periodMonth: string
): Promise<{ periodMonth: string; items: RiskItem[] }> {
  const matrix = await teamMonthMatrix(db, propertyId, periodMonth);
  const hrSettings = await getHrSettings(db, propertyId);
  const items: RiskItem[] = [];
  const today = matrix.today;
  const isCurrentMonth = periodMonth === today.slice(0, 7);

  for (const row of matrix.employees) {
    if (row.absentDays >= (hrSettings.riskAbsentThreshold ?? RISK_ABSENT_THRESHOLD)) {
      items.push({
        kind: 'REPEATED_ABSENCE',
        severity: row.absentDays >= (hrSettings.riskHighThreshold ?? 5) ? 'high' : 'warning',
        employeeId: row.employeeId,
        fullName: row.fullName,
        employeeCode: row.employeeCode,
        count: row.absentDays,
        detailAr: `غائب ${row.absentDays} ${row.absentDays === 1 ? 'يوم' : 'أيام'} في ${periodMonth} — راجع الحضور قبل مسير الشهر`
      });
    }
    if (row.lateDays >= (hrSettings.riskLateThreshold ?? RISK_LATE_THRESHOLD)) {
      items.push({
        kind: 'REPEATED_LATE',
        severity: row.lateDays >= (hrSettings.riskHighThreshold ?? 5) ? 'high' : 'warning',
        employeeId: row.employeeId,
        fullName: row.fullName,
        employeeCode: row.employeeCode,
        count: row.lateDays,
        detailAr: `متأخر ${row.lateDays} ${row.lateDays === 1 ? 'مرة' : 'مرات'} في ${periodMonth} — إجمالي ${row.lateMinutesTotal} دقيقة`
      });
    }
    const missing = row.days.filter((d) => d.code !== 'F' && d.missingCheckout).length;
    if (missing > 0) {
      items.push({
        kind: 'MISSING_CHECKOUT',
        severity: 'warning',
        employeeId: row.employeeId,
        fullName: row.fullName,
        employeeCode: row.employeeCode,
        count: missing,
        detailAr: `لم يسجل خروجًا في ${missing} ${missing === 1 ? 'يوم' : 'أيام'} — ${missing === 1 ? 'يُغلق تلقائيًا بنهاية الوردية إن لم يُصحَّح' : 'تُغلق تلقائيًا بنهاية الوردية إن لم تُصحَّح'}`
      });
    }
    if (row.unpaidLeaveDays > 0) {
      items.push({
        kind: 'UNPAID_LEAVE',
        severity: 'info',
        employeeId: row.employeeId,
        fullName: row.fullName,
        employeeCode: row.employeeCode,
        count: row.unpaidLeaveDays,
        detailAr: `إجازة بدون أجر ${row.unpaidLeaveDays} ${row.unpaidLeaveDays === 1 ? 'يوم' : 'أيام'} في ${periodMonth} — تُخصم من الراتب (الأساسي ÷ 30 لليوم)`
      });
    }
  }

  // Days with NO registration at all (team-wide): nobody clocked in —
  // the scanner was down, a holiday, or the desk forgot. Past days
  // only; future days are not risks.
  // QA 2026-12-26 (perf): one grouped query for the whole month
  // (was one probe per day).
  const regRows = await db
    .prepare(
      `SELECT DISTINCT event_date FROM attendance_events
       WHERE property_id = ? AND event_type = 'IN' AND event_date >= ? AND event_date <= ?`
    )
    .all(propertyId, monthStart(periodMonth), monthEnd(periodMonth)) as Array<{ event_date: string }>;
  const regDates = new Set(regRows.map((r) => String(r.event_date).slice(0, 10)));
  const noRegDates: string[] = [];
  for (let d = 1; d <= matrix.daysInMonth; d++) {
    const date = `${periodMonth}-${String(d).padStart(2, '0')}`;
    if (date > today) break;
    if (!regDates.has(date)) noRegDates.push(date);
  }
  if (noRegDates.length > 0) {
    items.push({
      kind: 'NO_REGISTRATION_DAY',
      severity: 'warning',
      count: noRegDates.length,
      dates: noRegDates,
      detailAr: `${noRegDates.length} ${noRegDates.length === 1 ? 'يوم' : 'أيام'} بلا أي تسجيل حضور في الفندق كله (${noRegDates.slice(0, 5).join('، ')}${noRegDates.length > 5 ? '…' : ''}) — تحقق من جهاز المسح أو أنه يوم عطلة`
    });
  }

  // Absent today (current month only): one summary item, names inside.
  if (isCurrentMonth) {
    const absentToday = matrix.employees.filter(
      (r) => r.days.find((d) => d.date === today)?.code === 'A'
    );
    if (absentToday.length > 0) {
      items.push({
        kind: 'ABSENT_TODAY',
        severity: 'warning',
        date: today,
        count: absentToday.length,
        detailAr: `غائب اليوم (${today}): ${absentToday.map((r) => r.fullName).join('، ')}`
      });
    }
  }

  // Leave requests still awaiting a decision for this month.
  const pendingLeaves = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM leave_requests
       WHERE property_id = ? AND status = 'PENDING' AND start_date <= ? AND end_date >= ?`
    )
    .get(propertyId, monthEnd(periodMonth), monthStart(periodMonth)) as { c: number };
  if (Number(pendingLeaves.c || 0) > 0) {
    items.push({
      kind: 'PENDING_LEAVES',
      severity: 'info',
      count: Number(pendingLeaves.c),
      detailAr: `${pendingLeaves.c} ${Number(pendingLeaves.c) === 1 ? 'طلب إجازة' : 'طلبات إجازة'} معلقة تتداخل مع ${periodMonth} — غير المعتمد يبقى غيابًا في المسير`
    });
  }

  const severityRank: Record<RiskSeverity, number> = { high: 0, warning: 1, info: 2 };
  items.sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || b.count - a.count);
  return { periodMonth, items };
}
