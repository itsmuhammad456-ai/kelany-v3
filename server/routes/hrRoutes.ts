import { formatDateISO } from '../utils/crypto.ts';
import { Router } from 'express';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import { safeSheetRow } from '../utils/spreadsheet.ts';
import { limitOffsetParams } from '../utils/pagination.ts';
import * as XLSX from 'xlsx';
import { getDb, withTransaction } from '../db/database.ts';
import {
  type AuthedRequest,
  requireAuth,
  requirePermission,
  runIdempotent,
  writeAuditLog
} from '../middleware/auth.ts';
import { requireBusinessDayOpen } from '../services/dayLockService.ts';
import { AccountingError } from '../services/accountingService.ts';
import { createApprovalRequest, decideApprovalRequest } from '../services/approvalService.ts';
import {
  canViewSalaries,
  createEmployee,
  salaryOnDateBatch,
  getEmployeeDetail,
  getEmployeeOrThrow,
  reactivateEmployee,
  stripSalaryFields,
  terminateEmployee,
  updateEmployee
} from '../services/hrService.ts';
import {
  autoCheckoutOpenSessions,
  computeMonthAttendance,
  computeMonthAttendanceBatch,
  correctAttendance,
  manualCheckIn,
  todayBoard
} from '../services/attendanceService.ts';
import { attendanceRisks, teamMonthMatrix } from '../services/teamMatrixService.ts';
import { bulkDecideHrApprovals, listPendingHrApprovals } from '../services/hrBulkApprovalService.ts';
import { closeMonth, monthReview, reopenMonth } from '../services/monthCloseService.ts';
import {
  advanceEligibility,
  cancelAdvance,
  disburseAdvance,
  getAdvanceOrThrow,
  requestAdvance,
  settleAdvanceEarly
} from '../services/advanceService.ts';
import { getLeaveOrThrow, requestLeave } from '../services/leaveService.ts';
import {
  createManualExtraShift,
  decideExtraShift,
  detectExtraShifts,
  listExtraShifts
} from '../services/extraShiftService.ts';
import {
  correctLine,
  createRun,
  getPayslip,
  getRunDetail,
  getRunOrThrow,
  markRunPendingApproval,
  payRun,
  pointsLeaderboard,
  prepareSubmit,
  recomputeRun,
  reopenRejectedRun,
  reverseRun,
  waiveLateLine
} from '../services/payrollRunService.ts';
import { getHrSettings, monthStart, nextMonthStart } from '../services/hrService.ts';
import { employeeSeesOwnSalary } from '../services/myBoardService.ts';
import { getBaseCurrency } from '../services/fxService.ts';
import {
  approveDevicePairing,
  authenticateDevice,
  authenticateDevicePush,
  generateDevicePushSecret,
  recordDevicePushResult,
  createDevice,
  deleteDevice,
  ingestDevicePunches,
  listDevices,
  listUnmappedPunches,
  mapDevicePerson,
  pollDevicePairing,
  regenerateDeviceToken,
  startDevicePairing
} from '../services/deviceAttendanceService.ts';
import { checkRateLimit } from '../services/guestReviewService.ts';
import { diagnoseHikvisionPushBody, parseHikvisionPushBody } from '../services/hikvisionPushService.ts';

export const hrRouter = Router();

function isManager(user: { roleCode: string }): boolean {
  return user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN';
}

/** Strip money fields from a run + its lines for hr.view-only callers. */
function redactRun(detail: { run: Record<string, unknown>; lines: Array<Record<string, unknown>> }, user: AuthedRequest['user']): unknown {
  if (!user || canViewSalaries(user)) return detail;
  const run = { ...detail.run };
  delete run.gross_total;
  delete run.net_total;
  delete run.settings_snapshot;
  const lines = detail.lines.map((l) => {
    const c = { ...l };
    for (const k of ['base_salary', 'allowances', 'gross_salary', 'net_salary', 'overtime_amount', 'late_deduction', 'absence_deduction', 'buffet_deduction', 'advance_installment', 'bonuses', 'advances', 'deductions', 'extra_shifts_amount', 'night_differential_amount', 'early_departure_deduction', 'advance_allocations_json', 'buffetRemaining']) delete c[k];
    return c;
  });
  return { run, lines };
}

// ===== EMPLOYEES =====

hrRouter.get('/hr/employees', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const search = String(req.query.search || '').trim();
  const department = String(req.query.department || '').trim();
  const status = String(req.query.status || '').trim();
  const { limit, offset } = limitOffsetParams(req.query as Record<string, unknown>, { defaultLimit: 100, maxLimit: 200 });
  const where: string[] = ['property_id = ?'];
  const params: Array<string | number> = [pid];
  if (search) {
    // Phone is manager-only PII (masked in the response): a
    // non-manager must not probe it through search either.
    if (isManager(req.user!)) {
      where.push("(lower(full_name) LIKE lower(?) ESCAPE '\\' OR lower(employee_code) LIKE lower(?) ESCAPE '\\' OR lower(phone) LIKE lower(?) ESCAPE '\\')");
      const like = `%${escapeLike(search)}%`;
      params.push(like, like, like);
    } else {
      where.push("(lower(full_name) LIKE lower(?) ESCAPE '\\' OR lower(employee_code) LIKE lower(?) ESCAPE '\\')");
      const like = `%${escapeLike(search)}%`;
      params.push(like, like);
    }
  }
  if (department) {
    where.push('department = ?');
    params.push(department);
  }
  if (status === 'ACTIVE') where.push(`employment_status = 'ACTIVE' AND is_active = true`);
  else if (status === 'TERMINATED') where.push(`employment_status = 'TERMINATED'`);
  else if (status) {
    where.push('employment_status = ?');
    params.push(status);
  }
  const rows = await db
    .prepare(`SELECT * FROM employees WHERE ${where.join(' AND ')} ORDER BY full_name LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as Array<Record<string, unknown>>;
  const total = (await db.prepare(`SELECT COUNT(*) AS c FROM employees WHERE ${where.join(' AND ')}`).get(...params) as { c: number }).c;
  res.json({ employees: rows.map((r) => stripSalaryFields(r, req.user!)), total });
});

// Manager employees-page summary: one light call for the dashboard
// cards + per-employee today status, leave balance and advance cap
// remaining (earned = salary/30 x attended days, Muhammad's rule).
// Money fields are null for callers who may not view salaries.
hrRouter.get('/hr/employees/manager-summary', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const canMoney = canViewSalaries(req.user!);
  const board = await todayBoard(db, pid);
  const month = board.date.slice(0, 7);
  const settings = await getHrSettings(db, pid);
  // QA 2026-12-26 (perf): whole-team prefetch — attendance, salary
  // snapshots and taken-this-month totals in grouped queries (was
  // ~10 statements/employee, 933 total). Same values per employee.
  const empIds = board.rows.map((r) => r.employeeId);
  const empRows = empIds.length
    ? await db.prepare(`SELECT * FROM employees WHERE property_id = ? AND id IN (${empIds.map(() => '?').join(',')})`)
        .all(pid, ...empIds) as Array<{ id: number; base_salary?: number; allowances_json?: string } & Record<string, unknown>>
    : [];
  const empById = new Map(empRows.map((e) => [Number(e.id), e]));
  const attByEmp = await computeMonthAttendanceBatch(db, pid, empRows as never[], month, settings);
  const salaryByEmp = await salaryOnDateBatch(db, pid, empRows, board.date);
  const [py, pm] = month.split('-').map(Number);
  const nextMonth = pm === 12 ? `${py + 1}-01` : `${py}-${String(pm + 1).padStart(2, '0')}`;
  const takenByEmp = new Map<number, number>();
  if (empIds.length) {
    const takenRows = await db.prepare(
      `SELECT employee_id, COALESCE(SUM(amount), 0) AS total FROM employee_advances
       WHERE property_id = ? AND employee_id IN (${empIds.map(() => '?').join(',')})
         AND status IN ('PENDING_APPROVAL','APPROVED','DISBURSED','RECOVERING','SETTLED')
         AND (earned_period_month = ?
              OR ((earned_period_month IS NULL OR earned_period_month = '')
                  AND COALESCE(disbursed_at, created_at) >= ?
                  AND COALESCE(disbursed_at, created_at) < ?))
       GROUP BY employee_id`
    ).all(pid, ...empIds, month, `${month}-01`, `${nextMonth}-01`) as Array<{ employee_id: number; total: number }>;
    for (const t of takenRows) takenByEmp.set(Number(t.employee_id), Number(t.total || 0));
  }
  const rows = await Promise.all(board.rows.map(async (r) => {
    const att = attByEmp.get(r.employeeId)!;
    const elig = await advanceEligibility(db, pid, r.employeeId, req.user!, board.date, {
      att,
      emp: empById.get(r.employeeId),
      settings,
      salaryBase: salaryByEmp.get(r.employeeId)?.baseSalary,
      takenThisMonth: takenByEmp.get(r.employeeId) ?? 0
    });
    const taken = elig.takenThisMonth;
    const earned = elig.earnedCap;
    return {
      employeeId: r.employeeId,
      todayStatus: r.status,
      insideNow: r.insideNow,
      missingCheckout: r.missingCheckout,
      lateMinutes: r.lateMinutes,
      checkInAt: r.checkInAt,
      checkOutAt: r.checkOutAt,
      presentDays: att.presentDays,
      workedDays: att.workedDays,
      paidLeaveDays: att.paidLeaveDays,
      absentDays: att.absentDays,
      lateDaysCount: att.lateDays.length,
      lateMinutesMonth: att.lateMinutesTotal,
      leavePolicy: att.leavePolicy,
      leaveAllowance: att.leaveAllowance,
      leaveUsed: att.leaveUsed,
      leaveRemaining: att.leaveRemaining,
      restDays: att.restDays,
      advancesThisMonth: canMoney ? taken : null,
      advanceCapRemaining: canMoney ? elig.remaining : null,
      advanceEarned: canMoney ? earned : null
    };
  }));
  res.json({
    date: board.date,
    month,
    counts: { ...board.counts, active: board.rows.length },
    advancesThisMonthTotal: canMoney ? rows.reduce((sum, r) => sum + Number(r.advancesThisMonth || 0), 0) : null,
    rows
  });
});

hrRouter.post('/hr/employees', requireAuth, requirePermission('hr.employees.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const emp = await createEmployee(db, req.user!.propertyId, {
      employeeCode: b.employeeCode,
      fullName: b.fullName,
      department: b.department,
      jobTitle: b.jobTitle,
      phone: b.phone,
      hireDate: b.hireDate,
      baseSalary: b.baseSalary ?? 0,
      shiftName: b.shiftName,
      nationalId: b.nationalId,
      allowances: b.allowances,
      salaryEffectiveFrom: b.salaryEffectiveFrom,
      userId: b.userId,
      defaultContainerId: b.defaultContainerId,
      devicePersonId: b.devicePersonId ?? b.device_person_id,
      leavePolicy: b.leavePolicy, leaveWeeklyRestDays: b.leaveWeeklyRestDays,
      leaveRestWeekday: b.leaveRestWeekday, leaveRestRotating: b.leaveRestRotating,
      leaveMonthlyDays: b.leaveMonthlyDays, scheduleEffectiveFrom: b.scheduleEffectiveFrom
    }, req.user!);
    return { statusCode: 201, body: { id: emp.id, employee: emp } };
  });
});

hrRouter.get('/hr/employees/:id', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const detail = await getEmployeeDetail(db, req.user!.propertyId, Number(req.params.id), req.user!);
  res.json({ employee: detail });
});

hrRouter.put('/hr/employees/:id', requireAuth, requirePermission('hr.employees.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const emp = await updateEmployee(db, req.user!.propertyId, Number(req.params.id), {
      fullName: b.fullName,
      department: b.department,
      jobTitle: b.jobTitle,
      phone: b.phone,
      hireDate: b.hireDate,
      baseSalary: b.baseSalary,
      shiftName: b.shiftName,
      nationalId: b.nationalId,
      allowances: b.allowances,
      salaryEffectiveFrom: b.salaryEffectiveFrom,
      userId: b.userId,
      defaultContainerId: b.defaultContainerId,
      devicePersonId: b.devicePersonId ?? b.device_person_id,
      leavePolicy: b.leavePolicy, leaveWeeklyRestDays: b.leaveWeeklyRestDays,
      leaveRestWeekday: b.leaveRestWeekday, leaveRestRotating: b.leaveRestRotating,
      leaveMonthlyDays: b.leaveMonthlyDays, scheduleEffectiveFrom: b.scheduleEffectiveFrom,
      salaryChangeReason: b.salaryChangeReason
    }, req.user!);
    return { body: { employee: emp } };
  });
});

hrRouter.post('/hr/employees/:id/terminate', requireAuth, requirePermission('hr.employees.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const emp = await terminateEmployee(db, req.user!.propertyId, Number(req.params.id), req.user!, req.body?.reason);
    return { body: { employee: emp } };
  });
});

hrRouter.post('/hr/employees/:id/reactivate', requireAuth, requirePermission('hr.employees.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const emp = await reactivateEmployee(db, req.user!.propertyId, Number(req.params.id), req.user!);
    return { body: { employee: emp } };
  });
});


// Delete an employee file completely — manager only, and only when
// the file has no financial/attendance history (demo/test files).
// Real history is never erased: terminate instead.
hrRouter.delete('/hr/employees/:id', requireAuth, requirePermission('hr.employees.manage'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'حذف ملف موظف للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const id = Number(req.params.id);
    const emp = await db.prepare('SELECT id, full_name FROM employees WHERE id = ? AND property_id = ?').get(id, req.user!.propertyId) as { id: number; full_name: string } | undefined;
    if (!emp) { throw new AccountingError('NOT_FOUND', 'الموظف غير موجود', 404); }
    for (const table of ['payroll_entries', 'employee_advances', 'attendance_events', 'staff_buffet_payments', 'staff_buffet_settlements']) {
      const row = await db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE employee_id = ?`).get(id) as { c: number };
      if (Number(row.c) > 0) { throw new AccountingError('EMPLOYEE_HAS_HISTORY', 'لا يمكن حذف موظف له سجلات مالية أو حضور — أنهِ خدمته بدل الحذف', 409); }
    }
    await db.prepare('DELETE FROM employee_salary_history WHERE employee_id = ?').run(id);
    await db.prepare('DELETE FROM qr_tokens WHERE employee_id = ?').run(id);
    await db.prepare('DELETE FROM employee_schedule_history WHERE employee_id = ?').run(id);
    await db.prepare('DELETE FROM employees WHERE id = ? AND property_id = ?').run(id, req.user!.propertyId);
    await writeAuditLog(db, {
      propertyId: req.user!.propertyId, userId: req.user!.id, username: req.user!.username,
      action: 'EMPLOYEE_DELETED', entityType: 'EMPLOYEE', entityId: id,
      before: { fullName: emp.full_name }
    });
    return { body: { deleted: true, id } };
  });
});

// ===== ATTENDANCE =====
// Fingerprint device + manager manual entry only (QR removed 2026-12-22).

// Manual entry (manager / granted only): fallback when a fingerprint
// punch is missing. Written method='MANUAL' with recorded_by.
hrRouter.post('/hr/attendance/manual', requireAuth, requirePermission('hr.attendance.manual', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const out = await manualCheckIn(db, req.user!.propertyId, req.body || {}, req.user!);
    return { body: out };
  });
});

hrRouter.get('/hr/attendance/today', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await todayBoard(db, req.user!.propertyId));
});

hrRouter.get('/hr/attendance/month', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const employeeId = Number(req.query.employeeId);
  const month = String(req.query.month || '');
  if (!employeeId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الموظف والشهر مطلوبان (الشهر بصيغة سنة-شهر)' });
    return;
  }
  const emp = await getEmployeeOrThrow(db, req.user!.propertyId, employeeId);
  const att = await computeMonthAttendance(db, req.user!.propertyId, employeeId, month);
  const events = await db
    .prepare(
      `SELECT * FROM attendance_events WHERE property_id = ? AND employee_id = ? AND event_date >= ? AND event_date < ? ORDER BY event_at ASC, id ASC`
    )
    .all(req.user!.propertyId, employeeId, monthStart(month), nextMonthStart(month));
  res.json({ employee: { id: emp.id, fullName: emp.full_name, employeeCode: emp.employee_code }, attendance: att, events });
});

// ===== TEAM MATRIX + RISKS (GAP item 2) =====
// One screen for the whole team: a daily matrix (rows = employees,
// columns = days) plus the risk list (repeated absence/lateness,
// days with no registration at all). Both read the same event log
// as the per-employee month view — no second source of truth.
hrRouter.get('/hr/attendance/matrix', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الشهر مطلوب بصيغة سنة-شهر' });
    return;
  }
  res.json(await teamMonthMatrix(db, req.user!.propertyId, month));
});

hrRouter.get('/hr/attendance/risks', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الشهر مطلوب بصيغة سنة-شهر' });
    return;
  }
  res.json(await attendanceRisks(db, req.user!.propertyId, month));
});

// ===== BULK HR APPROVALS (GAP item 2 — اعتماد جماعي) =====
// Pending HR decisions only (PAYROLL_RUN / SALARY_ADVANCE /
// LEAVE_REQUEST). Each item is still decided through
// decideApprovalRequest (SoD + role rules apply per item); the
// bulk call reports per-item ok/error so one refusal never blocks
// the rest. Non-HR approvals stay in the Approvals Center.
hrRouter.get('/hr/approvals/pending', requireAuth, requirePermission('approvals.view', 'hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const approvals = await listPendingHrApprovals(db, req.user!.propertyId, !canViewSalaries(req.user!));
  res.json({ approvals });
});

hrRouter.post('/hr/approvals/bulk-decide', requireAuth, requirePermission('approvals.decide', 'hr.attendance.approve', 'hr.payroll.approve'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const out = await bulkDecideHrApprovals(db, req.user!.propertyId, {
      approvalIds: b.approvalIds,
      decision: b.decision,
      reason: b.reason
    }, req.user!);
    return { body: out };
  });
});

hrRouter.post('/hr/attendance/correct', requireAuth, requirePermission('hr.attendance.correct', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  // Permission-gated above (hr.attendance.correct): manager or granted user only.
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const event = await correctAttendance(db, req.user!.propertyId, {
      employeeId: Number(b.employeeId),
      eventDate: String(b.eventDate || ''),
      eventType: b.eventType,
      eventAt: String(b.eventAt || ''),
      reason: String(b.reason || ''),
      correctsEventId: b.correctsEventId
    }, req.user!);
    return { body: { event } };
  });
});

hrRouter.post('/hr/attendance/auto-checkout', requireAuth, requirePermission('hr.attendance.correct', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const out = await autoCheckoutOpenSessions(db, req.user!.propertyId, req.user!);
    return { body: out };
  });
});

// ===== LEAVES =====

hrRouter.get('/hr/employees/:id/leave-balance', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.query.month || formatDateISO().slice(0, 7));
  const att = await computeMonthAttendance(db, req.user!.propertyId, Number(req.params.id), month);
  res.json({
    month, leavePolicy: att.leavePolicy, shiftName: att.shiftName,
    allowance: att.leaveAllowance, used: att.leaveUsed, remaining: att.leaveRemaining,
    restDays: att.restDays, presentDays: att.presentDays, workedDays: att.workedDays, paidLeaveDays: att.paidLeaveDays, absentDays: att.absentDays,
    workedHours: att.workedHoursTotal
  });
});

hrRouter.get('/hr/leaves', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = String(req.query.status || '').trim();
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : null;
  const where = ['lr.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (status) {
    where.push('lr.status = ?');
    params.push(status);
  }
  if (employeeId) {
    where.push('lr.employee_id = ?');
    params.push(employeeId);
  }
  const rows = await db
    .prepare(
      `SELECT lr.*, e.full_name, e.employee_code FROM leave_requests lr JOIN employees e ON e.id = lr.employee_id
       WHERE ${where.join(' AND ')} ORDER BY lr.id DESC LIMIT 200`
    )
    .all(...params);
  res.json({ leaves: rows });
});

hrRouter.post('/hr/leaves', requireAuth, requirePermission('hr.attendance.manual', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const leave = await requestLeave(db, req.user!.propertyId, {
      employeeId: Number(b.employeeId),
      leaveType: String(b.leaveType || ''),
      startDate: String(b.startDate || ''),
      endDate: String(b.endDate || ''),
      reason: String(b.reason || '')
    }, req.user!);
    const emp = await getEmployeeOrThrow(db, req.user!.propertyId, leave.employee_id);
    const approval = await createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: 'LEAVE_REQUEST',
      entityType: 'LEAVE_REQUEST',
      entityId: leave.id,
      amount: 0,
      currency: await getBaseCurrency(db, req.user!.propertyId),
      reason: `إجازة ${({ ANNUAL: 'سنوية', SICK: 'مرضية', UNPAID: 'بدون أجر', EMERGENCY: 'طارئة' } as Record<string, string>)[leave.leave_type] || 'أخرى'} للموظف ${emp.full_name} (${leave.start_date} — ${leave.end_date}) — ${leave.reason || ''}`,
      payload: { leaveId: leave.id, employeeId: leave.employee_id, leaveType: leave.leave_type, startDate: leave.start_date, endDate: leave.end_date },
      requestedBy: req.user!.id
    });
    return { statusCode: 201, body: { leave, approvalRequestId: approval.id, requestNumber: approval.requestNumber } };
  });
});

hrRouter.post('/hr/leaves/:id/decide', requireAuth, requirePermission('hr.attendance.approve', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const leave = await getLeaveOrThrow(db, req.user!.propertyId, Number(req.params.id));
    const appr = await db
      .prepare(
        `SELECT id FROM approval_requests WHERE property_id = ? AND operation_type = 'LEAVE_REQUEST' AND entity_type = 'LEAVE_REQUEST' AND entity_id = ? AND status = 'PENDING_APPROVAL' ORDER BY id DESC LIMIT 1`
      )
      .get(req.user!.propertyId, String(leave.id)) as { id: number } | undefined;
    if (!appr) {
      throw new AccountingError('NO_PENDING_APPROVAL', 'لا يوجد طلب اعتماد معلق لهذه الإجازة', 409);
    }
    const { decision, reason } = req.body || {};
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      throw new AccountingError('INVALID_DECISION', 'القرار لازم يكون اعتماد أو رفض');
    }
    const out = await decideApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      approvalId: appr.id,
      decision,
      reason,
      user: req.user!
    });
    return { body: out };
  });
});

// ===== EXTRA SHIFTS (الوردية الإضافية — shift coverage, migration 058) =====
// Coverage never erases the absent colleague's absence. Every row
// starts PENDING with its cost snapshotted; only APPROVED rows enter
// payroll. Auto-detection from punches only suggests.

hrRouter.get('/hr/extra-shifts', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await listExtraShifts(db, req.user!.propertyId, {
    status: String(req.query.status || ''),
    month: String(req.query.month || '')
  });
  const canSeeMoney = canViewSalaries(req.user!);
  res.json({
    extraShifts: rows.map((r) => (canSeeMoney ? r : { ...r, pay_amount: null })),
    pendingCount: rows.filter((r) => r.status === 'PENDING').length
  });
});

hrRouter.post('/hr/extra-shifts', requireAuth, requirePermission('hr.attendance.manual', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const body = req.body || {};
  const row = await createManualExtraShift(db, req.user!.propertyId, req.user!, {
    employeeId: Number(body.employeeId),
    coveredForEmployeeId: body.coveredForEmployeeId ? Number(body.coveredForEmployeeId) : null,
    workDate: String(body.workDate || ''),
    shiftCode: String(body.shiftCode || ''),
    reason: String(body.reason || '')
  });
  res.status(201).json({ extraShift: row });
});

hrRouter.post('/hr/extra-shifts/detect', requireAuth, requirePermission('hr.attendance.manual', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String((req.body || {}).month || '');
  res.json(await detectExtraShifts(db, req.user!.propertyId, req.user!, month));
});

hrRouter.post('/hr/extra-shifts/:id/decide', requireAuth, requirePermission('hr.attendance.approve', 'hr.attendance.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const { decision, reason } = req.body || {};
  if (!['APPROVED', 'REJECTED'].includes(decision)) {
    throw new AccountingError('INVALID_DECISION', 'القرار لازم يكون اعتماد أو رفض');
  }
  const row = await decideExtraShift(
    db, req.user!.propertyId, req.user!, Number(req.params.id),
    decision === 'APPROVED', String(reason || '')
  );
  res.json({ extraShift: row });
});

// ===== ADVANCES =====

hrRouter.get('/hr/advances', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = String(req.query.status || '').trim();
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : null;
  const where = ['a.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (status) {
    where.push('a.status = ?');
    params.push(status);
  }
  if (employeeId) {
    where.push('a.employee_id = ?');
    params.push(employeeId);
  }
  const rows = await db
    .prepare(
      `SELECT a.*, e.full_name, e.employee_code FROM employee_advances a JOIN employees e ON e.id = a.employee_id
       WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT 200`
    )
    .all(...params) as Array<Record<string, unknown>>;
  // hr.view-only callers (reception) must not read everyone's advance
  // amounts/reasons — same rule as salaries (canViewSalaries).
  const advances = canViewSalaries(req.user!) ? rows : rows.map((a) => ({
    ...a, amount: null, installment_amount: null, remaining: null,
    earned_cap_amount: null, taken_before_amount: null, reason: '', cap_override_reason: ''
  }));
  res.json({ advances });
});

hrRouter.get('/hr/advances/eligibility', requireAuth, requirePermission('hr.advances.request'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const eligibility = await advanceEligibility(db, req.user!.propertyId, Number(req.query.employeeId), req.user!);
  res.json({ eligibility });
});

hrRouter.post('/hr/advances', requireAuth, requirePermission('hr.advances.request'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const adv = await requestAdvance(db, req.user!.propertyId, {
      employeeId: Number(b.employeeId),
      amount: b.amount,
      installments: b.installments !== undefined ? Number(b.installments) : 1,
      reason: String(b.reason || ''),
      capOverrideReason: String(b.capOverrideReason || '')
    }, req.user!);
    const emp = await getEmployeeOrThrow(db, req.user!.propertyId, adv.employee_id);
    const approval = await createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: 'SALARY_ADVANCE',
      entityType: 'EMPLOYEE_ADVANCE',
      entityId: adv.id,
      amount: adv.amount,
      currency: await getBaseCurrency(db, req.user!.propertyId),
      reason: `سلفة ${adv.voucher_number} للموظف ${emp.full_name} — ${adv.amount} على ${adv.installments} قسط (${adv.installment_amount}/قسط) — المستحق عن ${adv.earned_days_at_request ?? 0} يوم حضور ${adv.earned_cap_amount ?? 0} والمسحوب قبلها ${adv.taken_before_amount ?? 0}${adv.cap_override ? ` — تجاوز للحد بصلاحية، السبب: ${adv.cap_override_reason || ''}` : ''} — ${adv.reason || ''}`,
      payload: { advanceId: adv.id, employeeId: adv.employee_id, installments: adv.installments, installmentAmount: adv.installment_amount, voucherNumber: adv.voucher_number },
      requestedBy: req.user!.id
    });
    await db.prepare('UPDATE employee_advances SET approval_request_id = ? WHERE id = ?').run(approval.id, adv.id);
    return { statusCode: 201, body: { advance: await getAdvanceOrThrow(db, req.user!.propertyId, adv.id), approvalRequestId: approval.id, requestNumber: approval.requestNumber } };
  });
});

hrRouter.get('/hr/advances/:id', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const advRow = await getAdvanceOrThrow(db, req.user!.propertyId, Number(req.params.id));
  const emp = await getEmployeeOrThrow(db, req.user!.propertyId, advRow.employee_id);
  const recoveries = await db
    .prepare(`SELECT * FROM employee_advance_recoveries WHERE advance_id = ? ORDER BY id ASC`)
    .all(advRow.id);
  const canSee = canViewSalaries(req.user!);
  const adv = canSee ? advRow : {
    ...advRow, amount: null, installment_amount: null, remaining: null,
    earned_cap_amount: null, taken_before_amount: null, reason: '', cap_override_reason: ''
  };
  res.json({
    advance: adv,
    employee: { id: emp.id, fullName: emp.full_name, employeeCode: emp.employee_code },
    recoveries: canSee ? recoveries : []
  });
});

hrRouter.post('/hr/advances/:id/disburse', requireAuth, requirePermission('hr.advances.disburse'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const out = await disburseAdvance(db, req.user!.propertyId, Number(req.params.id), Number(req.body?.containerId), req.user!);
    return { body: { advance: await getAdvanceOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.post('/hr/advances/:id/settle-early', requireAuth, requirePermission('hr.advances.disburse'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const out = await settleAdvanceEarly(db, req.user!.propertyId, Number(req.params.id), Number(req.body?.containerId), req.user!);
    return { body: { advance: await getAdvanceOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.post('/hr/advances/:id/cancel', requireAuth, requirePermission('hr.advances.disburse'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إلغاء السلفة للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const adv = await cancelAdvance(db, req.user!.propertyId, Number(req.params.id), String(req.body?.reason || ''), req.user!);
    return { body: { advance: adv } };
  });
});

// ===== PAYROLL RUNS =====

hrRouter.get('/hr/payroll/runs', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await db
    .prepare(`SELECT * FROM payroll_runs WHERE property_id = ? ORDER BY period_month DESC, id DESC LIMIT 100`)
    .all(req.user!.propertyId) as Array<Record<string, unknown>>;
  const out = canViewSalaries(req.user!) ? rows : rows.map((r) => {
    const c = { ...r };
    delete c.gross_total;
    delete c.net_total;
    return c;
  });
  res.json({ runs: out });
});

// ===== MONTH REVIEW + CLOSE (GAP item 2, migration 044) =====
// Review: run state + GL balances (2302/1207/1203) + trial balance +
// the blockers that must be empty before a close. Close: manager
// only (hr.payroll.prepare + manager role, same as run reversal);
// reopen: manager only, reason required, keeps the row as REOPENED.
hrRouter.get('/hr/payroll/month-review', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الشهر مطلوب بصيغة سنة-شهر' });
    return;
  }
  const review = await monthReview(db, req.user!.propertyId, month);
  if (!canViewSalaries(req.user!) && review.run) {
    // Same rule as the runs list: money totals are hidden from
    // hr.view-only callers, never a fake 0.
    (review.run as unknown as Record<string, unknown>).grossTotal = null;
    (review.run as unknown as Record<string, unknown>).netTotal = null;
  }
  if (!canViewSalaries(req.user!)) {
    // QA 2026-12-27: salary-payable / staff-advance / buffet GL
    // balances + full trial balance are salary aggregates — same
    // rule as the run totals above, never shipped to hr.view-only.
    const r = review as unknown as Record<string, unknown>;
    r.glBalances = [];
    r.trialBalance = null;
  }
  res.json({ review });
});

hrRouter.post('/hr/payroll/month-close', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إغلاق الشهر للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const out = await closeMonth(db, req.user!.propertyId, String(req.body?.periodMonth || ''), req.user!, req.body?.notes);
    return { body: out };
  });
});

hrRouter.post('/hr/payroll/month-reopen', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إعادة فتح الشهر للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const row = await reopenMonth(db, req.user!.propertyId, String(req.body?.periodMonth || ''), req.user!, String(req.body?.reason || ''));
    return { body: { close: row } };
  });
});

hrRouter.post('/hr/payroll/runs', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const run = await createRun(db, req.user!.propertyId, String(req.body?.periodMonth || ''), req.user!, req.body?.notes);
    return { statusCode: 201, body: { run } };
  });
});


// Delete a DRAFT payroll run completely — manager only. Approved or
// paid runs are never deleted (reverse instead); a draft has posted
// nothing to the ledger.
hrRouter.delete('/hr/payroll/runs/:id', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'حذف مسير المرتبات للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const id = Number(req.params.id);
    const run = await db.prepare('SELECT id, voucher_number, status FROM payroll_runs WHERE id = ? AND property_id = ?').get(id, req.user!.propertyId) as { id: number; voucher_number: string; status: string } | undefined;
    if (!run) { throw new AccountingError('NOT_FOUND', 'المسير غير موجود', 404); }
    if (run.status !== 'DRAFT') { throw new AccountingError('INVALID_RUN_STATE', 'لا يمكن حذف مسير غير مسودة — اعكسه بدل الحذف', 409); }
    await db.prepare('DELETE FROM payroll_entries WHERE run_id = ?').run(id);
    await db.prepare('DELETE FROM payroll_runs WHERE id = ? AND property_id = ?').run(id, req.user!.propertyId);
    await writeAuditLog(db, {
      propertyId: req.user!.propertyId, userId: req.user!.id, username: req.user!.username,
      action: 'PAYROLL_RUN_DELETED', entityType: 'PAYROLL_RUN', entityId: id,
      before: { voucherNumber: run.voucher_number, status: run.status }
    });
    return { body: { deleted: true, id } };
  });
});

hrRouter.get('/hr/payroll/runs/:id', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const detail = await getRunDetail(db, req.user!.propertyId, Number(req.params.id));
  res.json(redactRun(detail as unknown as { run: Record<string, unknown>; lines: Array<Record<string, unknown>> }, req.user!));
});

hrRouter.post('/hr/payroll/runs/:id/recompute', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const run = await recomputeRun(db, req.user!.propertyId, Number(req.params.id), req.user!);
    return { body: { run } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/submit', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const { run, netTotal } = await prepareSubmit(db, req.user!.propertyId, Number(req.params.id));
    const approval = await createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: 'PAYROLL_RUN',
      entityType: 'PAYROLL_RUN',
      entityId: run.id,
      amount: netTotal,
      currency: await getBaseCurrency(db, req.user!.propertyId),
      reason: `مسير رواتب شهر ${run.period_month} (${run.voucher_number}) — ${run.employee_count} موظف — صافي مستحق ${netTotal}`,
      payload: { runId: run.id, voucherNumber: run.voucher_number, periodMonth: run.period_month, employeeCount: run.employee_count, grossTotal: run.gross_total, netTotal },
      requestedBy: req.user!.id
    });
    await markRunPendingApproval(db, req.user!.propertyId, run.id, approval.id);
    return { body: { run: await getRunOrThrow(db, req.user!.propertyId, run.id), approvalRequestId: approval.id, requestNumber: approval.requestNumber } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/reopen', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const run = await reopenRejectedRun(db, req.user!.propertyId, Number(req.params.id), req.user!);
    return { body: { run } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/pay', requireAuth, requirePermission('hr.payroll.pay'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const out = await payRun(db, req.user!.propertyId, Number(req.params.id), Number(req.body?.containerId), req.user!, req.body?.lineContainers);
    return { body: { run: await getRunOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/reverse', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'عكس المسير للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const out = await reverseRun(db, req.user!.propertyId, Number(req.params.id), req.user!, String(req.body?.reason || ''));
    return { body: { run: await getRunOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.put('/hr/payroll/runs/:id/lines/:lineId', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const line = await correctLine(db, req.user!.propertyId, Number(req.params.id), Number(req.params.lineId), {
      reason: String(b.reason || ''),
      grossSalary: b.grossSalary,
      netSalary: b.netSalary,
      allowances: b.allowances,
      overtimeAmount: b.overtimeAmount,
      overtimeHours: b.overtimeHours,
      lateMinutes: b.lateMinutes,
      lateDeduction: b.lateDeduction,
      absentDays: b.absentDays,
      absenceDeduction: b.absenceDeduction,
      buffetDeduction: b.buffetDeduction,
      advanceInstallment: b.advanceInstallment,
      presentDays: b.presentDays,
      excluded: b.excluded,
      paidContainerId: b.paidContainerId
    }, req.user!);
    return { body: { line } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/lines/:lineId/waive-late', requireAuth, requirePermission('hr.payroll.prepare'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إعفاء خصم التأخير للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const line = await waiveLateLine(db, req.user!.propertyId, Number(req.params.id), Number(req.params.lineId), String(req.body?.reason || ''), req.user!);
    return { body: { line } };
  });
});

hrRouter.get('/hr/payroll/runs/:id/payslip/:employeeId', requireAuth, async (req: AuthedRequest, res) => {
  // Each employee sees ONLY his own salary (Muhammad's rule) — and
  // his own in full. QA 2026-12-25: the own-line branch stripped
  // every money field, so an employee could open his payslip and
  // see no salary at all. The hr_employee_sees_own_salary setting
  // (same as /board/me/payslip) still governs visibility.
  if (!canViewSalaries(req.user!)) {
    const own = await getDb().prepare('SELECT id FROM employees WHERE property_id = ? AND user_id = ?').get(req.user!.propertyId, req.user!.id) as { id: number } | undefined;
    if (!own || Number(own.id) !== Number(req.params.employeeId)) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'لا يمكنك عرض كشف راتب موظف آخر — كشف راتبك أنت فقط' });
      return;
    }
    if (!await employeeSeesOwnSalary(getDb(), req.user!.propertyId)) {
      res.status(403).json({ error: 'SALARY_HIDDEN', message: 'عرض المرتب معطّل من الإدارة — راجع المدير أو الموارد البشرية' });
      return;
    }
  }
  const db = getDb();
  const slip = await getPayslip(db, req.user!.propertyId, Number(req.params.id), Number(req.params.employeeId));
  res.json({ payslip: slip });
});

// ===== POINTS LEADERBOARD =====

hrRouter.get('/hr/points/leaderboard', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const period = String(req.query.period || 'month');
  if (!['day', 'week', 'month', 'all'].includes(period)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الفترة لازم تكون يوم أو أسبوع أو شهر أو الكل' });
    return;
  }
  const board = await pointsLeaderboard(db, req.user!.propertyId, period as 'day' | 'week' | 'month' | 'all');
  res.json({ period, leaderboard: board });
});

// ===== ATTENDANCE DEVICES (Hikvision terminal, migration 056) =====
// The terminal is on the hotel LAN; a sync agent on the hotel PC
// (tools/hikvision-sync) pushes punches with a per-device Bearer
// token. Manager endpoints manage devices + map unmapped person
// numbers to employees (backfilling their punches).

hrRouter.get('/hr/attendance-devices', requireAuth, requirePermission('hr.view', 'hr.employees.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ devices: await listDevices(db, req.user!.propertyId) });
});

// NOTE: create/regenerate deliberately do NOT use runIdempotent —
// its response cache would persist the one-time plaintext token in
// idempotency_keys. The token is returned exactly once, here.
hrRouter.post('/hr/attendance-devices', requireAuth, requirePermission('hr.devices.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const out = await withTransaction(async () => {
    const db = getDb();
    return await createDevice(db, req.user!.propertyId, req.body || {}, req.user!);
  });
  res.status(201).json(out);
});

hrRouter.post('/hr/attendance-devices/:id/regenerate-token', requireAuth, requirePermission('hr.devices.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const out = await withTransaction(async () => {
    const db = getDb();
    return await regenerateDeviceToken(db, req.user!.propertyId, Number(req.params.id), req.user!);
  });
  res.json(out);
});

// Delete a device registration (old duplicates). Same permission as
// create/regenerate. Punches are detached (device_id = NULL), never
// deleted — see deleteDevice in deviceAttendanceService.
hrRouter.delete('/hr/attendance-devices/:id', requireAuth, requirePermission('hr.devices.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const out = await withTransaction(async () => {
    const db = getDb();
    return await deleteDevice(db, req.user!.propertyId, Number(req.params.id), req.user!);
  });
  res.json(out);
});


// Direct push values for the terminal's HTTP Listening screen
// (migration 105). The secret URL is returned exactly once, here;
// no idempotency cache may persist it.
hrRouter.post('/hr/attendance-devices/:id/push-secret', requireAuth, requirePermission('hr.devices.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const out = await withTransaction(async () =>
    generateDevicePushSecret(getDb(), req.user!.propertyId, Number(req.params.id), req.user!));
  res.json(out);
});

// Terminal -> Kelany direct push. No user session: the per-device
// secret in the URL path IS the credential (the terminal cannot
// send headers). Never log the path. Always 200 on a valid secret
// — even for heartbeats/ignored events — so the terminal does not
// retry non-punches forever; dedupe makes punch retries safe.
hrRouter.post('/devices/hikvision-push/:deviceId/:secret', async (req, res) => {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xff || req.ip || req.socket?.remoteAddress || 'unknown';
  const rl = checkRateLimit('device-hikvision-push', ip, 600, 10 * 60 * 1000);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.status(429).json({ error: 'PUSH_RATE_LIMITED', message: 'طلبات دفع كتير من نفس الشبكة — استنى شوية' });
    return;
  }
  const db = getDb();
  const device = await authenticateDevicePush(db, Number(req.params.deviceId), String(req.params.secret || ''));
  if (!device) {
    res.status(401).json({ error: 'DEVICE_UNAUTHORIZED', message: 'رابط دفع الجهاز غير صحيح' });
    return;
  }
  let raw = '';
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) {
    raw = JSON.stringify(req.body);
  } else {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 2 * 1024 * 1024) {
        res.status(413).json({ error: 'PUSH_TOO_LARGE', message: 'حجم حدث الجهاز كبير جدًا' });
        return;
      }
      chunks.push(chunk as Buffer);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }
  const events = parseHikvisionPushBody(raw, String(req.headers['content-type'] || ''));
  const counts = await withTransaction(async () => {
    const txDb = getDb();
    const out = await ingestDevicePunches(txDb, device, events, { deviceOk: true, transport: 'push' });
    await recordDevicePushResult(txDb, device.id, out, events.length ? 0 : 1, diagnoseHikvisionPushBody(raw, String(req.headers['content-type'] || '')));
    return out;
  });
  res.json({ ok: true, ...counts });
});

// Short-code pairing (migration 087): the sync agent requests a
// 6-digit code and polls with its own poll secret; the manager
// approves the code next to the chosen device. The regenerated
// device token is delivered encrypted to the agent — it never
// appears in the manager UI. No idempotency cache on any of these:
// responses carry pairing secrets / ciphertext.
hrRouter.post('/devices/pairing/start', async (req, res) => {
  // Unauthenticated by design (the agent has no session yet), and
  // pending codes are capped globally — so one flooder could fill
  // the cap and lock every hotel out of pairing for 10 minutes
  // (QA 2026-12-28). Per-IP budget: a legit setup needs 1 start,
  // 20/10min leaves generous room for retries. XFF first entry is
  // the client behind Vercel's proxy; spoofing it only falls back
  // to the global pending cap, never below it.
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xff || req.ip || req.socket?.remoteAddress || 'unknown';
  const rl = checkRateLimit('device-pairing-start', ip, 20, 10 * 60 * 1000);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.status(429).json({
      error: 'PAIRING_RATE_LIMITED',
      message: 'طلبات ربط كتير من نفس الشبكة — استنى شوية وجرّب تاني'
    });
    return;
  }
  const out = await withTransaction(async () => startDevicePairing(getDb(), req.body || {}));
  res.status(201).json(out);
});

hrRouter.post('/devices/pairing/poll', async (req, res) => {
  const out = await withTransaction(async () => pollDevicePairing(getDb(), req.body || {}));
  res.json(out);
});

hrRouter.post('/hr/attendance-devices/:id/pair', requireAuth, requirePermission('hr.devices.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  const out = await withTransaction(async () =>
    approveDevicePairing(getDb(), req.user!.propertyId, Number(req.params.id), req.body || {}, req.user!));
  res.json(out);
});

hrRouter.get('/hr/device-punches/unmapped', requireAuth, requirePermission('hr.view', 'hr.employees.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ unmapped: await listUnmappedPunches(db, req.user!.propertyId) });
});

hrRouter.post('/hr/device-punches/map', requireAuth, requirePermission('hr.devices.manage', 'hr.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = req.body || {};
    const out = await mapDevicePerson(db, req.user!.propertyId, b.personId, b.employeeId, req.user!);
    return { body: out };
  });
});

// Agent ingest — no user session; the device Bearer token IS the
// credential (sha256 hash compared timing-safe). Dedup keys make
// agent retries safe, so no idempotency key is needed.
hrRouter.post('/devices/attendance/events', async (req, res) => {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const db = getDb();
  const device = await authenticateDevice(db, token);
  if (!device) {
    res.status(401).json({ error: 'DEVICE_UNAUTHORIZED', message: 'رمز الجهاز غير صحيح — راجع DEVICE_TOKEN في ملف .env عند وكيل المزامنة' });
    return;
  }
  const events = Array.isArray(req.body?.events) ? req.body.events : null;
  if (!events) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'صيغة الطلب غير صحيحة — لازم تحتوي على قائمة البصمات' });
    return;
  }
  const counts = await withTransaction(async () => {
    const txDb = getDb();
    return await ingestDevicePunches(txDb, device, events, req.body?.health);
  });
  res.json(counts);
});

// Monthly attendance report (Excel, same XLSX mechanism as
// /reports/export): summary sheet per employee + daily detail sheet,
// computed by the SAME computeMonthAttendance the payroll run uses —
// so the numbers Muhammad reads here are exactly the numbers his
// salaries are built from, device punches included. Attendance only,
// no money columns, so hr.attendance.view is enough.
hrRouter.get('/hr/attendance/month-report/export', requireAuth, requirePermission('hr.attendance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الشهر مطلوب بصيغة سنة-شهر' });
    return;
  }
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : null;
  const employees = (employeeId
    ? [await getEmployeeOrThrow(db, pid, employeeId)]
    : await db
        .prepare(`SELECT * FROM employees WHERE property_id = ? AND is_active = true AND employment_status = 'ACTIVE' ORDER BY full_name ASC`)
        .all(pid)) as Array<{ id: number; full_name: string; employee_code: string; department: string; shift_name: string }>;
  const settings = await getHrSettings(db, pid);
  const timeFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: settings.timezone, hour: '2-digit', minute: '2-digit', hour12: false
  });
  const statusAr: Record<string, string> = { PRESENT: 'حاضر', LATE: 'متأخر', ABSENT: 'غائب', LEAVE: 'إجازة', REST: 'راحة أسبوعية' };
  const policyAr: Record<string, string> = { WEEKLY: 'إجازة أسبوعية', MONTHLY_DAYS: 'عدد أيام في الشهر', NONE: 'بدون إجازة' };
  const shiftAr: Record<string, string> = { MORNING: 'صباحي', DAY: 'نهاري', EVENING: 'مسائي', NIGHT: 'ليلي', SAHAR: 'سهر', SPLIT: 'بيني', FLEXIBLE: 'غير محدد' };
  const methodAr: Record<string, string> = {
    FINGERPRINT: 'جهاز البصمة', QR: 'رمز الاستجابة', MANUAL: 'يدوي', KIOSK_PIN: 'لوحة أرقام'
  };
  const summary: Array<Record<string, string | number>> = [];
  const daily: Array<Record<string, string | number>> = [];
  for (const emp of employees) {
    const att = await computeMonthAttendance(db, pid, emp.id, month, settings);
    summary.push({
      'الموظف': emp.full_name,
      'الكود': emp.employee_code,
      'القسم': emp.department || '',
      'الوردية': shiftAr[att.shiftName] || 'وردية أخرى',
      'نظام الإجازة': policyAr[att.leavePolicy] || 'نظام آخر',
      'أيام الراحة': att.restDays,
      'رصيد الإجازة (متبقي)': att.leavePolicy === 'MONTHLY_DAYS' ? att.leaveRemaining : '',
      'ساعات الشغل': att.workedHoursTotal,
      'أيام مدفوعة (حضور+راحة+إجازة مدفوعة)': att.presentDays,
      'أيام حضور فعلي': att.workedDays,
      'أيام الغياب': att.absentDays,
      'إجازة مدفوعة': att.paidLeaveDays,
      'إجازة بدون أجر': att.unpaidLeaveDays,
      'أيام التأخير': att.lateDays.length,
      'دقائق التأخير (بعد السماح)': att.lateMinutesTotal,
      'ساعات إضافية': att.overtimeHoursTotal,
      'أيام بلا بصمة خروج': att.days.filter((d) => d.missingCheckout).length
    });
    for (const d of att.days) {
      daily.push({
        'الموظف': emp.full_name,
        'الكود': emp.employee_code,
        'التاريخ': d.date,
        'الحالة': statusAr[d.status] || 'حالة أخرى',
        'الدخول': d.checkInAt ? timeFmt.format(new Date(d.checkInAt)) : '',
        'الخروج': d.checkOutAt ? timeFmt.format(new Date(d.checkOutAt)) : '',
        'تأخير (دقيقة بعد السماح)': d.lateMinutes || 0,
        'ساعات إضافية': d.overtimeHours || 0,
        'طريقة التسجيل': d.method ? (methodAr[d.method] || 'طريقة تسجيل أخرى') : '',
        'ملاحظة': d.missingCheckout ? 'لم يسجل خروجًا' : d.autoCheckout ? 'خروج تلقائي' : ''
      });
    }
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary.map(safeSheetRow)), 'ملخص الشهر');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(daily.map(safeSheetRow)), 'تفصيل يومي');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="attendance-${month}.xlsx"; filename*=UTF-8''${encodeURIComponent(`حضور-${month}.xlsx`)}`);
  res.send(buf);
});
