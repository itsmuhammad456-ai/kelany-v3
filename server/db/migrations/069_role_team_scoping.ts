import type { Migration } from '../connection.ts';

/**
 * Migration 069 — role-team scoping (findings batch after P0 cd4a33e).
 * New permissions + OWNER (read-only) and HOUSEKEEPING_SUPERVISOR
 * roles; HOUSEKEEPING_STAFF becomes worker-only; reception loses
 * hr.view/reports.view/cash.view; buffet/laundry/tours lose broad
 * guests/reservations view; accountant loses profit_distribution
 * .manage (view only) and gains expenses.view. Roles are inserted
 * only on a populated DB (fresh DBs get them from the seed, which
 * runs after migrations — inserting here would collide).
 */
export const migration069: Migration = {
  id: '069',
  name: 'role_team_scoping',
  up: (db) => {
    const perms: Array<[string, string, string, string]> = [
      ['laundry.manage', 'laundry', 'إدارة أسعار اللاندري', 'Manage Laundry Prices'],
      ['maintenance.costs', 'maintenance', 'عرض وتسجيل تكاليف الصيانة', 'View & Record Maintenance Costs'],
      ['tours.profit.view', 'tours', 'عرض تكلفة وأرباح الرحلات', 'View Tour Costs & Profit'],
      ['profit_distribution.view', 'accounting', 'عرض توزيع الأرباح والشركاء', 'View Profit Distribution & Partners'],
      ['hr.attendance.scan', 'hr', 'مسح حضور الموظفين', 'Scan Employee Attendance']
    ];
    for (const [code, mod, ar, en] of perms) {
      db.prepare('INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)').run(code, mod, ar, en);
    }
    db.prepare(
      `INSERT OR IGNORE INTO roles (code, name_ar, name_en)
       SELECT 'HOUSEKEEPING_SUPERVISOR', 'مشرف النظافة', 'Housekeeping Supervisor'
       WHERE EXISTS (SELECT 1 FROM properties)`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO roles (code, name_ar, name_en)
       SELECT 'OWNER', 'المالك (عرض فقط)', 'Owner (Read Only)'
       WHERE EXISTS (SELECT 1 FROM properties)`
    ).run();
    db.prepare(`UPDATE roles SET name_ar = 'عامل نظافة', name_en = 'Housekeeping Worker' WHERE code = 'HOUSEKEEPING_STAFF'`).run();

    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = ? AND p.code = ?`
    );
    const revoke = db.prepare(
      `DELETE FROM role_permissions
       WHERE role_id IN (SELECT id FROM roles WHERE code = ?)
         AND permission_id IN (SELECT id FROM permissions WHERE code = ?)`
    );
    const grants: Record<string, string[]> = {
      SYSTEM_ADMIN: perms.map((p) => p[0]),
      HOTEL_MANAGER: perms.map((p) => p[0]),
      ACCOUNTING_MANAGER: ['laundry.manage', 'maintenance.costs', 'tours.profit.view', 'profit_distribution.view'],
      ACCOUNTANT: ['profit_distribution.view', 'expenses.view'],
      FRONT_DESK_MANAGER: ['hr.attendance.view', 'hr.attendance.scan', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.attendance.approve'],
      RECEPTIONIST: ['hr.attendance.scan'],
      HOUSEKEEPING_SUPERVISOR: [
        'board.view', 'dashboard.view', 'housekeeping.view', 'housekeeping.operate', 'housekeeping.assign',
        'housekeeping.inspect', 'housekeeping.view_team', 'rooms.view', 'maintenance.view', 'maintenance.operate'
      ],
      OWNER: [
        'board.view', 'dashboard.view', 'rooms.view', 'reservations.view', 'reports.view', 'reports.export',
        'accounting.view', 'invoices.view', 'expenses.view', 'cash.view', 'profit_distribution.view',
        'owner_reports.view', 'fb.view', 'laundry.view', 'tours.view', 'housekeeping.view',
        'maintenance.view', 'inventory.view'
      ]
    };
    for (const [role, codes] of Object.entries(grants)) for (const c of codes) grant.run(role, c);

    const revokes: Record<string, string[]> = {
      RECEPTIONIST: ['hr.view', 'reports.view', 'cash.view'],
      BUFFET_STAFF: ['reservations.view', 'guests.view'],
      LAUNDRY_STAFF: ['guests.view'],
      TOURS_STAFF: ['guests.view', 'reservations.view'],
      HOUSEKEEPING_STAFF: ['housekeeping.assign', 'housekeeping.inspect', 'housekeeping.view_team'],
      ACCOUNTANT: ['profit_distribution.manage']
    };
    for (const [role, codes] of Object.entries(revokes)) for (const c of codes) revoke.run(role, c);
  }
};
