import { type AuthUser } from '../middleware/auth.ts';
import { getDb, withTransaction } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { AccountingError } from './accountingService.ts';
import { decideApprovalRequest } from './approvalService.ts';

// ---------- bulk HR approval (GAP item 2 — اعتماد جماعي) ----------
// The manager's end-of-month screen: every pending HR decision
// (payroll run, advance, leave) in one list, decided in one action.
// Each item still goes through decideApprovalRequest — SoD, role
// authorization and the SYSTEM_ADMIN self-approval override apply
// per item, unchanged. Items are decided in nested savepoints, so
// one refusal (e.g. SoD on your own request) never blocks the rest:
// the result reports per-item ok/error and the caller sees exactly
// which ones went through.

export const HR_APPROVAL_TYPES = ['PAYROLL_RUN', 'SALARY_ADVANCE', 'LEAVE_REQUEST'] as const;

export interface PendingHrApproval {
  id: number;
  requestNumber: string;
  operationType: string;
  entityType: string;
  entityId: string;
  amount: number | null;
  currency: string;
  reason: string;
  requestedAt: string;
  requestedBy: number;
  requesterName: string;
  summaryAr: string;
}

export async function listPendingHrApprovals(
  db: Db,
  propertyId: number,
  redactAmounts: boolean
): Promise<PendingHrApproval[]> {
  const rows = await db
    .prepare(
      `SELECT ar.*, u.full_name AS requester_name
       FROM approval_requests ar JOIN users u ON u.id = ar.requested_by
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL'
         AND ar.operation_type IN ('PAYROLL_RUN', 'SALARY_ADVANCE', 'LEAVE_REQUEST')
       ORDER BY ar.requested_at ASC LIMIT 150`
    )
    .all(propertyId) as Array<Record<string, unknown> & { requester_name: string }>;
  return await Promise.all(rows.map(async (r) => {
    const payload = (() => {
      try {
        return JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>;
      } catch {
        return {} as Record<string, unknown>;
      }
    })();
    let summaryAr = String(r.reason || '');
    if (r.operation_type === 'PAYROLL_RUN') {
      summaryAr = `مسير رواتب ${String(payload.periodMonth || '')} (${String(payload.voucherNumber || '')}) — ${Number(payload.employeeCount || 0)} موظف`;
    } else if (r.operation_type === 'SALARY_ADVANCE') {
      const emp = await db.prepare('SELECT full_name FROM employees WHERE id = ? AND property_id = ?').get(Number(payload.employeeId || 0), propertyId) as { full_name: string } | undefined;
      summaryAr = `سلفة ${String(payload.voucherNumber || '')} — ${emp?.full_name || ''} — ${Number(payload.installments || 0)} قسط`;
    } else if (r.operation_type === 'LEAVE_REQUEST') {
      const emp = await db.prepare('SELECT full_name FROM employees WHERE id = ? AND property_id = ?').get(Number(payload.employeeId || 0), propertyId) as { full_name: string } | undefined;
      summaryAr = `إجازة ${({ ANNUAL: 'سنوية', SICK: 'مرضية', UNPAID: 'بدون أجر', EMERGENCY: 'طارئة' } as Record<string,string>)[String(payload.leaveType || '')] || 'أخرى'} — ${emp?.full_name || ''} (${String(payload.startDate || '')} — ${String(payload.endDate || '')})`;
    }
    return {
      id: Number(r.id),
      requestNumber: String(r.request_number || ''),
      operationType: String(r.operation_type || ''),
      entityType: String(r.entity_type || ''),
      entityId: String(r.entity_id || ''),
      amount: redactAmounts ? null : Number(r.amount ?? 0),
      currency: String(r.currency || ''),
      // The free-text reason embeds the amount («سلفة … — 500 على 1 قسط»),
      // so redacting the amount field alone still leaked it.
      reason: redactAmounts ? summaryAr : String(r.reason || ''),
      requestedAt: String(r.requested_at || ''),
      requestedBy: Number(r.requested_by),
      requesterName: r.requester_name || '',
      summaryAr
    };
  }));
}

export interface BulkDecideResult {
  approvalId: number;
  requestNumber: string | null;
  ok: boolean;
  error?: string;
  message?: string;
}

export async function bulkDecideHrApprovals(
  db: Db,
  propertyId: number,
  input: { approvalIds: unknown; decision: unknown; reason?: unknown },
  user: AuthUser
): Promise<{ results: BulkDecideResult[]; decided: number; failed: number }> {
  const decision = String(input.decision || '').toUpperCase();
  if (decision !== 'APPROVED' && decision !== 'REJECTED') {
    throw new AccountingError('VALIDATION_ERROR', 'القرار لازم يكون اعتماد أو رفض', 400);
  }
  const reason = String(input.reason || '').trim();
  if (decision === 'REJECTED' && !reason) {
    throw new AccountingError('VALIDATION_ERROR', 'سبب الرفض مطلوب في الرفض الجماعي', 400);
  }
  const ids = Array.isArray(input.approvalIds)
    ? [...new Set((input.approvalIds as unknown[]).map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))]
    : [];
  if (ids.length === 0) throw new AccountingError('VALIDATION_ERROR', 'اختر طلبًا واحدًا على الأقل للاعتماد الجماعي', 400);
  if (ids.length > 50) throw new AccountingError('VALIDATION_ERROR', 'الاعتماد الجماعي بحد أقصى 50 طلبًا في المرة الواحدة', 400);
  const results: BulkDecideResult[] = [];
  for (const approvalId of ids) {
    try {
      const out = await withTransaction(async () => {
        const db = getDb();
        const row = await db
          .prepare('SELECT id, request_number, operation_type, status FROM approval_requests WHERE id = ? AND property_id = ?')
          .get(approvalId, propertyId) as
          | { id: number; request_number: string; operation_type: string; status: string }
          | undefined;
        if (!row) throw Object.assign(new Error('طلب الاعتماد غير موجود'), { code: 'NOT_FOUND', statusCode: 404 });
        if (!(HR_APPROVAL_TYPES as readonly string[]).includes(row.operation_type)) {
          throw Object.assign(new Error(`الطلب ${row.request_number} ليس طلب موارد بشرية — اعتمده من مركز الموافقات`), { code: 'NOT_HR_APPROVAL', statusCode: 400 });
        }
        if (row.status !== 'PENDING_APPROVAL') {
          throw Object.assign(new Error(`الطلب ${row.request_number} تم البت فيه بالفعل`), { code: 'ALREADY_DECIDED', statusCode: 409 });
        }
        const decided = await decideApprovalRequest(db, {
          propertyId,
          approvalId,
          decision: decision as 'APPROVED' | 'REJECTED',
          reason,
          user
        }) as { requestNumber?: string } | undefined;
        return { requestNumber: decided?.requestNumber || row.request_number };
      });
      results.push({ approvalId, requestNumber: out.requestNumber, ok: true });
    } catch (e) {
      const err = e as { code?: string; message?: string };
      results.push({
        approvalId,
        requestNumber: null,
        ok: false,
        error: String(err?.code || 'ERROR'),
        message: String(err?.message || 'failed')
      });
    }
  }
  return {
    results,
    decided: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length
  };
}
