import { Router } from 'express';
import type { Response } from 'express';
import { getDb } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent } from '../middleware/auth.ts';
import { requireBusinessDayOpen } from '../services/dayLockService.ts';

// CONV-MONEY: runIdempotent's callback becomes async when auth.ts converts
// (CONV-PEOPLE); until then the sync implementation cannot await it. This
// alias types the call in its final async form so call sites need no change
// at integration — only this alias is deleted then.

import { createApprovalRequest } from '../services/approvalService.ts';
import { getBaseCurrency } from '../services/fxService.ts';
import { getContainerOrThrow, getPortionBalance } from '../services/cashContainerService.ts';
import {
  ProfitDistributionError,
  createDistribution,
  createPartner,
  createPartnerWithdrawal,
  deleteDistribution,
  getDistributionDetail,
  getDistributionReport,
  getMainBoxId,
  getOverview,
  getPartnerBalance,
  getPartnerOrThrow,
  getPartnerStatement,
  getWithdrawalOrThrow,
  linkDistributionApproval,
  linkWithdrawalApproval,
  listDistributions,
  listPartners,
  listPeriodsWithDistribution,
  listWithdrawals,
  previewDistribution,
  submitDistribution,
  updatePartner
} from '../services/profitDistributionService.ts';

/**
 * Professional profit distribution (migration 043, البند 21).
 *
 * - Partners are managed here (Settings → Partners section calls the
 *   same endpoints): shares must sum to 100.00 across ACTIVE partners
 *   when a distribution is created — enforced in the service.
 * - POST /profit-distributions — creates a DRAFT from a CLOSED
 *   period (net income from the closing journal's 3102 line — the
 *   live ledger). POST /:id/submit sends it to the Approvals Center
 *   (PROFIT_DISTRIBUTION); approval posts Dr 3102 / Cr 2305.
 * - POST /profit-distributions/withdrawals — a partner's cash
 *   withdrawal (base currency only, from the CB-MAIN portion of the
 *   chosen container); approval posts Dr 2305 / Cr container.
 * - Recording is profit_distribution.manage; deciding is the
 *   manager's (approvals.decide, enforced in decideApprovalRequest).
 */
export const profitDistributionRouter = Router();

const MANAGE = requirePermission('profit_distribution.manage');
const VIEW = requirePermission('profit_distribution.view', 'profit_distribution.manage');

profitDistributionRouter.get('/profit-distributions/overview', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getOverview(db, req.user!.propertyId));
});

profitDistributionRouter.get('/profit-distributions/periods', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ periods: await listPeriodsWithDistribution(db, req.user!.propertyId) });
});

// ---------- partners ----------

profitDistributionRouter.get('/profit-distributions/partners', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const partners = await listPartners(db, pid);
  res.json({
    partners,
    sharesSum: partners.filter((p) => Boolean(p.is_active)).reduce((s, p) => s + p.share_percent, 0),
    currency: await getBaseCurrency(db, pid)
  });
});

profitDistributionRouter.post('/profit-distributions/partners', requireAuth, MANAGE, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const partner = await createPartner(db, {
      propertyId: req.user!.propertyId,
      user: req.user!,
      nameAr: String(b.nameAr || ''),
      nameEn: b.nameEn ? String(b.nameEn) : '',
      sharePercent: Number(b.sharePercent || 0),
      linkedUserId: b.linkedUserId ? Number(b.linkedUserId) : null
    });
    return { statusCode: 201, body: { partner } };
  });
});

profitDistributionRouter.put('/profit-distributions/partners/:id', requireAuth, MANAGE, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const partner = await updatePartner(db, {
      propertyId: req.user!.propertyId,
      user: req.user!,
      partnerId: Number(req.params.id),
      nameAr: b.nameAr !== undefined ? String(b.nameAr) : undefined,
      nameEn: b.nameEn !== undefined ? String(b.nameEn) : undefined,
      sharePercent: b.sharePercent !== undefined ? Number(b.sharePercent) : undefined,
      isActive: b.isActive !== undefined ? Number(b.isActive) : undefined,
      reason: b.reason ? String(b.reason) : undefined
    });
    return { body: { partner } };
  });
});

profitDistributionRouter.get('/profit-distributions/partners/:id/statement', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getPartnerStatement(db, req.user!.propertyId, Number(req.params.id)));
});

profitDistributionRouter.get('/profit-distributions/partners/:id/balance', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const partner = await getPartnerOrThrow(db, pid, Number(req.params.id));
  res.json({ partner, balance: await getPartnerBalance(db, pid, partner.id) });
});

// ---------- withdrawals ----------
// NOTE: registered BEFORE the /:id routes below — Express matches in
// registration order and /:id would swallow /withdrawals otherwise.

profitDistributionRouter.get('/profit-distributions/withdrawals', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  const partnerId = req.query.partnerId ? Number(req.query.partnerId) : undefined;
  res.json({ withdrawals: await listWithdrawals(db, req.user!.propertyId, partnerId) });
});

profitDistributionRouter.get('/profit-distributions/withdrawals/preview', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const partnerId = Number(req.query.partnerId || 0);
  const containerId = Number(req.query.containerId || 0);
  if (!partnerId) throw new ProfitDistributionError('VALIDATION_ERROR', 'الشريك مطلوب', 400);
  const partner = await getPartnerOrThrow(db, pid, partnerId);
  const balance = await getPartnerBalance(db, pid, partnerId);
  let container: { id: number; name_ar: string; currency: string } | null = null;
  let portionInMain: number | null = null;
  let mainBoxName: string | null = null;
  if (containerId) {
    const c = await getContainerOrThrow(db, pid, containerId);
    container = { id: c.id, name_ar: c.name_ar, currency: c.currency };
    const mainBoxId = await getMainBoxId(db, pid);
    portionInMain = await getPortionBalance(db, pid, c.id, mainBoxId);
    mainBoxName = (await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(mainBoxId, pid) as { name_ar: string } | undefined)?.name_ar || 'CB-MAIN';
  }
  res.json({ partner, balance, container, portionInMain, mainBoxName, currency: balance.currency });
});

profitDistributionRouter.get('/profit-distributions/withdrawals/:id', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ withdrawal: await getWithdrawalOrThrow(db, req.user!.propertyId, Number(req.params.id)) });
});

profitDistributionRouter.post('/profit-distributions/withdrawals', requireAuth, MANAGE, requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const b = (req.body || {}) as Record<string, unknown>;
    const w = await createPartnerWithdrawal(db, {
      propertyId: pid,
      user: req.user!,
      partnerId: Number(b.partnerId || 0),
      amount: Number(b.amount || 0),
      containerId: Number(b.containerId || 0),
      notes: b.notes ? String(b.notes) : undefined
    });
    const partner = await getPartnerOrThrow(db, pid, w.partner_id);
    const approval = await createApprovalRequest(db, {
      propertyId: pid,
      operationType: 'PARTNER_WITHDRAWAL',
      entityType: 'PARTNER_WITHDRAWAL',
      entityId: w.id,
      amount: w.amount,
      currency: w.currency,
      reason: `سحب أرباح ${w.withdrawal_number} للشريك ${partner.name_ar} — ${w.amount} ${w.currency} نقدًا (مدين 2305 / دائن الحاوية)`,
      payload: { withdrawalId: w.id, withdrawalNumber: w.withdrawal_number, partnerId: w.partner_id, containerId: w.container_id },
      requestedBy: req.user!.id
    });
    await linkWithdrawalApproval(db, pid, w.id, approval.id);
    const bal = await getPartnerBalance(db, pid, w.partner_id);
    return {
      statusCode: 201,
      body: {
        withdrawal: w,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        status: 'PENDING_APPROVAL',
        availableAfter: bal.available
      }
    };
  });
});

// ---------- distributions ----------

profitDistributionRouter.get('/profit-distributions', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ distributions: await listDistributions(db, req.user!.propertyId) });
});

profitDistributionRouter.post('/profit-distributions/preview', requireAuth, MANAGE, async (req: AuthedRequest, res) => {
  const db = getDb();
  const b = (req.body || {}) as Record<string, unknown>;
  res.json(await previewDistribution(db, req.user!.propertyId, Number(b.periodId || 0)));
});

profitDistributionRouter.post('/profit-distributions', requireAuth, MANAGE, requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const dist = await createDistribution(db, { propertyId: req.user!.propertyId, user: req.user!, periodId: Number(b.periodId || 0) });
    return { statusCode: 201, body: { distribution: dist } };
  });
});

profitDistributionRouter.get('/profit-distributions/:id', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getDistributionDetail(db, req.user!.propertyId, Number(req.params.id)));
});

profitDistributionRouter.get('/profit-distributions/:id/report', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getDistributionReport(db, req.user!.propertyId, Number(req.params.id)));
});

profitDistributionRouter.post('/profit-distributions/:id/submit', requireAuth, MANAGE, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const dist = await submitDistribution(db, { propertyId: pid, user: req.user!, distributionId: Number(req.params.id) });
    const approval = await createApprovalRequest(db, {
      propertyId: pid,
      operationType: 'PROFIT_DISTRIBUTION',
      entityType: 'PROFIT_DISTRIBUTION',
      entityId: dist.id,
      amount: dist.total_distributed,
      currency: await getBaseCurrency(db, pid),
      reason: `توزيع أرباح ${dist.distribution_number} من فترة ${dist.period_name} — ${dist.total_distributed} ${await getBaseCurrency(db, pid)} (مدين 3102 / دائن 2305)`,
      payload: { distributionId: dist.id, distributionNumber: dist.distribution_number, periodId: dist.fiscal_period_id, totalProfit: dist.total_profit },
      requestedBy: req.user!.id
    });
    await linkDistributionApproval(db, pid, dist.id, approval.id);
    return {
      body: {
        distribution: (await getDistributionDetail(db, pid, dist.id)).distribution,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        status: 'PENDING_APPROVAL'
      }
    };
  });
});

profitDistributionRouter.post('/profit-distributions/:id/delete', requireAuth, MANAGE, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    await deleteDistribution(db, { propertyId: req.user!.propertyId, user: req.user!, distributionId: Number(req.params.id) });
    return { body: { ok: true } };
  });
});
