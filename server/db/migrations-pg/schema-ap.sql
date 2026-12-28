-- Migration 093: QA28 adversarial roles round. Twin of
-- 093_roles_round_fixes.ts. Reception gains policy-bound
-- reservations.cancel; OWNER loses guest-file permissions if a live
-- role edit granted them; RECEPTIONIST loses ocr.view_pii;
-- OWNER_CASH_MOVEMENT approval rule (manager + SoD). Idempotent.

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code = 'RECEPTIONIST' AND p.code = 'reservations.cancel'
ON CONFLICT DO NOTHING;

DELETE FROM role_permissions
WHERE role_id IN (SELECT id FROM roles WHERE code = 'OWNER')
  AND permission_id IN (SELECT id FROM permissions WHERE code IN ('guests.view', 'guests.manage', 'ocr.view_pii'));

DELETE FROM role_permissions
WHERE role_id IN (SELECT id FROM roles WHERE code = 'RECEPTIONIST')
  AND permission_id IN (SELECT id FROM permissions WHERE code = 'ocr.view_pii');

INSERT INTO approval_rules
  (property_id, operation_type, min_amount, max_amount,
   required_levels, approver_role_code, second_approver_role_code, require_sod)
SELECT p.id, 'OWNER_CASH_MOVEMENT', 0, NULL, 1, 'HOTEL_MANAGER', NULL, true
FROM properties p
WHERE NOT EXISTS (
  SELECT 1 FROM approval_rules r
  WHERE r.property_id = p.id AND r.operation_type = 'OWNER_CASH_MOVEMENT'
);
