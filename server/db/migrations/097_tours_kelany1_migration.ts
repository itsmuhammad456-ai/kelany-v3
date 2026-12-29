import type { Migration } from '../connection.ts';

/**
 * Migration 097 — Kelany 1 tours migration (Muhammad, 2026-12-29:
 * «انا عايز افتح تبويب رحالات عندي في كيلاني 3 اشوف نفس رحالات
 * كيلاني 1», December 2026 only).
 *
 * Migrated bookings keep their historical collected / supplier-paid
 * amounts ON THE ROW, labelled «مرحّلة من كيلاني 1». Those amounts
 * moved in the old system, so importing them creates NO journal and
 * NO container movement in Kelany 3. Only the still-open guest due
 * and supplier due are real open balances here; collecting or
 * settling them later goes through tour_guest_collections /
 * tour_supplier_settlements with balanced journals, once.
 *
 * source_ref is a stable content hash of the source row, unique per
 * property, so re-running the import never duplicates a trip.
 * PG twin: server/db/migrations-pg/schema-at.sql.
 */
export const migration097: Migration = {
  id: '097',
  name: 'tours_kelany1_migration',
  up: (db) => {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(tour_bookings)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    const add = (column: string, ddl: string) => {
      if (!cols.has(column)) db.exec(`ALTER TABLE tour_bookings ADD COLUMN ${column} ${ddl}`);
    };
    add('source_system', "TEXT NOT NULL DEFAULT ''");
    add('source_ref', 'TEXT');
    add('source_label', "TEXT NOT NULL DEFAULT ''");
    add('source_guest_name', "TEXT NOT NULL DEFAULT ''");
    add('source_room_number', "TEXT NOT NULL DEFAULT ''");
    add('source_employee_name', "TEXT NOT NULL DEFAULT ''");
    add('historical_collected_amount', 'REAL NOT NULL DEFAULT 0');
    add('historical_collected_currency', "TEXT NOT NULL DEFAULT ''");
    add('historical_supplier_paid_amount', 'REAL NOT NULL DEFAULT 0');
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_tour_bookings_source_ref
         ON tour_bookings(property_id, source_ref) WHERE source_ref IS NOT NULL;
       CREATE TABLE IF NOT EXISTS tour_guest_collections (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         property_id INTEGER NOT NULL REFERENCES properties(id),
         tour_booking_id INTEGER NOT NULL REFERENCES tour_bookings(id),
         amount REAL NOT NULL CHECK (amount > 0),
         container_id INTEGER REFERENCES cash_containers(id),
         journal_entry_id INTEGER REFERENCES journal_entries(id),
         note TEXT NOT NULL DEFAULT '',
         collected_by INTEGER NOT NULL REFERENCES users(id),
         created_at TEXT NOT NULL DEFAULT (datetime('now'))
       );
       CREATE INDEX IF NOT EXISTS idx_tour_guest_collections_booking
         ON tour_guest_collections(tour_booking_id);`
    );
  }
};
