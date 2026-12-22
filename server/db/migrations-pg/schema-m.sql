-- Migration 059 — attendance control permissions.
-- Ships alone: live ledger holds 001-058.
-- «التحكم يبقى للمدير أو من له صلاحيات»: reception keeps scan only.
INSERT INTO permissions (code, module, name_ar, name_en) VALUES
  ('hr.attendance.scan', 'hr', 'مسح حضور الموظفين', 'Scan Employee Attendance'),
  ('hr.attendance.manual', 'hr', 'تسجيل الحضور يدويًا', 'Manual Attendance Entry'),
  ('hr.attendance.correct', 'hr', 'تصحيح الحضور', 'Correct Attendance'),
  ('hr.attendance.approve', 'hr', 'اعتماد الإجازات والورديات الإضافية', 'Approve Leaves & Extra Shifts'),
  ('hr.devices.manage', 'hr', 'إدارة أجهزة الحضور', 'Manage Attendance Devices')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code IN ('SYSTEM_ADMIN', 'HOTEL_MANAGER')
  AND p.code IN ('hr.attendance.scan', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.attendance.approve', 'hr.devices.manage')
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code = 'FRONT_DESK_MANAGER'
  AND p.code IN ('hr.attendance.view', 'hr.attendance.scan', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.attendance.approve')
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code = 'HR_STAFF'
  AND p.code IN ('hr.attendance.scan', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.devices.manage')
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code = 'RECEPTIONIST' AND p.code = 'hr.attendance.scan'
ON CONFLICT DO NOTHING;

DELETE FROM role_permissions
WHERE role_id IN (SELECT id FROM roles WHERE code = 'RECEPTIONIST')
  AND permission_id IN (SELECT id FROM permissions WHERE code = 'hr.attendance.manage');
