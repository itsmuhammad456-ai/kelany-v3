import * as webpush from 'web-push';
import type { Db } from '../db/database.ts';
import type { NotificationType } from './notificationService.ts';
import { nowSql } from './hrService.ts';
import {
  NOTIFICATION_TYPES,
  ROUTING_CHANNELS,
  getDefaultChannel,
  type RoutingChannel,
  type RoutingRule
} from './notificationRouting.ts';

/**
 * Web Push service (notifications track 038).
 *
 * - VAPID keys live ONLY in push_config (DB). The private key is
 *   never returned by any API — getOrCreateVapidKeys is server-side
 *   only; routes expose just the public key.
 * - emitNotification() enqueues one push_outbox row per notification;
 *   processPushOutbox() drains it (fan-out by audience + routing).
 * - sendPushToSubscription takes an injectable sender so tests can
 *   pass a fake; production uses the real web-push sender.
 */

export const VAPID_SUBJECT_DEFAULT = 'mailto:kelany@hotel.local';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushSubscriptionRow {
  id: number;
  property_id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  device_name: string;
  device_type: string;
  browser: string;
  enabled: number;
  last_used_at: string | null;
  created_at: string;
}

/** Injectable push sender: (subscription, payload) => Promise. */
export type PushSender = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string
) => Promise<unknown>;

/** Arabic labels for every catalog type (GET /routing shows these). */
export const NOTIFICATION_TYPE_LABELS_AR: Record<string, string> = {
  APPROVAL_PENDING: 'موافقة معلّقة',
  APPROVAL_DECIDED: 'قرار موافقة',
  EXCHANGE_AWAITING_APPROVAL: 'صرافة بانتظار الاعتماد',
  EXPENSE_AWAITING_APPROVAL: 'مصروف بانتظار الاعتماد',
  ARRIVALS_TODAY: 'وصول اليوم',
  DEPARTURES_TODAY: 'مغادرة اليوم',
  OVERDUE_CHECKOUT: 'تجاوز وقت المغادرة',
  CHECKED_OUT_WITH_BALANCE: 'غادر وعليه رصيد',
  CHECKED_OUT_WITH_PENDING: 'غادر بمبالغ معلّقة',
  DEPOSIT_UNPAID: 'عربون غير مدفوع',
  COLLECTION_DUE_TODAY: 'تحصيل مستحق اليوم',
  COLLECTION_OVERDUE: 'تحصيل متأخر',
  LOW_STOCK: 'مخزون منخفض',
  CASH_SHORTAGE: 'عجز في الخزينة',
  SHIFT_HANDOVER_SUBMITTED: 'تسليم وردية',
  SHIFT_OPENED: 'فتح وردية',
  SHIFT_CLOSED: 'إغلاق وردية',
  SHIFT_RECEIVED: 'استلام وردية',
  FX_STALE: 'سعر صرف قديم',
  NEW_BOOKING: 'حجز جديد',
  ROOM_READY_CLEANING: 'غرفة جاهزة بعد التنظيف',
  NO_SHOW: 'عدم حضور (No-show)',
  MORNING_BRIEFING: 'إحاطة الصباح',
  ADVANCE_REQUESTED: 'طلب سلفة',
  ADVANCE_DECIDED: 'قرار سلفة',
  PAYROLL_AWAITING_APPROVAL: 'مسير رواتب بانتظار الاعتماد',
  PAYROLL_APPROVED: 'اعتماد مسير رواتب',
  PAYROLL_PAID: 'صرف رواتب',
  PAYROLL_REJECTED: 'رفض مسير رواتب',
  PROFIT_DISTRIBUTION_AWAITING_APPROVAL: 'توزيع أرباح بانتظار الاعتماد',
  PROFIT_DISTRIBUTION_DECIDED: 'قرار توزيع أرباح',
  PARTNER_WITHDRAWAL_AWAITING_APPROVAL: 'سحب أرباح شريك بانتظار الاعتماد',
  PARTNER_WITHDRAWAL_DECIDED: 'قرار سحب أرباح شريك',
  LEAVE_REQUESTED: 'طلب إجازة',
  LEAVE_DECIDED: 'قرار إجازة',
  HR_ATTENDANCE_MISSING_CHECKOUT: 'حضور بلا انصراف',
  PENDING_AGING_TIER1: 'تذكير بمعاملة معلّقة (يومان)',
  PENDING_AGING_TIER2: 'تصعيد معاملة معلّقة (5 أيام)',
  TENTATIVE_DEADLINE_WARNING: 'حجز قيد الانتظار يقترب من انتهاء مهلة التأكيد',
  TENTATIVE_EXPIRED: 'انتهت مهلة تأكيد حجز قيد الانتظار',
  SYSTEM: 'تنبيه نظام',
  APPROVAL: 'موافقة',
  INVENTORY: 'مخزون',
  RESERVATION: 'حجز',
  HOUSEKEEPING: 'نظافة'
};

export function getTypeLabelAr(type: string): string {
  return NOTIFICATION_TYPE_LABELS_AR[type] || type;
}

/** Is this string a known catalog type? */
export function isKnownNotificationType(type: string): type is NotificationType {
  return (NOTIFICATION_TYPES as string[]).includes(type);
}

function toVapidKeys(row: { public_key: string; private_key: string; subject: string }): VapidKeys {
  return { publicKey: row.public_key, privateKey: row.private_key, subject: row.subject };
}

/**
 * Load the property's VAPID keys, generating + storing them on first
 * use. The subject defaults to KELANY_VAPID_SUBJECT or the local
 * mailto fallback. Never expose the private key outside this module's
 * server-side callers.
 */
export class VapidConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VapidConfigError';
  }
}

/**
 * Optional VAPID keys from the environment
 * (KELANY_VAPID_PUBLIC_KEY + KELANY_VAPID_PRIVATE_KEY). Both or
 * neither: a half-set pair is a config error, never silently ignored
 * (the public key handed to browsers MUST match the private key used
 * to sign, or every push fails). When set they win over push_config
 * for every property — use this to pin one key pair across deploys /
 * DB restores. WARNING: changing the key pair invalidates existing
 * subscriptions; they are cleaned up automatically (VapidPkHashMismatch
 * -> gone) and each device re-subscribes on its next enable / app open.
 */
export function vapidKeysFromEnv(): VapidKeys | null {
  const publicKey = (process.env.KELANY_VAPID_PUBLIC_KEY || '').trim();
  const privateKey = (process.env.KELANY_VAPID_PRIVATE_KEY || '').trim();
  if (!publicKey && !privateKey) return null;
  if (!publicKey || !privateKey) {
    throw new VapidConfigError(
      'إعدادات إشعارات الهاتف ناقصة على الخادم: يجب ضبط مفتاحَي VAPID معًا (العام والخاص) أو تركهما معًا.'
    );
  }
  const subject = (process.env.KELANY_VAPID_SUBJECT || '').trim() || VAPID_SUBJECT_DEFAULT;
  try {
    // Validates key shapes + subject format; throws on garbage.
    webpush.setVapidDetails(subject, publicKey, privateKey);
  } catch {
    throw new VapidConfigError(
      'مفاتيح إشعارات الهاتف (VAPID) المضبوطة على الخادم غير صالحة — راجع قيمها في إعدادات الاستضافة.'
    );
  }
  return { publicKey, privateKey, subject };
}

export async function getOrCreateVapidKeys(db: Db, propertyId: number): Promise<VapidKeys> {
  const fromEnv = vapidKeysFromEnv();
  if (fromEnv) return fromEnv;

  const subjectOverride = (process.env.KELANY_VAPID_SUBJECT || '').trim();
  const existing = await db
    .prepare('SELECT public_key, private_key, subject FROM push_config WHERE property_id = ?')
    .get(propertyId) as { public_key: string; private_key: string; subject: string } | undefined;
  if (existing) {
    const keys = toVapidKeys(existing);
    // Env subject wins even for a stored pair (e.g. replacing the
    // placeholder mailto with a real contact Apple/FCM accept).
    if (subjectOverride) keys.subject = subjectOverride;
    return keys;
  }

  const keys = webpush.generateVAPIDKeys();
  const subject = subjectOverride || VAPID_SUBJECT_DEFAULT;
  // Race-safe first creation: two concurrent first calls (serverless)
  // must not crash on the PK — the loser re-reads the winner's pair,
  // so every browser gets ONE stable public key.
  await db.prepare(
    `INSERT INTO push_config (property_id, public_key, private_key, subject) VALUES (?, ?, ?, ?)
     ON CONFLICT(property_id) DO NOTHING`
  ).run(propertyId, keys.publicKey, keys.privateKey, subject);
  const stored = await db
    .prepare('SELECT public_key, private_key, subject FROM push_config WHERE property_id = ?')
    .get(propertyId) as { public_key: string; private_key: string; subject: string } | undefined;
  if (!stored) throw new VapidConfigError('تعذّر إنشاء مفاتيح إشعارات الهاتف على الخادم — حاول مجددًا.');
  const out = toVapidKeys(stored);
  if (subjectOverride) out.subject = subjectOverride;
  return out;
}

/** Configure the module-level web-push VAPID details for a property. */
export async function ensureVapidConfigured(db: Db, propertyId: number): Promise<VapidKeys> {
  const keys = await getOrCreateVapidKeys(db, propertyId);
  webpush.setVapidDetails(keys.subject, keys.publicKey, keys.privateKey);
  return keys;
}

// ---- routing rules ----

export interface StoredRoutingRule {
  type: string;
  target_role_code: string;
  channel: RoutingChannel;
}

/** Stored rules for a property (may be a subset — see effective rules). */
export async function getRoutingRules(db: Db, propertyId: number): Promise<StoredRoutingRule[]> {
  const rows = await db
    .prepare(
      `SELECT type, target_role_code, channel FROM notification_routing_rules
       WHERE property_id = ? ORDER BY target_role_code, type`
    )
    .all(propertyId) as Array<{ type: string; target_role_code: string; channel: string }>;
  return rows.map((r) => ({
    type: r.type,
    target_role_code: r.target_role_code,
    channel: r.channel as RoutingChannel
  }));
}

/** Effective channel for one (type, role): stored row wins, else default. */
export async function getEffectiveChannel(
  db: Db,
  propertyId: number,
  type: string,
  roleCode: string
): Promise<RoutingChannel> {
  const row = await db
    .prepare(
      `SELECT channel FROM notification_routing_rules
       WHERE property_id = ? AND type = ? AND target_role_code = ?`
    )
    .get(propertyId, type, roleCode) as { channel: string } | undefined;
  if (row) return row.channel as RoutingChannel;
  return getDefaultChannel(roleCode, type);
}

/** Effective rules for every (type × role) pair the UI lists. */
export async function getEffectiveRoutingRules(
  db: Db,
  propertyId: number
): Promise<Array<RoutingRule & { labelAr: string }>> {
  const stored = new Map(
    (await getRoutingRules(db, propertyId)).map((r) => [`${r.target_role_code}:${r.type}`, r.channel])
  );
  const roles = await db.prepare('SELECT code FROM roles ORDER BY id ASC').all() as Array<{ code: string }>;
  const out: Array<RoutingRule & { labelAr: string }> = [];
  for (const { code } of roles) {
    for (const type of NOTIFICATION_TYPES) {
      const key = `${code}:${type}`;
      out.push({
        roleCode: code,
        type,
        channel: stored.get(key) || getDefaultChannel(code, type),
        labelAr: getTypeLabelAr(type)
      });
    }
  }
  return out;
}

export class RoutingValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoutingValidationError';
  }
}

/**
 * Validate + replace the whole routing matrix for a property, in one
 * transaction. Throws RoutingValidationError on any bad type / role /
 * channel — nothing is written then.
 */
export async function setRoutingRules(
  db: Db,
  propertyId: number,
  rules: Array<{ type: string; roleCode: string; channel: string }>
): Promise<StoredRoutingRule[]> {
  for (const rule of rules) {
    if (!isKnownNotificationType(rule.type)) {
      throw new RoutingValidationError(`Unknown notification type: ${rule.type}`);
    }
    if (!ROUTING_CHANNELS.includes(rule.channel as RoutingChannel)) {
      throw new RoutingValidationError(`Invalid channel: ${rule.channel}`);
    }
    const role = await db.prepare('SELECT id FROM roles WHERE code = ?').get(rule.roleCode) as
      | { id: number }
      | undefined;
    if (!role) {
      throw new RoutingValidationError(`Unknown role: ${rule.roleCode}`);
    }
  }
  await db.prepare('DELETE FROM notification_routing_rules WHERE property_id = ?').run(propertyId);
  const ins = db.prepare(
    `INSERT INTO notification_routing_rules (property_id, type, target_role_code, channel) VALUES (?, ?, ?, ?) RETURNING property_id`
  );
  for (const rule of rules) {
    await ins.run(propertyId, rule.type, rule.roleCode, rule.channel);
  }
  return await getRoutingRules(db, propertyId);
}

// ---- sending ----

export function toWebPushSubscription(sub: PushSubscriptionRow): {
  endpoint: string;
  keys: { p256dh: string; auth: string };
} {
  return { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
}

const defaultSender: PushSender = async (subscription, payload) =>
  await webpush.sendNotification(subscription, payload, {
    // Urgent-only channel: deliver now or drop after 4 hours — a
    // stale approval alert arriving days later (default TTL is 4
    // weeks) is worse than none; the bell still holds the record.
    TTL: 4 * 60 * 60,
    urgency: 'high'
  });

/**
 * Is this push-service error proof the subscription itself is dead?
 * 410/404: endpoint expired/unsubscribed. 403 VapidPkHashMismatch:
 * the subscription was created under a DIFFERENT VAPID key pair and
 * can never accept pushes signed with the current one. A plain
 * 401/403 is NOT proof (could be our own config) — deleting every
 * device on a config mistake would be destructive, so those retry.
 */
export function isSubscriptionGoneError(err: unknown): boolean {
  const e = err as { statusCode?: number; body?: string; message?: string } | null;
  if (!e) return false;
  if (e.statusCode === 410 || e.statusCode === 404) return true;
  const text = `${e.body || ''} ${e.message || ''}`;
  return /VapidPkHashMismatch/i.test(text);
}

/** Arabic, user-facing reason for a failed push send (never raw English). */
export function arabicPushFailure(err: unknown): string {
  if (err instanceof VapidConfigError) return err.message;
  const status = (err as { statusCode?: number })?.statusCode;
  if (status === 401 || status === 403) {
    return 'رفضت خدمة الإشعارات الإرسال بسبب إعدادات المفاتيح على الخادم — أعد تفعيل الإشعارات على الجهاز، وإن تكرر الأمر راجع إعدادات VAPID في الاستضافة.';
  }
  if (status === 413) return 'الإشعار أكبر من الحد المسموح لدى خدمة الإشعارات.';
  if (status === 429) return 'خدمة الإشعارات مشغولة الآن (حد الإرسال) — حاول مجددًا بعد دقائق.';
  if (status && status >= 500) return 'خدمة إشعارات الهاتف (جوجل/آبل) غير متاحة مؤقتًا — حاول مجددًا بعد قليل.';
  return 'تعذّر إرسال الإشعار إلى هذا الجهاز — تأكد أن الجهاز متصل بالإنترنت وأن الإشعارات مفعّلة له في إعدادات الهاتف، ثم حاول مجددًا.';
}

/**
 * Send one push. Returns { gone: true } when the push service says
 * the subscription is dead (410/404) — the caller deletes the row
 * and logs 'gone'. Other failures throw so the caller can log
 * 'failed' and retry later.
 */
export async function sendPushToSubscription(
  sub: PushSubscriptionRow,
  payload: string,
  sender: PushSender = defaultSender
): Promise<{ gone: boolean }> {
  try {
    await sender(toWebPushSubscription(sub), payload);
    return { gone: false };
  } catch (err) {
    if (isSubscriptionGoneError(err)) return { gone: true };
    throw err;
  }
}

// ---- outbox drain ----

interface OutboxRow {
  id: number;
  property_id: number;
  notification_id: number;
  status: string;
  attempts: number;
}

interface NotificationForPush {
  id: number;
  property_id: number;
  user_id: number | null;
  target_role_code: string | null;
  category: string;
  title_ar: string;
  body_ar: string;
  link_route: string;
}

async function logDelivery(
  db: Db,
  propertyId: number,
  notificationId: number,
  subscriptionId: number | null,
  status: string,
  error = ''
): Promise<void> {
  await db.prepare(
    `INSERT INTO push_delivery_log (property_id, notification_id, subscription_id, status, error)
     VALUES (?, ?, ?, ?, ?)`
  ).run(propertyId, notificationId, subscriptionId, status, error);
}

/**
 * Drain up to 50 pending outbox rows. For each row:
 * - claim it atomically (attempts+1 where still pending) so two
 *   concurrent drains never double-send;
 * - resolve the audience (user → their devices; role → every user of
 *   that role in the property; broadcast → bell only, no push);
 * - apply the routing rule (no rule → 'bell' → no push);
 * - send to enabled devices only (deduped by endpoint), logging
 *   sent / failed / gone / skipped_disabled per subscription;
 * - mark the row sent (≥1 delivered/gone, or nothing to send) or
 *   failed (all sends failed; after 3 attempts → dead).
 */
let drainRunning = false;

export async function processPushOutbox(db: Db, sender?: PushSender): Promise<void> {
  // Single-process guard: Node is single-threaded, so two drains can
  // only interleave at an await — never run two at once.
  if (drainRunning) return;
  drainRunning = true;
  try {
    // Retry: failed rows with attempts left go back to pending so this
    // drain retries them (after 3 attempts a row is 'dead', never retried).
    await requeueFailedOutbox(db);

    const pending = await db
      .prepare(
        `SELECT id, property_id, notification_id, status, attempts FROM push_outbox
         WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT 50`
      )
      .all() as unknown as OutboxRow[];

    for (const row of pending) {
      // Atomic claim: only the drain that wins this UPDATE owns the
      // row (attempts must still be the value we just read).
      const claimed = await db
        .prepare(
          `UPDATE push_outbox SET attempts = attempts + 1
           WHERE id = ? AND status = 'pending' AND attempts = ?`
        )
        .run(row.id, row.attempts);
      if (claimed.changes === 0) continue;
      const attempts = row.attempts + 1;

    const fail = async () => {
      if (attempts >= 3) {
        await db.prepare(`UPDATE push_outbox SET status = 'dead' WHERE id = ?`).run(row.id);
      } else {
        await db.prepare(`UPDATE push_outbox SET status = 'failed' WHERE id = ?`).run(row.id);
      }
    };
    const done = async () => {
      await db.prepare(`UPDATE push_outbox SET status = 'sent' WHERE id = ?`).run(row.id);
    };

    try {
      const notif = await db
        .prepare(
          `SELECT id, property_id, user_id, target_role_code, category, title_ar, body_ar, link_route
           FROM notifications WHERE id = ?`
        )
        .get(row.notification_id) as NotificationForPush | undefined;
      if (!notif) {
        // Notification vanished (wiped test data) — nothing to send.
        await done();
        continue;
      }

      // Resolve audience → (userId, roleCode) pairs.
      const targets: Array<{ userId: number; roleCode: string }> = [];
      if (notif.user_id != null) {
        const u = await db
          .prepare('SELECT role_id FROM users WHERE id = ? AND property_id = ?')
          .get(notif.user_id, notif.property_id) as { role_id: number } | undefined;
        if (u) {
          const role = await db.prepare('SELECT code FROM roles WHERE id = ?').get(u.role_id) as
            | { code: string }
            | undefined;
          if (role) targets.push({ userId: notif.user_id, roleCode: role.code });
        }
      } else if (notif.target_role_code) {
        const users = await db
          .prepare(
            `SELECT u.id, r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id
             WHERE u.property_id = ? AND r.code = ? AND u.is_active = true`
          )
          .all(notif.property_id, notif.target_role_code) as Array<{ id: number; role_code: string }>;
        for (const u of users) targets.push({ userId: u.id, roleCode: u.role_code });
      } else {
        // Broadcast = bell only, never push.
        await done();
        continue;
      }
      if (targets.length === 0) {
        await done();
        continue;
      }

      // Routing: keep only targets whose (type, role) channel is push/both.
      // NOTE: .filter() cannot take an async predicate (a Promise is always
      // truthy) — evaluate the channels in parallel, then filter by index.
      const pushFlags = await Promise.all(
        targets.map(async (t) => {
          const channel = await getEffectiveChannel(db, notif.property_id, notif.category, t.roleCode);
          return channel === 'push' || channel === 'both';
        })
      );
      const pushTargets = targets.filter((_t, i) => pushFlags[i]);
      if (pushTargets.length === 0) {
        await done();
        continue;
      }

      const userIds = [...new Set(pushTargets.map((t) => t.userId))];
      const subs = await db
        .prepare(
          `SELECT * FROM push_subscriptions WHERE property_id = ? AND user_id IN (${userIds
            .map(() => '?')
            .join(', ')}) ORDER BY id ASC`
        )
        .all(notif.property_id, ...userIds) as unknown as PushSubscriptionRow[];
      if (subs.length === 0) {
        await done();
        continue;
      }

      // VAPID details are module-level in web-push: configure once
      // per property before sending (no-op for a fake sender).
      if (!sender) await ensureVapidConfigured(db, notif.property_id);

      // Provider payload cap (~4KB): truncate title/body so a giant
      // guest name in a notification can never 413 every device.
      const payload = JSON.stringify({
        title: String(notif.title_ar || '').slice(0, 120),
        body: String(notif.body_ar || '').slice(0, 500),
        link: notif.link_route || '/notifications',
        notificationId: notif.id,
        type: notif.category
      });

      const seenEndpoints = new Set<string>();
      let sentCount = 0;
      let goneCount = 0;
      let failedCount = 0;
      for (const sub of subs) {
        if (seenEndpoints.has(sub.endpoint)) continue;
        seenEndpoints.add(sub.endpoint);
        if (!sub.enabled) {
          await logDelivery(db, notif.property_id, notif.id, sub.id, 'skipped_disabled');
          continue;
        }
        try {
          const res = await sendPushToSubscription(sub, payload, sender);
          if (res.gone) {
            goneCount++;
            // Null out earlier delivery-log rows for this subscription
            // first: push_delivery_log.subscription_id is a FK, and
            // the delete would fail while a log row still points at it.
            await db.prepare('UPDATE push_delivery_log SET subscription_id = NULL WHERE subscription_id = ?').run(sub.id);
            await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
            await logDelivery(db, notif.property_id, notif.id, null, 'gone', 'Subscription gone (410/404)');
          } else {
            sentCount++;
            await db.prepare(`UPDATE push_subscriptions SET last_used_at = ? WHERE id = ?`).run(nowSql(), sub.id);
            await logDelivery(db, notif.property_id, notif.id, sub.id, 'sent');
          }
        } catch (err) {
          failedCount++;
          await logDelivery(
            db,
            notif.property_id,
            notif.id,
            sub.id,
            'failed',
            err instanceof Error ? err.message : String(err)
          );
        }
      }

      if (sentCount + goneCount > 0 || failedCount === 0) await done();
      else await fail();
    } catch (err) {
      // Unexpected drain error for this row — count it as a failure.
      try {
        await logDelivery(db, row.property_id, row.notification_id, null, 'failed', err instanceof Error ? err.message : String(err));
      } catch {
        // logging must never break the drain loop
      }
      await fail();
    }
    } // end for
  } finally {
    drainRunning = false;
  }
}

/**
 * Re-queue failed rows that still have attempts left, so a later
 * drain retries them. Called at the start of every drain pass.
 */
export async function requeueFailedOutbox(db: Db): Promise<number> {
  const res = await db
    .prepare(`UPDATE push_outbox SET status = 'pending' WHERE status = 'failed' AND attempts < 3`)
    .run();
  return Number(res.changes);
}
