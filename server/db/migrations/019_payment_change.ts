import type { Migration } from '../connection.ts';

/**
 * Migration 019 — record customer change on payment rows.
 *
 * Muhammad asked for the change to be written down for the cashier:
 * the guest's bill is 190 and he hands over 200, so the cashier owes
 * the guest 10 back. The Sof-style pay window already computed that
 * change and showed it — but it was never sent to the server or stored,
 * so after the payment nobody could see it again.
 *
 * Adds `change_amount` (REAL, >= 0, default 0) to the three payment
 * tables the buffet uses:
 * - `payments` (per-order / card buffet payments, via createPaymentRecord)
 * - `staff_buffet_payments` (direct staff collections)
 * - `fb_credit_payments` (direct credit-customer collections)
 *
 * Rules, unchanged from before: the collected amount is ALWAYS capped
 * at the amount due (a 200 tender on a 190 bill records a payment of
 * 190 + change 10, never a payment of 200). The change never enters a
 * cash container, never touches a journal entry and never affects the
 * trial balance — it is a record for the cashier only, so the guest
 * gets his money back. The payment still goes through manager approval
 * like every buffet payment.
 */
export const migration019: Migration = {
  id: '019',
  name: 'payment_change_amount',
  up: (db) => {
    for (const table of ['payments', 'staff_buffet_payments', 'fb_credit_payments']) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'change_amount')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN change_amount REAL NOT NULL DEFAULT 0 CHECK (change_amount >= 0)`);
      }
    }
  }
};
