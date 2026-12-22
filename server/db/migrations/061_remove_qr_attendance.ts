import type { Migration } from '../connection.ts';

/**
 * Migration 061 — remove QR attendance.
 * Muhammad 2026-12-22: «هنشيل رمز qr من الاستقبال لأن خلاص حلينا
 * مشكلة بجهاز الحضور والبصمة» + «من ملف موظفين».
 * Attendance is the fingerprint device + manager manual entry only.
 * Drops the scan/geofence permissions and QR/geofence settings.
 * Historical attendance_events (method='QR') and qr_tokens rows are
 * KEPT — old records stay readable in reports as «رمز الاستجابة».
 */
export const migration061: Migration = {
  id: '061',
  name: 'remove_qr_attendance',
  up: (db) => {
    db.prepare(
      `DELETE FROM role_permissions
       WHERE permission_id IN (SELECT id FROM permissions
         WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage'))`
    ).run();
    db.prepare(
      `DELETE FROM permissions
       WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage')`
    ).run();
    db.prepare(
      `DELETE FROM hotel_settings
       WHERE setting_key IN ('hr_qr_token_days', 'hr_self_scan_enabled',
         'hotel_latitude', 'hotel_longitude', 'hotel_geofence_radius_m')`
    ).run();
  }
};
