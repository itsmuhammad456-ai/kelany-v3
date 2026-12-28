import type { Migration } from '../connection.ts';

/**
 * Migration 093 — QA28 adversarial roles round (2026-12-28).
 *
 * 1) RECEPTIONIST gains reservations.cancel: reception could not cancel
 *    ANY booking. The cancel route itself is policy-bound — a fee
 *    below policy or approved collection above fee+remaining stays
 *    becomes a manager approval (BOOKING_CANCEL_FEE), never a silent
 *    cancel — so the grant is restricted, not open.
 * 2) OWNER loses guests.view / ocr.view_pii if a live role edit granted
 *    them (seed design: owner is money/reports read-only, no guest
 *    files; full national IDs reached the owner live). RECEPTIONIST
 *    loses ocr.view_pii (seed never granted it; reveal endpoint is
 *    manager-side with reason + audit).
 * 3) OWNER_CASH_MOVEMENT approval rule: capital deposit / profit
 *    withdrawal / equity withdrawal by a non-manager needs hotel
 *    manager approval with separation of duties.
 * Idempotent. PG twin: migrations-pg/schema-ap.sql.
 */
export const migration093: Migration = {
  id: '093',
  name: 'roles_round_fixes',
  up: (db) => {
    db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p
       WHERE r.code = 'RECEPTIONIST' AND p.code = 'reservations.cancel'`
    ).run();
    db.prepare(
      `DELETE FROM role_permissions
       WHERE role_id IN (SELECT id FROM roles WHERE code = 'OWNER')
         AND permission_id IN (SELECT id FROM permissions WHERE code IN ('guests.view', 'guests.manage', 'ocr.view_pii'))`
    ).run();
    db.prepare(
      `DELETE FROM role_permissions
       WHERE role_id IN (SELECT id FROM roles WHERE code = 'RECEPTIONIST')
         AND permission_id IN (SELECT id FROM permissions WHERE code = 'ocr.view_pii')`
    ).run();
    db.prepare(
      `INSERT INTO approval_rules
         (property_id, operation_type, min_amount, max_amount,
          required_levels, approver_role_code, second_approver_role_code, require_sod)
       SELECT p.id, 'OWNER_CASH_MOVEMENT', 0, NULL, 1, 'HOTEL_MANAGER', NULL, 1
       FROM properties p
       WHERE NOT EXISTS (
         SELECT 1 FROM approval_rules r
         WHERE r.property_id = p.id AND r.operation_type = 'OWNER_CASH_MOVEMENT'
       )`
    ).run();
  }
};
