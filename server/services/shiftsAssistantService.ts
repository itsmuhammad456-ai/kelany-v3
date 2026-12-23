import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getCurrentShift, type ShiftRow } from './shiftService.ts';
import { listHandoversToday } from './custodyService.ts';
import { latestShiftHandover } from './shiftHandoverService.ts';
import { getEmployeeForUser } from './myBoardService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { formatDateISO } from '../utils/crypto.ts';
import { getSetting } from './fxService.ts';
import { cairoMinutesOfDay, cairoTimeString } from './hrService.ts';

/**
 * Shifts & staff for the Kelany assistant (read-only).
 *
 * «مين في الوردية دلوقتي؟» / «مين جاي الوردية اللي جاية؟» / «فيه نقص في
 * الورديات؟» / «مين استلم من مين؟» / «مين غايب النهاردة؟» — one answer
 * from live shift data: the current front-desk shift, the next shift in
 * rotation, per-shift staffing, the handover chain, and today's absence.
 *
 * Every figure reuses the page's OWN source — never a parallel
 * definition that could drift:
 * - Shifts: `getCurrentShift` (shiftService.ts) = GET /api/shifts/current;
 *   FD rotation MORNING → EVENING → NIGHT (migration 033).
 * - Attendance: `attendance_logs` + approved `leave_requests` with the
 *   exact `getLateToday` rule (assistantService.ts) — no log + no approved
 *   leave = ABSENT; an ABSENT log = absent; a LEAVE log / approved leave
 *   = on leave; PRESENT/LATE + minutes-late via `hr_shift_start_*` +
 *   grace (night midnight logic). Re-implemented locally (no circular
 *   import), same as the housekeeping service. Date = `formatDateISO()`
 *   (UTC), consistent with getLateToday and the HK service.
 * - Employees: active employees (`is_active = 1 AND employment_status =
 *   'ACTIVE'`, same filter as `todayBoard`), `shift_name` normalized to
 *   canonical keys MORNING/EVENING/NIGHT/DAY/VARIABLE (Arabic صباحي/
 *   مسائي/ليلي/نهاري/وسط/متغير/بديل mapped; an unknown value keeps its
 *   own bucket, shown as-is).
 * - Handover: the latest non-OPEN fd_shift chain (opened → closed →
 *   received, variance) + `listHandoversToday` (custodyService.ts).
 * - Cover suggestions: same-department + same-shift + present colleagues
 *   first, then the VARIABLE (substitute) pool; never the absentee; a
 *   suggestion only, never an assignment.
 *
 * Permissions mirror the page (same predicates as assistantService):
 * - Gate: `shifts.view`. Without it the answer is refused.
 * - Scope: `shifts.receive` (manager / front-desk manager) sees ALL;
 *   others with shifts.view (receptionist) see ONLY their own shift's
 *   staff names (`getEmployeeForUser` → employee.shift_name; no employee
 *   row → the current shift as fallback scope). Shift-level info
 *   (current shift name/opener) is visible to all with shifts.view.
 *   Counts in the rich strip are scoped, same as the HK strip.
 * - Salaries are NEVER shown in any answer (names/roles/shifts only).
 *
 * The assistant executes nothing: answer + rich view only. Opening,
 * closing, receiving and handing over stay in the Shifts page under
 * `shifts.open` / `shifts.receive`.
 */

const SHIFT_AR: Record<string, string> = {
  MORNING: 'صباحية',
  EVENING: 'مسائية',
  NIGHT: 'ليلية',
  DAY: 'نهارية',
  VARIABLE: 'متغيرة/بديلة'
};

const FD_ROTATION = ['MORNING', 'EVENING', 'NIGHT'] as const;

const SHIFT_STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة',
  CLOSED: 'مغلقة — بانتظار الاستلام',
  RECEIVED: 'مستلَمة',
  PARTIALLY_RECEIVED: 'مستلَمة جزئيًا',
  RECEIVED_WITH_SHORTAGE: 'مستلَمة بعجز',
  RECEIVED_WITH_OVERAGE: 'مستلَمة بزيادة'
};

const SHIFT_START_DEFAULTS: Record<string, string> = {
  MORNING: '08:00',
  DAY: '09:00',
  EVENING: '16:00',
  NIGHT: '22:00'
};

/** Canonical shift key for an employee/shift shift_name (English or Arabic). */
export function normalizeShift(raw: string | null | undefined): string {
  const s = String(raw || '').trim();
  if (!s) return 'MORNING';
  const up = s.toUpperCase();
  if (up === 'MORNING' || s.includes('صباح')) return 'MORNING';
  if (up === 'EVENING' || s.includes('مسا')) return 'EVENING';
  if (up === 'NIGHT' || s.includes('ليل')) return 'NIGHT';
  if (up === 'DAY' || s.includes('نهار') || s.includes('يوم')) return 'DAY';
  if (up === 'VARIABLE' || s.includes('متغير') || s.includes('بديل') || s.includes('احتياط')) return 'VARIABLE';
  // Unknown value (e.g. وسط): its own bucket, shown as-is.
  return up || s;
}

export function shiftLabel(key: string): string {
  return SHIFT_AR[key] || key;
}

export type StaffDayState = 'PRESENT' | 'LATE' | 'ABSENT' | 'LEAVE';

const STATE_AR: Record<StaffDayState, string> = {
  PRESENT: 'حاضر',
  LATE: 'متأخر',
  ABSENT: 'غائب',
  LEAVE: 'في إجازة'
};

export interface ShiftStaffRow {
  employeeId: number;
  name: string;
  department: string;
  jobTitle: string;
  shiftKey: string;
  shiftAr: string;
  state: StaffDayState;
  stateAr: string;
  checkInAt: string | null;
  minutesLate: number | null;
}

export interface ShiftGroup {
  key: string;
  labelAr: string;
  expected: number;
  present: number;
  late: number;
  absent: number;
  onLeave: number;
  /** expected − onLeave − present: people who should be here and are not. */
  missing: number;
  staff: ShiftStaffRow[];
}

export interface ShiftChainInfo {
  shiftNumber: string;
  shiftKey: string;
  shiftAr: string;
  status: string;
  statusAr: string;
  openedBy: string;
  openedAt: string;
  closedBy: string | null;
  closedAt: string | null;
  receivedBy: string | null;
  receivedAt: string | null;
  variance: number | null;
}

export interface CustodyHandoverItem {
  fromName: string;
  toName: string;
  containerName: string;
  amount: number;
  currency: string;
  status: string;
  statusAr: string;
  acceptedBy: string | null;
  createdAt: string;
}

export interface ShiftAbsentRow {
  employeeId: number;
  name: string;
  department: string;
  jobTitle: string;
  shiftAr: string;
  suggestedCover: string[];
}

export interface ShiftsRich {
  kind: 'shifts';
  date: string;
  dateLabel: string;
  section: 'now' | 'next' | 'shortage' | 'handover' | 'absence';
  ownOnly: boolean;
  scopeShiftAr: string | null;
  summary: {
    currentShiftAr: string | null;
    currentOpen: boolean;
    expected: number;
    present: number;
    late: number;
    absent: number;
    onLeave: number;
    missing: number;
    nextShiftAr: string;
    nextComing: number;
    nextExpected: number;
    hasShortage: boolean;
  };
  currentShift?: ShiftChainInfo | null;
  staff?: ShiftStaffRow[];
  groups?: ShiftGroup[];
  handovers?: CustodyHandoverItem[];
  lastShift?: ShiftChainInfo | null;
  absent?: ShiftAbsentRow[];
  onLeaveNames?: string[];
  presentCount?: number;
  totalStaff?: number;
}

async function userName(db: Db, userId: number | null | undefined): Promise<string> {
  if (!userId) return '—';
  const row = await db.prepare('SELECT full_name FROM users WHERE id = ?').get(userId) as { full_name: string } | undefined;
  return row?.full_name || '—';
}

function shiftSources(date: string): string[] {
  return [`الورديات • ${date}`];
}

/** Same scope predicate as the Shifts page: receive = sees all shifts. */
export function canSeeAllShifts(user: AuthUser): boolean {
  return (
    user.permissions.includes('shifts.receive') ||
    user.roleCode === 'HOTEL_MANAGER' ||
    user.roleCode === 'SYSTEM_ADMIN' ||
    user.roleCode === 'FRONT_DESK_MANAGER'
  );
}

/** Attendance state for one employee — the `getLateToday` rule (assistantService.ts). */
async function staffDayState(
  db: Db,
  pid: number,
  employeeId: number,
  empShift: string,
  date: string
): Promise<{ state: StaffDayState; checkInAt: string | null; minutesLate: number | null }> {
  const log = await db
    .prepare('SELECT * FROM attendance_logs WHERE property_id = ? AND employee_id = ? AND work_date = ?')
    .get(pid, employeeId, date) as { status: string; check_in_at: string | null; shift_name: string | null } | undefined;
  if (!log) {
    const leave = await db
      .prepare(
        `SELECT 1 FROM leave_requests WHERE property_id = ? AND employee_id = ? AND status = 'APPROVED'
         AND start_date <= ? AND end_date >= ? LIMIT 1`
      )
      .get(pid, employeeId, date, date);
    return { state: leave ? 'LEAVE' : 'ABSENT', checkInAt: null, minutesLate: null };
  }
  const s = String(log.status || '');
  if (s === 'ABSENT') return { state: 'ABSENT', checkInAt: null, minutesLate: null };
  if (s === 'LEAVE') return { state: 'LEAVE', checkInAt: null, minutesLate: null };
  // Minutes late = check-in time minus (shift start + grace) — same
  // derivation as getLateToday (night shift crosses midnight).
  const grace = Number(await getSetting(db, pid, 'hr_late_grace_minutes', '15')) || 0;
  const shift = normalizeShift(log.shift_name || empShift || 'MORNING');
  const startStr = await getSetting(db, pid, `hr_shift_start_${shift}`, SHIFT_START_DEFAULTS[shift] || '08:00');
  const [sh, sm] = String(startStr).split(':').map((x) => Number(x) || 0);
  const startMin = sh * 60 + sm + grace;
  const checkInAt = log.check_in_at ? String(log.check_in_at) : null;
  let minutesLate: number | null = null;
  if (checkInAt) {
    let checkMin = cairoMinutesOfDay(checkInAt);
    if (shift === 'NIGHT' && checkMin < startMin - grace) checkMin += 24 * 60;
    minutesLate = Math.max(0, checkMin - startMin);
  }
  const isLate = s === 'LATE' || (minutesLate !== null && minutesLate > 0);
  return { state: isLate ? 'LATE' : 'PRESENT', checkInAt, minutesLate };
}

async function chainInfo(db: Db, shift: ShiftRow): Promise<ShiftChainInfo> {
  const key = normalizeShift(shift.shift_name);
  return {
    shiftNumber: shift.shift_number,
    shiftKey: key,
    shiftAr: shiftLabel(key),
    status: shift.status,
    statusAr: SHIFT_STATUS_AR[shift.status] || shift.status,
    openedBy: shift.opened_by_name || await userName(db, shift.opened_by),
    openedAt: shift.opened_at,
    closedBy: shift.closed_by ? shift.closed_by_name || await userName(db, shift.closed_by) : null,
    closedAt: shift.closed_at,
    receivedBy: shift.received_by ? shift.received_by_name || await userName(db, shift.received_by) : null,
    receivedAt: shift.received_at,
    variance: shift.variance === null || shift.variance === undefined ? null : Number(shift.variance)
  };
}

async function latestClosedShift(db: Db, pid: number): Promise<ShiftRow | null> {
  const row = await db
    .prepare(`SELECT * FROM fd_shifts WHERE property_id = ? AND status != 'OPEN' ORDER BY opened_at DESC, id DESC LIMIT 1`)
    .get(pid) as ShiftRow | undefined;
  return row || null;
}

function groupFor(key: string, staff: ShiftStaffRow[]): ShiftGroup {
  const present = staff.filter((s) => s.state === 'PRESENT' || s.state === 'LATE').length;
  const late = staff.filter((s) => s.state === 'LATE').length;
  const absent = staff.filter((s) => s.state === 'ABSENT').length;
  const onLeave = staff.filter((s) => s.state === 'LEAVE').length;
  return {
    key,
    labelAr: shiftLabel(key),
    expected: staff.length,
    present,
    late,
    absent,
    onLeave,
    missing: staff.length - onLeave - present,
    staff
  };
}

interface ShiftsData {
  date: string;
  dateLabel: string;
  current: ShiftRow | null;
  currentKey: string | null;
  nextKey: string;
  ownOnly: boolean;
  scopeKey: string | null;
  scopeAr: string | null;
  allStaff: ShiftStaffRow[];
  visibleStaff: ShiftStaffRow[];
  groups: ShiftGroup[];
  lastShift: ShiftRow | null;
  custody: CustodyHandoverItem[];
}

async function getShiftsData(db: Db, pid: number, user: AuthUser): Promise<ShiftsData> {
  const date = formatDateISO();
  const current = await getCurrentShift(db, pid);
  const currentKey = current ? normalizeShift(current.shift_name) : null;
  let nextKey = 'MORNING';
  if (currentKey && (FD_ROTATION as readonly string[]).includes(currentKey)) {
    nextKey = FD_ROTATION[(FD_ROTATION.indexOf(currentKey as (typeof FD_ROTATION)[number]) + 1) % FD_ROTATION.length];
  }
  const ownOnly = !canSeeAllShifts(user);
  let scopeKey: string | null = null;
  if (ownOnly) {
    const emp = await getEmployeeForUser(db, pid, user.id);
    scopeKey = emp?.shift_name ? normalizeShift(emp.shift_name) : currentKey;
  }
  const emps = await db
    .prepare(
      `SELECT id, full_name, department, job_title, shift_name FROM employees
       WHERE property_id = ? AND is_active = ? AND employment_status = 'ACTIVE' ORDER BY full_name`
    )
    .all(pid, true) as Array<{ id: number; full_name: string; department: string; job_title: string; shift_name: string }>;
  const allStaff: ShiftStaffRow[] = await Promise.all(emps.map(async (e) => {
    const st = await staffDayState(db, pid, Number(e.id), String(e.shift_name || ''), date);
    const key = normalizeShift(e.shift_name);
    return {
      employeeId: Number(e.id),
      name: String(e.full_name),
      department: String(e.department || ''),
      jobTitle: String(e.job_title || ''),
      shiftKey: key,
      shiftAr: shiftLabel(key),
      state: st.state,
      stateAr: STATE_AR[st.state],
      checkInAt: st.checkInAt,
      minutesLate: st.minutesLate
    };
  }));
  // Scoped counts, same as the HK strip: a receptionist's numbers cover
  // her own shift only.
  const visibleStaff = ownOnly ? (scopeKey ? allStaff.filter((s) => s.shiftKey === scopeKey) : []) : allStaff;
  // Groups are always the FULL roster: building them from the scoped view
  // made every other shift look unstaffed to a receptionist (and the
  // current-shift early return fired wrongly). Scoping is applied when an
  // answer names staff, not when the roster is counted.
  const groups: ShiftGroup[] = [];
  for (const key of FD_ROTATION) {
    groups.push(groupFor(key, allStaff.filter((s) => s.shiftKey === key)));
  }
  const lastShift = current && current.status !== 'OPEN' ? current : await latestClosedShift(db, pid);
  const custody = await listHandoversToday(db, pid, date);
  const handovers: CustodyHandoverItem[] = custody.handovers.map((h) => ({
    fromName: String(h.from_user_name || '—'),
    toName: String(h.to_user_name || '—'),
    containerName: String(h.container_name_ar || '—'),
    amount: Number(h.amount || 0),
    currency: String(h.currency || 'EGP'),
    status: String(h.status || 'PENDING'),
    statusAr: String(h.status || 'PENDING') === 'COMPLETED' ? 'تم' : 'بانتظار',
    acceptedBy: h.accepted_by_name ? String(h.accepted_by_name) : null,
    createdAt: String(h.created_at || '')
  }));
  return {
    date,
    dateLabel: formatDateAr(date),
    current,
    currentKey,
    nextKey,
    ownOnly,
    scopeKey,
    scopeAr: scopeKey ? shiftLabel(scopeKey) : null,
    allStaff,
    visibleStaff,
    groups,
    lastShift,
    custody: handovers
  };
}

function staffPhrase(s: ShiftStaffRow): string {
  const latePart = s.state === 'LATE' && s.minutesLate !== null && s.minutesLate > 0 ? ` (متأخر ${s.minutesLate} دقيقة)` : '';
  const inPart = s.checkInAt ? ` — دخل ${cairoTimeString(s.checkInAt)}` : '';
  return `${s.name} (${s.jobTitle || s.department} — ${s.stateAr}${latePart}${inPart})`;
}

function richBase(d: ShiftsData): { kind: 'shifts'; date: string; dateLabel: string; ownOnly: boolean; scopeShiftAr: string | null } {
  return {
    kind: 'shifts',
    date: d.date,
    dateLabel: d.dateLabel,
    ownOnly: d.ownOnly,
    scopeShiftAr: d.scopeAr
  };
}

// One shift's gap: unstaffed, or on-leave staff (they will not come),
// or — only for the CURRENT shift — staff who should be here but are
// not. Next-shift staff who have not checked in yet are not "missing".
function groupHasGap(g: ShiftGroup, isCurrent: boolean): boolean {
  return g.expected === 0 || g.onLeave > 0 || (isCurrent && g.missing > 0);
}

function summaryFor(d: ShiftsData, focus: ShiftGroup | null): ShiftsRich['summary'] {
  const g = focus || { expected: 0, present: 0, late: 0, absent: 0, onLeave: 0, missing: 0 };
  const nextGroup = d.groups.find((x) => x.key === d.nextKey);
  const scopeGroup = d.ownOnly && d.scopeKey ? d.groups.find((x) => x.key === d.scopeKey) : undefined;
  const hasShortage = d.ownOnly
    ? scopeGroup
      ? groupHasGap(scopeGroup, scopeGroup.key === d.currentKey)
      : false
    : d.groups.some((x) => groupHasGap(x, x.key === d.currentKey));
  return {
    currentShiftAr: d.currentKey ? shiftLabel(d.currentKey) : null,
    currentOpen: d.current ? d.current.status === 'OPEN' : false,
    expected: g.expected,
    present: g.present,
    late: g.late,
    absent: g.absent,
    onLeave: g.onLeave,
    missing: g.missing,
    nextShiftAr: shiftLabel(d.nextKey),
    nextComing: nextGroup ? nextGroup.expected - nextGroup.onLeave : 0,
    nextExpected: nextGroup ? nextGroup.expected : 0,
    hasShortage
  };
}

/* ------------------------- current shift ------------------------- */

export async function getShiftNowAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ answer: string; rich: ShiftsRich; sources: string[] }> {
  const d = await getShiftsData(db, pid, user);
  const currentGroup = d.currentKey ? d.groups.find((g) => g.key === d.currentKey) || null : null;
  const currentStaff = currentGroup ? currentGroup.staff : [];
  const rich: ShiftsRich = {
    ...richBase(d),
    section: 'now',
    summary: summaryFor(d, currentGroup),
    currentShift: d.current ? await chainInfo(db, d.current) : null,
    staff: currentStaff
  };
  if (!d.current) {
    return {
      answer: 'لا توجد وردية مفتوحة ولا ورديات سابقة مسجلة — افتح وردية من صفحة الورديات.',
      rich,
      sources: shiftSources(d.date)
    };
  }
  const info = await chainInfo(db, d.current);
  const head =
    d.current.status === 'OPEN'
      ? `الوردية الحالية: ${info.shiftAr} (${info.shiftNumber}) — فتحها ${info.openedBy} الساعة ${info.openedAt.slice(11, 16)}.`
      : `لا توجد وردية مفتوحة حاليًا — آخر وردية: ${info.shiftAr} (${info.shiftNumber})، ${info.statusAr}، أغلقها ${info.closedBy || '—'} الساعة ${(info.closedAt || '').slice(11, 16)}${info.receivedBy ? `، واستلمها ${info.receivedBy}` : '، ولم تُستلم بعد'}.`;
  if (currentGroup && currentGroup.expected === 0) {
    return {
      answer: `${head}\nلا يوجد موظفون معيّنون على الوردية ${info.shiftAr} — راجع صفحة الورديات.`,
      rich,
      sources: shiftSources(d.date)
    };
  }
  // Scoped out: the receptionist's own shift differs from the current
  // one — say so plainly and show her own shift's staff instead.
  if (d.ownOnly && d.scopeKey && d.currentKey && d.scopeKey !== d.currentKey) {
    const scopeStaff = d.visibleStaff;
    const scopeGroup = d.groups.find((g) => g.key === d.scopeKey) || null;
    const present = scopeStaff.filter((s) => s.state === 'PRESENT' || s.state === 'LATE');
    const lines: string[] = [`${head}`, `ورديتك: ${d.scopeAr} — أفرادها النهاردة (${scopeStaff.length}): ${scopeStaff.map(staffPhrase).join('، ')}.`];
    if (scopeStaff.length === 0) lines.push('لا يوجد موظفون معيّنون على ورديتك.');
    else if (present.length < scopeStaff.length) lines.push(`الحاضرون من ورديتك: ${present.length} من ${scopeStaff.length}.`);
    return {
      answer: lines.join('\n'),
      rich: { ...rich, staff: scopeStaff, summary: summaryFor(d, scopeGroup) },
      sources: shiftSources(d.date)
    };
  }
  if (!currentGroup) {
    return { answer: head, rich, sources: shiftSources(d.date) };
  }
  const present = currentStaff.filter((s) => s.state === 'PRESENT' || s.state === 'LATE');
  const missing = currentStaff.filter((s) => s.state === 'ABSENT');
  const onLeave = currentStaff.filter((s) => s.state === 'LEAVE');
  const lines: string[] = [head];
  lines.push(
    `أفراد الوردية ${info.shiftAr} (${currentGroup.expected}): حاضر ${present.length}، متأخر ${currentGroup.late}، غائب ${currentGroup.absent}، في إجازة ${currentGroup.onLeave}.`
  );
  lines.push(currentStaff.map(staffPhrase).join('، ') + '.');
  if (missing.length > 0) lines.push(`ناقص في الوردية الحالية: ${missing.map((s) => s.name).join('، ')} — غائب.`);
  if (onLeave.length > 0) lines.push(`في إجازة: ${onLeave.map((s) => s.name).join('، ')}.`);
  return { answer: lines.join('\n'), rich, sources: shiftSources(d.date) };
}

/* ------------------------- next shift ------------------------- */

export async function getShiftNextAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ answer: string; rich: ShiftsRich; sources: string[] }> {
  const d = await getShiftsData(db, pid, user);
  const nextGroup = d.groups.find((g) => g.key === d.nextKey)!;
  // Next-shift staff have not arrived yet — they are expected, never
  // "absent" (their shift has not started).
  const raw = nextGroup.staff.map((s) => (s.state === 'ABSENT' ? { ...s, stateAr: 'متوقع' } : s));
  // Names only when the next shift is in scope (manager: always; a
  // receptionist: only when the next shift IS her own shift).
  const nextIsOwn = !d.ownOnly || d.scopeKey === d.nextKey;
  const staff = nextIsOwn ? raw : [];
  const rich: ShiftsRich = {
    ...richBase(d),
    section: 'next',
    summary: summaryFor(d, nextGroup),
    currentShift: d.current ? await chainInfo(db, d.current) : null,
    staff
  };
  const coming = raw.filter((s) => s.state !== 'LEAVE');
  const onLeave = raw.filter((s) => s.state === 'LEAVE');
  const early = raw.filter((s) => s.checkInAt !== null && (s.state === 'PRESENT' || s.state === 'LATE'));
  if (nextGroup.expected === 0) {
    return {
      answer: `الوردية اللي جاية: ${shiftLabel(d.nextKey)} — لا يوجد موظفون معيّنون عليها، فالوردية هتفتح بلا موظفين معيّنين. راجع صفحة الورديات.`,
      rich,
      sources: shiftSources(d.date)
    };
  }
  if (!nextIsOwn) {
    return {
      answer: `الوردية اللي جاية: ${shiftLabel(d.nextKey)} — المتوقع ${nextGroup.expected}، واللي جايين ${coming.length}${onLeave.length > 0 ? `، وفي إجازة (مش جايين): ${onLeave.length}` : ''}. أسماء أفرادها مش ضمن نطاق ورديتك (ورديتك: ${d.scopeAr}) — اسأل المدير عن الأسماء.`,
      rich,
      sources: shiftSources(d.date)
    };
  }
  const lines: string[] = [
    `الوردية اللي جاية: ${shiftLabel(d.nextKey)} — المتوقع ${nextGroup.expected}، واللي جايين ${coming.length}${onLeave.length > 0 ? `، وفي إجازة (مش جايين): ${onLeave.map((s) => s.name).join('، ')}` : ''}.`
  ];
  lines.push(`الجايين: ${coming.map(staffPhrase).join('، ')}.`);
  if (early.length > 0) lines.push(`حضر مبكرًا بالفعل: ${early.map((s) => s.name).join('، ')}.`);
  if (onLeave.length > 0) lines.push('لو حد من اللي في إجازة لازم ييجي، رتّب بديل من صفحة الورديات.');
  return { answer: lines.join('\n'), rich, sources: shiftSources(d.date) };
}

/* ------------------------- shortage ------------------------- */

export async function getShortageAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ answer: string; rich: ShiftsRich; sources: string[] }> {
  const d = await getShiftsData(db, pid, user);
  const nextGroup = d.groups.find((g) => g.key === d.nextKey)!;
  const currentGroup = d.currentKey ? d.groups.find((g) => g.key === d.currentKey) || null : null;
  // A scoped user is judged on her own shift only — other shifts' staff
  // names never leak into her gaps.
  const groupsShown = d.ownOnly && d.scopeKey ? d.groups.filter((g) => g.key === d.scopeKey) : d.groups;
  const focus = d.ownOnly ? groupsShown[0] || null : currentGroup || nextGroup;
  const rich: ShiftsRich = {
    ...richBase(d),
    section: 'shortage',
    summary: summaryFor(d, focus),
    currentShift: d.current ? await chainInfo(db, d.current) : null,
    groups: groupsShown
  };
  const gaps: string[] = [];
  for (const g of groupsShown) {
    if (g.expected === 0) {
      gaps.push(`الوردية ${g.labelAr}: لا يوجد موظفون معيّنون عليها`);
      continue;
    }
    if (g.key === d.currentKey && g.missing > 0) {
      const names = g.staff.filter((s) => s.state === 'ABSENT').map((s) => s.name);
      gaps.push(`الوردية الحالية ${g.labelAr}: ناقص ${g.missing} (${names.join('، ')})`);
    }
    if (g.onLeave > 0) {
      const names = g.staff.filter((s) => s.state === 'LEAVE').map((s) => s.name);
      const when = g.key === d.currentKey ? 'الوردية الحالية' : g.key === d.nextKey ? 'الوردية اللي جاية' : 'الوردية';
      gaps.push(`${when} ${g.labelAr}: ${g.onLeave} في إجازة ومش جايين (${names.join('، ')})`);
    }
  }
  // The substitute pool is shift-agnostic cover, not another shift's
  // roster — it is named for anyone asking about a shortage.
  const subs = d.allStaff.filter((s) => s.shiftKey === 'VARIABLE' && (s.state === 'PRESENT' || s.state === 'LATE'));
  const subsPart = subs.length > 0 ? ` البدلاء الحاضرون النهاردة: ${subs.map((s) => s.name).join('، ')}.` : '';
  const scopeNote = d.ownOnly ? ` (ورديتك: ${d.scopeAr})` : '';
  if (gaps.length === 0) {
    return {
      answer: `مفيش نقص في الورديات${scopeNote} — كل وردية فيها موظفيها: ${groupsShown
        .map((g) => `${g.labelAr} ${g.present}/${g.expected} حاضر`)
        .join('، ')}.${subsPart}`,
      rich,
      sources: shiftSources(d.date)
    };
  }
  return {
    answer: `فيه نقص في الورديات${scopeNote}:\n${gaps.map((g) => `• ${g}`).join('\n')}.${subsPart}`,
    rich,
    sources: shiftSources(d.date)
  };
}

/* ------------------------- handover ------------------------- */

export async function getHandoverAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ answer: string; rich: ShiftsRich; sources: string[] }> {
  const d = await getShiftsData(db, pid, user);
  const rich: ShiftsRich = {
    ...richBase(d),
    section: 'handover',
    summary: summaryFor(d, null),
    lastShift: d.lastShift ? await chainInfo(db, d.lastShift) : null,
    handovers: d.custody
  };
  const lines: string[] = [];
  if (d.lastShift) {
    const info = await chainInfo(db, d.lastShift);
    const recvPart = info.receivedBy
      ? `واستلمها ${info.receivedBy} الساعة ${(info.receivedAt || '').slice(11, 16)}`
      : 'ولم تُستلم بعد';
    const varPart = info.variance !== null && info.variance !== 0 ? ` — فرق العدّ: ${info.variance > 0 ? '+' : ''}${info.variance}` : '';
    lines.push(`آخر تسليم وردية: ${info.shiftAr} (${info.shiftNumber}) — فتحها ${info.openedBy}، وأغلقها ${info.closedBy || '—'} الساعة ${(info.closedAt || '').slice(11, 16)}، ${recvPart}${varPart}.`);
  } else {
    lines.push('لا يوجد تسليم وردية مسجل — لم تُغلق أي وردية بعد.');
  }
  if (d.custody.length === 0) {
    lines.push('ولا يوجد تسليم عهدة مسجل النهاردة.');
  } else {
    lines.push(`تسليم العهدة النهاردة (${d.custody.length}):`);
    for (const h of d.custody) {
      lines.push(`• ${h.fromName} سلّم لـ${h.toName} — ${h.containerName} (${h.amount} ${h.currency}) — ${h.statusAr}${h.acceptedBy ? `، وقبلها ${h.acceptedBy}` : ''}.`);
    }
  }
  // Complete shift handover (migration 067): latest frozen snapshot,
  // scoped like the history page (own only without shifts.receive).
  try {
    const full = await latestShiftHandover(db, pid, user);
    if (full) {
      lines.push(
        `آخر تسليم وردية كامل (${full.handoverNumber} — ${full.handoverDate}): من ${full.outgoingName} إلى ${full.incomingName || 'اعتماد مدير: ' + (full.managerApproverName || '—')} — المتوقع ${full.totalExpected} ${full.baseCurrency} والمعدود ${full.totalCounted}` +
          (full.hasDiscrepancy
            ? ` — ⚠ فرق ${full.totalDiscrepancy > 0 ? '+' : ''}${full.totalDiscrepancy} والسبب: ${full.discrepancyReason || 'غير مكتوب'}.`
            : ' — مطابق بدون فروق ✓.')
      );
    } else {
      lines.push('ولسه مفيش تسليم وردية كامل مسجل — بيتم من زر «تسليم الوردية الكامل» في صفحة الورديات أو مكتب الاستقبال: عدّ كل حاوية، سبب أي فرق، والمستلم يوقّع بكلمة سره.');
    }
  } catch {
    // Snapshot table not migrated yet on an old DB — custody answer stands.
  }
  lines.push('التسليم والاستلام يتم من صفحة الورديات فقط.');
  return { answer: lines.join('\n'), rich, sources: shiftSources(d.date) };
}

/* ------------------------- absence + cover ------------------------- */

/** Cover candidates for an absentee: same department + same shift + present, then the substitute pool. Never the absentee. */
function suggestShiftCover(pool: ShiftStaffRow[], absentee: ShiftStaffRow): string[] {
  const present = (s: ShiftStaffRow) => s.state === 'PRESENT' || s.state === 'LATE';
  const out: string[] = [];
  const push = (s: ShiftStaffRow) => {
    if (s.employeeId !== absentee.employeeId && !out.includes(s.name)) out.push(s.name);
  };
  for (const s of pool) if (present(s) && s.department === absentee.department && s.shiftKey === absentee.shiftKey) push(s);
  if (out.length < 2) for (const s of pool) if (present(s) && s.department === absentee.department) push(s);
  if (out.length < 2) for (const s of pool) if (present(s) && s.shiftKey === 'VARIABLE') push(s);
  return out.slice(0, 2);
}

export async function getShiftAbsenceAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ answer: string; rich: ShiftsRich; sources: string[] }> {
  const d = await getShiftsData(db, pid, user);
  const absentStaff = d.visibleStaff.filter((s) => s.state === 'ABSENT');
  const onLeaveStaff = d.visibleStaff.filter((s) => s.state === 'LEAVE');
  const presentCount = d.visibleStaff.filter((s) => s.state === 'PRESENT' || s.state === 'LATE').length;
  const absent: ShiftAbsentRow[] = absentStaff.map((s) => ({
    employeeId: s.employeeId,
    name: s.name,
    department: s.department,
    jobTitle: s.jobTitle,
    shiftAr: s.shiftAr,
    suggestedCover: suggestShiftCover(d.visibleStaff, s)
  }));
  const focus =
    d.ownOnly && d.scopeKey
      ? d.groups.find((g) => g.key === d.scopeKey) || null
      : d.currentKey
        ? d.groups.find((g) => g.key === d.currentKey) || null
        : null;
  const rich: ShiftsRich = {
    ...richBase(d),
    section: 'absence',
    summary: summaryFor(d, focus),
    absent,
    onLeaveNames: onLeaveStaff.map((s) => s.name),
    presentCount,
    totalStaff: d.visibleStaff.length
  };
  const scopeNote = d.ownOnly ? ` (ورديتك: ${d.scopeAr})` : '';
  if (absent.length === 0) {
    const leavePart = onLeaveStaff.length > 0 ? ` في إجازة: ${onLeaveStaff.map((s) => s.name).join('، ')}.` : '';
    return {
      answer: `لا يوجد غائبون النهاردة${scopeNote} — الحاضرون ${presentCount} من ${d.visibleStaff.length}.${leavePart}`,
      rich,
      sources: shiftSources(d.date)
    };
  }
  const lines: string[] = [`الغائبون النهاردة${scopeNote} (${absent.length}):`];
  for (const row of absent) {
    const cover =
      row.suggestedCover.length > 0
        ? ` — اقتراح التغطية: ${row.suggestedCover.join(' أو ')}`
        : ' — ولا يوجد مقترح تغطية';
    lines.push(`${row.name} (${row.jobTitle || row.department} — وردية ${row.shiftAr})${cover}.`);
  }
  if (onLeaveStaff.length > 0) {
    lines.push(`في إجازة: ${onLeaveStaff.map((s) => s.name).join('، ')}.`);
  }
  lines.push('التغطية المقترحة اقتراح فقط — تُنفَّذ من صفحة الورديات.');
  return { answer: lines.join('\n'), rich, sources: shiftSources(d.date) };
}
