import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { leaderboard, listHousekeepers, suggestCoverage } from './housekeepingService.ts';
import {
  daysBetween,
  propertyTimezone,
  todayInPropertyTimezone,
  utcTimestampToTimezoneDate
} from './collectionService.ts';
import { daysAr } from './pendingAgingService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { formatDateISO } from '../utils/crypto.ts';

/**
 * Housekeeping assignment + points for the Kelany assistant (read-only).
 *
 * «مين ينظف إيه النهاردة؟» / «الغرفة 305 جاهزة؟» / «مين غايب ومين
 * بيغطيه؟» / «إيه الغرف المتأخرة؟» / «مين الأول في النقاط؟» — one
 * answer from live housekeeping data: today's task distribution per
 * worker, single-room readiness, absentees + who covers their rooms,
 * rooms dirty for days, and the points ranking.
 *
 * Every figure reuses the page's OWN source — never a parallel
 * definition that could drift:
 * - Tasks: the exact SELECT / work_date filter / priority ordering of
 *   `getHousekeepingData` (assistantService.ts) = GET
 *   /api/housekeeping/tasks.
 * - Points: `leaderboard()` from housekeepingService (same as GET
 *   /api/housekeeping/leaderboard, page default period 'day').
 * - Coverage: `suggestCoverage()` from housekeepingService (same as
 *   POST /api/housekeeping/tasks/coverage-suggest). Already-covered
 *   rooms are the tasks whose history carries a
 *   `REASSIGNED_COVERAGE: <absentUserId> -> <coverUserId>` note (the
 *   assign endpoint writes exactly that note).
 * - Absence: the `getLateToday` rule (assistantService.ts) — no
 *   attendance row + no approved leave = absent; an ABSENT log =
 *   absent; a LEAVE log / approved leave = on leave — restricted to
 *   `listHousekeepers()`. The housekeeping service's lenient
 *   `attendanceStatusFor` (no row = PRESENT) is NOT used here: a
 *   missing check-in must not hide an absence, and a suggestion that
 *   names the absentee as their own cover is dropped to «uncovered».
 * - Late rooms: the alerts `dirtyRooms` derivation
 *   (alertsAssistantService.ts) — MIN(created_at) of the room's open
 *   tasks, converted to the property timezone, age ≥ 3 days, high at
 *   ≥ 7 days.
 *
 * Permissions mirror the page (same predicates as assistantService):
 * - Gate: `housekeeping.view`. Without it the answer is refused.
 * - Tasks: operate-without-assign sees ONLY her own tasks
 *   (`hkCanSeeAllTasks`); everyone else sees the full distribution.
 * - Leaderboard: view_team/assign see the full board
 *   (`hkCanSeeFullLeaderboard`); others see only their own row — in
 *   text AND in rich.
 *
 * The assistant executes nothing: answer + rich view only. Assigning
 * and covering stay in the Housekeeping page under `housekeeping.assign`.
 */

/** Arabic labels copied from HousekeepingPage.tsx (TASK_TYPE_AR / TASK_STATUS_AR / HK_AR). */
const HK_TASK_TYPE_AR: Record<string, string> = {
  CHECKOUT_CLEAN: 'تنظيف مغادرة', STAYOVER: 'خدمة إقامة', DEEP_CLEAN: 'تنظيف عميق',
  INSPECTION: 'فحص', TURNOVER: 'تسليم سريع', TOUCH_UP: 'لمسات أخيرة'
};
const HK_TASK_STATUS_AR: Record<string, string> = {
  PENDING: 'بانتظار', IN_PROGRESS: 'قيد التنظيف', SUBMITTED: 'بانتظار الفحص', INSPECTED: 'تم الفحص',
  READY: 'جاهزة', NEEDS_RECLEAN: 'إعادة تنظيف', CANCELLED: 'ملغاة', ON_HOLD: 'متوقفة'
};
const HK_STATUS_AR: Record<string, string> = {
  CLEAN: 'نظيفة', DIRTY: 'متسخة', CLEANING: 'قيد التنظيف', INSPECTED: 'بانتظار الفحص', READY: 'جاهزة'
};
const HK_PRIORITY_AR: Record<string, string> = { HIGH: 'عالية', MEDIUM: 'متوسطة', LOW: 'منخفضة' };
const HK_OPEN_STATUSES = ['PENDING', 'IN_PROGRESS', 'SUBMITTED', 'NEEDS_RECLEAN', 'ON_HOLD'];

export interface HkAssignmentTask {
  taskId: number;
  roomNumber: string;
  taskType: string;
  taskTypeAr: string;
  status: string;
  statusAr: string;
  priority: string;
  priorityAr: string;
  assignedTo: number | null;
  assignedName: string | null;
  dueAt: string | null;
}

export interface HkWorkerGroup {
  userId: number | null;
  name: string;
  tasks: HkAssignmentTask[];
  openCount: number;
  doneCount: number;
}

export interface HkCoveredRoom {
  roomNumber: string;
  coveredBy: string;
}

export interface HkSuggestedRoom {
  roomNumber: string;
  suggestedBy: string;
  reason: string;
}

export interface HkAbsentRow {
  employeeId: number;
  userId: number | null;
  name: string;
  state: 'ABSENT';
  openTaskRooms: string[];
  covered: HkCoveredRoom[];
  suggested: HkSuggestedRoom[];
  uncovered: string[];
}

export interface HkLateRoom {
  roomNumber: string;
  ageDays: number;
  assignedName: string | null;
  taskStatus: string | null;
  taskStatusAr: string | null;
}

export interface HkLeaderRow {
  rank: number;
  userId: number | null;
  name: string;
  points: number;
  roomsCompleted: number;
}

export interface HousekeepingRich {
  kind: 'housekeeping';
  date: string;
  dateLabel: string;
  section: 'assignment' | 'room_status' | 'absence' | 'late_rooms' | 'points';
  ownOnly: boolean;
  summary: { totalTasks: number; openTasks: number; doneTasks: number; dirtyCount: number; readyCount: number };
  workers?: HkWorkerGroup[];
  unassigned?: HkAssignmentTask[];
  roomStatus?: { roomNumber: string; hkStatus: string; hkStatusAr: string; task: HkAssignmentTask | null };
  absent?: HkAbsentRow[];
  onLeaveNames?: string[];
  presentCount?: number;
  lateRooms?: HkLateRoom[];
  leaderboard?: HkLeaderRow[];
  myRank?: number | null;
}

function taskRowToView(t: Record<string, unknown>): HkAssignmentTask {
  const taskType = String(t.task_type || '');
  const status = String(t.status || '');
  const priority = String(t.priority || 'MEDIUM');
  return {
    taskId: Number(t.id),
    roomNumber: String(t.room_number),
    taskType,
    taskTypeAr: HK_TASK_TYPE_AR[taskType] || taskType,
    status,
    statusAr: HK_TASK_STATUS_AR[status] || status,
    priority,
    priorityAr: HK_PRIORITY_AR[priority] || priority,
    assignedTo: t.assigned_to !== null && t.assigned_to !== undefined ? Number(t.assigned_to) : null,
    assignedName: t.assigned_name ? String(t.assigned_name) : null,
    dueAt: t.due_at ? String(t.due_at) : null
  };
}

/** Today's tasks — the exact SELECT of `getHousekeepingData` (assistantService.ts). */
async function todayTasks(db: Db, pid: number, date: string): Promise<HkAssignmentTask[]> {
  const rows = await db
    .prepare(
      `SELECT ht.*, r.room_number, r.hk_status, u1.full_name AS assigned_name
       FROM housekeeping_tasks ht
       JOIN rooms r ON r.id = ht.room_id
       LEFT JOIN users u1 ON u1.id = ht.assigned_to
       WHERE ht.property_id = ? AND ht.work_date = ?
       ORDER BY CASE ht.priority WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END,
                ht.due_at ASC NULLS LAST, ht.id DESC`
    )
    .all(pid, date) as Array<Record<string, unknown>>;
  return rows.map(taskRowToView);
}

/** Today's task counts, scoped exactly like getAssignmentData
 *  (all tasks for managers, own tasks only for cleaners). */
async function taskSummary(db: Db, pid: number, user?: AuthUser): Promise<{ total: number; open: number; done: number }> {
  const date = formatDateISO();
  const all = await todayTasks(db, pid, date);
  const visible = !user || canSeeAllTasks(user) ? all : all.filter((t) => t.assignedTo === user.id);
  return {
    total: visible.length,
    open: visible.filter((t) => HK_OPEN_STATUSES.includes(t.status)).length,
    done: visible.filter((t) => t.status === 'READY').length
  };
}

/** Room counts — the exact roomStats SQL of GET /api/housekeeping/board. */
async function roomCounts(db: Db, pid: number): Promise<{ dirtyCount: number; readyCount: number }> {
  const stats = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN hk_status = 'READY' THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN hk_status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty
       FROM rooms WHERE property_id = ? AND is_active = ?`
    )
    .get(pid, true) as Record<string, number>;
  return { dirtyCount: Number(stats.dirty || 0), readyCount: Number(stats.ready || 0) };
}

function hkSources(date: string): string[] {
  return [`النظافة وتجهيز الغرف • ${date}`];
}

/** Same predicate as `hkCanSeeAllTasks` (assistantService.ts). */
function canSeeAllTasks(user: AuthUser): boolean {
  if (user.permissions.includes('housekeeping.operate') && !user.permissions.includes('housekeeping.assign')) return false;
  return true;
}

/** Same predicate as `hkCanSeeFullLeaderboard` (assistantService.ts). */
function canSeeFullLeaderboard(user: AuthUser): boolean {
  return user.permissions.includes('housekeeping.view_team') || user.permissions.includes('housekeeping.assign');
}

function taskPhrase(t: HkAssignmentTask): string {
  return `غرفة ${t.roomNumber} (${t.taskTypeAr} — ${t.statusAr})`;
}

/* ------------------------- assignment (who cleans what) ------------------------- */

export async function getAssignmentData(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ date: string; dateLabel: string; total: number; open: number; done: number; workers: HkWorkerGroup[]; unassigned: HkAssignmentTask[]; ownOnly: boolean }> {
  const date = formatDateISO();
  const seeAll = canSeeAllTasks(user);
  const all = await todayTasks(db, pid, date);
  const visible = seeAll ? all : all.filter((t) => t.assignedTo === user.id);
  const open = visible.filter((t) => HK_OPEN_STATUSES.includes(t.status)).length;
  const done = visible.filter((t) => t.status === 'READY').length;
  const byUser = new Map<number | null, HkAssignmentTask[]>();
  for (const t of visible) {
    if (t.assignedTo === null) continue;
    if (!byUser.has(t.assignedTo)) byUser.set(t.assignedTo, []);
    byUser.get(t.assignedTo)!.push(t);
  }
  const workers: HkWorkerGroup[] = [...byUser.entries()]
    .map(([userId, tasks]) => ({
      userId,
      name: tasks[0]?.assignedName || 'بلا اسم',
      tasks,
      openCount: tasks.filter((t) => HK_OPEN_STATUSES.includes(t.status)).length,
      doneCount: tasks.filter((t) => t.status === 'READY').length
    }))
    .sort((a, b) => b.openCount - a.openCount || b.tasks.length - a.tasks.length || a.name.localeCompare(b.name, 'ar'));
  return {
    date,
    dateLabel: formatDateAr(date),
    total: visible.length,
    open,
    done,
    workers,
    unassigned: visible.filter((t) => t.assignedTo === null),
    ownOnly: !seeAll
  };
}

export async function getAssignmentAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ answer: string; rich: HousekeepingRich; sources: string[] }> {
  const d = await getAssignmentData(db, pid, user);
  const counts = await roomCounts(db, pid);
  const rich: HousekeepingRich = {
    kind: 'housekeeping',
    date: d.date,
    dateLabel: d.dateLabel,
    section: 'assignment',
    ownOnly: d.ownOnly,
    summary: { totalTasks: d.total, openTasks: d.open, doneTasks: d.done, dirtyCount: counts.dirtyCount, readyCount: counts.readyCount },
    workers: d.workers,
    unassigned: d.unassigned
  };
  if (d.total === 0) {
    return {
      answer: d.ownOnly ? 'لا توجد مهام نظافة مسجلة باسمك اليوم.' : 'لا توجد مهام نظافة مسجلة لليوم.',
      rich,
      sources: hkSources(d.date)
    };
  }
  const lines: string[] = [];
  lines.push(
    d.ownOnly
      ? `مهامك النهاردة (${d.total} — ${d.open} مفتوحة، ${d.done} جاهزة):`
      : `توزيع مهام النهاردة (${d.total} مهمة — ${d.open} مفتوحة، ${d.done} جاهزة):`
  );
  for (const w of d.workers) {
    lines.push(`${w.name} — ${w.tasks.length} ${w.tasks.length === 1 ? 'مهمة' : 'مهام'}: ${w.tasks.map(taskPhrase).join('، ')}.`);
  }
  if (d.unassigned.length > 0) {
    lines.push(`بلا عامل معيّن (${d.unassigned.length}): ${d.unassigned.map(taskPhrase).join('، ')}.`);
  }
  return { answer: lines.join('\n'), rich, sources: hkSources(d.date) };
}

/* ------------------------- single-room status ------------------------- */

export async function getRoomStatusAnswer(
  db: Db,
  pid: number,
  roomNumber: string,
  user?: AuthUser
): Promise<{ answer: string; rich: HousekeepingRich; sources: string[] }> {
  const date = formatDateISO();
  const counts = await roomCounts(db, pid);
  const ts = await taskSummary(db, pid, user);
  const room = await db
    .prepare(`SELECT id, room_number, hk_status FROM rooms WHERE property_id = ? AND room_number = ?`)
    .get(pid, roomNumber) as { id: number; room_number: string; hk_status: string } | undefined;
  const richBase: Omit<HousekeepingRich, 'roomStatus'> = {
    kind: 'housekeeping',
    date,
    dateLabel: formatDateAr(date),
    section: 'room_status',
    ownOnly: user ? !canSeeAllTasks(user) : false,
    summary: { totalTasks: ts.total, openTasks: ts.open, doneTasks: ts.done, dirtyCount: counts.dirtyCount, readyCount: counts.readyCount }
  };
  if (!room) {
    return {
      answer: `لم أجد غرفة برقم ${roomNumber}.`,
      rich: { ...richBase, roomStatus: { roomNumber, hkStatus: '', hkStatusAr: '', task: null } },
      sources: hkSources(date)
    };
  }
  const tasks = (await todayTasks(db, pid, date)).filter((t) => t.roomNumber === roomNumber);
  const open = tasks.find((t) => HK_OPEN_STATUSES.includes(t.status));
  const done = tasks.find((t) => t.status === 'READY');
  const task = open || done || null;
  const hkState = HK_STATUS_AR[room.hk_status] || room.hk_status;
  const rich: HousekeepingRich = {
    ...richBase,
    roomStatus: { roomNumber, hkStatus: room.hk_status, hkStatusAr: hkState, task }
  };
  if (!task) {
    return {
      answer: `غرفة ${roomNumber}: ${hkState} — لا توجد مهمة نظافة مسجلة لها اليوم.`,
      rich,
      sources: hkSources(date)
    };
  }
  const who = task.assignedName ? `معيّنة لـ${task.assignedName}` : 'بلا عامل معيّن';
  return {
    answer: `غرفة ${roomNumber}: ${hkState} — مهمة ${task.taskTypeAr} (${task.statusAr}، أولوية ${task.priorityAr})، ${who}.`,
    rich,
    sources: hkSources(date)
  };
}

/* ------------------------- absence + coverage ------------------------- */

/** Attendance state for one housekeeper — the `getLateToday` rule (assistantService.ts). */
async function attendanceState(db: Db, pid: number, employeeId: number, date: string): Promise<'PRESENT' | 'ABSENT' | 'LEAVE'> {
  const log = await db
    .prepare('SELECT status FROM attendance_logs WHERE property_id = ? AND employee_id = ? AND work_date = ?')
    .get(pid, employeeId, date) as { status: string } | undefined;
  if (log) {
    const s = String(log.status);
    if (s === 'ABSENT') return 'ABSENT';
    if (s === 'LEAVE') return 'LEAVE';
    return 'PRESENT';
  }
  const leave = await db
    .prepare(
      `SELECT 1 FROM leave_requests WHERE property_id = ? AND employee_id = ? AND status = 'APPROVED'
       AND start_date <= ? AND end_date >= ? LIMIT 1`
    )
    .get(pid, employeeId, date, date);
  if (leave) return 'LEAVE';
  return 'ABSENT';
}

async function buildAbsentRow(db: Db, pid: number, keeper: { employee_id: number | null; user_id: number | null; full_name: string }, date: string): Promise<HkAbsentRow> {
  const tasks = await todayTasks(db, pid, date);
  const open =
    keeper.user_id !== null ? tasks.filter((t) => t.assignedTo === keeper.user_id && HK_OPEN_STATUSES.includes(t.status)) : [];
  // Already covered: today's coverage tasks whose history shows this
  // user was the previous assignee (REASSIGNED_COVERAGE: <them> -> <cover>).
  const covered: HkCoveredRoom[] = [];
  if (keeper.user_id !== null) {
    const rows = await db
      .prepare(
        `SELECT ht.id, r.room_number, u.full_name AS covered_by
         FROM housekeeping_tasks ht
         JOIN rooms r ON r.id = ht.room_id
         LEFT JOIN users u ON u.id = ht.assigned_to
         WHERE ht.property_id = ? AND ht.work_date = ? AND ht.coverage_of IS NOT NULL
           AND ht.assigned_to IS NOT NULL AND ht.assigned_to != ?
           AND ht.id IN (SELECT task_id FROM housekeeping_task_history
                         WHERE property_id = ? AND note LIKE ?)`
      )
      .all(pid, date, keeper.user_id, pid, 'REASSIGNED_COVERAGE: ' + String(keeper.user_id) + ' -> %') as Array<Record<string, unknown>>;
    for (const r of rows) {
      covered.push({ roomNumber: String(r.room_number), coveredBy: r.covered_by ? String(r.covered_by) : 'بلا اسم' });
    }
  }
  // Suggested cover for the still-open tasks (a suggestion, never a fact).
  const suggested: HkSuggestedRoom[] = [];
  const uncovered: string[] = [];
  if (keeper.user_id !== null && open.length > 0) {
    const { suggestions, uncovered: unc } = await suggestCoverage(db, pid, keeper.user_id, date);
    const coveredRooms = new Set(covered.map((c) => c.roomNumber));
    for (const s of suggestions) {
      // Defensive: the suggestion engine's lenient attendance rule can
      // name the absentee as their own cover — never present that.
      if (s.userId === keeper.user_id) {
        uncovered.push(s.roomNumber);
        continue;
      }
      if (coveredRooms.has(s.roomNumber)) continue;
      suggested.push({ roomNumber: s.roomNumber, suggestedBy: s.userName, reason: s.reason });
    }
    for (const u of unc) uncovered.push(u.roomNumber);
  } else if (keeper.user_id === null) {
    for (const t of open) uncovered.push(t.roomNumber);
  }
  return {
    employeeId: Number(keeper.employee_id),
    userId: keeper.user_id,
    name: keeper.full_name,
    state: 'ABSENT',
    openTaskRooms: open.map((t) => t.roomNumber),
    covered,
    suggested,
    uncovered
  };
}

export async function getAbsenceData(
  db: Db,
  pid: number
): Promise<{ date: string; dateLabel: string; absent: HkAbsentRow[]; onLeaveNames: string[]; presentCount: number; totalHousekeepers: number }> {
  const date = formatDateISO();
  const keepers = await listHousekeepers(db, pid);
  const absent: HkAbsentRow[] = [];
  const onLeaveNames: string[] = [];
  let presentCount = 0;
  for (const k of keepers) {
    // A role-only housekeeper has no employee row: attendance cannot be
    // evaluated, so they are not counted absent.
    if (k.employee_id === null) {
      presentCount += 1;
      continue;
    }
    const state = await attendanceState(db, pid, k.employee_id, date);
    if (state === 'PRESENT') {
      presentCount += 1;
      continue;
    }
    if (state === 'LEAVE') {
      onLeaveNames.push(k.full_name);
      continue;
    }
    absent.push(await buildAbsentRow(db, pid, k, date));
  }
  return { date, dateLabel: formatDateAr(date), absent, onLeaveNames, presentCount, totalHousekeepers: keepers.length };
}

export async function getAbsenceAnswer(
  db: Db,
  pid: number,
  roomNumber?: string,
  user?: AuthUser
): Promise<{ answer: string; rich: HousekeepingRich; sources: string[] }> {
  const d = await getAbsenceData(db, pid);
  const counts = await roomCounts(db, pid);
  const ts = await taskSummary(db, pid, user);
  const rich: HousekeepingRich = {
    kind: 'housekeeping',
    date: d.date,
    dateLabel: d.dateLabel,
    section: 'absence',
    ownOnly: user ? !canSeeAllTasks(user) : false,
    summary: { totalTasks: ts.total, openTasks: ts.open, doneTasks: ts.done, dirtyCount: counts.dirtyCount, readyCount: counts.readyCount },
    absent: d.absent,
    onLeaveNames: d.onLeaveNames,
    presentCount: d.presentCount
  };
  const coverPhrase = (row: HkAbsentRow): string => {
    const parts: string[] = [];
    if (row.covered.length > 0) {
      parts.push(`مغطاة بالفعل: ${row.covered.map((c) => `غرفة ${c.roomNumber} — ${c.coveredBy}`).join('، ')}`);
    }
    if (row.suggested.length > 0) {
      parts.push(`اقتراح التغطية: ${row.suggested.map((s) => `غرفة ${s.roomNumber} ← ${s.suggestedBy} (${s.reason})`).join('، ')}`);
    }
    if (row.uncovered.length > 0) {
      parts.push(`بلا تغطية: غرفة ${row.uncovered.join('، غرفة ')}`);
    }
    return parts.join('؛ ');
  };
  // Room-specific: «مين بيغطي غرفة 103؟»
  if (roomNumber) {
    const tasks = (await todayTasks(db, pid, d.date)).filter((t) => t.roomNumber === roomNumber);
    const open = tasks.find((t) => HK_OPEN_STATUSES.includes(t.status));
    const room = await db
      .prepare(`SELECT id, room_number FROM rooms WHERE property_id = ? AND room_number = ?`)
      .get(pid, roomNumber) as { id: number; room_number: string } | undefined;
    if (!room) {
      return { answer: `لم أجد غرفة برقم ${roomNumber}.`, rich, sources: hkSources(d.date) };
    }
    if (!open) {
      return {
        answer: `غرفة ${roomNumber}: لا توجد مهمة نظافة مفتوحة لها اليوم — لا تغطية مطلوبة.`,
        rich,
        sources: hkSources(d.date)
      };
    }
    const row = d.absent.find((a) => a.userId === open.assignedTo);
    // Already covered: the room was the absentee's and was reassigned —
    // its current assignee is present, so the absentee lookup above
    // misses it. Check every absentee's covered list first.
    for (const absentRow of d.absent) {
      const cover = absentRow.covered.find((c) => c.roomNumber === roomNumber);
      if (cover) {
        return {
          answer: `غرفة ${roomNumber}: كانت معيّنة لـ${absentRow.name} وهي غائبة اليوم — وغطّاها بالفعل ${cover.coveredBy}.`,
          rich,
          sources: hkSources(d.date)
        };
      }
    }
    const sugg = row ? row.suggested.find((s) => s.roomNumber === roomNumber) : undefined;
    if (row && sugg) {
      return {
        answer: `غرفة ${roomNumber}: مهمة ${open.taskTypeAr} معيّنة لـ${row.name} وهي غائبة اليوم — اقتراح التغطية: ${sugg.suggestedBy} (${sugg.reason}). التغطية مقترح فقط — تُنفَّذ من صفحة النظافة.`,
        rich,
        sources: hkSources(d.date)
      };
    }
    if (row) {
      return {
        answer: `غرفة ${roomNumber}: مهمة ${open.taskTypeAr} معيّنة لـ${row.name} وهي غائبة اليوم — ولا يوجد مقترح تغطية لها. راجع صفحة النظافة.`,
        rich,
        sources: hkSources(d.date)
      };
    }
    const who = open.assignedName ? open.assignedName : 'بلا عامل معيّن';
    return {
      answer: `غرفة ${roomNumber}: مهمة ${open.taskTypeAr} (${open.statusAr}) معيّنة لـ${who} — وهو حاضر اليوم، فلا تغطية مطلوبة.`,
      rich,
      sources: hkSources(d.date)
    };
  }
  if (d.absent.length === 0) {
    const leavePart = d.onLeaveNames.length > 0 ? ` في إجازة: ${d.onLeaveNames.join('، ')}.` : '';
    return {
      answer: `لا يوجد غائبون في فريق النظافة النهاردة — الحاضرون ${d.presentCount} من ${d.totalHousekeepers}.${leavePart}`,
      rich,
      sources: hkSources(d.date)
    };
  }
  const lines: string[] = [`الغائبون النهاردة (${d.absent.length}):`];
  for (const row of d.absent) {
    const rooms = row.openTaskRooms.length > 0 ? ` — عليها ${row.openTaskRooms.length} ${row.openTaskRooms.length === 1 ? 'غرفة مفتوحة' : 'غرف مفتوحة'} (غرفة ${row.openTaskRooms.join('، غرفة ')})` : ' — بلا مهام مفتوحة اليوم';
    const cover = coverPhrase(row);
    lines.push(`${row.name}${rooms}${cover ? ` — ${cover}.` : '.'}`);
  }
  if (d.onLeaveNames.length > 0) {
    lines.push(`في إجازة: ${d.onLeaveNames.join('، ')}.`);
  }
  lines.push('التغطية المقترحة اقتراح فقط — تُنفَّذ من صفحة النظافة وتجهيز الغرف.');
  return { answer: lines.join('\n'), rich, sources: hkSources(d.date) };
}

/* ------------------------- late rooms (dirty for days) ------------------------- */

export async function getLateRoomsData(
  db: Db,
  pid: number
): Promise<{ date: string; dateLabel: string; rooms: HkLateRoom[] }> {
  // Same derivation as the alerts dirty_room rule (alertsAssistantService):
  // MIN(created_at) of the room's open tasks, property-timezone date,
  // age >= 3 days, high at >= 7 days.
  const today = await todayInPropertyTimezone(db, pid);
  const tz = await propertyTimezone(db, pid);
  const rooms = await db
    .prepare(
      `SELECT room_number, id FROM rooms WHERE property_id = ? AND is_active = ? AND hk_status = 'DIRTY' ORDER BY room_number`
    )
    .all(pid, true) as Array<{ room_number: string; id: number }>;
  const out: HkLateRoom[] = [];
  for (const room of rooms) {
    const task = await db
      .prepare(
        `SELECT MIN(created_at) AS first_created FROM housekeeping_tasks
         WHERE property_id = ? AND room_id = ?
           AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
      )
      .get(pid, room.id) as { first_created: string | null } | undefined;
    if (!task || !task.first_created) continue;
    const since = utcTimestampToTimezoneDate(String(task.first_created), tz);
    if (!since) continue;
    const ageDays = daysBetween(since, today);
    if (ageDays < 3) continue;
    const oldest = await db
      .prepare(
        `SELECT ht.assigned_to, ht.status, u.full_name AS assigned_name
         FROM housekeeping_tasks ht LEFT JOIN users u ON u.id = ht.assigned_to
         WHERE ht.property_id = ? AND ht.room_id = ?
           AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
         ORDER BY ht.created_at ASC LIMIT 1`
      )
      .get(pid, room.id) as { assigned_to: number | null; status: string; assigned_name: string | null } | undefined;
    out.push({
      roomNumber: String(room.room_number),
      ageDays,
      assignedName: oldest?.assigned_name ? String(oldest.assigned_name) : null,
      taskStatus: oldest ? String(oldest.status) : null,
      taskStatusAr: oldest ? HK_TASK_STATUS_AR[String(oldest.status)] || String(oldest.status) : null
    });
  }
  out.sort((a, b) => b.ageDays - a.ageDays);
  return { date: today, dateLabel: formatDateAr(today), rooms: out };
}

export async function getLateRoomsAnswer(
  db: Db,
  pid: number,
  user?: AuthUser
): Promise<{ answer: string; rich: HousekeepingRich; sources: string[] }> {
  const d = await getLateRoomsData(db, pid);
  const counts = await roomCounts(db, pid);
  const ts = await taskSummary(db, pid, user);
  const rich: HousekeepingRich = {
    kind: 'housekeeping',
    date: d.date,
    dateLabel: d.dateLabel,
    section: 'late_rooms',
    ownOnly: user ? !canSeeAllTasks(user) : false,
    summary: { totalTasks: ts.total, openTasks: ts.open, doneTasks: ts.done, dirtyCount: counts.dirtyCount, readyCount: counts.readyCount },
    lateRooms: d.rooms
  };
  if (d.rooms.length === 0) {
    return {
      answer: 'لا توجد غرف متأخرة — كل الغرف المتسخة منذ أقل من 3 أيام.',
      rich,
      sources: hkSources(d.date)
    };
  }
  const items = d.rooms
    .map((r) => {
      const who = r.assignedName ? ` — معيّنة لـ${r.assignedName}` : ' — بلا عامل معيّن';
      const st = r.taskStatusAr ? ` (مهمة ${r.taskStatusAr})` : '';
      return `غرفة ${r.roomNumber} متسخة منذ ${daysAr(r.ageDays)}${st}${who}`;
    })
    .join('، ');
  return {
    answer: `الغرف المتأخرة (${d.rooms.length} — متسخة منذ 3 أيام أو أكثر): ${items}.`,
    rich,
    sources: hkSources(d.date)
  };
}

/* ------------------------- points ranking ------------------------- */

export async function getLeaderboardData(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ rows: HkLeaderRow[]; ownOnly: boolean; myRank: number | null; myRow: HkLeaderRow | null }> {
  const date = formatDateISO();
  const seeFull = canSeeFullLeaderboard(user);
  const board = await leaderboard(db, pid, 'day', date);
  const rows: HkLeaderRow[] = board.map((r, i) => ({
    rank: i + 1,
    userId: r.user_id,
    name: r.full_name,
    points: r.points,
    roomsCompleted: r.rooms_completed
  }));
  const mine = rows.find((r) => r.userId === user.id) ?? null;
  if (seeFull) {
    return { rows, ownOnly: false, myRank: mine?.rank ?? null, myRow: mine };
  }
  return { rows: mine ? [mine] : [], ownOnly: true, myRank: mine?.rank ?? null, myRow: mine };
}
