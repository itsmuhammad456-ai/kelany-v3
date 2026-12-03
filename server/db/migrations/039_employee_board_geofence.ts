import type { Migration } from '../connection.ts';

/**
 * Migration 039 — Employee personal board + geofence (Track: receptionist
 * board + housekeeping-AI link, backend part).
 *
 * - Geofence settings seeds: hotel_latitude / hotel_longitude (EMPTY until
 *   the manager sets the hotel location — never implicitly allowed),
 *   hotel_geofence_radius_m (default 150), hr_employee_sees_own_salary
 *   (default '1' = visible; the HR design §13 default is explicitly
 *   reversed by the user: the employee sees HIS OWN salary/payslip only).
 * - geofence_attempts: append-only log of every evaluated board
 *   check-in/out attempt (ALLOWED and DENIED), so the manager can audit
 *   who tried to check in from where.
 * - New permissions board.view / hr.geofence.manage / hr.geofence.view
 *   with role grants (same pattern as migration 037: the migration
 *   covers existing DBs — seedDatabase() returns early when a property
 *   already exists, so seed.ts alone would never reach them).
 *
 * Idempotent (IF NOT EXISTS / INSERT OR IGNORE).
 *
 * Deliberate non-change (item 6): NO attendance_events column is added.
 * Manual attendance already records who/when/why on the row itself —
 * recorded_by + notes (manualCheckIn) and verified_by +
 * verification_note + is_correction + corrects_event_id
 * (correctAttendance) — what was missing was the audit_logs row, which
 * is added in attendanceService.ts (no schema change needed).
 */
export const migration039: Migration = {
  id: '039',
  name: 'employee_board_geofence',
  up: (db) => {
    // ---- 1) geofence_attempts — append-only ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS geofence_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        attempted_at TEXT NOT NULL DEFAULT (datetime('now')),
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        distance_m REAL,
        result TEXT NOT NULL CHECK (result IN ('ALLOWED', 'DENIED')),
        reason TEXT NOT NULL DEFAULT '',
        device_label TEXT DEFAULT '',
        user_agent TEXT DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_geo_emp_time ON geofence_attempts(property_id, employee_id, attempted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_geo_time_result ON geofence_attempts(property_id, attempted_at DESC, result);
    `);

    // ---- 2) settings seeds (existing DBs; the seed covers fresh DBs,
    // where this migration runs before any property exists) ----
    const SETTING_DEFAULTS: Array<[string, string]> = [
      ['hotel_latitude', ''],
      ['hotel_longitude', ''],
      ['hotel_geofence_radius_m', '150'],
      ['hr_employee_sees_own_salary', '1']
    ];
    const insSetting = db.prepare(
      `INSERT OR IGNORE INTO hotel_settings (property_id, setting_key, setting_value)
       SELECT p.id, ?, ? FROM properties p`
    );
    for (const [k, v] of SETTING_DEFAULTS) insSetting.run(k, v);

    // ---- 3) new permissions + role grants ----
    const NEW_PERMS: Array<[string, string, string, string]> = [
      ['board.view', 'board', 'عرض لوحتي الشخصية', 'View My Personal Board'],
      ['hr.geofence.manage', 'hr', 'إدارة موقع الفندق ونطاق الحضور', 'Manage Hotel Location & Geofence'],
      ['hr.geofence.view', 'hr', 'عرض سجل محاولات الحضور الجغرافي', 'View Geofence Attempts Log']
    ];
    const insPerm = db.prepare(`INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)`);
    for (const [code, mod, ar, en] of NEW_PERMS) insPerm.run(code, mod, ar, en);
    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = ? AND p.code = ?`
    );
    // board.view: every logged-in employee (all roles).
    const ALL_ROLES = [
      'SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST',
      'ACCOUNTING_MANAGER', 'ACCOUNTANT', 'TREASURER', 'STOREKEEPER',
      'RESTAURANT_MANAGER', 'BUFFET_STAFF', 'LAUNDRY_STAFF', 'TOURS_STAFF',
      'MAINTENANCE_STAFF', 'HOUSEKEEPING_STAFF', 'HR_STAFF'
    ];
    for (const role of ALL_ROLES) grant.run(role, 'board.view');
    // Geofence manage/view: manager/admin only.
    for (const role of ['SYSTEM_ADMIN', 'HOTEL_MANAGER']) {
      grant.run(role, 'hr.geofence.manage');
      grant.run(role, 'hr.geofence.view');
    }
  }
};
