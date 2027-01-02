import type { Migration } from '../connection.ts';

/**
 * Migration 104 — Muhammad decisions 2027-01-02.
 * OWNER role stays in DB (no data deleted) but is hidden from setup
 * lists in code; here it only gains read-only essentials + guest
 * requests/SOS view. The seeded housekeeping test account was named
 * «مشرفة النظافة» while holding HOUSEKEEPING_STAFF — rename it so it
 * never reads as the supervisor; HOUSEKEEPING_SUPERVISOR remains
 * assignable to a real employee from Users/Roles.
 */
export const migration104: Migration = {
  id: '104',
  name: 'owner_decisions_0102',
  up: (db) => {
    const ensurePerm = (code: string, module: string, ar: string, en: string) => {
      let perm = db.prepare('SELECT id FROM permissions WHERE code = ?').get(code) as { id: number } | undefined;
      if (!perm) {
        const res = db.prepare('INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)').run(code, module, ar, en);
        perm = { id: Number(res.lastInsertRowid) };
      }
      return perm.id;
    };
    const grant = (roleCode: string, permId: number) => {
      const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
      if (role) db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(role.id, permId);
    };
    const essentialsView = ensurePerm('monthly_essentials.view', 'expenses', 'عرض المصروفات الأساسية الشهرية', 'View Monthly Essentials');
    grant('OWNER', essentialsView);
    const guestPortalView = db.prepare("SELECT id FROM permissions WHERE code = 'guest_portal.view'").get() as { id: number } | undefined;
    if (guestPortalView) grant('OWNER', guestPortalView.id);
    db.exec(`UPDATE users SET full_name = 'فاطمة السيد (عاملة نظافة تجريبية)'
      WHERE username = 'housekeeping'
        AND full_name LIKE '%مشرفة النظافة%'
        AND role_id IN (SELECT id FROM roles WHERE code = 'HOUSEKEEPING_STAFF')`);
  }
};
