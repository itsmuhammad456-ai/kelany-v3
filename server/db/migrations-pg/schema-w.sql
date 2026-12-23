-- Migration 069 — role-team scoping. Ships alone: live ledger holds 001-068.
INSERT INTO permissions (code, module, name_ar, name_en) VALUES
  ('laundry.manage', 'laundry', 'إدارة أسعار اللاندري', 'Manage Laundry Prices'),
  ('maintenance.costs', 'maintenance', 'عرض وتسجيل تكاليف الصيانة', 'View & Record Maintenance Costs'),
  ('tours.profit.view', 'tours', 'عرض تكلفة وأرباح الرحلات', 'View Tour Costs & Profit'),
  ('profit_distribution.view', 'accounting', 'عرض توزيع الأرباح والشركاء', 'View Profit Distribution & Partners'),
  ('hr.attendance.scan', 'hr', 'مسح حضور الموظفين', 'Scan Employee Attendance')
ON CONFLICT (code) DO NOTHING;

INSERT INTO roles (code, name_ar, name_en)
SELECT 'HOUSEKEEPING_SUPERVISOR', 'مشرف النظافة', 'Housekeeping Supervisor'
WHERE EXISTS (SELECT 1 FROM properties)
ON CONFLICT (code) DO NOTHING;
INSERT INTO roles (code, name_ar, name_en)
SELECT 'OWNER', 'المالك (عرض فقط)', 'Owner (Read Only)'
WHERE EXISTS (SELECT 1 FROM properties)
ON CONFLICT (code) DO NOTHING;
UPDATE roles SET name_ar = 'عامل نظافة', name_en = 'Housekeeping Worker' WHERE code = 'HOUSEKEEPING_STAFF';

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE (r.code IN ('SYSTEM_ADMIN','HOTEL_MANAGER')
        AND p.code IN ('laundry.manage','maintenance.costs','tours.profit.view','profit_distribution.view','hr.attendance.scan'))
   OR (r.code = 'ACCOUNTING_MANAGER'
        AND p.code IN ('laundry.manage','maintenance.costs','tours.profit.view','profit_distribution.view'))
   OR (r.code = 'ACCOUNTANT' AND p.code IN ('profit_distribution.view','expenses.view'))
   OR (r.code = 'FRONT_DESK_MANAGER'
        AND p.code IN ('hr.attendance.view','hr.attendance.scan','hr.attendance.manual','hr.attendance.correct','hr.attendance.approve'))
   OR (r.code = 'RECEPTIONIST' AND p.code = 'hr.attendance.scan')
   OR (r.code = 'HOUSEKEEPING_SUPERVISOR'
        AND p.code IN ('board.view','dashboard.view','housekeeping.view','housekeeping.operate','housekeeping.assign','housekeeping.inspect','housekeeping.view_team','rooms.view','maintenance.view','maintenance.operate'))
   OR (r.code = 'OWNER'
        AND p.code IN ('board.view','dashboard.view','rooms.view','reservations.view','reports.view','reports.export','accounting.view','invoices.view','expenses.view','cash.view','profit_distribution.view','owner_reports.view','fb.view','laundry.view','tours.view','housekeeping.view','maintenance.view','inventory.view'))
ON CONFLICT DO NOTHING;

DELETE FROM role_permissions
WHERE (role_id IN (SELECT id FROM roles WHERE code = 'RECEPTIONIST')
       AND permission_id IN (SELECT id FROM permissions WHERE code IN ('hr.view','reports.view','cash.view')))
   OR (role_id IN (SELECT id FROM roles WHERE code = 'BUFFET_STAFF')
       AND permission_id IN (SELECT id FROM permissions WHERE code IN ('reservations.view','guests.view')))
   OR (role_id IN (SELECT id FROM roles WHERE code = 'LAUNDRY_STAFF')
       AND permission_id IN (SELECT id FROM permissions WHERE code = 'guests.view'))
   OR (role_id IN (SELECT id FROM roles WHERE code = 'TOURS_STAFF')
       AND permission_id IN (SELECT id FROM permissions WHERE code IN ('guests.view','reservations.view')))
   OR (role_id IN (SELECT id FROM roles WHERE code = 'HOUSEKEEPING_STAFF')
       AND permission_id IN (SELECT id FROM permissions WHERE code IN ('housekeeping.assign','housekeeping.inspect','housekeeping.view_team')))
   OR (role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT')
       AND permission_id IN (SELECT id FROM permissions WHERE code = 'profit_distribution.manage'));
