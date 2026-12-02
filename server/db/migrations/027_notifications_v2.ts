import type { Migration } from '../connection.ts';

/**
 * Migration 027 — Notifications v2 (الإشعارات).
 *
 * Alters the existing `notifications` table (created in migration 001)
 * rather than replacing it, so existing rows and emitters keep working:
 * - read_at: NULL = unread; source of truth going forward (is_read is
 *   kept in sync for back-compat).
 * - dedup_key: idempotency key, e.g. 'LOW_STOCK:42' | 'ARRIVALS:2026-12-02'
 *   | 'APPROVAL:APR-2026-0001'. Unique per property; the emit service
 *   updates an unread row in place instead of stacking duplicates.
 * - data_json: deep-link payload {bookingId, approvalId, amount,
 *   currency, roomNumber, ...} for later deep-linking.
 * - expires_at: digest rows expire after 48h; NULL = keep.
 * - action_label_ar / action_label_en: the row's one primary action.
 *
 * SQLite cannot add a CHECK constraint with ALTER TABLE, so the
 * severity/category catalog is enforced in
 * server/services/notificationService.ts (emitNotification validates
 * both) instead of at the DB level.
 *
 * Idempotent: columns are added only when missing, indexes use
 * IF NOT EXISTS; re-running is a no-op.
 */
export const migration027: Migration = {
  id: '027',
  name: 'notifications_v2',
  up: (db) => {
    const columns = db.prepare('PRAGMA table_info(notifications)').all() as Array<{ name: string }>;
    const has = (name: string) => columns.some((c) => c.name === name);
    const addColumn = (name: string, ddl: string) => {
      if (!has(name)) db.exec(`ALTER TABLE notifications ADD COLUMN ${name} ${ddl}`);
    };

    addColumn('read_at', 'TEXT');
    addColumn('dedup_key', 'TEXT');
    addColumn('data_json', "TEXT DEFAULT '{}'");
    addColumn('expires_at', 'TEXT');
    addColumn('action_label_ar', "TEXT DEFAULT ''");
    addColumn('action_label_en', "TEXT DEFAULT ''");

    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_dedup
         ON notifications(property_id, dedup_key) WHERE dedup_key IS NOT NULL`
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_notif_list
         ON notifications(property_id, target_role_code, user_id, created_at DESC)`
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_notif_unread
         ON notifications(property_id, read_at) WHERE read_at IS NULL`
    );

    // Backfill: rows already marked read get a read_at so the new
    // source of truth agrees with the old flag from day one.
    db.prepare(
      "UPDATE notifications SET read_at = created_at WHERE is_read = 1 AND read_at IS NULL"
    ).run();
  }
};
