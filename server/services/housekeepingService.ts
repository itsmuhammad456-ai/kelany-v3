import type { DatabaseSync } from 'node:sqlite';
import { getSetting } from './fxService.ts';
import { formatDateISO } from '../utils/crypto.ts';
import { emitNotification } from './notificationService.ts';
import { ReservationError } from './reservationService.ts';

/**
 * Housekeeping service — the task state machine, points engine,
 * day-board builder, assignment + coverage suggestions.
 *
 * Design: ~/workspace/reservations/audit-housekeeping.md §5.
 * Rules live in hotel_settings (hk_* keys), never hard-coded here:
 * every points value is read through getHkSettings() with the design's
 * defaults as fallback, and every points event is an append-only row
 * in housekeeping_points_ledger (leaderboard = SUM over the ledger).
 */

export type HkTaskRow = {
  id: number;
  property_id: number;
  room_id: number;
  stay_id: number | null;
  task_type: string;
  assigned_to: number | null;
  status: string;
  checklist_json: string;
  lost_found_notes: string;
  notes: string;
  started_at: string | null;
  completed_at: string | null;
  approved_by: number | null;
  approved_at: string | null;
  created_at: string;
  work_date: string | null;
  shift_name: string;
  priority: string;
  due_at: string | null;
  submitted_at: string | null;
  inspection_score: number | null;
  inspection_notes: string;
  inspected_by: number | null;
  reclean_count: number;
  coverage_of: number | null;
};

export type ChecklistItem = {
  id: string;
  label_ar: string;
  label_en: string;
  done: boolean;
  done_at: string | null;
  done_by: number | null;
  required: boolean;
};

export const HK_TASK_TYPES = ['CHECKOUT_CLEAN', 'STAYOVER', 'DEEP_CLEAN', 'INSPECTION', 'TURNOVER', 'TOUCH_UP'] as const;
export const HK_TASK_STATUSES = ['PENDING', 'IN_PROGRESS', 'SUBMITTED', 'INSPECTED', 'READY', 'NEEDS_RECLEAN', 'CANCELLED', 'ON_HOLD'] as const;
export const OPEN_TASK_STATUSES = ['PENDING', 'IN_PROGRESS', 'SUBMITTED', 'NEEDS_RECLEAN', 'ON_HOLD'];

const HK_DEFAULTS: Record<string, string> = {
  hk_points_enabled: '1',
  hk_points_checkout_clean: '10',
  hk_points_stayover: '4',
  hk_points_deep_clean: '20',
  hk_points_turnover: '15',
  hk_points_touch_up: '3',
  hk_points_blocking_bonus: '5',
  hk_points_early_bonus: '2',
  hk_points_early_minutes: '30',
  hk_points_score_bonus: '3',
  hk_points_score_threshold: '90',
  hk_points_fail_penalty: '5',
  hk_points_late_penalty: '2',
  hk_points_cover_bonus: '3',
  hk_inspection_required: '1',
  hk_inspection_pass_score: '70',
  hk_max_rooms_per_housekeeper_per_shift: '12',
  hk_default_deadline_time: '14:00',
  hk_sla_minutes_turnover: '120',
  hk_require_clean_for_checkin: '1'
};

export type HkSettings = {
  pointsEnabled: boolean;
  pointsByType: Record<string, number>;
  blockingBonus: number;
  earlyBonus: number;
  earlyMinutes: number;
  scoreBonus: number;
  scoreThreshold: number;
  failPenalty: number;
  latePenalty: number;
  coverBonus: number;
  inspectionRequired: boolean;
  inspectionPassScore: number;
  maxRoomsPerShift: number;
  defaultDeadlineTime: string;
  slaMinutesTurnover: number;
  requireCleanForCheckin: boolean;
};

export function getHkSettings(db: DatabaseSync, propertyId: number): HkSettings {
  const get = (key: string): string => getSetting(db, propertyId, key, HK_DEFAULTS[key] ?? '');
  const num = (key: string): number => {
    const n = Number(get(key));
    return Number.isFinite(n) ? n : Number(HK_DEFAULTS[key] ?? 0);
  };
  return {
    pointsEnabled: get('hk_points_enabled') === '1',
    pointsByType: {
      CHECKOUT_CLEAN: num('hk_points_checkout_clean'),
      STAYOVER: num('hk_points_stayover'),
      DEEP_CLEAN: num('hk_points_deep_clean'),
      TURNOVER: num('hk_points_turnover'),
      TOUCH_UP: num('hk_points_touch_up'),
      INSPECTION: 0
    },
    blockingBonus: num('hk_points_blocking_bonus'),
    earlyBonus: num('hk_points_early_bonus'),
    earlyMinutes: num('hk_points_early_minutes'),
    scoreBonus: num('hk_points_score_bonus'),
    scoreThreshold: num('hk_points_score_threshold'),
    failPenalty: num('hk_points_fail_penalty'),
    latePenalty: num('hk_points_late_penalty'),
    coverBonus: num('hk_points_cover_bonus'),
    inspectionRequired: get('hk_inspection_required') === '1',
    inspectionPassScore: num('hk_inspection_pass_score'),
    maxRoomsPerShift: num('hk_max_rooms_per_housekeeper_per_shift'),
    defaultDeadlineTime: get('hk_default_deadline_time') || '14:00',
    slaMinutesTurnover: num('hk_sla_minutes_turnover'),
    requireCleanForCheckin: get('hk_require_clean_for_checkin') === '1'
  };
}

/** All hk_* keys with their defaults, for the settings UI. */
export function getHkSettingsRaw(db: DatabaseSync, propertyId: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(HK_DEFAULTS)) out[k] = getSetting(db, propertyId, k, HK_DEFAULTS[k]);
  return out;
}

// ---------- checklist ----------

export function normalizeChecklist(raw: string | null | undefined): ChecklistItem[] {
  let parsed: unknown = [];
  try {
    parsed = raw ? JSON.parse(raw) : [];
  } catch {
    parsed = [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map((it: Record<string, unknown>, i: number) => ({
    id: String(it.id ?? `item-${i + 1}`),
    label_ar: String(it.label_ar ?? it.item ?? it.label ?? ''),
    label_en: String(it.label_en ?? ''),
    done: Boolean(it.done),
    done_at: (it.done_at as string) || null,
    done_by: it.done_by !== undefined && it.done_by !== null ? Number(it.done_by) : null,
    required: it.required !== undefined ? Boolean(it.required) : true
  }));
}

export function checklistProgress(items: ChecklistItem[]): {
  done: number;
  total: number;
  requiredDone: number;
  requiredTotal: number;
  allRequiredDone: boolean;
} {
  const total = items.length;
  const done = items.filter((i) => i.done).length;
  const req = items.filter((i) => i.required);
  const requiredDone = req.filter((i) => i.done).length;
  return { done, total, requiredDone, requiredTotal: req.length, allRequiredDone: req.every((i) => i.done) };
}

export function getChecklistTemplate(db: DatabaseSync, propertyId: number, taskType: string): ChecklistItem[] {
  const rows = db
    .prepare(
      `SELECT item_label_ar, item_label_en, is_required, sort_order
       FROM housekeeping_checklist_templates
       WHERE property_id = ? AND task_type = ? AND is_active = 1
       ORDER BY sort_order ASC, id ASC`
    )
    .all(propertyId, taskType) as Array<{ item_label_ar: string; item_label_en: string; is_required: number; sort_order: number }>;
  if (rows.length === 0) {
    // Fallback to the seed 3-item checkout checklist (never empty).
    return [
      { id: 'item-1', label_ar: 'تغيير الملاءات', label_en: 'Change bed linen', done: false, done_at: null, done_by: null, required: true },
      { id: 'item-2', label_ar: 'تعقيم الحمام', label_en: 'Sanitise bathroom', done: false, done_at: null, done_by: null, required: true },
      { id: 'item-3', label_ar: 'فحص المفقودات', label_en: 'Check for lost items', done: false, done_at: null, done_by: null, required: true }
    ];
  }
  return rows.map((r, i) => ({
    id: `tpl-${i + 1}`,
    label_ar: r.item_label_ar,
    label_en: r.item_label_en || '',
    done: false,
    done_at: null,
    done_by: null,
    required: r.is_required === 1
  }));
}

// ---------- people: housekeepers, attendance, employee resolution ----------

export type HousekeeperRow = {
  employee_id: number | null;
  user_id: number | null;
  full_name: string;
  shift_name: string;
  room_floor_id?: number | null;
};

/**
 * Housekeepers = active employees in the housekeeping department, or
 * users holding the HOUSEKEEPING_STAFF role. Each row carries the user
 * id (for assignment) and the employee id (for the points ledger).
 */
export function listHousekeepers(db: DatabaseSync, propertyId: number): HousekeeperRow[] {
  const rows = db
    .prepare(
      `SELECT e.id AS employee_id, e.user_id AS user_id, e.full_name, e.shift_name
       FROM employees e
       WHERE e.property_id = ? AND e.is_active = 1
         AND (e.department LIKE '%نظافة%' OR e.department LIKE '%housekeeping%'
              OR e.user_id IN (SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'HOUSEKEEPING_STAFF'))
       ORDER BY e.full_name`
    )
    .all(propertyId) as HousekeeperRow[];
  const seenUsers = new Set(rows.map((r) => r.user_id));
  // Role holders without an employee row still count as housekeepers.
  const extra = db
    .prepare(
      `SELECT NULL AS employee_id, u.id AS user_id, u.full_name, 'MORNING' AS shift_name
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.property_id = ? AND r.code = 'HOUSEKEEPING_STAFF' AND u.is_active = 1`
    )
    .all(propertyId) as HousekeeperRow[];
  for (const e of extra) {
    if (e.user_id !== null && !seenUsers.has(e.user_id)) rows.push(e);
  }
  return rows;
}

/** Attendance state for one housekeeper on one date: PRESENT/LATE/ABSENT/LEAVE. */
export function attendanceStatusFor(
  db: DatabaseSync,
  propertyId: number,
  employeeId: number | null,
  userId: number | null,
  workDate: string
): string {
  if (employeeId !== null) {
    const att = db
      .prepare('SELECT status FROM attendance_logs WHERE property_id = ? AND employee_id = ? AND work_date = ?')
      .get(propertyId, employeeId, workDate) as { status: string } | undefined;
    if (att) return att.status;
    const leave = db
      .prepare(
        `SELECT 1 FROM leave_requests WHERE property_id = ? AND employee_id = ? AND status = 'APPROVED'
         AND start_date <= ? AND end_date >= ? LIMIT 1`
      )
      .get(propertyId, employeeId, workDate, workDate);
    if (leave) return 'LEAVE';
  }
  void userId;
  return 'PRESENT';
}

/** The ledger needs an employee_id; auto-create a minimal employee row for a user who has none. */
export function resolveEmployeeId(db: DatabaseSync, propertyId: number, userId: number): number {
  const row = db.prepare('SELECT id FROM employees WHERE property_id = ? AND user_id = ?').get(propertyId, userId) as
    | { id: number }
    | undefined;
  if (row) return row.id;
  const user = db.prepare('SELECT full_name FROM users WHERE id = ?').get(userId) as { full_name: string } | undefined;
  const code = `EMP-HK-${userId}`;
  const ins = db.prepare(
    `INSERT INTO employees (property_id, employee_code, user_id, full_name, department, job_title, phone, hire_date, base_salary, shift_name)
     VALUES (?, ?, ?, ?, 'النظافة', 'عامل نظافة', '', ?, 0, 'MORNING')`
  );
  const r = ins.run(propertyId, code, userId, user?.full_name || `User ${userId}`, formatDateISO());
  return Number(r.lastInsertRowid);
}

// ---------- priority / due / blocking ----------

export type ArrivalInfo = {
  hasArrivalToday: boolean;
  isVip: boolean;
  earlyRequested: boolean;
  earlyTime: string | null;
  guestName: string | null;
  checkInTime: string;
};

/** Arrival context for a room today: drives priority, due_at and the blocking flag. */
export function arrivalInfoForRoom(db: DatabaseSync, propertyId: number, roomId: number, workDate: string): ArrivalInfo {
  const row = db
    .prepare(
      `SELECT s.early_check_in_requested, s.early_check_in_time, g.full_name_ar, g.vip_level, p.check_in_time
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       JOIN properties p ON p.id = s.property_id
       WHERE s.property_id = ? AND s.room_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED'
       ORDER BY s.id ASC LIMIT 1`
    )
    .get(propertyId, roomId, workDate) as
    | { early_check_in_requested: number; early_check_in_time: string | null; full_name_ar: string; vip_level: number | null; check_in_time: string }
    | undefined;
  if (!row) {
    const prop = db.prepare('SELECT check_in_time FROM properties WHERE id = ?').get(propertyId) as { check_in_time: string } | undefined;
    return { hasArrivalToday: false, isVip: false, earlyRequested: false, earlyTime: null, guestName: null, checkInTime: prop?.check_in_time || '14:00' };
  }
  return {
    hasArrivalToday: true,
    isVip: Number(row.vip_level || 0) > 0,
    earlyRequested: row.early_check_in_requested === 1,
    earlyTime: row.early_check_in_time,
    guestName: row.full_name_ar,
    checkInTime: row.check_in_time || '14:00'
  };
}

export function derivePriority(db: DatabaseSync, propertyId: number, roomId: number, taskType: string, workDate: string): string {
  const info = arrivalInfoForRoom(db, propertyId, roomId, workDate);
  if (info.hasArrivalToday || info.earlyRequested) return 'HIGH';
  if (taskType === 'TURNOVER') return 'HIGH';
  if (taskType === 'DEEP_CLEAN' || taskType === 'STAYOVER') return 'LOW';
  // Checked out today with no arrival: sellable stock for walk-ins.
  const co = db
    .prepare(`SELECT 1 FROM stays WHERE property_id = ? AND room_id = ? AND check_out_date = ? AND status = 'CHECKED_OUT' LIMIT 1`)
    .get(propertyId, roomId, workDate);
  return co ? 'MEDIUM' : 'LOW';
}

/** due_at 'YYYY-MM-DD HH:MM': turnover = arrival time − SLA; else the default deadline time. */
export function deriveDueAt(db: DatabaseSync, propertyId: number, roomId: number, taskType: string, workDate: string): string {
  const settings = getHkSettings(db, propertyId);
  if (taskType === 'TURNOVER') {
    const info = arrivalInfoForRoom(db, propertyId, roomId, workDate);
    const [h, m] = (info.earlyTime || info.checkInTime || '14:00').split(':').map(Number);
    const totalMin = h * 60 + m - settings.slaMinutesTurnover;
    const hh = String(Math.max(0, Math.floor(totalMin / 60))).padStart(2, '0');
    const mm = String(Math.max(0, totalMin % 60)).padStart(2, '0');
    return `${workDate} ${hh}:${mm}`;
  }
  return `${workDate} ${settings.defaultDeadlineTime}`;
}

/** Is this room blocking an arrival today (arrival + hk not ready)? */
export function isBlockingArrival(db: DatabaseSync, propertyId: number, roomId: number, workDate: string): boolean {
  const info = arrivalInfoForRoom(db, propertyId, roomId, workDate);
  if (!info.hasArrivalToday) return false;
  const room = db.prepare('SELECT hk_status FROM rooms WHERE id = ? AND property_id = ?').get(roomId, propertyId) as
    | { hk_status: string }
    | undefined;
  return room ? ['DIRTY', 'CLEANING', 'INSPECTED'].includes(room.hk_status) : false;
}

// ---------- state machine ----------

type Actor = { id: number; permissions: string[] };

const ALLOWED: Record<string, string[]> = {
  PENDING: ['IN_PROGRESS', 'CANCELLED', 'ON_HOLD'],
  IN_PROGRESS: ['SUBMITTED', 'CANCELLED', 'ON_HOLD'],
  SUBMITTED: ['INSPECTED', 'NEEDS_RECLEAN', 'CANCELLED', 'READY'], // READY only when inspection is off (§5.2)
  INSPECTED: ['READY', 'NEEDS_RECLEAN', 'CANCELLED'],
  NEEDS_RECLEAN: ['IN_PROGRESS', 'CANCELLED', 'ON_HOLD'],
  ON_HOLD: ['PENDING', 'CANCELLED'],
  READY: [],
  CANCELLED: []
};

export function validateTransition(
  task: HkTaskRow,
  to: string,
  actor: Actor,
  opts: { score?: number | null; inspectionRequired?: boolean } = {}
): string | null {
  const allowed = ALLOWED[task.status] || [];
  if (!allowed.includes(to)) return `INVALID_TASK_TRANSITION: ${task.status} -> ${to}`;
  // Direct SUBMITTED -> READY exists only for small hotels that skip
  // inspection (hk_inspection_required = 0); otherwise the inspector
  // must pass through INSPECTED first.
  if (to === 'READY' && task.status === 'SUBMITTED' && opts.inspectionRequired !== false) {
    return 'INSPECTION_REQUIRED_BEFORE_READY';
  }
  const isAssignee = task.assigned_to === actor.id;
  const canAssign = actor.permissions.includes('housekeeping.assign') || actor.permissions.includes('housekeeping.operate');
  const canInspect = actor.permissions.includes('housekeeping.inspect');
  switch (to) {
    case 'IN_PROGRESS':
      if (task.status === 'NEEDS_RECLEAN') {
        if (!isAssignee && !canAssign) return 'ONLY_ASSIGNEE_CAN_RECLEAN';
        return null;
      }
      if (!isAssignee && !canAssign) return 'ONLY_ASSIGNEE_CAN_START';
      return null;
    case 'SUBMITTED':
      if (!isAssignee && !canAssign) return 'ONLY_ASSIGNEE_CAN_SUBMIT';
      return null;
    case 'INSPECTED':
    case 'NEEDS_RECLEAN':
      // Inspection is a separate role and NEVER self-approved.
      if (!canInspect) return 'INSPECT_PERMISSION_REQUIRED';
      if (isAssignee) return 'INSPECTOR_CANNOT_BE_ASSIGNEE';
      if (to === 'INSPECTED' && (opts.score === undefined || opts.score === null)) return 'INSPECTION_SCORE_REQUIRED';
      return null;
    case 'READY':
      if (task.status === 'SUBMITTED' && opts.inspectionRequired === false) {
        // Inspection off: the assignee's submit goes straight to READY.
        if (!isAssignee && !canAssign) return 'ONLY_ASSIGNEE_CAN_SUBMIT';
        return null;
      }
      if (!canInspect && !canAssign) return 'INSPECT_PERMISSION_REQUIRED';
      if (isAssignee && !canInspect) return 'INSPECTOR_CANNOT_BE_ASSIGNEE';
      return null;
    case 'CANCELLED':
    case 'ON_HOLD':
      if (!canAssign) return 'ASSIGN_PERMISSION_REQUIRED';
      return null;
    default:
      return null;
  }
}

function logHistory(db: DatabaseSync, propertyId: number, task: HkTaskRow, to: string, actorId: number, note = '', score: number | null = null): void {
  db.prepare(
    `INSERT INTO housekeeping_task_history (property_id, task_id, old_status, new_status, actor_id, note, score)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(propertyId, task.id, task.status, to, actorId, note, score);
}

function setRoomHk(db: DatabaseSync, roomId: number, hkStatus: string): void {
  db.prepare('UPDATE rooms SET hk_status = ? WHERE id = ?').run(hkStatus, roomId);
}

function insertLedger(
  db: DatabaseSync,
  propertyId: number,
  employeeId: number,
  userId: number | null,
  taskId: number | null,
  eventType: string,
  points: number,
  periodDay: string,
  snapshot: Record<string, unknown>,
  createdBy: number
): void {
  db.prepare(
    `INSERT INTO housekeeping_points_ledger (property_id, employee_id, user_id, task_id, event_type, points, period_day, settings_snapshot, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(propertyId, employeeId, userId, taskId, eventType, points, periodDay, JSON.stringify(snapshot), createdBy);
}

/**
 * Checklist share per person: items ticked by each user id.
 * Returns [{ userId, share }] where share sums to 1 over ticked items.
 */
export function checklistShares(items: ChecklistItem[]): Array<{ userId: number; share: number }> {
  const done = items.filter((i) => i.done && i.done_by !== null);
  if (done.length === 0) return [];
  const counts = new Map<number, number>();
  for (const it of done) counts.set(it.done_by as number, (counts.get(it.done_by as number) || 0) + 1);
  return [...counts.entries()].map(([userId, c]) => ({ userId, share: c / done.length }));
}

/**
 * Award points when a task reaches READY after a passed inspection.
 * Base + bonuses split by checklist share (two people finishing one
 * room split the base); the cover bonus goes to the cover only.
 * Late penalty applies when READY lands after due_at.
 */
export function awardPointsForReady(
  db: DatabaseSync,
  propertyId: number,
  task: HkTaskRow,
  actorId: number,
  opts: { wasBlocking: boolean; finishedAt: string }
): void {
  const settings = getHkSettings(db, propertyId);
  if (!settings.pointsEnabled) return;
  const items = normalizeChecklist(task.checklist_json);
  const shares = checklistShares(items);
  // Fall back to the assignee when nobody ticked items (e.g. legacy tasks).
  const earners = shares.length > 0 ? shares : task.assigned_to ? [{ userId: task.assigned_to, share: 1 }] : [];
  if (earners.length === 0) return;
  const base = settings.pointsByType[task.task_type] ?? 0;
  const day = (opts.finishedAt || formatDateISO()).slice(0, 10);
  const snapshot = {
    base: settings.pointsByType,
    blockingBonus: settings.blockingBonus,
    earlyBonus: settings.earlyBonus,
    earlyMinutes: settings.earlyMinutes,
    scoreBonus: settings.scoreBonus,
    scoreThreshold: settings.scoreThreshold,
    latePenalty: settings.latePenalty,
    coverBonus: settings.coverBonus
  };
  let blocking = 0;
  let early = 0;
  let scoreBonus = 0;
  if (opts.wasBlocking && settings.blockingBonus) blocking = settings.blockingBonus;
  if (task.due_at) {
    const dueMs = Date.parse(task.due_at.replace(' ', 'T') + ':00');
    const finMs = Date.parse(opts.finishedAt.replace(' ', 'T'));
    if (Number.isFinite(dueMs) && Number.isFinite(finMs)) {
      if (finMs <= dueMs - settings.earlyMinutes * 60_000) early = settings.earlyBonus;
      // Late penalty: split like the base, stored per earner below.
    }
  }
  if (task.inspection_score !== null && task.inspection_score >= settings.scoreThreshold) scoreBonus = settings.scoreBonus;
  const late = task.due_at && Date.parse(opts.finishedAt.replace(' ', 'T')) > Date.parse(task.due_at.replace(' ', 'T') + ':00')
    ? settings.latePenalty
    : 0;

  for (const e of earners) {
    const empId = resolveEmployeeId(db, propertyId, e.userId);
    const baseShare = Math.round(base * e.share);
    if (baseShare !== 0) insertLedger(db, propertyId, empId, e.userId, task.id, 'CLEAN_BASE', baseShare, day, snapshot, actorId);
    if (blocking) insertLedger(db, propertyId, empId, e.userId, task.id, 'BONUS_BLOCKING', Math.round(blocking * e.share), day, snapshot, actorId);
    if (early) insertLedger(db, propertyId, empId, e.userId, task.id, 'BONUS_EARLY', Math.round(early * e.share), day, snapshot, actorId);
    if (scoreBonus) insertLedger(db, propertyId, empId, e.userId, task.id, 'BONUS_SCORE', Math.round(scoreBonus * e.share), day, snapshot, actorId);
    if (late) insertLedger(db, propertyId, empId, e.userId, task.id, 'PENALTY_LATE', -Math.round(late * e.share), day, snapshot, actorId);
  }
  // Cover bonus: only the cover (the assignee at READY when the task was a cover).
  if (task.coverage_of !== null && task.assigned_to) {
    const empId = resolveEmployeeId(db, propertyId, task.assigned_to);
    insertLedger(db, propertyId, empId, task.assigned_to, task.id, 'BONUS_COVER', settings.coverBonus, day, snapshot, actorId);
  }
}

/**
 * Apply one validated transition. Drives the room hk_status, stamps
 * timestamps, writes history, fires notifications and (on READY)
 * awards points. Caller must already hold the DB transaction.
 */
export function applyTaskTransition(
  db: DatabaseSync,
  propertyId: number,
  task: HkTaskRow,
  to: string,
  actor: Actor,
  opts: { score?: number | null; note?: string; now?: string } = {}
): HkTaskRow {
  const now = opts.now || new Date().toISOString().slice(0, 19).replace('T', ' ');
  const settings = getHkSettings(db, propertyId);
  const err = validateTransition(task, to, actor, { ...opts, inspectionRequired: settings.inspectionRequired });
  if (err) throw new ReservationError(err, err, 409);

  // Submit requires every REQUIRED checklist item ticked.
  if (to === 'SUBMITTED') {
    const prog = checklistProgress(normalizeChecklist(task.checklist_json));
    if (!prog.allRequiredDone) {
      throw new ReservationError('CHECKLIST_INCOMPLETE', `Checklist incomplete: ${prog.requiredDone}/${prog.requiredTotal} required items done`, 409);
    }
  }
  // Fail (NEEDS_RECLEAN): score below the pass threshold, or explicit fail.
  if (to === 'NEEDS_RECLEAN') {
    const score = opts.score;
    if (score !== undefined && score !== null && score >= settings.inspectionPassScore) {
      throw new ReservationError('SCORE_PASSES', `Score ${score} meets the pass threshold ${settings.inspectionPassScore} — use INSPECTED`, 409);
    }
  }
  if (to === 'INSPECTED') {
    const score = opts.score;
    if (score !== null && score !== undefined && score < settings.inspectionPassScore) {
      throw new ReservationError('SCORE_FAILS', `Score ${score} is below the pass threshold ${settings.inspectionPassScore} — use NEEDS_RECLEAN`, 409);
    }
  }

  logHistory(db, propertyId, task, to, actor.id, opts.note || '', opts.score ?? null);

  const wasBlocking = isBlockingArrival(db, propertyId, task.room_id, task.work_date || formatDateISO());
  const sets: string[] = ['status = ?'];
  const vals: Array<string | number | null> = [to];
  if (to === 'IN_PROGRESS') {
    sets.push("started_at = COALESCE(started_at, datetime('now'))");
    if (task.status === 'NEEDS_RECLEAN') {
      sets.push('reclean_count = reclean_count + 1');
    }
  }
  if (to === 'SUBMITTED') sets.push("submitted_at = datetime('now')");
  if (to === 'INSPECTED' || to === 'NEEDS_RECLEAN') {
    sets.push('inspection_score = ?', 'inspection_notes = ?', 'inspected_by = ?');
    vals.push(opts.score ?? null, opts.note || '', actor.id);
  }
  if (to === 'INSPECTED') sets.push("completed_at = datetime('now')");
  if (to === 'READY') {
    sets.push("completed_at = datetime('now')", 'approved_by = ?', "approved_at = datetime('now')");
    vals.push(actor.id);
  }
  db.prepare(`UPDATE housekeeping_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals, task.id);

  // Room coupling (the task machine drives hk_status).
  if (to === 'IN_PROGRESS') setRoomHk(db, task.room_id, 'CLEANING');
  else if (to === 'SUBMITTED') setRoomHk(db, task.room_id, 'INSPECTED');
  else if (to === 'NEEDS_RECLEAN') setRoomHk(db, task.room_id, 'DIRTY');
  else if (to === 'INSPECTED') setRoomHk(db, task.room_id, 'INSPECTED');
  else if (to === 'READY') {
    setRoomHk(db, task.room_id, 'READY');
    db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status IN ('DIRTY','CLEANING')").run(task.room_id);
  }

  const updated = db.prepare('SELECT * FROM housekeeping_tasks WHERE id = ?').get(task.id) as HkTaskRow;

  // Fail penalty: −5 to the cleaner who submitted it (never hidden).
  if (to === 'NEEDS_RECLEAN' && settings.pointsEnabled && task.assigned_to) {
    const empId = resolveEmployeeId(db, propertyId, task.assigned_to);
    insertLedger(db, propertyId, empId, task.assigned_to, task.id, 'PENALTY_FAIL', -settings.failPenalty, (now || formatDateISO()).slice(0, 10), { failPenalty: settings.failPenalty }, actor.id);
  }

  // Points on READY (after a passed inspection — INSPECTED is the only
  // path here; auto-READY when inspection is off goes SUBMITTED->READY).
  if (to === 'READY') {
    awardPointsForReady(db, propertyId, updated, actor.id, { wasBlocking, finishedAt: now });
  }

  // Notifications.
  const room = db.prepare('SELECT room_number FROM rooms WHERE id = ?').get(task.room_id) as { room_number: string } | undefined;
  const rn = room?.room_number || String(task.room_id);
  if (to === 'SUBMITTED') {
    emitNotification(db, {
      propertyId,
      type: 'HOUSEKEEPING',
      audience: { roleCode: 'HOUSEKEEPING_STAFF' },
      titleAr: `غرفة ${rn} بانتظار الفحص`,
      titleEn: `Room ${rn} awaiting inspection`,
      bodyAr: `تم إرسال غرفة ${rn} للفحص بعد اكتمال التنظيف`,
      bodyEn: `Room ${rn} submitted for inspection`,
      linkRoute: '/housekeeping',
      entityType: 'ROOM',
      entityId: task.room_id,
      data: { taskId: task.id, roomNumber: rn },
      dedupKey: `HK_SUBMIT:${task.id}`
    });
  } else if (to === 'NEEDS_RECLEAN') {
    emitNotification(db, {
      propertyId,
      type: 'HOUSEKEEPING',
      audience: { roleCode: 'HOUSEKEEPING_STAFF' },
      titleAr: `غرفة ${rn} تحتاج إعادة تنظيف`,
      titleEn: `Room ${rn} needs re-clean`,
      bodyAr: opts.note || `الفحص لم يجتز — غرفة ${rn}`,
      bodyEn: `Inspection failed — room ${rn}`,
      linkRoute: '/housekeeping',
      entityType: 'ROOM',
      entityId: task.room_id,
      data: { taskId: task.id, roomNumber: rn },
      dedupKey: `HK_RECLEAN:${task.id}:${updated.reclean_count}`
    });
  } else if (to === 'READY' && wasBlocking) {
    emitNotification(db, {
      propertyId,
      type: 'HOUSEKEEPING',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: `غرفة ${rn} جاهزة — وصول اليوم`,
      titleEn: `Room ${rn} ready — arrival today`,
      bodyAr: `غرفة ${rn} أصبحت جاهزة لوصول اليوم`,
      bodyEn: `Room ${rn} is ready for today's arrival`,
      linkRoute: '/housekeeping',
      entityType: 'ROOM',
      entityId: task.room_id,
      data: { taskId: task.id, roomNumber: rn },
      dedupKey: `HK_READY:${task.id}`
    });
  }
  return updated;
}

// ---------- day board ----------

/**
 * Build today's tasks (idempotent — never duplicates an open task):
 * - TURNOVER / CHECKOUT_CLEAN for every room checked out today
 *   (TURNOVER when an arrival is due into that room today).
 * - STAYOVER for every occupied room whose stay continues past today.
 * Returns { created, skipped }.
 */
export function buildDayBoard(db: DatabaseSync, propertyId: number, workDate: string): { created: number; skipped: number; tasks: HkTaskRow[] } {
  const created: HkTaskRow[] = [];
  let skipped = 0;
  const hasOpen = (roomId: number, type?: string): boolean => {
    const row = db
      .prepare(
        `SELECT 1 FROM housekeeping_tasks WHERE property_id = ? AND room_id = ?
         AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
         ${type ? 'AND task_type = ?' : ''} LIMIT 1`
      )
      .get(propertyId, roomId, ...(type ? [type] : []));
    return Boolean(row);
  };
  const createTask = (roomId: number, stayId: number | null, type: string): HkTaskRow => {
    const items = getChecklistTemplate(db, propertyId, type);
    const priority = derivePriority(db, propertyId, roomId, type, workDate);
    const dueAt = deriveDueAt(db, propertyId, roomId, type, workDate);
    const ins = db.prepare(
      `INSERT INTO housekeeping_tasks (property_id, room_id, stay_id, task_type, status, checklist_json, notes, work_date, priority, due_at)
       VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
    );
    const id = Number(
      ins.run(propertyId, roomId, stayId, type, JSON.stringify(items), '', workDate, priority, dueAt).lastInsertRowid
    );
    return db.prepare('SELECT * FROM housekeeping_tasks WHERE id = ?').get(id) as HkTaskRow;
  };

  // Check-outs today -> checkout clean / turnover.
  const checkouts = db
    .prepare(
      `SELECT DISTINCT s.room_id, s.id AS stay_id FROM stays s
       WHERE s.property_id = ? AND s.check_out_date = ? AND s.status = 'CHECKED_OUT'`
    )
    .all(propertyId, workDate) as Array<{ room_id: number; stay_id: number }>;
  for (const co of checkouts) {
    if (hasOpen(co.room_id)) {
      skipped++;
      continue;
    }
    const info = arrivalInfoForRoom(db, propertyId, co.room_id, workDate);
    created.push(createTask(co.room_id, co.stay_id, info.hasArrivalToday ? 'TURNOVER' : 'CHECKOUT_CLEAN'));
  }

  // Occupied continuing stays -> stayover service.
  const stayovers = db
    .prepare(
      `SELECT DISTINCT s.room_id, s.id AS stay_id FROM stays s
       WHERE s.property_id = ? AND s.status = 'CHECKED_IN' AND s.check_out_date > ?`
    )
    .all(propertyId, workDate) as Array<{ room_id: number; stay_id: number }>;
  for (const sv of stayovers) {
    if (hasOpen(sv.room_id, 'STAYOVER')) {
      skipped++;
      continue;
    }
    // A room with an open checkout/turnover task is not stayover-serviced.
    if (hasOpen(sv.room_id)) {
      skipped++;
      continue;
    }
    created.push(createTask(sv.room_id, sv.stay_id, 'STAYOVER'));
  }
  return { created: created.length, skipped, tasks: created };
}

// ---------- assignment & coverage suggestions ----------

export type AssignSuggestion = { taskId: number; roomNumber: string; userId: number; userName: string; newLoad: number; reason: string };

function openLoads(db: DatabaseSync, propertyId: number, workDate: string): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT assigned_to, COUNT(*) AS c FROM housekeeping_tasks
       WHERE property_id = ? AND work_date = ? AND assigned_to IS NOT NULL
         AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
       GROUP BY assigned_to`
    )
    .all(propertyId, workDate) as Array<{ assigned_to: number; c: number }>;
  return new Map(rows.map((r) => [r.assigned_to, r.c]));
}

function pointsToday(db: DatabaseSync, propertyId: number, workDate: string): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT user_id, COALESCE(SUM(points),0) AS p FROM housekeeping_points_ledger
       WHERE property_id = ? AND period_day = ? AND user_id IS NOT NULL GROUP BY user_id`
    )
    .all(propertyId, workDate) as Array<{ user_id: number; p: number }>;
  return new Map(rows.map((r) => [r.user_id, r.p]));
}

/**
 * Auto-suggest assignment (design §5.3): exclude absent/on-leave;
 * rooms by priority desc then due asc; deal one by one to the
 * least-loaded housekeeper, preferring the one who already owns that
 * floor; never exceed hk_max_rooms_per_housekeeper_per_shift unless
 * no candidate has capacity (then flag it).
 */
export function suggestAssignment(
  db: DatabaseSync,
  propertyId: number,
  taskIds: number[],
  workDate: string
): { suggestions: AssignSuggestion[]; unassigned: Array<{ taskId: number; roomNumber: string; reason: string }> } {
  const settings = getHkSettings(db, propertyId);
  const keepers = listHousekeepers(db, propertyId).filter((k) => k.user_id !== null);
  const present = keepers.filter(
    (k) => attendanceStatusFor(db, propertyId, k.employee_id, k.user_id, workDate) === 'PRESENT' || attendanceStatusFor(db, propertyId, k.employee_id, k.user_id, workDate) === 'LATE'
  );
  const tasks = db
    .prepare(
      `SELECT ht.*, r.room_number, r.floor_id FROM housekeeping_tasks ht JOIN rooms r ON r.id = ht.room_id
       WHERE ht.property_id = ? AND ht.id IN (${taskIds.map(() => '?').join(',') || 'NULL'})`
    )
    .all(propertyId, ...taskIds) as Array<HkTaskRow & { room_number: string; floor_id: number | null }>;
  const prioRank: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  tasks.sort((a, b) => prioRank[a.priority] - prioRank[b.priority] || String(a.due_at || '').localeCompare(String(b.due_at || '')));

  const loads = openLoads(db, propertyId, workDate);
  const pts = pointsToday(db, propertyId, workDate);
  // Floors each housekeeper already owns today.
  const ownedFloors = new Map<number, Set<number>>();
  const owned = db
    .prepare(
      `SELECT ht.assigned_to, r.floor_id FROM housekeeping_tasks ht JOIN rooms r ON r.id = ht.room_id
       WHERE ht.property_id = ? AND ht.work_date = ? AND ht.assigned_to IS NOT NULL
         AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    )
    .all(propertyId, workDate) as Array<{ assigned_to: number; floor_id: number | null }>;
  for (const o of owned) {
    if (o.floor_id === null) continue;
    if (!ownedFloors.has(o.assigned_to)) ownedFloors.set(o.assigned_to, new Set());
    ownedFloors.get(o.assigned_to)!.add(o.floor_id);
  }

  const suggestions: AssignSuggestion[] = [];
  const unassigned: Array<{ taskId: number; roomNumber: string; reason: string }> = [];
  for (const t of tasks) {
    const withCapacity = present.filter((k) => (loads.get(k.user_id as number) || 0) < settings.maxRoomsPerShift);
    const pool = withCapacity.length > 0 ? withCapacity : present;
    if (pool.length === 0) {
      unassigned.push({ taskId: t.id, roomNumber: t.room_number, reason: 'لا يوجد عامل نظافة حاضر اليوم' });
      continue;
    }
    // Same floor first, then fewest rooms, then fewest points today.
    const sameFloor = t.floor_id !== null ? pool.filter((k) => ownedFloors.get(k.user_id as number)?.has(t.floor_id as number)) : [];
    const candidates = sameFloor.length > 0 ? sameFloor : pool;
    candidates.sort((a, b) => {
      const la = loads.get(a.user_id as number) || 0;
      const lb = loads.get(b.user_id as number) || 0;
      if (la !== lb) return la - lb;
      return (pts.get(a.user_id as number) || 0) - (pts.get(b.user_id as number) || 0);
    });
    const pick = candidates[0];
    const newLoad = (loads.get(pick.user_id as number) || 0) + 1;
    loads.set(pick.user_id as number, newLoad);
    if (!ownedFloors.has(pick.user_id as number)) ownedFloors.set(pick.user_id as number, new Set());
    if (t.floor_id !== null) ownedFloors.get(pick.user_id as number)!.add(t.floor_id);
    suggestions.push({
      taskId: t.id,
      roomNumber: t.room_number,
      userId: pick.user_id as number,
      userName: pick.full_name,
      newLoad,
      reason:
        (sameFloor.length > 0 ? 'نفس الدور' : 'أقل عبء') +
        (withCapacity.length === 0 ? ' — فوق السعة القصوى' : '')
    });
  }
  return { suggestions, unassigned };
}

/**
 * Coverage suggestion (design §5.4): the absent person's open tasks,
 * split across present housekeepers — same floor first, then fewest
 * rooms, tie-break fewest points this week. Returns the preview list;
 * the caller confirms it (assign endpoint with coverageOf).
 */
export function suggestCoverage(
  db: DatabaseSync,
  propertyId: number,
  absentUserId: number,
  workDate: string
): { absentName: string; suggestions: AssignSuggestion[]; uncovered: Array<{ taskId: number; roomNumber: string; reason: string }> } {
  const absent = db.prepare('SELECT full_name FROM users WHERE id = ?').get(absentUserId) as { full_name: string } | undefined;
  const openTasks = db
    .prepare(
      `SELECT ht.id FROM housekeeping_tasks ht
       WHERE ht.property_id = ? AND ht.assigned_to = ? AND ht.work_date = ?
         AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    )
    .all(propertyId, absentUserId, workDate) as Array<{ id: number }>;
  const { suggestions, unassigned } = suggestAssignment(db, propertyId, openTasks.map((t) => t.id), workDate);
  return { absentName: absent?.full_name || `User ${absentUserId}`, suggestions, uncovered: unassigned };
}

// ---------- leaderboard ----------

export function leaderboard(
  db: DatabaseSync,
  propertyId: number,
  period: 'day' | 'week' | 'month',
  refDate: string
): Array<{
  employee_id: number;
  user_id: number | null;
  full_name: string;
  points: number;
  rooms_completed: number;
  avg_score: number | null;
  breakdown: Record<string, number>;
}> {
  let start = refDate;
  if (period === 'week') {
    const d = new Date(refDate + 'T00:00:00Z');
    const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
    d.setUTCDate(d.getUTCDate() - dow);
    start = d.toISOString().slice(0, 10);
  } else if (period === 'month') {
    start = refDate.slice(0, 7) + '-01';
  }
  const rows = db
    .prepare(
      `SELECT l.employee_id, l.user_id, e.full_name,
              COALESCE(SUM(l.points), 0) AS points,
              SUM(CASE WHEN l.event_type = 'CLEAN_BASE' THEN 1 ELSE 0 END) AS rooms_completed,
              l.event_type, COALESCE(SUM(l.points), 0) AS ev_points
       FROM housekeeping_points_ledger l
       JOIN employees e ON e.id = l.employee_id
       WHERE l.property_id = ? AND l.period_day >= ? AND l.period_day <= ?
       GROUP BY l.employee_id, l.user_id, e.full_name, l.event_type
       ORDER BY points DESC`
    )
    .all(propertyId, start, refDate) as Array<{
    employee_id: number;
    user_id: number | null;
    full_name: string;
    points: number;
    rooms_completed: number;
    event_type: string;
    ev_points: number;
  }>;
  const byEmp = new Map<number, { employee_id: number; user_id: number | null; full_name: string; points: number; rooms_completed: number; breakdown: Record<string, number> }>();
  for (const r of rows) {
    let e = byEmp.get(r.employee_id);
    if (!e) {
      e = { employee_id: r.employee_id, user_id: r.user_id, full_name: r.full_name, points: 0, rooms_completed: 0, breakdown: {} };
      byEmp.set(r.employee_id, e);
    }
    e.points += r.ev_points;
    e.rooms_completed += r.rooms_completed;
    e.breakdown[r.event_type] = (e.breakdown[r.event_type] || 0) + r.ev_points;
  }
  const out = [...byEmp.values()];
  for (const e of out) {
    const sc = db
      .prepare(
        `SELECT AVG(inspection_score) AS avg FROM housekeeping_tasks
         WHERE property_id = ? AND assigned_to = ? AND status = 'READY'
           AND inspection_score IS NOT NULL AND date(completed_at) >= ? AND date(completed_at) <= ?`
      )
      .get(propertyId, e.user_id, start, refDate) as { avg: number | null };
    (e as unknown as { avg_score: number | null }).avg_score = sc.avg !== null ? Math.round(sc.avg * 10) / 10 : null;
  }
  out.sort((a, b) => b.points - a.points);
  return out as Array<{
    employee_id: number;
    user_id: number | null;
    full_name: string;
    points: number;
    rooms_completed: number;
    avg_score: number | null;
    breakdown: Record<string, number>;
  }>;
}
