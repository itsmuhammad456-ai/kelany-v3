import { Router } from 'express';
import type { Response } from 'express';
import { getDb } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, writeArabicAuditLog } from '../middleware/auth.ts';
import { requireBusinessDayOpen } from '../services/dayLockService.ts';

// CONV-MONEY: runIdempotent's callback becomes async when auth.ts converts
// (CONV-PEOPLE); until then the sync implementation cannot await it. This
// alias types the call in its final async form so call sites need no change
// at integration — only this alias is deleted then.

import { createApprovalRequest } from '../services/approvalService.ts';
import { createPaymentRecord, resolvePaymentFx } from './financeRoutes.ts';
import {
  GuestCreditError,
  assertGuestCreditVisible,
  createRefundTx,
  createSpendTx,
  getGuestCreditBalance,
  type GuestCreditServiceKind,
  type GuestCreditServiceType
} from '../services/guestCreditService.ts';
import { getBaseCurrency } from '../services/fxService.ts';

/**
 * Guest credit account (migration 041, track B).
 *
 * - GET /guests/:id/credit — balance + full ledger (guest-level
 *   visibility enforced server-side).
 * - POST /guests/:id/credit/top-up — direct cash top-up: a normal
 *   payment (same FX / container / proof / approval flow) flagged
 *   creditTopUp, so the whole amount becomes 2304 credit on approval.
 *   A pending top-up is visible as "شحن معلّق" and never spendable.
 * - POST /guests/:id/credit/spend — record a spend (reservation holds
 *   at once); manager approval executes the internal journal.
 * - POST /guests/:id/credit/refund — record a cash refund request;
 *   only a manager decision executes the cash-out.
 *
 * Recording is a receptionist job (payments.record); deciding is the
 * manager's (approvals.decide, enforced in decideApprovalRequest).
 */
export const guestCreditRouter = Router();

async function guestOr404(db: Db, propertyId: number, guestId: number) {
  const g = await db.prepare('SELECT id, guest_code, full_name_ar, full_name, phone FROM guests WHERE id = ? AND property_id = ?').get(guestId, propertyId) as
    | { id: number; guest_code: string; full_name_ar: string | null; full_name: string | null; phone: string | null }
    | undefined;
  if (!g) throw new GuestCreditError('GUEST_NOT_FOUND', 'الضيف غير موجود', 404);
  return g;
}

guestCreditRouter.get('/guests/:id/credit', requireAuth, requirePermission('payments.record', 'accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const guestId = Number(req.params.id);
  const guest = await guestOr404(db, pid, guestId);
  await assertGuestCreditVisible(db, pid, req.user!, guestId);
  const balance = await getGuestCreditBalance(db, pid, guestId);
  const transactions = await db
    .prepare(
      `SELECT t.*, u1.full_name AS recorded_by_name, u2.full_name AS approved_by_name
       FROM guest_credit_transactions t
       LEFT JOIN users u1 ON u1.id = t.created_by
       LEFT JOIN users u2 ON u2.id = t.approved_by
       WHERE t.property_id = ? AND t.guest_id = ?
       ORDER BY t.id DESC LIMIT 100`
    )
    .all(pid, guestId);
  res.json({ guest, balance, transactions });
});

guestCreditRouter.post('/guests/:id/credit/top-up', requireAuth, requirePermission('payments.record'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const guestId = Number(req.params.id);
  const b = (req.body || {}) as Record<string, unknown>;
  const amount = parseStrictMoney(b.amount);
  if (amount === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'مبلغ الشحن يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط' });
    return;
  }
  const guest = await guestOr404(db, pid, guestId);
  await assertGuestCreditVisible(db, pid, req.user!, guestId);
  const base = await getBaseCurrency(db, pid);
  const fx = await resolvePaymentFx(db, pid, req.user!, {
    currency: base,
    originalAmount: amount,
    amount,
    bookingId: undefined
  });
  await runIdempotent(req, res, async (txDb) => {
    const out = await createPaymentRecord(txDb, {
      propertyId: pid,
      user: req.user!,
      body: {
        guestId,
        containerId: b.containerId,
        cashBoxId: b.cashBoxId,
        paymentMethod: String(b.paymentMethod || 'CASH'),
        gatewayReference: String(b.gatewayReference || ''),
        proofPhotoPath: String(b.proofPhotoPath || ''),
        notes: String(b.notes || `شحن رصيد للضيف ${guest.full_name_ar || guest.full_name || ''}`),
        creditTopUp: true
      },
      fx
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'GUEST_CREDIT_TOP_UP_RECORDED',
      entityType: 'GUEST',
      entityId: guestId,
      entityLabel: guest.guest_code,
      messageAr: `تم تسجيل شحن رصيد ${amount} ${base} للضيف ${guest.full_name_ar || guest.full_name || ''} — بانتظار اعتماد المدير، الشحن المعلّق لا يُصرف قبل الاعتماد`,
      after: { paymentId: out.paymentId, amount, approvalRequestId: out.approvalRequestId, pendingApproval: true }
    });
    return { statusCode: 201, body: { ...out, guestId, guestName: guest.full_name_ar || guest.full_name } };
  });
});

guestCreditRouter.post('/guests/:id/credit/spend', requireAuth, requirePermission('payments.record'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const guestId = Number(req.params.id);
  const b = (req.body || {}) as Record<string, unknown>;
  const guest = await guestOr404(db, pid, guestId);
  await assertGuestCreditVisible(db, pid, req.user!, guestId);
  await runIdempotent(req, res, async (txDb) => {
    const tx = await createSpendTx(txDb, {
      propertyId: pid,
      user: req.user!,
      guestId,
      bookingId: b.bookingId ? Number(b.bookingId) : null,
      amount: b.amount,
      serviceType: (String(b.serviceType || 'OTHER') as GuestCreditServiceType) || 'OTHER',
      // No explicit kind: a spend tied to a booking settles its folio
      // (FOLIO); anything without a booking is a direct service — the
      // spend itself recognises the revenue (DIRECT). Never default to
      // FOLIO without a booking: that would credit GUEST_AR for a
      // charge that never existed.
      serviceKind: b.serviceKind
        ? (String(b.serviceKind) as GuestCreditServiceKind)
        : (b.bookingId ? 'FOLIO' : 'DIRECT'),
      serviceOrderId: b.serviceOrderId ? Number(b.serviceOrderId) : null,
      serviceReference: b.serviceReference ? String(b.serviceReference) : undefined,
      notes: b.notes ? String(b.notes) : undefined
    });
    const approval = await createApprovalRequest(txDb, {
      propertyId: pid,
      operationType: 'GUEST_CREDIT_SPEND',
      entityType: 'GUEST_CREDIT',
      entityId: tx.id,
      bookingId: tx.booking_id,
      guestId,
      amount: tx.amount,
      currency: tx.currency,
      reason: `صرف ${tx.amount} ${tx.currency} من رصيد الضيف ${guest.full_name_ar || guest.full_name || ''}${tx.service_reference ? ` — ${tx.service_reference}` : ''}`,
      payload: { transactionId: tx.id, serviceType: tx.service_type, serviceOrderId: tx.service_order_id },
      requestedBy: req.user!.id
    });
    await txDb.prepare('UPDATE guest_credit_transactions SET approval_request_id = ? WHERE id = ?').run(approval.id, tx.id);
    const bal = await getGuestCreditBalance(txDb, pid, guestId);
    return {
      statusCode: 201,
      body: {
        transactionId: tx.id,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        amount: tx.amount,
        currency: tx.currency,
        status: 'PENDING_APPROVAL',
        availableAfter: bal.available,
        pendingApproval: true
      }
    };
  });
});

guestCreditRouter.post('/guests/:id/credit/refund', requireAuth, requirePermission('payments.record'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const guestId = Number(req.params.id);
  const b = (req.body || {}) as Record<string, unknown>;
  const guest = await guestOr404(db, pid, guestId);
  await assertGuestCreditVisible(db, pid, req.user!, guestId);
  await runIdempotent(req, res, async (txDb) => {
    const tx = await createRefundTx(txDb, {
      propertyId: pid,
      user: req.user!,
      guestId,
      amount: b.amount,
      containerId: Number(b.containerId || 0),
      notes: b.notes ? String(b.notes) : undefined
    });
    const approval = await createApprovalRequest(txDb, {
      propertyId: pid,
      operationType: 'GUEST_CREDIT_REFUND',
      entityType: 'GUEST_CREDIT',
      entityId: tx.id,
      guestId,
      amount: tx.amount,
      currency: tx.currency,
      reason: `استرداد ${tx.amount} ${tx.currency} نقدًا من رصيد الضيف ${guest.full_name_ar || guest.full_name || ''} — بموافقة المدير`,
      payload: { transactionId: tx.id, containerId: tx.container_id },
      requestedBy: req.user!.id
    });
    await txDb.prepare('UPDATE guest_credit_transactions SET approval_request_id = ? WHERE id = ?').run(approval.id, tx.id);
    const bal = await getGuestCreditBalance(txDb, pid, guestId);
    return {
      statusCode: 201,
      body: {
        transactionId: tx.id,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        amount: tx.amount,
        currency: tx.currency,
        status: 'PENDING_APPROVAL',
        availableAfter: bal.available,
        pendingApproval: true
      }
    };
  });
});
