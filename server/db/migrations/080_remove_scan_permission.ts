import type { Migration } from '../connection.ts';

/**
 * Migration 080 — QR/scan attendance permission must stay removed
 * (QA 2026-12-26, coordinator closeout).
 *
 * Migration 061 removed hr.attendance.scan / hr.geofence.* with the
 * QR system (Muhammad's decision: fingerprint only), but migration
 * 069 (role team scoping) re-created hr.attendance.scan and granted
 * it to FRONT_DESK_MANAGER/RECEPTIONIST, and both seeds still define
 * it. No route uses the permission — it is a dead grant that makes
 * the roles UI claim a scan capability that does not exist.
 * Idempotent.
 */
export const migration080: Migration = {
  id: '080',
  name: 'remove_scan_permission',
  up: (db) => {
    db.exec(
      `DELETE FROM role_permissions
       WHERE permission_id IN (
         SELECT id FROM permissions
         WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage'))`
    );
    db.exec(
      `DELETE FROM permissions
       WHERE code IN ('hr.attendance.scan', 'hr.geofence.view', 'hr.geofence.manage')`
    );
  }
};
