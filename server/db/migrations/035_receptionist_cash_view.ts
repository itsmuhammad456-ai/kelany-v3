import type { Migration } from '../connection.ts';

/**
 * Migration 035 — receptionist can list cash containers (cash.view).
 *
 * Found while verifying the shifts D6 payment flow in a browser: the
 * receptionist records payments all day (payments.record) but the
 * container picker in every payment form loads GET /api/cash/containers,
 * which requires cash.view — a permission the RECEPTIONIST role never
 * had. Result: every payment modal showed "لا توجد حاوية" and the
 * receptionist could not record any payment through the UI at all
 * (the API calls themselves worked; only the picker was empty). The
 * front-desk manager, accountant, treasurer and accounting manager all
 * already hold cash.view; the receptionist was the one role that
 * records payments/expenses yet could not list the containers to pick
 * from — almost certainly a seed oversight, not a policy.
 *
 * This grants the READ-ONLY container list (pick a container at
 * payment time). The Cash page itself also gates on cash.view, so the
 * receptionist can now open it — the manager can revoke that from the
 * editable roles screen in Admin & Security if a hotel wants the
 * picker without the page.
 */
export const migration035: Migration = {
  id: '035',
  name: '035_receptionist_cash_view',
  up(db) {
    const perm = db.prepare("SELECT id FROM permissions WHERE code = 'cash.view'").get() as { id: number } | undefined;
    const role = db.prepare("SELECT id FROM roles WHERE code = 'RECEPTIONIST'").get() as { id: number } | undefined;
    if (perm && role) {
      db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(role.id, perm.id);
    }
  }
};
