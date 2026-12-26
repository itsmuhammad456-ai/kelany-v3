-- Migration 080 (QA 2026-12-26): QR/scan attendance permission must
-- stay removed. 061 removed it with the QR system (fingerprint
-- only), 069 re-created and re-granted it; no route uses it.
-- Idempotent.
DELETE FROM role_permissions
 WHERE permission_id IN (
   SELECT id FROM permissions
   WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage'));
DELETE FROM permissions
 WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage');
