import { Router } from 'express';
import { getDb } from '../db/connection.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent } from '../middleware/auth.ts';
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

profitDistributionRouter.get('/profit-distributions/overview', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(getOverview(db, req.user!.propertyId));
});

profitDistributionRouter.get('/profit-distributions/periods', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ periods: listPeriodsWithDistribution(db, req.user!.propertyId) });
});

// ---------- partners ----------

profitDistributionRouter.get('/profit-distributions/partners', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const partners = listPartners(db, pid);
  res.json({
    partners,
    sharesSum: partners.filter((p) => p.is_active === 1).reduce((s, p) => s + p.share_percent, 0),
    currency: getBaseCurrency(db, pid)
  });
});

profitDistributionRouter.post('/profit-distributions/partners', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const partner = createPartner(db, {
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

profitDistributionRouter.put('/profit-distributions/partners/:id', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const partner = updatePartner(db, {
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

profitDistributionRouter.get('/profit-distributions/partners/:id/statement', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(getPartnerStatement(db, req.user!.propertyId, Number(req.params.id)));
});

profitDistributionRouter.get('/profit-distributions/partners/:id/balance', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const partner = getPartnerOrThrow(db, pid, Number(req.params.id));
  res.json({ partner, balance: getPartnerBalance(db, pid, partner.id) });
});

// ---------- withdrawals ----------
// NOTE: registered BEFORE the /:id routes below — Express matches in
// registration order and /:id would swallow /withdrawals otherwise.

profitDistributionRouter.get('/profit-distributions/withdrawals', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  const partnerId = req.query.partnerId ? Number(req.query.partnerId) : undefined;
  res.json({ withdrawals: listWithdrawals(db, req.user!.propertyId, partnerId) });
});

profitDistributionRouter.get('/profit-distributions/withdrawals/preview', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const partnerId = Number(req.query.partnerId || 0);
  const containerId = Number(req.query.containerId || 0);
  if (!partnerId) throw new ProfitDistributionError('VALIDATION_ERROR', 'الشريك مطلوب', 400);
  const partner = getPartnerOrThrow(db, pid, partnerId);
  const balance = getPartnerBalance(db, pid, partnerId);
  let container: { id: number; name_ar: string; currency: string } | null = null;
  let portionInMain: number | null = null;
  let mainBoxName: string | null = null;
  if (containerId) {
    const c = getContainerOrThrow(db, pid, containerId);
    container = { id: c.id, name_ar: c.name_ar, currency: c.currency };
    const mainBoxId = getMainBoxId(db, pid);
    portionInMain = getPortionBalance(db, pid, c.id, mainBoxId);
    mainBoxName = (db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(mainBoxId, pid) as { name_ar: string } | undefined)?.name_ar || 'CB-MAIN';
  }
  res.json({ partner, balance, container, portionInMain, mainBoxName, currency: balance.currency });
});

profitDistributionRouter.get('/profit-distributions/withdrawals/:id', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ withdrawal: getWithdrawalOrThrow(db, req.user!.propertyId, Number(req.params.id)) });
});

profitDistributionRouter.post('/profit-distributions/withdrawals', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const b = (req.body || {}) as Record<string, unknown>;
    const w = createPartnerWithdrawal(db, {
      propertyId: pid,
      user: req.user!,
      partnerId: Number(b.partnerId || 0),
      amount: Number(b.amount || 0),
      containerId: Number(b.containerId || 0),
      notes: b.notes ? String(b.notes) : undefined
    });
    const partner = getPartnerOrThrow(db, pid, w.partner_id);
    const approval = createApprovalRequest(db, {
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
    linkWithdrawalApproval(db, pid, w.id, approval.id);
    const bal = getPartnerBalance(db, pid, w.partner_id);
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

profitDistributionRouter.get('/profit-distributions', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ distributions: listDistributions(db, req.user!.propertyId) });
});

profitDistributionRouter.post('/profit-distributions/preview', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  const b = (req.body || {}) as Record<string, unknown>;
  res.json(previewDistribution(db, req.user!.propertyId, Number(b.periodId || 0)));
});

profitDistributionRouter.post('/profit-distributions', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const dist = createDistribution(db, { propertyId: req.user!.propertyId, user: req.user!, periodId: Number(b.periodId || 0) });
    return { statusCode: 201, body: { distribution: dist } };
  });
});

profitDistributionRouter.get('/profit-distributions/:id', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(getDistributionDetail(db, req.user!.propertyId, Number(req.params.id)));
});

profitDistributionRouter.get('/profit-distributions/:id/report', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(getDistributionReport(db, req.user!.propertyId, Number(req.params.id)));
});

profitDistributionRouter.post('/profit-distributions/:id/submit', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const dist = submitDistribution(db, { propertyId: pid, user: req.user!, distributionId: Number(req.params.id) });
    const approval = createApprovalRequest(db, {
      propertyId: pid,
      operationType: 'PROFIT_DISTRIBUTION',
      entityType: 'PROFIT_DISTRIBUTION',
      entityId: dist.id,
      amount: dist.total_distributed,
      currency: getBaseCurrency(db, pid),
      reason: `توزيع أرباح ${dist.distribution_number} من فترة ${dist.period_name} — ${dist.total_distributed} ${getBaseCurrency(db, pid)} (مدين 3102 / دائن 2305)`,
      payload: { distributionId: dist.id, distributionNumber: dist.distribution_number, periodId: dist.fiscal_period_id, totalProfit: dist.total_profit },
      requestedBy: req.user!.id
    });
    linkDistributionApproval(db, pid, dist.id, approval.id);
    return {
      body: {
        distribution: getDistributionDetail(db, pid, dist.id).distribution,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        status: 'PENDING_APPROVAL'
      }
    };
  });
});

profitDistributionRouter.post('/profit-distributions/:id/delete', requireAuth, MANAGE, (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    deleteDistribution(db, { propertyId: req.user!.propertyId, user: req.user!, distributionId: Number(req.params.id) });
    return { body: { ok: true } };
  });
});
