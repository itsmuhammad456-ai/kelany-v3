import { Router } from 'express';
import { getDb, withTransaction } from '../db/connection.ts';
import {
  type AuthedRequest,
  requireAuth,
  requirePermission,
  runIdempotent,
  writeAuditLog
} from '../middleware/auth.ts';
import { AccountingError } from '../services/accountingService.ts';
import { createApprovalRequest, decideApprovalRequest } from '../services/approvalService.ts';
import {
  canViewSalaries,
  createEmployee,
  getEmployeeDetail,
  getEmployeeOrThrow,
  reactivateEmployee,
  stripSalaryFields,
  terminateEmployee,
  updateEmployee
} from '../services/hrService.ts';
import { getActiveQrToken, issueQrToken, qrCardPayload, revokeQrToken } from '../services/qrService.ts';
import {
  autoCheckoutOpenSessions,
  computeMonthAttendance,
  correctAttendance,
  manualCheckIn,
  scanAttendance,
  todayBoard
} from '../services/attendanceService.ts';
import { attendanceRisks, teamMonthMatrix } from '../services/teamMatrixService.ts';
import { bulkDecideHrApprovals, listPendingHrApprovals } from '../services/hrBulkApprovalService.ts';
import { closeMonth, monthReview, reopenMonth } from '../services/monthCloseService.ts';
import {
  cancelAdvance,
  disburseAdvance,
  getAdvanceOrThrow,
  requestAdvance,
  settleAdvanceEarly
} from '../services/advanceService.ts';
import { getLeaveOrThrow, requestLeave } from '../services/leaveService.ts';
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
  reverseRun
} from '../services/payrollRunService.ts';
import { getHrSettings } from '../services/hrService.ts';
import { listGeofenceAttempts } from '../services/myBoardService.ts';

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
  const lines = detail.lines.map((l) => {
    const c = { ...l };
    for (const k of ['base_salary', 'allowances', 'gross_salary', 'net_salary', 'overtime_amount', 'late_deduction', 'absence_deduction', 'buffet_deduction', 'advance_installment', 'bonuses', 'advances', 'deductions']) delete c[k];
    return c;
  });
  return { run, lines };
}

// ===== EMPLOYEES =====

hrRouter.get('/hr/employees', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const search = String(req.query.search || '').trim();
  const department = String(req.query.department || '').trim();
  const status = String(req.query.status || '').trim();
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const where: string[] = ['property_id = ?'];
  const params: Array<string | number> = [pid];
  if (search) {
    where.push('(full_name LIKE ? OR employee_code LIKE ? OR phone LIKE ?)');
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }
  if (department) {
    where.push('department = ?');
    params.push(department);
  }
  if (status === 'ACTIVE') where.push(`employment_status = 'ACTIVE' AND is_active = 1`);
  else if (status === 'TERMINATED') where.push(`employment_status = 'TERMINATED'`);
  else if (status) {
    where.push('employment_status = ?');
    params.push(status);
  }
  const rows = db
    .prepare(`SELECT * FROM employees WHERE ${where.join(' AND ')} ORDER BY full_name LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as Array<Record<string, unknown>>;
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM employees WHERE ${where.join(' AND ')}`).get(...params) as { c: number }).c;
  res.json({ employees: rows.map((r) => stripSalaryFields(r, req.user!)), total });
});

hrRouter.post('/hr/employees', requireAuth, requirePermission('hr.employees.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = req.body || {};
    const emp = createEmployee(db, req.user!.propertyId, {
      employeeCode: b.employeeCode,
      fullName: b.fullName,
      department: b.department,
      jobTitle: b.jobTitle,
      phone: b.phone,
      hireDate: b.hireDate,
      baseSalary: Number(b.baseSalary || 0),
      shiftName: b.shiftName,
      nationalId: b.nationalId,
      allowances: b.allowances,
      salaryEffectiveFrom: b.salaryEffectiveFrom,
      userId: b.userId,
      defaultContainerId: b.defaultContainerId
    }, req.user!);
    return { statusCode: 201, body: { id: emp.id, employee: emp } };
  });
});

hrRouter.get('/hr/employees/:id', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const detail = getEmployeeDetail(db, req.user!.propertyId, Number(req.params.id), req.user!);
  res.json({ employee: detail });
});

hrRouter.put('/hr/employees/:id', requireAuth, requirePermission('hr.employees.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = req.body || {};
    const emp = updateEmployee(db, req.user!.propertyId, Number(req.params.id), {
      fullName: b.fullName,
      department: b.department,
      jobTitle: b.jobTitle,
      phone: b.phone,
      hireDate: b.hireDate,
      baseSalary: b.baseSalary !== undefined ? Number(b.baseSalary) : undefined,
      shiftName: b.shiftName,
      nationalId: b.nationalId,
      allowances: b.allowances,
      salaryEffectiveFrom: b.salaryEffectiveFrom,
      userId: b.userId,
      defaultContainerId: b.defaultContainerId,
      salaryChangeReason: b.salaryChangeReason
    }, req.user!);
    return { body: { employee: emp } };
  });
});

hrRouter.post('/hr/employees/:id/terminate', requireAuth, requirePermission('hr.employees.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const emp = terminateEmployee(db, req.user!.propertyId, Number(req.params.id), req.user!, req.body?.reason);
    return { body: { employee: emp } };
  });
});

hrRouter.post('/hr/employees/:id/reactivate', requireAuth, requirePermission('hr.employees.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const emp = reactivateEmployee(db, req.user!.propertyId, Number(req.params.id), req.user!);
    return { body: { employee: emp } };
  });
});

// ===== QR =====

hrRouter.post('/hr/employees/:id/qr-issue', requireAuth, requirePermission('hr.employees.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const settings = getHrSettings(db, req.user!.propertyId);
    const out = issueQrToken(db, req.user!.propertyId, Number(req.params.id), req.user!.id, settings);
    writeAuditLog(db, {
      propertyId: req.user!.propertyId, userId: req.user!.id, username: req.user!.username,
      action: 'EMPLOYEE_QR_ISSUED', entityType: 'EMPLOYEE', entityId: Number(req.params.id),
      after: { tokenVersion: out.version, expiresAt: out.expiresAt }
    });
    return { body: out };
  });
});

hrRouter.post('/hr/employees/:id/qr-revoke', requireAuth, requirePermission('hr.employees.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const out = revokeQrToken(db, req.user!.propertyId, Number(req.params.id), req.user!.id);
    writeAuditLog(db, {
      propertyId: req.user!.propertyId, userId: req.user!.id, username: req.user!.username,
      action: 'EMPLOYEE_QR_REVOKED', entityType: 'EMPLOYEE', entityId: Number(req.params.id),
      after: { revoked: out.revoked }
    });
    return { body: out };
  });
});

hrRouter.get('/hr/employees/:id/qr-card', requireAuth, requirePermission('hr.employees.manage', 'hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const card = qrCardPayload(db, req.user!.propertyId, Number(req.params.id));
  if (!card.token) {
    res.status(404).json({ error: 'NO_ACTIVE_TOKEN', message: 'لا يوجد رمز QR نشط لهذا الموظف — أصدر رمزًا أولًا' });
    return;
  }
  res.json({ card });
});

// Reception-issued self check-in link: the employee opens
// /check-in?token=... on their phone and taps حضور/انصراف (geofenced).
// Reuses the existing QR token — no new token system. The token value
// itself is never written to any log; only the link is returned, same
// as the qr-card endpoint above (reception already has hr.view).
hrRouter.get('/hr/employees/:id/checkin-link', requireAuth, requirePermission('hr.employees.manage', 'hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const active = getActiveQrToken(db, req.user!.propertyId, Number(req.params.id));
  if (!active) {
    res.status(404).json({ error: 'NO_ACTIVE_TOKEN', message: 'لا يوجد رمز QR نشط لهذا الموظف — أصدر رمزًا أولًا' });
    return;
  }
  res.json({
    employeeId: Number(req.params.id),
    checkinPath: `/check-in?token=${active.token}`,
    expiresAt: active.expiresAt,
    tokenVersion: active.tokenVersion
  });
});

// ===== ATTENDANCE =====

hrRouter.post('/hr/attendance/scan', requireAuth, requirePermission('hr.attendance.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const out = scanAttendance(db, req.user!.propertyId, req.body || {}, req.user!);
    return { body: out };
  });
});

// Manual desk fallback (design §11.2 Q10): the camera/QR fails, so the
// receptionist types the employee code. Same auto-detect, duplicate
// window and late-flag logic as the scan endpoint; the row is written
// with method='MANUAL' and recorded_by = the receptionist. This is NOT
// a correction — POST /hr/attendance/correct stays manager/HR only.
hrRouter.post('/hr/attendance/manual', requireAuth, requirePermission('hr.attendance.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const out = manualCheckIn(db, req.user!.propertyId, req.body || {}, req.user!);
    return { body: out };
  });
});

hrRouter.get('/hr/attendance/today', requireAuth, requirePermission('hr.attendance.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(todayBoard(db, req.user!.propertyId));
});

// Geofence attempts log (migration 039) — manager/admin only
// (hr.geofence.view). Newest first, both ALLOWED and DENIED.
hrRouter.get('/hr/attendance/geofence-attempts', requireAuth, requirePermission('hr.geofence.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const result = typeof req.query.result === 'string' ? req.query.result : undefined;
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : undefined;
  res.json(listGeofenceAttempts(db, req.user!.propertyId, { limit, offset, result, employeeId }));
});

hrRouter.get('/hr/attendance/month', requireAuth, requirePermission('hr.attendance.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const employeeId = Number(req.query.employeeId);
  const month = String(req.query.month || '');
  if (!employeeId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'employeeId and month (YYYY-MM) are required' });
    return;
  }
  const emp = getEmployeeOrThrow(db, req.user!.propertyId, employeeId);
  const att = computeMonthAttendance(db, req.user!.propertyId, employeeId, month);
  const events = db
    .prepare(
      `SELECT * FROM attendance_events WHERE property_id = ? AND employee_id = ? AND substr(event_date, 1, 7) = ? ORDER BY event_at ASC, id ASC`
    )
    .all(req.user!.propertyId, employeeId, month);
  res.json({ employee: { id: emp.id, fullName: emp.full_name, employeeCode: emp.employee_code }, attendance: att, events });
});

// ===== TEAM MATRIX + RISKS (GAP item 2) =====
// One screen for the whole team: a daily matrix (rows = employees,
// columns = days) plus the risk list (repeated absence/lateness,
// days with no registration at all). Both read the same event log
// as the per-employee month view — no second source of truth.
hrRouter.get('/hr/attendance/matrix', requireAuth, requirePermission('hr.attendance.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'month (YYYY-MM) is required' });
    return;
  }
  res.json(teamMonthMatrix(db, req.user!.propertyId, month));
});

hrRouter.get('/hr/attendance/risks', requireAuth, requirePermission('hr.attendance.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'month (YYYY-MM) is required' });
    return;
  }
  res.json(attendanceRisks(db, req.user!.propertyId, month));
});

// ===== BULK HR APPROVALS (GAP item 2 — اعتماد جماعي) =====
// Pending HR decisions only (PAYROLL_RUN / SALARY_ADVANCE /
// LEAVE_REQUEST). Each item is still decided through
// decideApprovalRequest (SoD + role rules apply per item); the
// bulk call reports per-item ok/error so one refusal never blocks
// the rest. Non-HR approvals stay in the Approvals Center.
hrRouter.get('/hr/approvals/pending', requireAuth, requirePermission('approvals.view', 'hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const approvals = listPendingHrApprovals(db, req.user!.propertyId, !canViewSalaries(req.user!));
  res.json({ approvals });
});

hrRouter.post('/hr/approvals/bulk-decide', requireAuth, requirePermission('approvals.decide'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = req.body || {};
    const out = bulkDecideHrApprovals(db, req.user!.propertyId, {
      approvalIds: b.approvalIds,
      decision: b.decision,
      reason: b.reason
    }, req.user!);
    return { body: out };
  });
});

hrRouter.post('/hr/attendance/correct', requireAuth, requirePermission('hr.attendance.manage'), (req: AuthedRequest, res) => {
  // Manual corrections are manager/HR only — the receptionist cannot
  // waive lateness or invent check-ins (§2.4).
  if (!isManager(req.user!) && req.user!.roleCode !== 'HR_STAFF' && req.user!.roleCode !== 'FRONT_DESK_MANAGER') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'تصحيح الحضور يدويًا للمدير أو الموارد البشرية فقط' });
    return;
  }
  runIdempotent(req, res, (db) => {
    const b = req.body || {};
    const event = correctAttendance(db, req.user!.propertyId, {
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

hrRouter.post('/hr/attendance/auto-checkout', requireAuth, requirePermission('hr.attendance.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const out = autoCheckoutOpenSessions(db, req.user!.propertyId, req.user!);
    return { body: out };
  });
});

// ===== LEAVES =====

hrRouter.get('/hr/leaves', requireAuth, requirePermission('hr.attendance.view'), (req: AuthedRequest, res) => {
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
  const rows = db
    .prepare(
      `SELECT lr.*, e.full_name, e.employee_code FROM leave_requests lr JOIN employees e ON e.id = lr.employee_id
       WHERE ${where.join(' AND ')} ORDER BY lr.id DESC LIMIT 200`
    )
    .all(...params);
  res.json({ leaves: rows });
});

hrRouter.post('/hr/leaves', requireAuth, requirePermission('hr.attendance.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = req.body || {};
    const leave = requestLeave(db, req.user!.propertyId, {
      employeeId: Number(b.employeeId),
      leaveType: String(b.leaveType || ''),
      startDate: String(b.startDate || ''),
      endDate: String(b.endDate || ''),
      reason: String(b.reason || '')
    }, req.user!);
    const emp = getEmployeeOrThrow(db, req.user!.propertyId, leave.employee_id);
    const approval = createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: 'LEAVE_REQUEST',
      entityType: 'LEAVE_REQUEST',
      entityId: leave.id,
      amount: 0,
      currency: 'EGP',
      reason: `إجازة ${leave.leave_type} للموظف ${emp.full_name} (${leave.start_date} — ${leave.end_date}) — ${leave.reason || ''}`,
      payload: { leaveId: leave.id, employeeId: leave.employee_id, leaveType: leave.leave_type, startDate: leave.start_date, endDate: leave.end_date },
      requestedBy: req.user!.id
    });
    return { statusCode: 201, body: { leave, approvalRequestId: approval.id, requestNumber: approval.requestNumber } };
  });
});

hrRouter.post('/hr/leaves/:id/decide', requireAuth, requirePermission('approvals.decide'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const leave = getLeaveOrThrow(db, req.user!.propertyId, Number(req.params.id));
    const appr = db
      .prepare(
        `SELECT id FROM approval_requests WHERE property_id = ? AND operation_type = 'LEAVE_REQUEST' AND entity_type = 'LEAVE_REQUEST' AND entity_id = ? AND status = 'PENDING_APPROVAL' ORDER BY id DESC LIMIT 1`
      )
      .get(req.user!.propertyId, String(leave.id)) as { id: number } | undefined;
    if (!appr) {
      throw new AccountingError('NO_PENDING_APPROVAL', 'لا يوجد طلب اعتماد معلق لهذه الإجازة', 409);
    }
    const { decision, reason } = req.body || {};
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      throw new AccountingError('INVALID_DECISION', 'decision must be APPROVED or REJECTED');
    }
    const out = decideApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      approvalId: appr.id,
      decision,
      reason,
      user: req.user!
    });
    return { body: out };
  });
});

// ===== ADVANCES =====

hrRouter.get('/hr/advances', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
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
  const rows = db
    .prepare(
      `SELECT a.*, e.full_name, e.employee_code FROM employee_advances a JOIN employees e ON e.id = a.employee_id
       WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT 200`
    )
    .all(...params);
  res.json({ advances: rows });
});

hrRouter.post('/hr/advances', requireAuth, requirePermission('hr.advances.request'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = req.body || {};
    const adv = requestAdvance(db, req.user!.propertyId, {
      employeeId: Number(b.employeeId),
      amount: Number(b.amount),
      installments: b.installments !== undefined ? Number(b.installments) : 1,
      reason: String(b.reason || '')
    }, req.user!);
    const emp = getEmployeeOrThrow(db, req.user!.propertyId, adv.employee_id);
    const approval = createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: 'SALARY_ADVANCE',
      entityType: 'EMPLOYEE_ADVANCE',
      entityId: adv.id,
      amount: adv.amount,
      currency: 'EGP',
      reason: `سلفة ${adv.voucher_number} للموظف ${emp.full_name} — ${adv.amount} على ${adv.installments} قسط (${adv.installment_amount}/قسط) — ${adv.reason || ''}`,
      payload: { advanceId: adv.id, employeeId: adv.employee_id, installments: adv.installments, installmentAmount: adv.installment_amount, voucherNumber: adv.voucher_number },
      requestedBy: req.user!.id
    });
    db.prepare('UPDATE employee_advances SET approval_request_id = ? WHERE id = ?').run(approval.id, adv.id);
    return { statusCode: 201, body: { advance: getAdvanceOrThrow(db, req.user!.propertyId, adv.id), approvalRequestId: approval.id, requestNumber: approval.requestNumber } };
  });
});

hrRouter.get('/hr/advances/:id', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const adv = getAdvanceOrThrow(db, req.user!.propertyId, Number(req.params.id));
  const emp = getEmployeeOrThrow(db, req.user!.propertyId, adv.employee_id);
  const recoveries = db
    .prepare(`SELECT * FROM employee_advance_recoveries WHERE advance_id = ? ORDER BY id ASC`)
    .all(adv.id);
  res.json({ advance: adv, employee: { id: emp.id, fullName: emp.full_name, employeeCode: emp.employee_code }, recoveries });
});

hrRouter.post('/hr/advances/:id/disburse', requireAuth, requirePermission('hr.advances.disburse'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const out = disburseAdvance(db, req.user!.propertyId, Number(req.params.id), Number(req.body?.containerId), req.user!);
    return { body: { advance: getAdvanceOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.post('/hr/advances/:id/settle-early', requireAuth, requirePermission('hr.advances.disburse'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const out = settleAdvanceEarly(db, req.user!.propertyId, Number(req.params.id), Number(req.body?.containerId), req.user!);
    return { body: { advance: getAdvanceOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.post('/hr/advances/:id/cancel', requireAuth, requirePermission('hr.advances.disburse'), (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إلغاء السلفة للمدير فقط' });
    return;
  }
  runIdempotent(req, res, (db) => {
    const adv = cancelAdvance(db, req.user!.propertyId, Number(req.params.id), String(req.body?.reason || ''), req.user!);
    return { body: { advance: adv } };
  });
});

// ===== PAYROLL RUNS =====

hrRouter.get('/hr/payroll/runs', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = db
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
hrRouter.get('/hr/payroll/month-review', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'month (YYYY-MM) is required' });
    return;
  }
  const review = monthReview(db, req.user!.propertyId, month);
  if (!canViewSalaries(req.user!) && review.run) {
    // Same rule as the runs list: money totals are hidden from
    // hr.view-only callers, never a fake 0.
    (review.run as unknown as Record<string, unknown>).grossTotal = null;
    (review.run as unknown as Record<string, unknown>).netTotal = null;
  }
  res.json({ review });
});

hrRouter.post('/hr/payroll/month-close', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إغلاق الشهر للمدير فقط' });
    return;
  }
  runIdempotent(req, res, (db) => {
    const out = closeMonth(db, req.user!.propertyId, String(req.body?.periodMonth || ''), req.user!, req.body?.notes);
    return { body: out };
  });
});

hrRouter.post('/hr/payroll/month-reopen', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إعادة فتح الشهر للمدير فقط' });
    return;
  }
  runIdempotent(req, res, (db) => {
    const row = reopenMonth(db, req.user!.propertyId, String(req.body?.periodMonth || ''), req.user!, String(req.body?.reason || ''));
    return { body: { close: row } };
  });
});

hrRouter.post('/hr/payroll/runs', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const run = createRun(db, req.user!.propertyId, String(req.body?.periodMonth || ''), req.user!, req.body?.notes);
    return { statusCode: 201, body: { run } };
  });
});

hrRouter.get('/hr/payroll/runs/:id', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const detail = getRunDetail(db, req.user!.propertyId, Number(req.params.id));
  res.json(redactRun(detail as unknown as { run: Record<string, unknown>; lines: Array<Record<string, unknown>> }, req.user!));
});

hrRouter.post('/hr/payroll/runs/:id/recompute', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const run = recomputeRun(db, req.user!.propertyId, Number(req.params.id), req.user!);
    return { body: { run } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/submit', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const { run, netTotal } = prepareSubmit(db, req.user!.propertyId, Number(req.params.id));
    const approval = createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: 'PAYROLL_RUN',
      entityType: 'PAYROLL_RUN',
      entityId: run.id,
      amount: netTotal,
      currency: 'EGP',
      reason: `مسير رواتب شهر ${run.period_month} (${run.voucher_number}) — ${run.employee_count} موظف — صافي مستحق ${netTotal}`,
      payload: { runId: run.id, voucherNumber: run.voucher_number, periodMonth: run.period_month, employeeCount: run.employee_count, grossTotal: run.gross_total, netTotal },
      requestedBy: req.user!.id
    });
    markRunPendingApproval(db, req.user!.propertyId, run.id, approval.id);
    return { body: { run: getRunOrThrow(db, req.user!.propertyId, run.id), approvalRequestId: approval.id, requestNumber: approval.requestNumber } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/reopen', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const run = reopenRejectedRun(db, req.user!.propertyId, Number(req.params.id), req.user!);
    return { body: { run } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/pay', requireAuth, requirePermission('hr.payroll.pay'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const out = payRun(db, req.user!.propertyId, Number(req.params.id), Number(req.body?.containerId), req.user!, req.body?.lineContainers);
    return { body: { run: getRunOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.post('/hr/payroll/runs/:id/reverse', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'عكس المسير للمدير فقط' });
    return;
  }
  runIdempotent(req, res, (db) => {
    const out = reverseRun(db, req.user!.propertyId, Number(req.params.id), req.user!, String(req.body?.reason || ''));
    return { body: { run: getRunOrThrow(db, req.user!.propertyId, Number(req.params.id)), ...out } };
  });
});

hrRouter.put('/hr/payroll/runs/:id/lines/:lineId', requireAuth, requirePermission('hr.payroll.prepare'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = req.body || {};
    const line = correctLine(db, req.user!.propertyId, Number(req.params.id), Number(req.params.lineId), {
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

hrRouter.get('/hr/payroll/runs/:id/payslip/:employeeId', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const slip = getPayslip(db, req.user!.propertyId, Number(req.params.id), Number(req.params.employeeId));
  if (!canViewSalaries(req.user!)) {
    const line = { ...(slip.line as unknown as Record<string, unknown>) };
    for (const k of ['base_salary', 'allowances', 'gross_salary', 'net_salary', 'overtime_amount', 'late_deduction', 'absence_deduction', 'buffet_deduction', 'advance_installment']) delete line[k];
    res.json({ payslip: { ...slip, line } });
    return;
  }
  res.json({ payslip: slip });
});

// ===== POINTS LEADERBOARD =====

hrRouter.get('/hr/points/leaderboard', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const period = String(req.query.period || 'month');
  if (!['day', 'week', 'month', 'all'].includes(period)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'period must be day|week|month|all' });
    return;
  }
  const board = pointsLeaderboard(db, req.user!.propertyId, period as 'day' | 'week' | 'month' | 'all');
  res.json({ period, leaderboard: board });
});
