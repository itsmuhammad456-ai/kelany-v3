import { Router } from 'express';
import { getDb, withTransaction } from '../db/connection.ts';
import { type AuthedRequest, requireAuth, requirePermission, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError } from '../services/accountingService.ts';
import { getContainerOrThrow, getContainerTotal } from '../services/cashContainerService.ts';

export const containerAdminRouter = Router();

// ===== CONTAINERS MANAGEMENT — ADMIN =====
// Share-all + delete live here (not in financeRoutes) so the
// management view can grow without touching the money flows.
// The confirmed model (migration 023): a shared container holds a
// DIFFERENT balance (portion) in each linked box; the container
// TOTAL is the sum of its portions, counted once in every total.
// Linking a container to a new box always starts that portion at 0
// — money never appears or moves by linking alone.

/**
 * POST /api/cash/containers/share-all
 * Link EVERY active container to EVERY active box. New portions
 * start at 0; existing links are untouched; totals never change.
 * Idempotent: clicking again links nothing new.
 * Returns { linked, alreadyLinked, containers, boxes }.
 */
containerAdminRouter.post('/cash/containers/share-all', requireAuth, requirePermission('cash.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const out = withTransaction(db, () => {
    const containers = db
      .prepare('SELECT id, code, name_ar FROM cash_containers WHERE property_id = ? AND is_active = 1 ORDER BY id ASC')
      .all(pid) as Array<{ id: number; code: string; name_ar: string }>;
    const boxes = db
      .prepare('SELECT id, code, name_ar FROM cash_boxes WHERE property_id = ? AND is_active = 1 ORDER BY id ASC')
      .all(pid) as Array<{ id: number; code: string; name_ar: string }>;
    let linked = 0;
    let alreadyLinked = 0;
    const insert = db.prepare(
      'INSERT OR IGNORE INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0)'
    );
    for (const c of containers) {
      for (const b of boxes) {
        const r = insert.run(pid, b.id, c.id);
        if (r.changes > 0) linked += 1;
        else alreadyLinked += 1;
      }
      // A container linked to >1 box is shared (counted once).
      const cnt = db
        .prepare('SELECT COUNT(*) AS cnt FROM cash_box_containers WHERE property_id = ? AND container_id = ?')
        .get(pid, c.id) as { cnt: number };
      db.prepare('UPDATE cash_containers SET is_shared = ? WHERE id = ?').run(cnt.cnt > 1 ? 1 : 0, c.id);
    }
    writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINERS_SHARE_ALL',
      entityType: 'CASH_CONTAINER',
      entityId: 'SHARE-ALL',
      entityLabel: 'SHARE-ALL',
      messageAr: `تم تعميم المشاركة: ربط كل الحاويات النشطة (${containers.length}) بكل الخزن النشطة (${boxes.length}) — روابط جديدة ${linked} (حصصها تبدأ من صفر)، وروابط موجودة من قبل ${alreadyLinked} — الإجماليات لم تتغير`,
      after: { linked, alreadyLinked, containers: containers.length, boxes: boxes.length }
    });
    return { linked, alreadyLinked, containers: containers.length, boxes: boxes.length };
  });
  res.json(out);
});

/**
 * POST /api/cash/containers/:id/delete
 * Hard-delete a container — allowed ONLY when its total is 0 AND
 * it has no movements (no cash_container_transactions rows) AND no
 * payment ever referenced it. Anything else → 409 with an Arabic
 * message explaining what blocks the delete.
 */
containerAdminRouter.post('/cash/containers/:id/delete', requireAuth, requirePermission('cash.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const containerId = Number(req.params.id);
  const out = withTransaction(db, () => {
    const c = getContainerOrThrow(db, pid, containerId);
    const total = getContainerTotal(db, pid, containerId);
    if (total !== 0) {
      throw new AccountingError(
        'NON_ZERO_BALANCE',
        `لا يمكن حذف حاوية ${c.name_ar} — رصيدها غير صفر (${total} ${c.currency})، حوّل الرصيد أولًا`,
        409
      );
    }
    const moves = db
      .prepare('SELECT COUNT(*) AS cnt FROM cash_container_transactions WHERE property_id = ? AND container_id = ?')
      .get(pid, containerId) as { cnt: number };
    if (moves.cnt > 0) {
      throw new AccountingError(
        'HAS_MOVEMENTS',
        `لا يمكن حذف حاوية ${c.name_ar} — لها ${moves.cnt} حركة مسجلة في السجل، ويمكن إيقافها بدل الحذف`,
        409
      );
    }
    const pays = db
      .prepare('SELECT COUNT(*) AS cnt FROM payments WHERE property_id = ? AND container_id = ?')
      .get(pid, containerId) as { cnt: number };
    if (pays.cnt > 0) {
      throw new AccountingError(
        'HAS_PAYMENTS',
        `لا يمكن حذف حاوية ${c.name_ar} — مرتبطة بـ ${pays.cnt} دفعة مسجلة، ويمكن إيقافها بدل الحذف`,
        409
      );
    }
    db.prepare('DELETE FROM cash_box_containers WHERE property_id = ? AND container_id = ?').run(pid, containerId);
    db.prepare('DELETE FROM cash_containers WHERE id = ? AND property_id = ?').run(containerId, pid);
    writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_DELETED',
      entityType: 'CASH_CONTAINER',
      entityId: containerId,
      entityLabel: c.code,
      messageAr: `تم حذف حاوية ${c.name_ar} (${c.code}) — كانت برصيد صفر وبلا حركات`,
      before: { code: c.code, name_ar: c.name_ar, kind: c.kind, currency: c.currency }
    });
    return { deleted: true, code: c.code };
  });
  res.json(out);
});
