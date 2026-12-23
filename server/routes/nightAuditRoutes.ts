import { Router } from 'express';
import { getDb } from '../db/database.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent } from '../middleware/auth.ts';
import { closeNightAudit, listNightAudits, nightAuditReview, reopenNightAudit } from '../services/nightAuditService.ts';
import { todayInPropertyTimezone } from '../services/collectionService.ts';

/**
 * Night audit (إقفال اليوم الليلي, migration 071).
 * Review: night_audit.view. Close: night_audit.close (manager
 * sign-off). Reopen: night_audit.close AND a manager role, with a
 * recorded reason — stricter than close on purpose.
 */
export const nightAuditRouter = Router();

function isManager(user: { roleCode: string }): boolean {
  return user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN';
}

nightAuditRouter.get('/night-audit/review', requireAuth, requirePermission('night_audit.view', 'night_audit.close'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const date = String(req.query.date || '') || (await todayInPropertyTimezone(db, req.user!.propertyId));
  const review = await nightAuditReview(db, req.user!.propertyId, date);
  res.json({ review });
});

nightAuditRouter.get('/night-audit/history', requireAuth, requirePermission('night_audit.view', 'night_audit.close'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await listNightAudits(db, req.user!.propertyId, Number(req.query.limit || 31));
  // History list never ships full snapshots — the review endpoint
  // serves the day itself; the snapshot stays in the row for audit.
  res.json({ history: rows.map((r) => ({ ...r, snapshot_json: undefined, checklist_json: undefined })) });
});

nightAuditRouter.post('/night-audit/close', requireAuth, requirePermission('night_audit.close'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const date = String(req.body?.date || '') || (await todayInPropertyTimezone(db, req.user!.propertyId));
    const out = await closeNightAudit(
      db,
      req.user!.propertyId,
      {
        date,
        confirmations: req.body?.confirmations || {},
        overrideReason: req.body?.overrideReason,
        notes: req.body?.notes
      },
      req.user!
    );
    return { body: out };
  });
});

nightAuditRouter.post('/night-audit/reopen', requireAuth, requirePermission('night_audit.close'), async (req: AuthedRequest, res) => {
  if (!isManager(req.user!)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'إعادة فتح اليوم المقفول للمدير فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const row = await reopenNightAudit(
      db,
      req.user!.propertyId,
      { date: String(req.body?.date || ''), reason: String(req.body?.reason || '') },
      req.user!
    );
    return { body: { close: row } };
  });
});
