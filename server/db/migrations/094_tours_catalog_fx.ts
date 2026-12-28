import type { Migration } from '../connection.ts';

/**
 * Migration 094 — tours page redesign (Muhammad, 2026-12-28:
 * «وصفحة رحالات دي سئه جدا … حاده احترافية انا عايز بقي هنا احسن منها»).
 *
 * - tour_bookings gains the same frozen pay_* FX terms buffet/laundry
 *   got in 092: a direct tour collection may be handed over in any
 *   ENABLED currency; pay_original_amount is what was collected in
 *   that currency, the rate is frozen with source + time, and
 *   total_amount stays the base-currency accounting amount. Change
 *   is never stored. NULL pay_currency = pre-094 row (base).
 * - tour_bookings.supplier_id snapshots the operating company at
 *   booking time (backfilled from the tour's current supplier), so
 *   editing the catalog later can never move a past booking's due
 *   to another company — prices/cost were already frozen on the row.
 * - Permission tours.manage: catalog add/edit/deactivate is the
 *   manager's (SYSTEM_ADMIN + HOTEL_MANAGER), never reception's
 *   tours.operate. Existing bookings keep their frozen prices.
 *
 * PG twin: server/db/migrations-pg/schema-aq.sql (real booleans;
 * the service binds JS booleans, never 0/1).
 */
export const migration094: Migration = {
  id: '094',
  name: 'tours_catalog_fx',
  up: (db) => {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(tour_bookings)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    const add = (column: string, ddl: string) => {
      if (!cols.has(column)) db.exec(`ALTER TABLE tour_bookings ADD COLUMN ${column} ${ddl}`);
    };
    add('supplier_id', 'INTEGER REFERENCES suppliers(id)');
    add('pay_currency', 'TEXT');
    add('pay_original_amount', 'REAL');
    add('pay_exchange_rate', 'REAL');
    add('pay_exchange_rate_source', "TEXT NOT NULL DEFAULT ''");
    add('pay_exchange_rate_at', 'TEXT');
    add('pay_exchange_rate_stale', 'INTEGER NOT NULL DEFAULT 0');
    add('pay_manual_rate_override', 'INTEGER NOT NULL DEFAULT 0');
    db.exec(
      `UPDATE tour_bookings SET supplier_id = (SELECT t.supplier_id FROM tours t WHERE t.id = tour_bookings.tour_id)
       WHERE supplier_id IS NULL`
    );
    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en)
       VALUES ('tours.manage', 'tours', 'إدارة كتالوج الرحلات', 'Manage Tour Catalog')`
    ).run();
    for (const roleCode of ['SYSTEM_ADMIN', 'HOTEL_MANAGER']) {
      db.prepare(
        `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT r.id, p.id FROM roles r, permissions p
         WHERE r.code = ? AND p.code = 'tours.manage'`
      ).run(roleCode);
    }
  }
};
