import { Router } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { type AuthedRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import { nowSql } from '../services/hrService.ts';
import {
  ensureVapidConfigured,
  getEffectiveRoutingRules,
  getOrCreateVapidKeys,
  getRoutingRules,
  getTypeLabelAr,
  RoutingValidationError,
  sendPushToSubscription,
  setRoutingRules,
  type PushSubscriptionRow
} from '../services/pushService.ts';
import { DEFAULT_ROUTING, NOTIFICATION_TYPES, ROUTING_CHANNELS } from '../services/notificationRouting.ts';

export const notificationPushRouter = Router();

function sanitizeSubscription(row: PushSubscriptionRow) {
  return {
    id: row.id,
    userId: row.user_id,
    endpoint: row.endpoint,
    deviceName: row.device_name,
    deviceType: row.device_type,
    browser: row.browser,
    enabled: Boolean(row.enabled),
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at
  };
}

async function loadOwnedSubscription(
  db: Db,
  propertyId: number,
  userId: number,
  id: number
): Promise<PushSubscriptionRow | undefined> {
  return await db
    .prepare('SELECT * FROM push_subscriptions WHERE id = ? AND property_id = ? AND user_id = ?')
    .get(id, propertyId, userId) as unknown as PushSubscriptionRow | undefined;
}

// ---- VAPID public key (the private key NEVER leaves the server) ----
notificationPushRouter.get('/push/vapid-public-key', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const keys = await getOrCreateVapidKeys(db, req.user!.propertyId);
  res.json({ publicKey: keys.publicKey });
});

// ---- subscribe this browser (upsert on (property_id, endpoint)) ----
notificationPushRouter.post('/push/subscribe', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  const { endpoint, keys, deviceName, deviceType, browser } = req.body || {};
  if (!endpoint || !keys || typeof keys.p256dh !== 'string' || !keys.p256dh || typeof keys.auth !== 'string' || !keys.auth) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'endpoint and keys.p256dh / keys.auth are required' });
    return;
  }
  const type = deviceType === 'phone' || deviceType === 'computer' ? deviceType : 'unknown';
  const row = await withTransaction(async () => {
    const db = getDb();
    await db.prepare(
      `INSERT INTO push_subscriptions (property_id, user_id, endpoint, p256dh, auth, device_name, device_type, browser, enabled, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, true, ?)
       ON CONFLICT(property_id, endpoint) DO UPDATE SET
         user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
         device_name = excluded.device_name, device_type = excluded.device_type,
         browser = excluded.browser, enabled = excluded.enabled, last_used_at = excluded.last_used_at`
    ).run(
      user.propertyId,
      user.id,
      String(endpoint),
      keys.p256dh,
      keys.auth,
      String(deviceName || ''),
      type,
      String(browser || ''),
      nowSql()
    );
    return await db
      .prepare('SELECT * FROM push_subscriptions WHERE property_id = ? AND endpoint = ?')
      .get(user.propertyId, String(endpoint)) as unknown as PushSubscriptionRow;
  });
  res.status(201).json({ subscription: sanitizeSubscription(row) });
});

// ---- my devices ----
notificationPushRouter.get('/push/devices', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT * FROM push_subscriptions WHERE property_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC`
    )
    .all(req.user!.propertyId, req.user!.id) as unknown as PushSubscriptionRow[];
  res.json({ devices: rows.map(sanitizeSubscription) });
});

notificationPushRouter.patch('/push/devices/:id', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  const id = Number(req.params.id);
  const sub = await loadOwnedSubscription(db, user.propertyId, user.id, id);
  if (!sub) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'This device is not yours' });
    return;
  }
  const { deviceName, enabled } = req.body || {};
  if (enabled !== undefined && typeof enabled !== 'boolean' && enabled !== 0 && enabled !== 1) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'enabled must be a boolean' });
    return;
  }
  await db.prepare(
    `UPDATE push_subscriptions SET
       device_name = COALESCE(?, device_name),
       enabled = COALESCE(?, enabled)
     WHERE id = ?`
  ).run(
    deviceName !== undefined ? String(deviceName) : null,
    enabled !== undefined ? Boolean(enabled) : null,
    id
  );
  const updated = (await loadOwnedSubscription(db, user.propertyId, user.id, id))!;
  res.json({ subscription: sanitizeSubscription(updated) });
});

notificationPushRouter.delete('/push/devices/:id', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  const id = Number(req.params.id);
  const sub = await loadOwnedSubscription(db, user.propertyId, user.id, id);
  if (!sub) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'This device is not yours' });
    return;
  }
  // Defensive null-out: push_delivery_log rows reference this
  // subscription (FK is ON DELETE SET NULL in migration 038, but
  // nulling first keeps the delete safe on any DB that predates it).
  await db.prepare('UPDATE push_delivery_log SET subscription_id = NULL WHERE subscription_id = ?').run(id);
  await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ---- test push to one of my devices (direct send, not via outbox) ----
notificationPushRouter.post('/push/devices/:id/test', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  const id = Number(req.params.id);
  const sub = await loadOwnedSubscription(db, user.propertyId, user.id, id);
  if (!sub) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'This device is not yours' });
    return;
  }
  if (!sub.enabled) {
    res.status(409).json({ error: 'DEVICE_DISABLED', message: 'هذا الجهاز موقوف — فعّله أولًا' });
    return;
  }
  try {
    await ensureVapidConfigured(db, user.propertyId);
    const payload = JSON.stringify({
      title: 'اختبار الإشعارات',
      body: 'هذا إشعار تجريبي من نظام كيلاني — إذا وصلك فإشعارات الهاتف تعمل.',
      link: '/notifications'
    });
    const result = await sendPushToSubscription(sub, payload);
    if (result.gone) {
      // Null out delivery-log rows first (same FK guard as DELETE).
      await db.prepare('UPDATE push_delivery_log SET subscription_id = NULL WHERE subscription_id = ?').run(id);
      await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id);
      res.json({ gone: true });
      return;
    }
    await db.prepare(`UPDATE push_subscriptions SET last_used_at = ? WHERE id = ?`).run(nowSql(), id);
    res.json({ sent: true });
  } catch (err) {
    res.status(502).json({
      error: 'PUSH_FAILED',
      message: err instanceof Error ? err.message : 'Push delivery failed'
    });
  }
});

// ---- routing matrix (manager only) ----
notificationPushRouter.get('/routing', requireAuth, requirePermission('notifications.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rules = await getEffectiveRoutingRules(db, req.user!.propertyId);
  const roles = await db.prepare('SELECT code, name_ar, name_en FROM roles ORDER BY id ASC').all();
  res.json({
    rules,
    types: NOTIFICATION_TYPES.map((type) => ({ type, labelAr: getTypeLabelAr(type) })),
    roles,
    channels: [...ROUTING_CHANNELS]
  });
});

notificationPushRouter.put('/routing', requireAuth, requirePermission('notifications.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const { rules } = req.body || {};
  if (!Array.isArray(rules)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'rules must be an array of {type, roleCode, channel}' });
    return;
  }
  for (const rule of rules) {
    if (!rule || typeof rule.type !== 'string' || typeof rule.roleCode !== 'string' || typeof rule.channel !== 'string') {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Each rule needs type, roleCode and channel' });
      return;
    }
  }
  try {
    const saved = await withTransaction(async () => {
      const db = getDb();
      return await setRoutingRules(
        db,
        req.user!.propertyId,
        rules.map((r: { type: string; roleCode: string; channel: string }) => ({
          type: r.type,
          roleCode: r.roleCode,
          channel: r.channel
        }))
      );
    });
    res.json({ ok: true, rules: saved });
  } catch (err) {
    if (err instanceof RoutingValidationError) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: err.message });
      return;
    }
    throw err;
  }
});

// ---- reset routing to defaults (manager only) ----
notificationPushRouter.post(
  '/routing/reset',
  requireAuth,
  requirePermission('notifications.manage'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    await withTransaction(async () => {
      const db = getDb();
      return await setRoutingRules(
        db,
        req.user!.propertyId,
        DEFAULT_ROUTING.map((r) => ({ type: r.type, roleCode: r.roleCode, channel: r.channel }))
      );
    });
    const rules = await getEffectiveRoutingRules(db, req.user!.propertyId);
    const roles = await db.prepare('SELECT code, name_ar, name_en FROM roles ORDER BY id ASC').all();
    res.json({
      rules,
      types: NOTIFICATION_TYPES.map((type) => ({ type, labelAr: getTypeLabelAr(type) })),
      roles,
      channels: [...ROUTING_CHANNELS]
    });
  }
);

// ---- all users' devices, read-only (manager only) ----
notificationPushRouter.get(
  '/push/admin-devices',
  requireAuth,
  requirePermission('notifications.manage'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const rows = await db
      .prepare(
        `SELECT s.*, u.username, u.full_name
         FROM push_subscriptions s JOIN users u ON u.id = s.user_id
         WHERE s.property_id = ? ORDER BY u.username ASC, s.created_at DESC`
      )
      .all(req.user!.propertyId) as unknown as Array<PushSubscriptionRow & { username: string; full_name: string }>;
    res.json({
      devices: rows.map((r) => ({
        ...sanitizeSubscription(r),
        username: r.username,
        fullName: r.full_name
      }))
    });
  }
);
