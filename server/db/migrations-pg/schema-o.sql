-- Migration 061 — remove QR attendance.
-- Ships alone: live ledger holds 001-059.
-- «هنشيل رمز qr من الاستقبال لأن خلاص حلينا مشكلة بجهاز الحضور والبصمة»
-- Attendance = fingerprint device + manager manual only.
-- Historical attendance_events (method='QR') and qr_tokens are KEPT.
DELETE FROM role_permissions
WHERE permission_id IN (SELECT id FROM permissions
  WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage'));

DELETE FROM permissions
WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage');

DELETE FROM hotel_settings
WHERE setting_key IN ('hr_qr_token_days', 'hr_self_scan_enabled',
  'hotel_latitude', 'hotel_longitude', 'hotel_geofence_radius_m');
