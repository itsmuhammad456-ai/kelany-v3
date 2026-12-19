import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';
import { DEFAULT_ROUTING } from '../../services/notificationRouting.ts';

/**
 * Migration 054 — tentative confirmation deadline (booking batch C,
 * Muhammad's decision 2026-12-19).
 *
 * A TENTATIVE («قيد الانتظار») booking HOLDS its room only until a
 * confirmation deadline: `bookings.tentative_deadline_at` is snapshotted
 * at creation (or when a confirmed booking is sent back to tentative)
 * from the `tentative_hold_hours` setting — default 24h from creation,
 * never past arrival-day 18:00 Africa/Cairo (see
 * computeTentativeDeadline in reservationService). A warning
 * notification fires once when the deadline is within
 * `tentative_warning_hours_before` (default 4h);
 * `tentative_warned_at` is the once-only marker (extending the deadline
 * clears it, so a fresh warning can fire for the new deadline). Past
 * the deadline the shared deadline processor cancels the booking with
 * reason «انتهت مهلة التأكيد» and frees the room — unless money was
 * collected on it, in which case auto-release is skipped and the
 * manager is notified instead (money safety).
 *
 * Both columns are nullable TEXT timestamps in the house format
 * ('YYYY-MM-DD HH:MM:SS' UTC, like datetime('now')); NULL = no deadline
 * (confirmed/closed bookings, and tentative bookings created before
 * this migration — those are NOT retroactively expired; they keep
 * holding until a human confirms/cancels or extends them, which sets
 * a deadline).
 *
 * Also seeds notification_routing_rules rows for the two new types
 * (TENTATIVE_DEADLINE_WARNING / TENTATIVE_EXPIRED) from DEFAULT_ROUTING,
 * migration-042 pattern. Idempotent throughout. No money moves.
 */

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

export const migration054: Migration = {
  id: '054',
  name: 'tentative_deadline',
  up: (db) => {
    addColumnIfMissing(db, 'bookings', 'tentative_deadline_at', 'TEXT');
    addColumnIfMissing(db, 'bookings', 'tentative_warned_at', 'TEXT');

    // Routing rows for the new notification types (migration 038/042
    // pattern): INSERT OR IGNORE so a re-run is safe; on a fresh DB
    // properties do not exist yet when migrations run, so the settings
    // UI / push routing fall back to DEFAULT_ROUTING there.
    const insRule = db.prepare(
      `INSERT OR IGNORE INTO notification_routing_rules (property_id, type, target_role_code, channel)
       SELECT p.id, ?, ?, ? FROM properties p`
    );
    for (const rule of DEFAULT_ROUTING) {
      if (rule.type === 'TENTATIVE_DEADLINE_WARNING' || rule.type === 'TENTATIVE_EXPIRED') {
        insRule.run(rule.type, rule.roleCode, rule.channel);
      }
    }
  }
};
