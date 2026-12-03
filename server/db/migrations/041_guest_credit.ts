import type { Migration } from '../connection.ts';

/**
 * Migration 041 — guest credit account (حساب الزبون: رصيد ائتماني للضيف).
 *
 * Track B (owner decision 2026-12-03 22:33): a guest may pay MORE than
 * he owes ("يدفع بزياده — للبوفية للاندري وهكذا") and the excess lives
 * as HIS credit balance, spent later on buffet / laundry / tours.
 *
 * - GL account `2304` "أرصدة ائتمانية للضيوف" (LIABILITY, role
 *   GUEST_CREDIT). The credit is a LIABILITY of the hotel to the guest —
 *   never revenue, never a collection. `2301` (guest deposits) is a
 *   different liability and stays untouched.
 * - `guest_credit_transactions`: one row per top-up / spend / refund,
 *   keyed by GUEST (not booking — the balance belongs to the guest and
 *   survives check-out). Amounts are base currency; the folio-facing
 *   math converts base→booking at the stored rate where it must.
 *
 * Balance rules (enforced in guestCreditService, never in the UI):
 * - spendable = APPROVED top-ups − APPROVED spends − APPROVED refunds
 *   − PENDING spends − PENDING refunds. A pending top-up NEVER raises
 *   the spendable balance (money not yet confirmed).
 * - A pending spend/refund RESERVES the amount immediately, so the
 *   same credit can never be spent twice; rejection releases it
 *   (the reservation is computed, not stored).
 */
export const migration041: Migration = {
  id: '041',
  name: 'guest_credit',
  // The laundry/tour CHECK rebuilds below need FK enforcement OFF.
  // The pragma is toggled OUTSIDE the transaction by runMigrations —
  // toggling it inside up() is a no-op (same failure as 040 on a
  // real DB with live laundry rows).
  needsForeignKeysOff: true,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS guest_credit_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        guest_id INTEGER NOT NULL REFERENCES guests(id),
        booking_id INTEGER REFERENCES bookings(id),
        type TEXT NOT NULL CHECK (type IN ('TOP_UP', 'SPEND', 'REFUND')),
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
        amount REAL NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL DEFAULT 'EGP',
        service_type TEXT CHECK (service_type IN ('FB', 'LAUNDRY', 'TOURS', 'ROOM', 'OTHER')),
        service_kind TEXT CHECK (service_kind IN ('FOLIO', 'DIRECT')),
        service_order_id INTEGER,
        service_reference TEXT,
        container_id INTEGER REFERENCES cash_containers(id),
        payment_id INTEGER REFERENCES payments(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        approval_request_id INTEGER REFERENCES approval_requests(id),
        notes TEXT DEFAULT '',
        created_by INTEGER NOT NULL REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        approved_at TEXT,
        rejection_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_gct_guest ON guest_credit_transactions(property_id, guest_id, status);
      CREATE INDEX IF NOT EXISTS idx_gct_booking ON guest_credit_transactions(property_id, booking_id, status);
      CREATE INDEX IF NOT EXISTS idx_gct_service ON guest_credit_transactions(property_id, service_type, service_order_id, status);
    `);

    // Billing-mode CHECKs (migration 004): laundry_orders and
    // tour_bookings only allowed ROOM_CHARGE / DIRECT_PAYMENT, so a
    // GUEST_CREDIT order was refused with a CHECK failure. SQLite
    // cannot ALTER a CHECK, so both tables are rebuilt from their own
    // current definition (columns added by later migrations, e.g.
    // processing_at / ready_at from 010, are preserved because the
    // rebuild copies the live CREATE TABLE sql and only widens the
    // CHECK list). The UNIQUE constraints travel with the table sql;
    // there are no extra indexes on either table.
    for (const table of ['laundry_orders', 'tour_bookings'] as const) {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as
        | { sql: string }
        | undefined;
      if (!row || row.sql.includes("'GUEST_CREDIT'")) continue;
      const widened = row.sql.replace(
        "CHECK (billing_mode IN ('ROOM_CHARGE','DIRECT_PAYMENT'))",
        "CHECK (billing_mode IN ('ROOM_CHARGE','DIRECT_PAYMENT','GUEST_CREDIT'))"
      );
      if (widened === row.sql) continue;
      const newSql = widened.replace(`CREATE TABLE ${table}`, `CREATE TABLE ${table}_new`);
      // No PRAGMA toggle here — no-op inside the transaction (see 040).
      db.exec(newSql);
      db.exec(`INSERT INTO ${table}_new SELECT * FROM ${table}`);
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
    }

    // GL account 2304 (free — 2301 is guest deposits, 2302 salaries
    // payable, 2303 accrued expenses). Same per-property pattern as
    // migration 032: on a fresh DB the properties do not exist yet when
    // migrations run, so the seed inserts it; on an existing DB this
    // loop backfills it.
    const props = db.prepare('SELECT id FROM properties ORDER BY id ASC').all() as Array<{ id: number }>;
    for (const prop of props) {
      const pid = prop.id;
      const headerId = (
        db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, '2000') as
          | { id: number }
          | undefined
      )?.id ?? null;
      const exists = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, '2304');
      if (!exists) {
        db.prepare(
          `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
           VALUES (?, '2304', 'أرصدة ائتمانية للضيوف', 'Guest Credit Balances', 'LIABILITY', ?, 1, 'GUEST_CREDIT')`
        ).run(pid, headerId);
      }
    }
  }
};
