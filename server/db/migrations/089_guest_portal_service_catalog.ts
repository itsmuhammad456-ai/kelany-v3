import type { Migration } from '../connection.ts';

/**
 * Migration 089 — editable guest-portal service catalog
 * (كتالوج خدمات بوابة النزيل القابل للتعديل والإضافة).
 *
 * The manager owns the catalog: add / edit / activate / deactivate /
 * reorder / archive services so the portal shows only what the hotel
 * actually offers. The previously hard-coded approved services are
 * seeded lazily by guestPortalService.ensurePortalCatalog (so new
 * properties get them too) and are fully editable afterwards.
 * Special capabilities (SOS, DND, manager message, buffet menu) are
 * catalog rows with a `kind`, deactivatable but not deletable.
 *
 * Requests snapshot title + unit price + quantity at order time, so
 * editing a price later never rewrites earlier requests.
 */
export const migration089: Migration = {
  id: '089',
  name: 'guest_portal_service_catalog',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS guest_portal_services (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'STANDARD'
          CHECK (kind IN ('STANDARD','SOS','DND','MANAGER_MESSAGE','BUFFET_MENU')),
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL DEFAULT '',
        description_ar TEXT NOT NULL DEFAULT '',
        description_en TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'concierge',
        color TEXT NOT NULL DEFAULT 'amber',
        department TEXT NOT NULL
          CHECK (department IN ('FRONT_DESK','HOUSEKEEPING','MAINTENANCE','BUFFET','MANAGEMENT')),
        is_paid INTEGER NOT NULL DEFAULT 0,
        price REAL NOT NULL DEFAULT 0,
        needs_time INTEGER NOT NULL DEFAULT 0,
        needs_location INTEGER NOT NULL DEFAULT 0,
        needs_note INTEGER NOT NULL DEFAULT 0,
        max_quantity INTEGER,
        is_active INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        archived_at TEXT,
        created_by INTEGER REFERENCES users(id),
        updated_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT,
        UNIQUE (property_id, code)
      );
      CREATE INDEX IF NOT EXISTS idx_guest_portal_services_board
        ON guest_portal_services(property_id, is_active, sort_order, id);

      ALTER TABLE guest_service_requests ADD COLUMN service_id INTEGER;
      ALTER TABLE guest_service_requests ADD COLUMN quantity REAL NOT NULL DEFAULT 1;
      ALTER TABLE guest_service_requests ADD COLUMN unit_price REAL NOT NULL DEFAULT 0;
    `);

    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en)
       VALUES ('guest_portal.catalog', 'guest_portal', 'إدارة كتالوج خدمات بوابة النزيل', 'Manage Guest Portal Service Catalog')`
    ).run();
    for (const roleCode of ['SYSTEM_ADMIN', 'HOTEL_MANAGER']) {
      db.prepare(
        `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT r.id, p.id FROM roles r, permissions p
         WHERE r.code = ? AND p.code = 'guest_portal.catalog'`
      ).run(roleCode);
    }
  }
};
