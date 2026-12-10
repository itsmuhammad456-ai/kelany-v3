/**
 * HR absence & performance — AI assistant (wave-3 item 14).
 *
 * Read-only answers about staff absence and performance from the LIVE HR
 * sources — never records attendance, never changes points, never moves
 * money, never touches a salary column:
 *  - attendance_events (source of truth) + approved leaves, via
 *    computeMonthAttendance() in attendanceService.ts — the same month
 *    computation payroll, the personal board and the team matrix use.
 *    A month has NO weekly-off calendar (design §3.2): the month itself
 *    is the schedule, so absent = days so far − present − late − leave.
 *  - housekeeping points ledger via leaderboard() in
 *    housekeepingService.ts ('month' period) — points are earned on
 *    housekeeping tasks only; other departments simply have 0 points.
 *  - "So far this month" filters the month's days to property-today
 *    (Africa/Cairo); "last month" uses the whole previous month.
 *
 * Intents:
 *  - hr_absence_month — most-absent this/last month (count of absent days;
 *    or most-late when the question is about lateness).
 *  - hr_performance   — one employee's month (attendance + HK points).
 *  - hr_points_month  — points ranking this/last month.
 *
 * "مين متأخر النهاردة؟" and "مين غايب النهاردة؟" are NOT built here —
 * rule 8 late_today and shifts 0c4 shift_absence already answer them.
 *
 * PRIVACY (binding):
 *  - NO salaries ever — no gross, no net, no payroll amount in any answer.
 *    This service never selects a salary column (nor payroll_runs).
 *  - Another employee's absence/performance is for the manager and the
 *    HR manager only (holders of hr.manage). An employee sees only his
 *    OWN absence/performance — the personal-board rule (he sees his own
 *    salary only, never colleagues'). A non-manager who asks about a
 *    colleague gets his own figures plus a plain note, never the
 *    colleague's figures.
 *  - NO national IDs — the service never selects id_number; employee
 *    lookup is by name only. Dates are day + month labels only, never a
 *    birth year (no DOB is selected at all).
 *
 * Every answer is grounded in the live sources and says so; when the
 * seed/test data has no attendance events at all, the answer says so
 * plainly instead of inventing a 0-absence ranking.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { computeMonthAttendance, getApprovedLeaveDays } from './attendanceService.ts';
import { leaderboard } from './housekeepingService.ts';
import { getEmployeeForUser } from './myBoardService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';

// ---------------------------------------------------------------- types

export type HrSection = 'absence_month' | 'performance' | 'points_month';
export type HrSortBy = 'absent' | 'late';
export type HrPeriod = 'this_month' | 'last_month';

export interface HrDayPoint {
  date: string; // YYYY-MM-DD
  label: string; // e.g. "5 ديسمبر"
  minutes?: number;
}

export interface HrEmployeeRow {
  employeeId: number;
  fullName: string;
  department: string;
  jobTitle: string;
  presentDays: number;
  lateDays: number;
  lateMinutesTotal: number;
  absentDays: number;
  leaveDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  points: number;
  roomsCompleted: number;
  avgScore: number | null;
  lateDates: HrDayPoint[];
  absentDates: HrDayPoint[];
}

export interface HrRich {
  kind: 'hr';
  section: HrSection;
  periodMonth: string; // YYYY-MM
  periodLabel: string; // e.g. "ديسمبر"
  daysSoFar: number;
  ownOnly: boolean;
  sortBy: HrSortBy;
  departmentFilter: string | null;
  rows: HrEmployeeRow[];
  employee: HrEmployeeRow | null;
  notFound: string | null;
  candidates: Array<{ id: number; name: string; department: string }>;
  noRecords: boolean;
  notes: string[];
}

export interface HrDetected {
  intent: 'hr_absence_month' | 'hr_performance' | 'hr_points_month';
  period: HrPeriod;
  sortBy: HrSortBy;
  employeeQuery?: string;
  departmentFilter?: string;
}

// ---------------------------------------------------------------- helpers

const MONTH_NAMES_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
];

function monthLabel(periodMonth: string): string {
  return MONTH_NAMES_AR[Number(periodMonth.slice(5, 7)) - 1] || periodMonth;
}

function dayMonthLabel(date: string): string {
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  return `${d} ${MONTH_NAMES_AR[m - 1] || ''}`;
}

function prevMonth(periodMonth: string): string {
  const y = Number(periodMonth.slice(0, 4));
  const m = Number(periodMonth.slice(5, 7));
  const d = new Date(Date.UTC(m === 1 ? y - 1 : y, (m === 1 ? 12 : m - 1) - 1, 1));
  return d.toISOString().slice(0, 7);
}

function monthEndDate(periodMonth: string): string {
  const y = Number(periodMonth.slice(0, 4));
  const m = Number(periodMonth.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0));
  return last.toISOString().slice(0, 10);
}

function monthStartDate(periodMonth: string): string {
  return `${periodMonth}-01`;
}

/** Local normaliser — the service must NOT import assistantService.ts. */
function normAr(s: string): string {
  return s
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ـ/g, '')
    .replace(/[ًٌٍَُِّْ~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(q: string): string[] {
  return q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
}

/** Full scope = manager + HR manager (holders of hr.manage). */
export function canSeeAllHr(user: AuthUser): boolean {
  return user.permissions.includes('hr.manage');
}

interface EmployeeLite {
  id: number;
  full_name: string;
  department: string;
  job_title: string;
}

async function listActiveEmployees(db: Db, propertyId: number): Promise<EmployeeLite[]> {
  return await db
    .prepare(
      `SELECT id, full_name, department, job_title FROM employees
       WHERE property_id = ? AND is_active = ? AND employment_status = 'ACTIVE'
       ORDER BY full_name`
    )
    .all(propertyId, true) as unknown as EmployeeLite[];
}

export async function findEmployeesByName(
  db: Db,
  propertyId: number,
  query: string
): Promise<EmployeeLite[]> {
  const tokens = tokenize(normAr(query));
  if (tokens.length === 0) return [];
  return (await listActiveEmployees(db, propertyId)).filter((e) => {
    const name = normAr(String(e.full_name));
    return tokens.every((t) => name.includes(t));
  });
}

async function hasAnyAttendanceEvents(
  db: Db,
  propertyId: number,
  start: string,
  through: string
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM attendance_events
       WHERE property_id = ? AND event_date >= ? AND event_date <= ?`
    )
    .get(propertyId, start, through) as { c: number };
  return row.c > 0;
}

export interface HrMonthSummary {
  employeeId: number;
  fullName: string;
  department: string;
  jobTitle: string;
  presentDays: number;
  lateDays: number;
  lateMinutesTotal: number;
  absentDays: number;
  leaveDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  lateDates: Array<{ date: string; minutes: number }>;
  absentDates: string[];
}

/**
 * One employee's month, from computeMonthAttendance() (the canonical month
 * computation). NOTE: presentDays here counts PRESENT-status days only —
 * paid-leave days are shown separately as leaveDays, unlike payroll's
 * presentDays which folds paid leave in. The sum
 * present + late + absent + leave always equals the days so far.
 */
export async function getHrMonthSummary(
  db: Db,
  propertyId: number,
  employeeId: number,
  periodMonth: string,
  throughDate: string
): Promise<HrMonthSummary> {
  const emp = await db
    .prepare(`SELECT id, full_name, department, job_title FROM employees WHERE id = ? AND property_id = ?`)
    .get(employeeId, propertyId) as EmployeeLite | undefined;
  const att = await computeMonthAttendance(db, propertyId, employeeId, periodMonth);
  const days = att.days.filter((d) => d.date <= throughDate);
  const present = days.filter((d) => d.status === 'PRESENT');
  const late = days.filter((d) => d.status === 'LATE');
  const absent = days.filter((d) => d.status === 'ABSENT');
  const leave = days.filter((d) => d.status === 'LEAVE');
  const { paid, unpaid } = await getApprovedLeaveDays(
    db, propertyId, employeeId, monthStartDate(periodMonth), throughDate
  );
  const paidLeaveDays = [...paid].filter((d) => d <= throughDate).length;
  const unpaidLeaveDays = [...unpaid].filter((d) => d <= throughDate).length;
  return {
    employeeId,
    fullName: emp ? String(emp.full_name) : '',
    department: emp ? String(emp.department || '') : '',
    jobTitle: emp ? String(emp.job_title || '') : '',
    presentDays: present.length,
    lateDays: late.length,
    lateMinutesTotal: late.reduce((s, d) => s + (d.lateMinutes || 0), 0),
    absentDays: absent.length,
    leaveDays: leave.length,
    paidLeaveDays,
    unpaidLeaveDays,
    lateDates: late.map((d) => ({ date: d.date, minutes: d.lateMinutes || 0 })),
    absentDates: absent.map((d) => d.date),
  };
}

type PointsBoardRow = { employee_id: number; points: number; rooms_completed: number; avg_score: number | null };

async function getHrPointsBoard(
  db: Db,
  propertyId: number,
  throughDate: string
): Promise<Map<number, PointsBoardRow>> {
  const board = await leaderboard(db, propertyId, 'month', throughDate);
  return new Map(board.map((r) => [r.employee_id, { employee_id: r.employee_id, points: r.points, rooms_completed: r.rooms_completed, avg_score: r.avg_score }]));
}

async function toHrRow(
  db: Db,
  propertyId: number,
  emp: EmployeeLite,
  periodMonth: string,
  throughDate: string,
  pointsRow: PointsBoardRow | undefined
): Promise<HrEmployeeRow> {
  const s = await getHrMonthSummary(db, propertyId, emp.id, periodMonth, throughDate);
  return {
    employeeId: s.employeeId,
    fullName: s.fullName,
    department: s.department,
    jobTitle: s.jobTitle,
    presentDays: s.presentDays,
    lateDays: s.lateDays,
    lateMinutesTotal: s.lateMinutesTotal,
    absentDays: s.absentDays,
    leaveDays: s.leaveDays,
    paidLeaveDays: s.paidLeaveDays,
    unpaidLeaveDays: s.unpaidLeaveDays,
    points: pointsRow ? pointsRow.points : 0,
    roomsCompleted: pointsRow ? pointsRow.rooms_completed : 0,
    avgScore: pointsRow ? pointsRow.avg_score : null,
    lateDates: s.lateDates.map((d) => ({ date: d.date, label: dayMonthLabel(d.date), minutes: d.minutes })),
    absentDates: s.absentDates.map((d) => ({ date: d, label: dayMonthLabel(d) })),
  };
}

function describeRow(r: HrEmployeeRow): string {
  const bits = [`حاضر ${r.presentDays}`];
  if (r.lateDays > 0) bits.push(`متأخر ${r.lateDays} ${r.lateDays === 1 ? 'يوم' : 'أيام'} (إجمالي ${r.lateMinutesTotal} دقيقة)`);
  if (r.absentDays > 0) bits.push(`غاب ${r.absentDays} ${r.absentDays === 1 ? 'يوم' : 'أيام'}`);
  if (r.leaveDays > 0) bits.push(`إجازة ${r.leaveDays} ${r.leaveDays === 1 ? 'يوم' : 'أيام'}`);
  return bits.join('، ');
}

function emptyRich(
  section: HrSection,
  periodMonth: string,
  daysSoFar: number,
  ownOnly: boolean,
  sortBy: HrSortBy,
  departmentFilter: string | null,
  noRecords: boolean
): HrRich {
  return {
    kind: 'hr',
    section,
    periodMonth,
    periodLabel: monthLabel(periodMonth),
    daysSoFar,
    ownOnly,
    sortBy,
    departmentFilter,
    rows: [],
    employee: null,
    notFound: null,
    candidates: [],
    noRecords,
    notes: [],
  };
}

async function periodCtx(db: Db, propertyId: number, period: HrPeriod): Promise<{
  periodMonth: string;
  throughDate: string;
  daysSoFar: number;
  today: string;
}> {
  const today = await todayInPropertyTimezone(db, propertyId);
  const thisMonth = today.slice(0, 7);
  const periodMonth = period === 'last_month' ? prevMonth(thisMonth) : thisMonth;
  const throughDate = periodMonth === thisMonth ? today : monthEndDate(periodMonth);
  const daysSoFar = Number(throughDate.slice(8, 10));
  return { periodMonth, throughDate, daysSoFar, today };
}

// ---------------------------------------------------------------- answers

export async function getHrAbsenceMonthAnswer(
  db: Db,
  user: AuthUser,
  opts: { period: HrPeriod; sortBy: HrSortBy; departmentFilter?: string }
): Promise<{ answer: string; sources: string[]; rich: HrRich }> {
  const pid = user.propertyId;
  const { periodMonth, throughDate, daysSoFar, today } = await periodCtx(db, pid, opts.period);
  const ownOnly = !canSeeAllHr(user);
  const noRecords = !await hasAnyAttendanceEvents(db, pid, monthStartDate(periodMonth), throughDate);
  const noRecordsLine = noRecords
    ? '\nملحوظة: مفيش أي تسجيل حضور مسجّل في الفترة دي — الأرقام دي كلها صفر لحد ما يتسجل حضور.'
    : '';
  const pointsBoard = await getHrPointsBoard(db, pid, throughDate);
  const periodPhrase =
    opts.period === 'last_month'
      ? `في شهر ${monthLabel(periodMonth)}`
      : `في شهر ${monthLabel(periodMonth)} (حتى ${dayMonthLabel(today)} — ${daysSoFar} ${daysSoFar === 1 ? 'يوم' : 'أيام'})`;
  const sources = ['attendance_events', 'leave_requests'];
  const rich = emptyRich('absence_month', periodMonth, daysSoFar, ownOnly, opts.sortBy, opts.departmentFilter ?? null, noRecords);

  if (ownOnly) {
    const emp = await getEmployeeForUser(db, pid, user.id);
    if (!emp) {
      rich.notFound = 'no-employee';
      return {
        answer: 'مفيش ملف موظف مربوط بحسابك، فمقدرش أجيب غيابك أو أداءك — ارجع للمدير أو مسؤول الموارد البشرية يربط حسابك بملف موظف.',
        sources,
        rich,
      };
    }
    const row = await toHrRow(db, pid, { id: emp.id, full_name: emp.full_name, department: emp.department, job_title: emp.job_title }, periodMonth, throughDate, pointsBoard.get(emp.id));
    rich.employee = row;
    rich.rows = [row];
    if (noRecords) rich.notes.push('مفيش أي تسجيل حضور مسجّل في الفترة دي — الأرقام دي كلها صفر لحد ما يتسجل حضور.');
    const latePart = row.lateDays > 0 ? `، تأخرت ${row.lateDays} ${row.lateDays === 1 ? 'يوم' : 'أيام'} بإجمالي ${row.lateMinutesTotal} دقيقة` : '';
    const leavePart = row.leaveDays > 0 ? `، إجازة ${row.leaveDays} ${row.leaveDays === 1 ? 'يوم' : 'أيام'}` : '';
    const pointsPart = row.points > 0 ? ` نقاطك في النظافة: ${row.points} نقطة (${row.roomsCompleted} ${row.roomsCompleted === 1 ? 'غرفة' : 'غرف'} مكتملة).` : '';
    return {
      answer: `غيابك ${periodPhrase}: غبت ${row.absentDays} ${row.absentDays === 1 ? 'يوم' : 'أيام'}، حاضر ${row.presentDays} ${row.presentDays === 1 ? 'يوم' : 'أيام'}${latePart}${leavePart}.${pointsPart} الترتيب الكامل للموظفين للمدير ومسؤول الموارد البشرية بس.${noRecordsLine}`,
      sources,
      rich,
    };
  }

  let emps = await listActiveEmployees(db, pid);
  if (opts.departmentFilter) emps = emps.filter((e) => normAr(String(e.department || '')) === normAr(opts.departmentFilter!));
  const rows = (await Promise.all(emps.map(async (e) => await toHrRow(db, pid, e, periodMonth, throughDate, pointsBoard.get(e.id))))).sort((a, b) => {
      if (opts.sortBy === 'late') {
        if (b.lateDays !== a.lateDays) return b.lateDays - a.lateDays;
        if (b.lateMinutesTotal !== a.lateMinutesTotal) return b.lateMinutesTotal - a.lateMinutesTotal;
        return b.absentDays - a.absentDays;
      }
      if (b.absentDays !== a.absentDays) return b.absentDays - a.absentDays;
      if (b.lateDays !== a.lateDays) return b.lateDays - a.lateDays;
      return b.lateMinutesTotal - a.lateMinutesTotal;
    });
  rich.rows = rows;
  if (noRecords) rich.notes.push('مفيش أي تسجيل حضور مسجّل في الفترة دي — الأرقام دي كلها صفر لحد ما يتسجل حضور.');
  if (opts.departmentFilter) rich.notes.push(`الترتيب مقتصر على قسم ${opts.departmentFilter}.`);
  const deptPhrase = opts.departmentFilter ? ` في قسم ${opts.departmentFilter}` : '';
  const headWord = opts.sortBy === 'late' ? 'أكثر المتأخرين' : 'أكثر الغائبين';
  const shown = rows.slice(0, 10);
  const lines = shown.map(
    (r, i) =>
      `${i + 1}. ${r.fullName} (${r.department || '—'}): ${describeRow(r)}${r.points > 0 ? `، ${r.points} نقطة` : ''}`
  );
  const rest = rows.length - shown.length > 0 ? ` …و${rows.length - shown.length} ${rows.length - shown.length === 1 ? 'موظف' : 'موظفين'} آخرين في البطاقة.` : '';
  return {
    answer: `${headWord} ${periodPhrase}${deptPhrase}:\n${lines.join('\n')}${rest}${noRecordsLine}`,
    sources,
    rich,
  };
}

export async function getHrPerformanceAnswer(
  db: Db,
  user: AuthUser,
  opts: { period: HrPeriod; employeeQuery?: string; departmentFilter?: string }
): Promise<{ answer: string; sources: string[]; rich: HrRich }> {
  const pid = user.propertyId;
  const { periodMonth, throughDate, daysSoFar, today } = await periodCtx(db, pid, opts.period);
  const ownOnly = !canSeeAllHr(user);
  const noRecords = !await hasAnyAttendanceEvents(db, pid, monthStartDate(periodMonth), throughDate);
  const noRecordsLine = noRecords
    ? '\nملحوظة: مفيش أي تسجيل حضور مسجّل في الفترة دي — الأرقام دي كلها صفر لحد ما يتسجل حضور.'
    : '';
  const pointsBoard = await getHrPointsBoard(db, pid, throughDate);
  const periodPhrase =
    opts.period === 'last_month'
      ? `في شهر ${monthLabel(periodMonth)}`
      : `في شهر ${monthLabel(periodMonth)} (حتى ${dayMonthLabel(today)} — ${daysSoFar} ${daysSoFar === 1 ? 'يوم' : 'أيام'})`;
  const sources = ['attendance_events', 'leave_requests', 'housekeeping_points_ledger'];
  const rich = emptyRich('performance', periodMonth, daysSoFar, ownOnly, 'absent', opts.departmentFilter ?? null, noRecords);

  const ownEmp = await getEmployeeForUser(db, pid, user.id);
  let target: EmployeeLite | null = null;
  if (opts.employeeQuery) {
    const matches = await findEmployeesByName(db, pid, opts.employeeQuery);
    if (matches.length === 0) {
      rich.notFound = opts.employeeQuery;
      if (ownOnly) {
        rich.notes.push('أداء وغياب موظف تاني للمدير ومسؤول الموارد البشرية بس — تقدر تسأل عن أداءك أنت.');
      }
      const allNames = ownOnly ? [] : (await listActiveEmployees(db, pid)).map((e) => `${e.full_name} (${e.department || '—'})`);
      return {
        answer:
          `مفيش موظف نشط بالاسم «${opts.employeeQuery}».` +
          (ownOnly
            ? ' لو تقصد نفسك، اسأل «أدائي عامل إزاي؟».'
            : ` الموظفون النشطون: ${allNames.join('، ')}.`) ,
        sources,
        rich,
      };
    }
    if (matches.length > 1) {
      rich.candidates = matches.map((m) => ({ id: m.id, name: m.full_name, department: m.department || '' }));
      return {
        answer: `فيه أكتر من موظف بالاسم «${opts.employeeQuery}»: ${matches.map((m) => `${m.full_name} (${m.department || '—'})`).join('، ')} — حدّد الاسم الكامل.`,
        sources,
        rich,
      };
    }
    target = matches[0];
    if (ownOnly && (!ownEmp || ownEmp.id !== target.id)) {
      // A colleague's performance is manager/HR-only: show the asker's own
      // figures instead — never the colleague's.
      if (!ownEmp) {
        rich.notFound = 'no-employee';
        return {
          answer: 'أداء وغياب موظف تاني للمدير ومسؤول الموارد البشرية بس، ومفيش ملف موظف مربوط بحسابك — ارجع للمدير أو مسؤول الموارد البشرية.',
          sources,
          rich,
        };
      }
      const row = await toHrRow(db, pid, { id: ownEmp.id, full_name: ownEmp.full_name, department: ownEmp.department, job_title: ownEmp.job_title }, periodMonth, throughDate, pointsBoard.get(ownEmp.id));
      rich.employee = row;
      rich.rows = [row];
      rich.notes.push(`أداء وغياب ${target.full_name} للمدير ومسؤول الموارد البشرية بس — دي أرقامك أنت.`);
      if (noRecords) rich.notes.push('مفيش أي تسجيل حضور مسجّل في الفترة دي — الأرقام دي كلها صفر لحد ما يتسجل حضور.');
      return {
        answer: `أداء وغياب ${target.full_name} للمدير ومسؤول الموارد البشرية بس — دي أرقامك أنت ${periodPhrase}: ${describeRow(row)}${row.points > 0 ? `، ${row.points} نقطة` : ''}.${noRecordsLine}`,
        sources,
        rich,
      };
    }
  } else if (ownOnly) {
    if (!ownEmp) {
      rich.notFound = 'no-employee';
      return {
        answer: 'مفيش ملف موظف مربوط بحسابك، فمقدرش أجيب أداءك — ارجع للمدير أو مسؤول الموارد البشرية يربط حسابك بملف موظف.',
        sources,
        rich,
      };
    }
    target = { id: ownEmp.id, full_name: ownEmp.full_name, department: ownEmp.department, job_title: ownEmp.job_title };
  } else {
    // Full scope, no name: ask which employee (optionally dept-filtered).
    let emps = await listActiveEmployees(db, pid);
    if (opts.departmentFilter) emps = emps.filter((e) => normAr(String(e.department || '')) === normAr(opts.departmentFilter!));
    rich.candidates = emps.map((e) => ({ id: e.id, name: e.full_name, department: e.department || '' }));
    const deptPhrase = opts.departmentFilter ? ` في قسم ${opts.departmentFilter}` : '';
    return {
      answer: `أداء مين بالظبط${deptPhrase}؟ الموظفون النشطون: ${emps.map((e) => `${e.full_name} (${e.department || '—'})`).join('، ')}.`,
      sources,
      rich,
    };
  }

  const row = await toHrRow(db, pid, target, periodMonth, throughDate, pointsBoard.get(target.id));
  rich.employee = row;
  rich.rows = [row];
  if (noRecords) rich.notes.push('مفيش أي تسجيل حضور مسجّل في الفترة دي — الأرقام دي كلها صفر لحد ما يتسجل حضور.');
  const absentPart = row.absentDays > 0
    ? ` غاب ${row.absentDays} ${row.absentDays === 1 ? 'يوم' : 'أيام'}: ${row.absentDates.map((d) => d.label).join('، ')}.`
    : ' مفيش غياب.';
  const latePart = row.lateDays > 0
    ? ` تأخر ${row.lateDays} ${row.lateDays === 1 ? 'يوم' : 'أيام'}: ${row.lateDates.map((d) => `${d.label} (${d.minutes} دقيقة)`).join('، ')}.`
    : '';
  const pointsPart =
    row.points > 0
      ? ` نقاط النظافة: ${row.points} نقطة (${row.roomsCompleted} ${row.roomsCompleted === 1 ? 'غرفة' : 'غرف'} مكتملة${row.avgScore !== null ? `، متوسط تقييم التفتيش ${row.avgScore}` : ''}).`
      : ' مفيش نقاط تدبير منزلي مسجلة له الشهر ده (النقاط تُحسب على مهام النظافة فقط).';
  const leavePart = row.leaveDays > 0 ? ` إجازة ${row.leaveDays} ${row.leaveDays === 1 ? 'يوم' : 'أيام'} (${row.paidLeaveDays} مدفوعة، ${row.unpaidLeaveDays} غير مدفوعة).` : '';
  return {
    answer: `أداء ${row.fullName} (${row.jobTitle || '—'} — ${row.department || '—'}) ${periodPhrase}: حاضر ${row.presentDays} ${row.presentDays === 1 ? 'يوم' : 'أيام'}.${absentPart}${latePart}${leavePart}${pointsPart}${noRecordsLine}`,
    sources,
    rich,
  };
}

export async function getHrPointsMonthAnswer(
  db: Db,
  user: AuthUser,
  opts: { period: HrPeriod }
): Promise<{ answer: string; sources: string[]; rich: HrRich }> {
  const pid = user.propertyId;
  const { periodMonth, throughDate, daysSoFar, today } = await periodCtx(db, pid, opts.period);
  const ownOnly = !canSeeAllHr(user);
  const noRecords = !await hasAnyAttendanceEvents(db, pid, monthStartDate(periodMonth), throughDate);
  const noRecordsLine = noRecords ? '\nملحوظة: مفيش أي تسجيل حضور مسجّل في الفترة دي.' : '';
  const pointsBoard = await getHrPointsBoard(db, pid, throughDate);
  const periodPhrase =
    opts.period === 'last_month'
      ? `في شهر ${monthLabel(periodMonth)}`
      : `في شهر ${monthLabel(periodMonth)} (حتى ${dayMonthLabel(today)} — ${daysSoFar} ${daysSoFar === 1 ? 'يوم' : 'أيام'})`;
  const sources = ['housekeeping_points_ledger', 'attendance_events'];
  const rich = emptyRich('points_month', periodMonth, daysSoFar, ownOnly, 'absent', null, noRecords);

  if (ownOnly) {
    const emp = await getEmployeeForUser(db, pid, user.id);
    if (!emp) {
      rich.notFound = 'no-employee';
      return {
        answer: 'مفيش ملف موظف مربوط بحسابك، فمقدرش أجيب نقاطك — ارجع للمدير أو مسؤول الموارد البشرية يربط حسابك بملف موظف.',
        sources,
        rich,
      };
    }
    const row = await toHrRow(db, pid, { id: emp.id, full_name: emp.full_name, department: emp.department, job_title: emp.job_title }, periodMonth, throughDate, pointsBoard.get(emp.id));
    rich.employee = row;
    rich.rows = [row];
    if (noRecords) rich.notes.push('مفيش أي تسجيل حضور مسجّل في الفترة دي.');
    const pointsPart = row.points > 0
      ? `نقاطك ${periodPhrase}: ${row.points} نقطة (${row.roomsCompleted} ${row.roomsCompleted === 1 ? 'غرفة' : 'غرف'} مكتملة${row.avgScore !== null ? `، متوسط تقييم التفتيش ${row.avgScore}` : ''}).`
      : `مفيش نقاط مسجلة لك ${periodPhrase} (النقاط تُحسب على مهام النظافة فقط).`;
    return {
      answer: `${pointsPart} الترتيب الكامل للمدير ومسؤول الموارد البشرية بس.${noRecordsLine}`,
      sources,
      rich,
    };
  }

  const emps = await listActiveEmployees(db, pid);
  const rows = (await Promise.all(emps.map(async (e) => await toHrRow(db, pid, e, periodMonth, throughDate, pointsBoard.get(e.id))))).sort((a, b) => b.points - a.points || b.roomsCompleted - a.roomsCompleted);
  rich.rows = rows;
  if (noRecords) rich.notes.push('مفيش أي تسجيل حضور مسجّل في الفترة دي.');
  const withPoints = rows.filter((r) => r.points > 0);
  if (withPoints.length === 0) {
    return {
      answer: `مفيش نقاط تدبير منزلي مسجلة ${periodPhrase} (النقاط تُحسب على مهام النظافة فقط).${noRecordsLine}`,
      sources,
      rich,
    };
  }
  const lines = withPoints.map(
    (r, i) => `${i + 1}. ${r.fullName} (${r.department || '—'}): ${r.points} نقطة (${r.roomsCompleted} ${r.roomsCompleted === 1 ? 'غرفة' : 'غرف'} مكتملة${r.avgScore !== null ? `، متوسط تقييم التفتيش ${r.avgScore}` : ''})`
  );
  return {
    answer: `ترتيب النقاط ${periodPhrase}:\n${lines.join('\n')}${noRecordsLine}`,
    sources,
    rich,
  };
}

// ---------------------------------------------------------------- detection

const REPLY_WORD_RE = /(?:^|[\s؟?و])(رد|الرد|ردود|أجب|اجب)(?:[\s؟?]|$)/;
const CREATE_VERB_RE = /(?:^|[\s؟?و])(اعمل|اعملي|سجل|سجلي|سجّل|صحح|صحّح|عدل|عدّل|احذف|اضف|أضف|أضيفي|عين|عيّن|انهي|أنهي)(?:[\s؟?]|$)/;

const HR_STOP_WORDS = new Set([
  'اداء', 'ادائي', 'غياب', 'غيابي', 'حضور', 'حضوري', 'نقاط', 'نقاطي', 'موظف', 'الموظف',
  'موظفين', 'الموظفين', 'موظفه', 'الموظفه', 'الشهر', 'شهر', 'ده', 'دا', 'دي', 'اللي',
  'فات', 'الماضي', 'المنصرم', 'السابق', 'الحالي', 'اكتر', 'الاكتر', 'اكثر', 'الاول', 'اول',
  'مين', 'كام', 'كم', 'ايه', 'ازاي', 'عامل', 'عامله', 'فين', 'امتي', 'عليه', 'عند', 'عنده',
  'بتاع', 'من', 'في', 'الي', 'انا', 'انا', 'بتاعي', 'سجل', 'السجل', 'كده', 'كدا', 'تقييم',
  'التقييم', 'تقييمات', 'ترتيب', 'الترتيب', 'صداره', 'الصداره', 'النظافه', 'الاستقبال',
  'الصيانه', 'المطعم', 'البوفيه', 'القسم', 'قسم', 'شهري', 'الشهر ده', 'شهر ده', 'متاخر',
  'المتاخر', 'متاخرين', 'المتاخرين', 'غايب', 'الغايب', 'غاب', 'غابوا', 'متاخره', 'متاخرون',
  'حاضر', 'الحاضر', 'حاضرين', 'يوم', 'ايام', 'الايام', 'الشغل', 'شغل', 'الفريق', 'الطاقم',
  'افضل', 'الافضل', 'احسن', 'الاحسن', 'اعلي', 'الاعلي', 'يا', 'لو', 'سمحت', 'ممكن',
  'عايز', 'عايزه', 'عاوز', 'عاوزه', 'عايزين', 'عاوزين', 'بقي', 'بقى', 'بس', 'تاني',
  'السنه', 'سنه', 'تاريخ', 'التاريخ', 'مده', 'المدة', 'ايام', 'ايامه', 'بالاسم', 'بالضبط',
  'بالظبط', 'هو', 'هي', 'هم', 'هما', 'ليه', 'ليش', 'ازي', 'او', 'و', 'ثم', 'بعد', 'قبل',
  'عشان', 'علشان', 'علشان', 'من', 'في', 'على', 'علي', 'ل', 'ب', 'س', 'ال', 'لل',
  'موظفينا', 'موظفيننا', 'فريق', 'موظفوه', 'موظفي', 'عاملين', 'العاملين', 'العامل',
  'النهارده', 'امبارح', 'بكره', 'اليوم', 'غدا', 'الغد', 'النهارده', 'دلوقتي',
  'مدير', 'المدير', 'محاسب', 'المحاسب', 'شيف', 'الشيف', 'مشرف', 'المشرف',
  'فني', 'الفني', 'امن', 'الامن',
]);

function extractEmployeeName(rawQuestion: string): string | undefined {
  const norm = normAr(rawQuestion);
  const tokens = tokenize(norm).filter((t) => {
    if (HR_STOP_WORDS.has(t)) return false;
    if (HR_STOP_WORDS.has(t.replace(/^(ل|ب|ف|و)/, ''))) return false;
    // Definite-article form («النقاط» → «نقاط») must match too, or a
    // question word leaks as a "name" («مين الأول في النقاط النهاردة؟»
    // extracted «النقاط» as the employee before this strip).
    if (HR_STOP_WORDS.has(t.replace(/^ال/, ''))) return false;
    if (/^[0-9]+$/.test(t)) return false;
    if (t.length < 2) return false;
    return true;
  });
  const name = tokens.join(' ').trim();
  return name.length >= 2 ? name : undefined;
}

const DEPT_MAP: Array<[string, string]> = [
  ['النظافه', 'النظافة'],
  ['التنظيف', 'النظافة'],
  ['الاستقبال', 'الاستقبال'],
  ['الصيانه', 'الصيانة'],
  ['المطعم', 'المطعم والبوفيه'],
  ['البوفيه', 'المطعم والبوفيه'],
];

function detectDepartment(q: string): string | undefined {
  for (const [word, dept] of DEPT_MAP) {
    if (q.includes(word)) return dept;
  }
  return undefined;
}

/**
 * Detect HR absence/performance questions. Returns null for anything that
 * is an action (imperative verb), a draft/review request, a money question,
 * or another service's question. Pure detection — no DB access.
 */
export function detectHrIntent(q: string, rawQuestion: string): HrDetected | null {
  const tokens = tokenize(q);
  const has = (...ws: string[]) => ws.some((w) => q.includes(w));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(w));
  const endsWithQuestion = /[؟?]\s*$/.test(q);
  const anyQuestionWord = hasTok('مين', 'كام', 'كم', 'ايه', 'ازاي', 'امتي', 'فين', 'ليه', 'هل', 'ايه');
  // NOTE: normalizeArabic maps ئ→ي, so «أدائي» normalizes to «ادايي»,
  // which does NOT contain «اداء» (the noun «أداء» normalizes to
  // «اداء»). Both forms must be listed everywhere «أداء» is matched.
  const perfWord = has('اداء', 'ادايي', 'اداي');

  // Never steal: draft/review replies, WhatsApp drafts, documents, approvals.
  if (REPLY_WORD_RE.test(q)) return null;
  if (has('عيد ميلاد')) return null;
  if (has('تقييم', 'تقييمات', 'ريفيو', 'review', 'وداع', 'توديع') && !perfWord) return null;
  if (hasTok('شكوي', 'شكوى', 'شكاوي', 'اشتكي', 'اشتكى')) return null;
  if (has('مستند', 'مستندات', 'وثيقه', 'وثائق', 'جواز', 'باسبور')) return null;
  if (has('موافقه', 'موافقات')) return null;
  if (hasTok('غير', 'غيّر') && has('سعر', 'اسعار')) return null;
  if (has('ملاحظات', 'ملاحظه')) return null;
  // Money questions stay with folio/CRM — never HR.
  if (has('مرتب', 'راتب', 'راتبه', 'مرتبه', 'اجر', 'صافي', 'سلفه', 'سلفة', 'مكافاه', 'مكافأة', 'خصم', 'تامين', 'تأمين')) return null;
  // "Who is the X employee?" with no absence/performance context stays
  // with search/unknown — it is not an HR question.
  if (hasTok('موظف', 'موظفين', 'موظفه', 'فني', 'الفني') && !perfWord && !has('غياب', 'حضور', 'نقاط') && !has('الشهر', 'شهر')) return null;
  // Imperative verbs are actions, not questions.
  if (!endsWithQuestion && !anyQuestionWord && CREATE_VERB_RE.test(q)) return null;

  const monthWord = has('الشهر', 'شهر');
  const lastMonthWord = has('الشهر اللي فات', 'الشهر الماضي', 'الشهر المنصرم', 'الشهر السابق', 'شهر فات', 'شهر الماضي');
  const absenceWord = has('غياب', 'غاب', 'غايب', 'غائب', 'غيابات');
  const lateWord = has('متاخر', 'متأخر', 'متاخره', 'تاخير', 'تأخير', 'اتاخر', 'اتأخر');
  const pointsWord = has('نقاط');
  const attendanceWord = has('حضور', 'حضوري');
  const rankWord = has('اكتر', 'الاكتر', 'اكثر', 'الاول', 'اول', 'الاعلي', 'الاحسن', 'الافضل', 'ترتيب');
  const todayWord = has('النهارده', 'اليوم', 'امبارح');
  const staffWord = hasTok('مين', 'من') || has('موظف', 'موظفين', 'موظفه');
  const period: HrPeriod = lastMonthWord ? 'last_month' : 'this_month';

  // "مين الأول في النقاط الشهر ده؟" — points ranking.
  if (pointsWord && (monthWord || lastMonthWord) && rankWord) {
    return { intent: 'hr_points_month', period, sortBy: 'absent' };
  }
  // "أداء الموظف فلان عامل إزاي؟" / "أدائي عامل إزاي؟" — performance.
  const nameQuery = extractEmployeeName(rawQuestion);
  if (perfWord && (nameQuery || has('موظف', 'موظفين', 'موظفه'))) {
    return { intent: 'hr_performance', period, sortBy: 'absent', employeeQuery: nameQuery, departmentFilter: detectDepartment(q) };
  }
  // Attendance/points of a named employee — also performance.
  if ((attendanceWord || pointsWord) && nameQuery) {
    return { intent: 'hr_performance', period, sortBy: 'absent', employeeQuery: nameQuery, departmentFilter: detectDepartment(q) };
  }
  // "مين غاب أكتر الشهر ده؟" — absence ranking (or late ranking).
  if (absenceWord && (monthWord || lastMonthWord)) {
    return { intent: 'hr_absence_month', period, sortBy: 'absent', departmentFilter: detectDepartment(q) };
  }
  // "مين متأخر الشهر ده؟" — late ranking. Needs a "who" word so a
  // maintenance-late question ("صيانة متأخرة الشهر ده؟") stays with ops.
  if (lateWord && (monthWord || lastMonthWord) && staffWord) {
    return { intent: 'hr_absence_month', period, sortBy: 'late', departmentFilter: detectDepartment(q) };
  }
  // Own-performance questions with no name: "أدائي عامل إزاي؟",
  // "نقاطي كام الشهر ده؟", "حضوري الشهر ده؟". A ranking word
  // («الأول», «أكتر», «ترتيب») or a today word («النهاردة») means
  // it is NOT an own question — «مين الأول في النقاط النهاردة؟»
  // stays today's HK points leader (0c), and «مين الأول في
  // النقاط؟» stays today's leader too.
  if ((perfWord || pointsWord || attendanceWord) && !nameQuery && !rankWord && !todayWord) {
    return { intent: 'hr_performance', period, sortBy: 'absent', employeeQuery: undefined, departmentFilter: detectDepartment(q) };
  }
  return null;
}
