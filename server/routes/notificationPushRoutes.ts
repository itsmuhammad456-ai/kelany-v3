import { Router } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { type AuthedRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import { nowSql } from '../services/hrService.ts';
import {
  arabicPushFailure,
  ensureVapidConfigured,
  getEffectiveRoutingRules,
  getOrCreateVapidKeys,
  getRoutingRules,
  getTypeLabelAr,
  RoutingValidationError,
  sendPushToSubscription,
  setRoutingRules,
  VapidConfigError,
  type PushSubscriptionRow
} from '../services/pushService.ts';
import { DEFAULT_ROUTING, NOTIFICATION_TYPES, ROUTING_CHANNELS } from '../services/notificationRouting.ts';

export const notificationPushRouter = Router();

function sanitizeSubscription(row: PushSubscriptionRow) {
  return {
    id: row.id,
    userId: row.user_id,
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
  try {
    const db = getDb();
    const keys = await getOrCreateVapidKeys(db, req.user!.propertyId);
    res.json({ publicKey: keys.publicKey });
  } catch (err) {
    if (err instanceof VapidConfigError) {
      res.status(500).json({ error: 'VAPID_CONFIG', message: err.message });
      return;
    }
    throw err;
  }
});

// ---- subscribe this browser (upsert on (property_id, endpoint)) ----
notificationPushRouter.post('/push/subscribe', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  const { endpoint, keys, deviceName, deviceType, browser, syncOnly } = req.body || {};
  if (!endpoint || !keys || typeof keys.p256dh !== 'string' || !keys.p256dh || typeof keys.auth !== 'string' || !keys.auth) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'بيانات اشتراك الإشعارات ناقصة — أعد تفعيل الإشعارات على هذا الجهاز.' });
    return;
  }
  let endpointUrl: URL;
  try {
    endpointUrl = new URL(String(endpoint));
  } catch {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'رابط اشتراك الإشعارات غير صالح — أعد تفعيل الإشعارات على هذا الجهاز.' });
    return;
  }
  if (endpointUrl.protocol !== 'https:') {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'رابط اشتراك الإشعارات غير آمن — أعد تفعيل الإشعارات على هذا الجهاز.' });
    return;
  }
  // SSRF guard: the server POSTs to this endpoint on every push, so only
  // real browser push services may be registered — never arbitrary hosts.
  const host = endpointUrl.hostname.toLowerCase();
  const pushHosts = ['fcm.googleapis.com', 'android.googleapis.com', 'updates.push.services.mozilla.com'];
  const pushSuffixes = ['.push.apple.com', '.notify.windows.com', '.push.services.mozilla.com'];
  if (!pushHosts.includes(host) && !pushSuffixes.some((sfx) => host.endsWith(sfx))) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'رابط اشتراك الإشعارات غير معروف — أعد تفعيل الإشعارات على هذا الجهاز.' });
    return;
  }
  if (String(endpoint).length > 2048 || keys.p256dh.length > 512 || keys.auth.length > 512
      || String(deviceName || '').length > 120 || String(browser || '').length > 120) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'بيانات اشتراك الإشعارات كبيرة جدًا — أعد تفعيل الإشعارات على هذا الجهاز.' });
    return;
  }
  const type = deviceType === 'phone' || deviceType === 'computer' ? deviceType : 'unknown';
  const row = await withTransaction(async () => {
    const db = getDb();
    const existing = await db
      .prepare('SELECT * FROM push_subscriptions WHERE property_id = ? AND endpoint = ?')
      .get(user.propertyId, String(endpoint)) as unknown as PushSubscriptionRow | undefined;
    // Endpoint takeover guard: reassigning another user's subscription
    // (shared-browser user switch) requires proving possession of the
    // subscription keys the browser holds — an endpoint alone is not enough.
    if (existing && Number(existing.user_id) !== user.id
        && (existing.p256dh !== keys.p256dh || existing.auth !== keys.auth)) {
      return { hijack: true } as unknown as PushSubscriptionRow;
    }
    // Device flood cap: max 10 subscriptions per user.
    if (!existing) {
      const cnt = await db
        .prepare('SELECT COUNT(*) AS c FROM push_subscriptions WHERE property_id = ? AND user_id = ?')
        .get(user.propertyId, user.id) as { c: number };
      if (Number(cnt.c) >= 10) return { flood: true } as unknown as PushSubscriptionRow;
    }
    if (existing && syncOnly === true) {
      // Self-heal re-register on app open (subscription rotation /
      // user switch on a shared browser): refresh keys + owner +
      // last activity ONLY. Never flip `enabled` or the device name
      // the user chose — a device they switched off stays off.
      await db.prepare(
        `UPDATE push_subscriptions SET user_id = ?, p256dh = ?, auth = ?, browser = ?, last_used_at = ?
         WHERE id = ?`
      ).run(user.id, keys.p256dh, keys.auth, String(browser || existing.browser || ''), nowSql(), existing.id);
    } else {
      // Explicit enable (or first subscribe): upsert on endpoint, so
      // duplicate subscribes from the same browser stay ONE row.
      // An empty incoming name keeps the name already stored.
      await db.prepare(
        `INSERT INTO push_subscriptions (property_id, user_id, endpoint, p256dh, auth, device_name, device_type, browser, enabled, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, true, ?)
         ON CONFLICT(property_id, endpoint) DO UPDATE SET
           user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
           device_name = CASE WHEN excluded.device_name = '' THEN push_subscriptions.device_name ELSE excluded.device_name END,
           device_type = excluded.device_type,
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
    }
    return await db
      .prepare('SELECT * FROM push_subscriptions WHERE property_id = ? AND endpoint = ?')
      .get(user.propertyId, String(endpoint)) as unknown as PushSubscriptionRow;
  });
  if ((row as unknown as { hijack?: boolean }).hijack) {
    res.status(409).json({ error: 'SUBSCRIPTION_OWNED', message: 'هذا الجهاز مسجل لمستخدم آخر — فعّل الإشعارات من الجهاز نفسه بعد تسجيل الدخول.' });
    return;
  }
  if ((row as unknown as { flood?: boolean }).flood) {
    res.status(429).json({ error: 'DEVICE_LIMIT', message: 'وصلت للحد الأقصى للأجهزة المسجلة (10) — احذف جهازًا قديمًا أولًا.' });
    return;
  }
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
    res.status(403).json({ error: 'FORBIDDEN', message: 'هذا الجهاز ليس من أجهزتك.' });
    return;
  }
  const { deviceName, enabled } = req.body || {};
  if (enabled !== undefined && typeof enabled !== 'boolean' && enabled !== 0 && enabled !== 1) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'قيمة التفعيل غير صالحة.' });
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
    res.status(403).json({ error: 'FORBIDDEN', message: 'هذا الجهاز ليس من أجهزتك.' });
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
    res.status(403).json({ error: 'FORBIDDEN', message: 'هذا الجهاز ليس من أجهزتك.' });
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
      // NOT a success: the phone's subscription expired/was revoked.
      // Say so plainly (410 + Arabic) instead of a false "sent".
      res.status(410).json({
        error: 'DEVICE_GONE',
        message: 'اشتراك هذا الجهاز انتهى أو أُلغي من الهاتف، فحذفناه من القائمة — فعّل الإشعارات مجددًا من الجهاز نفسه.'
      });
      return;
    }
    await db.prepare(`UPDATE push_subscriptions SET last_used_at = ? WHERE id = ?`).run(nowSql(), id);
    res.json({ sent: true });
  } catch (err) {
    console.error('[push] test send failed:', err instanceof Error ? err.message : err);
    res.status(502).json({ error: 'PUSH_FAILED', message: arabicPushFailure(err) });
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
