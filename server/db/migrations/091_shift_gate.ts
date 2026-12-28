import type { Migration } from '../connection.ts';

/**
 * Migration 091 — receptionist shift gate (Muhammad, 2026-12-28:
 * «موظف الاستقبال يبقى قراءة فقط لزم يكون وردية مفتوحه ومينفعش
 * تكون ورديتين مفتوحين»).
 *
 * - One OPEN shift per property, enforced by a partial unique index
 *   so two concurrent opens cannot both land (openShift already
 *   refuses in code; the index is the concurrency backstop).
 * - RECEPTIONIST gains fb.operate: taking a buffet order is part of
 *   the desk work Muhammad named («يعمل طلب بوفيه») — gated by the
 *   open shift like every other write feature.
 */
export const migration091: Migration = {
  id: '091',
  name: 'shift_gate',
  up: (db) => {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fd_shifts_one_open
        ON fd_shifts(property_id) WHERE status = 'OPEN';
    `);
    db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p
       WHERE r.code = 'RECEPTIONIST' AND p.code = 'fb.operate'`
    ).run();
  }
};
