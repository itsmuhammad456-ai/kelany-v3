import type { Migration } from '../connection.ts';

/**
 * Migration 045 — explicit custody handover (program item 4, GAP §4).
 *
 * V2's shift center has an explicit "custody handover" section: hand
 * over to a NAMED employee, a cash container, an amount — an explicit
 * handover, not just clock-out / clock-in — with a custody ledger and
 * a shift ledger. v3 shifts (migration 033) have the digital envelope
 * (expected vs counted + variance, manager receive, FD→MAIN drawer
 * transfer) but no explicit handover to a named employee with a
 * container and an amount — receiving is manager-only.
 *
 * - custody_handovers: one row per handover. From-employee → named
 *   to-employee + container + amount (+ currency, note) inside one
 *   open shift, status PENDING until the named recipient accepts
 *   (or a manager confirms on their behalf) → COMPLETED.
 *
 * ACCOUNTING RULE (standing, enforced in custodyService.ts and
 * covered by tests/custody_handover.test.ts): a custody handover is
 * an OPERATIONAL custody record, NOT a money movement. It creates NO
 * journal entry and changes NO container / cash-box balance — the
 * trial balance and every container portion are byte-identical
 * before and after create and after accept. The amount guard at
 * creation (amount ≤ the container's portion in the shift's box,
 * 409 otherwise) is a sanity check on the record, not a reservation:
 * it holds no funds and blocks no later handover.
 *
 * Permissions: reuses the existing shifts permissions — create needs
 * shifts.open (the shift worker handing over), accept needs
 * shifts.view with the named-recipient / manager-confirm check
 * enforced in the service, list needs shifts.view. No new
 * permission, so seed.ts needs no change and existing DBs need no
 * grant backfill (HOTEL_MANAGER / SYSTEM_ADMIN hold everything
 * already; RECEPTIONIST holds shifts.view + shifts.open).
 *
 * Idempotent: table + indexes use IF NOT EXISTS. Safe to re-run.
 * No money moves in this migration, ever.
 */
export const migration045: Migration = {
  id: '045',
  name: 'custody_handovers',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS custody_handovers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        shift_id INTEGER NOT NULL REFERENCES fd_shifts(id),
        from_user_id INTEGER NOT NULL REFERENCES users(id),
        to_user_id INTEGER NOT NULL REFERENCES users(id),
        container_id INTEGER NOT NULL REFERENCES cash_containers(id),
        amount REAL NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL DEFAULT 'EGP',
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING'
          CHECK (status IN ('PENDING', 'COMPLETED')),
        created_by INTEGER NOT NULL REFERENCES users(id),
        accepted_by INTEGER REFERENCES users(id),
        accepted_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_custody_shift ON custody_handovers(property_id, shift_id, created_at)`
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_custody_recipient ON custody_handovers(property_id, to_user_id, status, created_at)`
    );
  }
};
