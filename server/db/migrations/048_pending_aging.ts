import type { Migration } from '../connection.ts';

/**
 * Migration 048 — pending-aging escalation log (program item 17, GAP §17).
 *
 * V2's accounting settings had "pending alerts after 2 days and 5
 * days"; v3 has collection aging + a manager alert on overdue
 * collections, but NO explicit time-graded escalation for a pending
 * approval request. This migration adds the one table the two tiers
 * need:
 *
 * - pending_aging_escalations: one row per (approval request, tier)
 *   the moment that tier's notification is sent. The UNIQUE key is
 *   the once-only guarantee — a tier is never sent twice for the same
 *   request, even across repeated digest runs or after the bell row
 *   was read and dismissed. The notification itself keeps its own
 *   dedup key as a second layer; this table is the record of what was
 *   sent (who, which tier, when, which notification row).
 *
 * The tier thresholds themselves are NOT DDL — they are KV settings
 * (pending_aging_enabled / pending_aging_tier1_days /
 * pending_aging_tier2_days, defaults on / 2 / 5) read through
 * pendingAgingService, so management can adjust or switch them off
 * without another migration. Aging is computed from the request's
 * requested_at (creation date) in the property timezone at check time.
 *
 * Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, UNIQUE enforced by
 * the table itself. Safe to re-run. No money moves in this migration.
 */
export const migration048: Migration = {
  id: '048',
  name: 'pending_aging_escalations',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_aging_escalations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        approval_request_id INTEGER NOT NULL REFERENCES approval_requests(id),
        tier INTEGER NOT NULL CHECK (tier IN (1, 2)),
        sent_at TEXT NOT NULL DEFAULT (datetime('now')),
        notification_id INTEGER,
        UNIQUE(property_id, approval_request_id, tier)
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_pending_aging_request
        ON pending_aging_escalations(approval_request_id, tier)
    `);
  }
};
