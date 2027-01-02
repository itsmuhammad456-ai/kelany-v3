-- Migration 104 (PG twin): Muhammad decisions 2027-01-02.
INSERT INTO permissions (code, module, name_ar, name_en)
VALUES ('monthly_essentials.view', 'expenses', 'عرض المصروفات الأساسية الشهرية', 'View Monthly Essentials')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code = 'OWNER' AND p.code IN ('monthly_essentials.view', 'guest_portal.view')
ON CONFLICT DO NOTHING;
UPDATE users SET full_name = 'فاطمة السيد (عاملة نظافة تجريبية)'
WHERE username = 'housekeeping' AND full_name LIKE '%مشرفة النظافة%'
  AND role_id IN (SELECT id FROM roles WHERE code = 'HOUSEKEEPING_STAFF');
