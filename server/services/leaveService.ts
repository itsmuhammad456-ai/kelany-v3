import { type AuthUser } from '../middleware/auth.ts';
import type { Db } from '../db/database.ts';
import { AccountingError } from './accountingService.ts';
import { getEmployeeOrThrow, hrError, isValidDateString, logHrArabic } from './hrService.ts';
import { assertMonthOpen } from './monthCloseService.ts';
import { syncAttendanceLogs } from './attendanceService.ts';
import { emitNotification } from './notificationService.ts';

export interface LeaveRow {
  id: number;
  property_id: number;
  employee_id: number;
  leave_type: string;
  start_date: string;
  end_date: string;
  reason: string;
  status: string;
  approved_by: number | null;
  created_at: string;
  approval_request_id?: number | null;
}

export async function getLeaveOrThrow(db: Db, propertyId: number, leaveId: number): Promise<LeaveRow> {
  const row = await db.prepare('SELECT * FROM leave_requests WHERE id = ? AND property_id = ?').get(leaveId, propertyId) as LeaveRow | undefined;
  if (!row) throw hrError('NOT_FOUND', 'طلب الإجازة غير موجود', 404);
  return row;
}

/**
 * Request — inserts the PENDING row. The route then creates the
 * LEAVE_REQUEST approval request (entity_type LEAVE_REQUEST); the
 * approval_request_id is stored back on the row by the route via
 * linkLeaveApproval(). Leave has no approval_request_id column in
 * migration 005 — the link lives on the approval request itself
 * (entity_id = leave id), so no extra column is needed.
 */
export async function requestLeave(
  db: Db,
  propertyId: number,
  input: { employeeId: number; leaveType: string; startDate: string; endDate: string; reason?: string },
  requester: AuthUser
): Promise<LeaveRow> {
  const emp = await getEmployeeOrThrow(db, propertyId, input.employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw hrError('EMPLOYEE_INACTIVE', 'الموظف غير نشط', 409);
  }
  const type = String(input.leaveType || '').toUpperCase();
  if (!['ANNUAL', 'SICK', 'UNPAID', 'EMERGENCY'].includes(type)) {
    throw hrError('VALIDATION_ERROR', 'نوع الإجازة غير صالح (ANNUAL/SICK/UNPAID/EMERGENCY)', 400);
  }
  // QA 2026-12-25: impossible dates (2026-02-31) and absurd spans
  // (2020..9999, which made month computation iterate millennia of
  // days) were accepted. Real dates, at most one year.
  if (!isValidDateString(input.startDate) || !isValidDateString(input.endDate) || input.startDate > input.endDate) {
    throw hrError('VALIDATION_ERROR', 'تواريخ الإجازة غير صالحة — اختر تواريخ حقيقية والنهاية بعد البداية', 400);
  }
  const spanDays = (Date.parse(`${input.endDate}T00:00:00Z`) - Date.parse(`${input.startDate}T00:00:00Z`)) / 86400000;
  if (spanDays > 366) {
    throw hrError('VALIDATION_ERROR', 'مدة الإجازة طويلة جدًا — الحد الأقصى سنة واحدة في الطلب الواحد', 400);
  }
  const overlap = await db
    .prepare(
      `SELECT id FROM leave_requests
       WHERE property_id = ? AND employee_id = ? AND status IN ('PENDING','APPROVED')
         AND start_date <= ? AND end_date >= ? LIMIT 1`
    )
    .get(propertyId, emp.id, input.endDate, input.startDate) as { id: number } | undefined;
  if (overlap) {
    throw hrError('LEAVE_OVERLAP', `للموظف ${emp.full_name} طلب إجازة متداخل مع هذه الفترة بالفعل`, 409);
  }
  const res = await db
    .prepare(
      `INSERT INTO leave_requests (property_id, employee_id, leave_type, start_date, end_date, reason, status)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`
    )
    .run(propertyId, emp.id, type, input.startDate, input.endDate, String(input.reason || ''));
  const id = Number(res.lastInsertRowid);
  const leave = await getLeaveOrThrow(db, propertyId, id);
  await emitNotification(db, {
    propertyId,
    type: 'LEAVE_REQUESTED',
    audience: { roleCode: 'FRONT_DESK_MANAGER' },
    titleAr: `طلب إجازة جديد — ${emp.full_name}`,
    titleEn: `New Leave Request — ${emp.full_name}`,
    bodyAr: `${emp.full_name} طلب إجازة ${type} من ${input.startDate} إلى ${input.endDate} — ${String(input.reason || '')}`,
    bodyEn: `${emp.full_name} requested ${type} leave from ${input.startDate} to ${input.endDate}`,
    linkRoute: '/approvals',
    entityType: 'LEAVE_REQUEST',
    entityId: id,
    data: { leaveId: id, employeeId: emp.id, leaveType: type, startDate: input.startDate, endDate: input.endDate },
    dedupKey: `LEAVE:${id}`
  });
  await logHrArabic(db, {
    propertyId, user: requester, action: 'LEAVE_REQUESTED', entityType: 'LEAVE_REQUEST', entityId: id,
    entityLabel: emp.full_name,
    messageAr: `طلب الموظف ${emp.full_name} إجازة ${type} من ${input.startDate} إلى ${input.endDate} — ${String(input.reason || '')}`,
    after: { leaveType: type, startDate: input.startDate, endDate: input.endDate }
  });
  return leave;
}

/** Approval executor (called from approvalService): PENDING -> APPROVED + LEAVE days synced. */
export async function executeLeaveApproval(
  db: Db,
  propertyId: number,
  leaveId: number,
  approver: AuthUser
): Promise<{ leaveId: number }> {
  const leave = await getLeaveOrThrow(db, propertyId, leaveId);
  if (leave.status === 'APPROVED') return { leaveId: leave.id };
  if (leave.status !== 'PENDING') {
    throw new AccountingError('INVALID_LEAVE_STATE', `طلب الإجازة ليس في حالة انتظار الاعتماد (${leave.status})`, 409);
  }
  // Approving a leave rewrites the month's attendance — a closed
  // month (migration 044) never takes it: reopen it first.
  // Every spanned month, not just the ends: a Dec 15 - Feb 15 leave
  // approved over a CLOSED January rewrote January attendance and
  // left its derived logs stale (QA 2026-12-26).
  const spannedMonths: string[] = [];
  for (let cur = leave.start_date.slice(0, 7); cur <= leave.end_date.slice(0, 7);) {
    spannedMonths.push(cur);
    const [y, m] = cur.split('-').map(Number);
    cur = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  for (const month of spannedMonths) await assertMonthOpen(db, propertyId, month);
  const upd = await db
    .prepare(`UPDATE leave_requests SET status = 'APPROVED', approved_by = ? WHERE id = ? AND property_id = ? AND status = 'PENDING'`)
    .run(approver.id, leaveId, propertyId);
  if (upd.changes !== 1) throw new AccountingError('CONCURRENT_APPROVAL', 'تغيّرت حالة طلب الإجازة أثناء الاعتماد', 409);
  // Approved leave days become LEAVE in the daily summary (no IN
  // expected, no absence deduction for paid types).
  for (const month of spannedMonths) {
    await syncAttendanceLogs(db, propertyId, leave.employee_id, month);
  }
  const emp = await getEmployeeOrThrow(db, propertyId, leave.employee_id);
  await logHrArabic(db, {
    propertyId, user: approver, action: 'LEAVE_APPROVED', entityType: 'LEAVE_REQUEST', entityId: leave.id,
    entityLabel: emp.full_name,
    messageAr: `تم اعتماد إجازة ${leave.leave_type} للموظف ${emp.full_name} من ${leave.start_date} إلى ${leave.end_date}`,
    after: { status: 'APPROVED' }
  });
  // Notify whoever requested the leave (the approval request's
  // requester — leave_requests itself carries no requester column).
  const appr = await db
    .prepare(
      `SELECT requested_by FROM approval_requests WHERE property_id = ? AND operation_type = 'LEAVE_REQUEST' AND entity_type = 'LEAVE_REQUEST' AND entity_id = ? ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, String(leave.id)) as { requested_by: number } | undefined;
  await emitNotification(db, {
    propertyId, type: 'LEAVE_DECIDED', severity: 'success',
    audience: appr ? { userId: appr.requested_by } : { roleCode: 'HR_STAFF' },
    titleAr: `تم اعتماد إجازة ${emp.full_name} (${leave.start_date} — ${leave.end_date})`,
    titleEn: `Leave Approved for ${emp.full_name}`,
    bodyAr: `تم اعتماد إجازة ${leave.leave_type} للموظف ${emp.full_name} من ${leave.start_date} إلى ${leave.end_date}.`,
    bodyEn: `${leave.leave_type} leave approved for ${emp.full_name} from ${leave.start_date} to ${leave.end_date}.`,
    linkRoute: '/hr/attendance', entityType: 'LEAVE_REQUEST', entityId: leave.id,
    data: { leaveId: leave.id },
    dedupKey: `LEAVE_DECIDED:${leave.id}`
  });
  return { leaveId: leave.id };
}

/** Rejection side effect (called from approvalService): PENDING -> REJECTED. */
export async function rejectLeave(db: Db, propertyId: number, leaveId: number, reason: string, user: AuthUser): Promise<void> {
  const leave = await getLeaveOrThrow(db, propertyId, leaveId);
  if (leave.status !== 'PENDING') return;
  await db.prepare(`UPDATE leave_requests SET status = 'REJECTED' WHERE id = ? AND property_id = ? AND status = 'PENDING'`).run(leaveId, propertyId);
  const emp = await getEmployeeOrThrow(db, propertyId, leave.employee_id);
  await logHrArabic(db, {
    propertyId, user, action: 'LEAVE_REJECTED', entityType: 'LEAVE_REQUEST', entityId: leave.id,
    entityLabel: emp.full_name,
    messageAr: `تم رفض إجازة ${leave.leave_type} للموظف ${emp.full_name} (${leave.start_date} — ${leave.end_date}) — السبب: ${reason}`,
    reason, after: { status: 'REJECTED' }
  });
}
