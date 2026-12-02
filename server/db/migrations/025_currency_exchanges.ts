import type { Migration } from '../connection.ts';

/**
 * Migration 025 — guest currency exchange (الصرافة) at the front desk.
 *
 * A guest hands the receptionist foreign cash and receives the EGP
 * equivalent from the front-desk drawer (CB-FD) at the stored rate —
 * or the reverse (guest gives base cash, receives foreign cash).
 * The movement itself is a container transfer inside CB-FD (base
 * cash container <-> foreign cash container) at the FROZEN quoted
 * amounts; the guest always gets exactly what was quoted.
 *
 * Every exchange goes through the Approvals Center (SYSTEM method)
 * unless the manager approved it by phone (PHONE method — executed
 * immediately, the recorder attesting the manager's approval by
 * name). Approval rules live in approval_rules (operation
 * CURRENCY_EXCHANGE); without a rule row the getApprovalRule
 * fallback applies (HOTEL_MANAGER, 1 level, SoD).
 *
 * Idempotent: CREATE TABLE IF NOT EXISTS + indexes guarded the same
 * way; re-running on a DB that already has the table is a no-op.
 */
export const migration025: Migration = {
  id: '025',
  name: 'currency_exchanges',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS currency_exchanges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL,
        exchange_number TEXT NOT NULL,
        guest_name TEXT NOT NULL,
        guest_id INTEGER NULL,
        booking_id INTEGER NULL,
        stay_id INTEGER NULL,
        room_number TEXT NULL,
        direction TEXT NOT NULL,
        foreign_currency TEXT NOT NULL,
        foreign_amount REAL NOT NULL,
        base_currency TEXT NOT NULL,
        base_amount REAL NOT NULL,
        fx_rate REAL NOT NULL,
        fx_source TEXT NOT NULL,
        fx_rate_at TEXT NULL,
        from_container_id INTEGER NOT NULL,
        to_container_id INTEGER NOT NULL,
        cash_box_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
        approval_method TEXT NULL,
        approver_name TEXT NULL,
        approval_request_id INTEGER NULL,
        voucher_number TEXT NULL,
        journal_entry_id INTEGER NULL,
        notes TEXT NULL,
        requested_by INTEGER NOT NULL,
        approved_by INTEGER NULL,
        approved_at TEXT NULL,
        executed_at TEXT NULL,
        rejection_reason TEXT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, exchange_number)
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_currency_exchanges_property_status
         ON currency_exchanges(property_id, status)`
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_currency_exchanges_approval
         ON currency_exchanges(property_id, approval_request_id)`
    );
  }
};
