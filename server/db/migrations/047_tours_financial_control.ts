import type { Migration } from '../connection.ts';

/**
 * Migration 047 — tours financial control & profit report (program item 12, GAP §12).
 *
 * Kelany 1 has a separate tours safe with financial control (bookings vs
 * company settlements) and a tours profit report; v3 had the bookings and
 * the TOURS cash box but no control view, no company settlement record and
 * no profit report. This migration adds ONLY the persistence a settlement
 * needs — nothing else is new on the data side:
 *
 * - tour_supplier_settlements: one header row per payment the hotel makes
 *   to a tour supplier (the operating company) out of the TOURS cash box.
 *   The amount the hotel owes a supplier for a booking is the booking's
 *   stored total_cost (never re-derived); a settlement pays it down.
 * - tour_settlement_allocations: FIFO allocation of a settlement across
 *   the supplier's open bookings (oldest tour_date first), mirroring the
 *   channel_payouts / channel_payout_allocations pattern — so a
 *   supplier-level payment drops every affected booking's due, and the
 *   control view stays exact per booking.
 * - Permission tours.settle (migration 043 backfill pattern): a cash-OUT
 *   of the tours safe must not ride on tours.operate, which receptionists
 *   and tours staff hold for booking. Granted to SYSTEM_ADMIN,
 *   HOTEL_MANAGER, ACCOUNTING_MANAGER and TREASURER. The settlement
 *   itself posts a balanced journal (Dr COGS_SERVICES 5102, cost centre
 *   CC-TOURS / Cr the paying container's account) and moves the TOURS
 *   portion of that container — no money moves without a journal, and the
 *   portion-sufficiency check refuses a settlement the safe cannot cover.
 *
 * No new GL account: tour cost already has 5102 'تكاليف اللاندري
 * والرحلات' (role COGS_SERVICES); the CC-TOURS cost centre on the debit
 * line is what separates tour cost from laundry cost in the ledger, and
 * the profit report cross-checks exactly that slice.
 *
 * No profit-distribution / withdrawal mechanism is built here (GAP §12:
 * V1's theoretical calculator with no journal is NOT copied; the
 * professional distribution lives in program item 21 with journals and
 * approvals).
 *
 * Idempotent: CREATE TABLE IF NOT EXISTS / INSERT OR IGNORE. Safe to re-run.
 * No money moves in this migration, ever.
 */
export const migration047: Migration = {
  id: '047',
  name: 'tours_financial_control',
  up: (db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS tour_supplier_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        settlement_number TEXT NOT NULL,
        settlement_date TEXT NOT NULL,
        amount REAL NOT NULL CHECK (amount > 0),
        container_id INTEGER REFERENCES cash_containers(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        note TEXT NOT NULL DEFAULT '',
        created_by INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, settlement_number)
      );

      CREATE TABLE IF NOT EXISTS tour_settlement_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        settlement_id INTEGER NOT NULL REFERENCES tour_supplier_settlements(id),
        tour_booking_id INTEGER NOT NULL REFERENCES tour_bookings(id),
        amount REAL NOT NULL CHECK (amount > 0),
        UNIQUE(settlement_id, tour_booking_id)
      );

      CREATE INDEX IF NOT EXISTS idx_tour_settlements_supplier
        ON tour_supplier_settlements(property_id, supplier_id, settlement_date);
      CREATE INDEX IF NOT EXISTS idx_tour_settlement_alloc_booking
        ON tour_settlement_allocations(tour_booking_id);`
    );

    // Permission (migration 043 backfill pattern): the permission row
    // itself, then grants for the roles that may pay a supplier out of
    // the tours safe. SYSTEM_ADMIN + HOTEL_MANAGER hold every permission
    // by seed map; the explicit grants below cover existing DBs where the
    // seed never re-runs.
    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en)
       VALUES ('tours.settle', 'tours', 'سداد شركات الرحلات', 'Settle Tour Suppliers')`
    ).run();
    for (const roleCode of ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER', 'TREASURER']) {
      db.prepare(
        `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT r.id, p.id FROM roles r, permissions p
         WHERE r.code = ? AND p.code = 'tours.settle'`
      ).run(roleCode);
    }
  }
};
