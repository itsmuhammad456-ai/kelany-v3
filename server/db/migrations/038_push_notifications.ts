import type { Migration } from '../connection.ts';
import { DEFAULT_ROUTING } from '../../services/notificationRouting.ts';

/**
 * Migration 038 — advanced notifications: Web Push (VAPID) + routing.
 *
 * Tables:
 * - push_subscriptions: one row per browser endpoint. UNIQUE on
 *   (property_id, endpoint) — an endpoint belongs to one browser, so
 *   a re-subscribe reassigns it to the latest user on that browser.
 * - push_config: one VAPID key pair per property. The private key
 *   lives ONLY in this table — it is never returned by any API.
 * - notification_routing_rules: per (type, role) push channel.
 * - push_outbox: one row per emitted notification, drained async.
 * - push_delivery_log: one row per attempted delivery.
 *
 * Also seeds permission `notifications.manage` (granted to
 * SYSTEM_ADMIN + HOTEL_MANAGER only) and the default routing matrix
 * for every property that already exists. On a fresh DB the
 * properties table is still empty when migrations run, so no rows are
 * seeded there — the service layer falls back to DEFAULT_ROUTING for
 * any (type, role) pair with no stored row, so fresh installs get the
 * same effective matrix.
 *
 * Idempotent (IF NOT EXISTS / INSERT OR IGNORE / guarded seeds).
 */
export const migration038: Migration = {
  id: '038',
  name: 'push_notifications',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        device_name TEXT NOT NULL DEFAULT '',
        device_type TEXT NOT NULL DEFAULT 'unknown' CHECK (device_type IN ('phone', 'computer', 'unknown')),
        browser TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_used_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, endpoint)
      );
      CREATE INDEX IF NOT EXISTS idx_push_sub_user ON push_subscriptions(property_id, user_id, enabled);

      CREATE TABLE IF NOT EXISTS push_config (
        property_id INTEGER PRIMARY KEY REFERENCES properties(id),
        public_key TEXT NOT NULL,
        private_key TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT 'mailto:kelany@hotel.local',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS notification_routing_rules (
        property_id INTEGER NOT NULL REFERENCES properties(id),
        type TEXT NOT NULL,
        target_role_code TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'bell' CHECK (channel IN ('bell', 'push', 'both')),
        PRIMARY KEY (property_id, type, target_role_code)
      );

      CREATE TABLE IF NOT EXISTS push_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        notification_id INTEGER NOT NULL REFERENCES notifications(id),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_push_outbox_pending ON push_outbox(status, created_at);

      CREATE TABLE IF NOT EXISTS push_delivery_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        notification_id INTEGER NOT NULL REFERENCES notifications(id),
        subscription_id INTEGER REFERENCES push_subscriptions(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'gone', 'skipped_disabled')),
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_push_log_notif ON push_delivery_log(property_id, notification_id, created_at);
    `);

    // ---- permission notifications.manage + grants ----
    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en)
       VALUES ('notifications.manage', 'notifications', 'إدارة إعدادات الإشعارات والتوجيه', 'Manage Notification Settings & Routing')`
    ).run();
    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = ? AND p.code = 'notifications.manage'`
    );
    for (const role of ['SYSTEM_ADMIN', 'HOTEL_MANAGER']) grant.run(role);

    // ---- default routing rules for every existing property ----
    const insRule = db.prepare(
      `INSERT OR IGNORE INTO notification_routing_rules (property_id, type, target_role_code, channel)
       SELECT p.id, ?, ?, ? FROM properties p`
    );
    for (const rule of DEFAULT_ROUTING) {
      insRule.run(rule.type, rule.roleCode, rule.channel);
    }
  }
};
