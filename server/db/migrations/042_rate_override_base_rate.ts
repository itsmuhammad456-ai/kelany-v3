import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';
import { DEFAULT_ROUTING } from '../../services/notificationRouting.ts';

/** Add a column only if it does not already exist (safe re-run). */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/**
 * Migration 042 — rate-override base rate (design §7, track "سعر الغرفة
 * ظاهر في الحجز + تغيير السعر بإذن للريسبشن").
 *
 * 1) `stays.base_nightly_rate` (REAL, NULL-able): the STANDARD nightly
 *    rate frozen at booking time (booking currency, same as
 *    nightly_rate) — room/type base -> rate plan -> channel rate (for
 *    channel stays) or whole-suite split (for suite children) -> FX.
 *    NULL for pre-042 bookings = "unknown" (no numeric backfill — filling
 *    it from today's catalogue would falsify history). Display falls back
 *    to the live catalogue rate with a "current base price" label and no
 *    discount badge (§5.1).
 * 2) `RATE_OVERRIDE` rule correction: approver FRONT_DESK_MANAGER ->
 *    HOTEL_MANAGER (§6.3 — the "manager" in the owner's request is the
 *    Hotel Manager; a Front Desk Manager must not approve a rate cut the
 *    Hotel Manager himself recorded). UPDATE for rows seeded long ago +
 *    INSERT ... WHERE NOT EXISTS per property (migration 037 pattern) for
 *    properties that never got the rule.
 * 3) Routing rows for the new notification type
 *    `RATE_OVERRIDE_AWAITING_APPROVAL` (notificationRouting matrix) so
 *    the row shows in Settings on existing DBs too, not just fresh ones.
 */
export const migration042: Migration = {
  id: '042',
  name: 'rate_override_base_rate',
  up: (db) => {
    addColumnIfMissing(db, 'stays', 'base_nightly_rate', 'REAL');

    db.prepare(
      `UPDATE approval_rules SET approver_role_code = 'HOTEL_MANAGER'
       WHERE operation_type = 'RATE_OVERRIDE'
         AND approver_role_code = 'FRONT_DESK_MANAGER'`
    ).run();
    db.prepare(
      `INSERT INTO approval_rules
         (property_id, operation_type, min_amount, max_amount,
          required_levels, approver_role_code, second_approver_role_code, require_sod)
       SELECT p.id, 'RATE_OVERRIDE', 0, NULL, 1, 'HOTEL_MANAGER', NULL, 1
       FROM properties p
       WHERE NOT EXISTS (
         SELECT 1 FROM approval_rules r
         WHERE r.property_id = p.id AND r.operation_type = 'RATE_OVERRIDE'
       )`
    ).run();

    // Routing rows for the new type (migration 038 pattern): INSERT OR
    // IGNORE so a re-run is safe; on a fresh DB properties do not exist
    // yet when migrations run, so the settings UI falls back to
    // DEFAULT_ROUTING (built from NOTIFICATION_TYPES) there.
    const insRule = db.prepare(
      `INSERT OR IGNORE INTO notification_routing_rules (property_id, type, target_role_code, channel)
       SELECT p.id, ?, ?, ? FROM properties p`
    );
    for (const rule of DEFAULT_ROUTING) {
      if (rule.type === 'RATE_OVERRIDE_AWAITING_APPROVAL') {
        insRule.run(rule.type, rule.roleCode, rule.channel);
      }
    }
  }
};
