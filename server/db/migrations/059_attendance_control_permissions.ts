import type { Migration } from '../connection.ts';

/**
 * Migration 059 — attendance control permissions.
 * Muhammad 2026-12-22: «التحكم يبقى للمدير أو من له صلاحيات».
 * The receptionist held hr.attendance.manage only to scan QR codes,
 * which also let him manual-register, create leaves/extra shifts and
 * auto-checkout. Split into granular permissions: scan stays with
 * reception; manual/correct/approve/devices go to manager roles or
 * explicitly granted users (editable in Roles screen).
 */
export const migration059: Migration = {
  id: '059',
  name: 'attendance_control_permissions',
  up: (db) => {
    const NEW_PERMS: Array<[string, string, string]> = [
      ['hr.attendance.scan', 'مسح حضور الموظفين', 'Scan Employee Attendance'],
      ['hr.attendance.manual', 'تسجيل الحضور يدويًا', 'Manual Attendance Entry'],
      ['hr.attendance.correct', 'تصحيح الحضور', 'Correct Attendance'],
      ['hr.attendance.approve', 'اعتماد الإجازات والورديات الإضافية', 'Approve Leaves & Extra Shifts'],
      ['hr.devices.manage', 'إدارة أجهزة الحضور', 'Manage Attendance Devices']
    ];
    const insPerm = db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, 'hr', ?, ?)`
    );
    for (const [code, ar, en] of NEW_PERMS) insPerm.run(code, ar, en);
    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = ? AND p.code = ?`
    );
    const all = NEW_PERMS.map(([c]) => c);
    for (const role of ['SYSTEM_ADMIN', 'HOTEL_MANAGER']) {
      for (const code of all) grant.run(role, code);
    }
    for (const code of ['hr.attendance.view', 'hr.attendance.scan', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.attendance.approve']) {
      grant.run('FRONT_DESK_MANAGER', code);
    }
    for (const code of ['hr.attendance.scan', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.devices.manage']) {
      grant.run('HR_STAFF', code);
    }
    grant.run('RECEPTIONIST', 'hr.attendance.scan');
    // Reception loses the broad control permission (scan only now).
    db.prepare(
      `DELETE FROM role_permissions
       WHERE role_id IN (SELECT id FROM roles WHERE code = 'RECEPTIONIST')
         AND permission_id IN (SELECT id FROM permissions WHERE code = 'hr.attendance.manage')`
    ).run();
  }
};
