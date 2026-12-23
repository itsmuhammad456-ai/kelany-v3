import type { Migration } from '../connection.ts';

/**
 * Migration 074 — صيانة وأعطال الغرف (room faults).
 * Extends maintenance_requests (005): optional photo (storage key),
 * assignment to an EMPLOYEE (staff may have no login user), out-of-order
 * window, resolution notes/by, started/updated stamps. Adds
 * maintenance_events — append-only history per ticket (and therefore
 * per room). New permissions: maintenance.report (reception/housekeeping
 * can report a fault without operating tickets) + maintenance.assign.
 * Existing maintenance.view / maintenance.operate are unchanged.
 */
export const migration074: Migration = {
  id: '074',
  name: 'maintenance_faults',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    addColumn('maintenance_requests', 'photo_path', 'photo_path TEXT');
    addColumn('maintenance_requests', 'assigned_employee_id', 'assigned_employee_id INTEGER REFERENCES employees(id)');
    addColumn('maintenance_requests', 'resolution_notes', "resolution_notes TEXT NOT NULL DEFAULT ''");
    addColumn('maintenance_requests', 'resolved_by', 'resolved_by INTEGER REFERENCES users(id)');
    addColumn('maintenance_requests', 'started_at', 'started_at TEXT');
    addColumn('maintenance_requests', 'updated_at', 'updated_at TEXT');
    addColumn('maintenance_requests', 'ooo_from', 'ooo_from TEXT');
    addColumn('maintenance_requests', 'ooo_until', 'ooo_until TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        maintenance_request_id INTEGER NOT NULL REFERENCES maintenance_requests(id) ON DELETE CASCADE,
        room_id INTEGER REFERENCES rooms(id),
        event_type TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        actor_user_id INTEGER REFERENCES users(id),
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_maintenance_events_room
        ON maintenance_events(property_id, room_id, id);
      CREATE INDEX IF NOT EXISTS idx_maintenance_events_ticket
        ON maintenance_events(maintenance_request_id, id);
      CREATE INDEX IF NOT EXISTS idx_maintenance_open_room
        ON maintenance_requests(property_id, room_id, status);
    `);
    const insPerm = db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)`
    );
    insPerm.run('maintenance.report', 'maintenance', 'الإبلاغ عن عطل في غرفة', 'Report a Room Fault');
    insPerm.run('maintenance.assign', 'maintenance', 'تعيين أعطال الصيانة للموظفين', 'Assign Maintenance Faults to Staff');
    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = ? AND p.code = ?`
    );
    for (const role of ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST', 'HOUSEKEEPING_STAFF', 'MAINTENANCE_STAFF']) {
      grant.run(role, 'maintenance.report');
    }
    for (const role of ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'MAINTENANCE_STAFF']) {
      grant.run(role, 'maintenance.assign');
    }
    // Housekeeping could operate tickets but not view them (seed gap) —
    // reporting/viewing their own faults needs the view grant too.
    grant.run('HOUSEKEEPING_STAFF', 'maintenance.view');
  }
};
