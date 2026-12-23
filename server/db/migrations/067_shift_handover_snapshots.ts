import type { Migration } from '../connection.ts';

/**
 * Migration 067 — complete end-of-shift handover (تسليم الورديات).
 *
 * Existing pieces (reused, not duplicated): fd_shifts envelope (033,
 * total drawer expected vs counted + manager receive) and custody
 * handovers (045, one container + amount to a named employee). What
 * was missing: the receptionist-to-receptionist end-of-shift record —
 * counted vs expected PER front-desk container with a mandatory
 * discrepancy reason, the pending payments still in the drawer,
 * arrivals/departures due next shift, guests with dues, dirty /
 * maintenance rooms, open issues + free notes carried forward, and a
 * two-sided sign-off (outgoing confirms, incoming re-enters own
 * password, or a manager approves when the incoming is absent).
 *
 * - shift_handover_snapshots: ONE immutable row per shift
 *   (UNIQUE(shift_id) — a double handover of the same shift is a
 *   conflict, never a second record). The full picture is frozen in
 *   snapshot_json at sign-off; the summary columns (totals in base
 *   currency, has_discrepancy) exist for the manager history list.
 * - Operational record only: NO journal entry, NO container portion
 *   or cash-box balance change (same rule as custody 045). Money
 *   still moves only through close/receive of the envelope.
 * - Permissions: reuses shifts.open (do own handover) / shifts.view
 *   (own history) / shifts.receive (manager: all history + approve
 *   when incoming absent). No new permission, no seed change.
 *
 * Idempotent: table + indexes use IF NOT EXISTS.
 */
export const migration067: Migration = {
  id: '067',
  name: 'shift_handover_snapshots',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS shift_handover_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        shift_id INTEGER NOT NULL UNIQUE REFERENCES fd_shifts(id),
        handover_number TEXT NOT NULL,
        outgoing_user_id INTEGER NOT NULL REFERENCES users(id),
        incoming_user_id INTEGER REFERENCES users(id),
        manager_approver_id INTEGER REFERENCES users(id),
        signoff_mode TEXT NOT NULL DEFAULT 'INCOMING_PASSWORD'
          CHECK (signoff_mode IN ('INCOMING_PASSWORD', 'MANAGER_APPROVAL')),
        handover_date TEXT NOT NULL,
        base_currency TEXT NOT NULL DEFAULT 'EGP',
        total_expected REAL NOT NULL DEFAULT 0,
        total_counted REAL NOT NULL DEFAULT 0,
        total_discrepancy REAL NOT NULL DEFAULT 0,
        has_discrepancy INTEGER NOT NULL DEFAULT 0,
        discrepancy_reason TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        snapshot_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_shift_handover_history ON shift_handover_snapshots(property_id, handover_date, created_at)`
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_shift_handover_outgoing ON shift_handover_snapshots(property_id, outgoing_user_id, created_at)`
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_shift_handover_incoming ON shift_handover_snapshots(property_id, incoming_user_id, created_at)`
    );
  }
};
