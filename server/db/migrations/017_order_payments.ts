import type { Migration } from '../connection.ts';

/**
 * Migration 017 — pay ONE buffet order on a guest card.
 *
 * A guest may pay a single order now and defer another one, so a
 * payment can be allocated to one pos_order. `payments.pos_order_id`
 * links the payment to the order it settles. The order's paid amount
 * is DERIVED, never stored: SUM of APPROVED inbound payments linked
 * to the order (payments.amount is the base-currency accounting
 * amount, and order totals are base currency too — never 1:1 across
 * currencies). Deriving it means approval and rejection stay correct
 * automatically: a pending payment does not reduce the remaining
 * until the manager approves it, and a rejected payment never counts.
 */
export const migration017: Migration = {
  id: '017',
  name: 'order_payments',
  up: (db) => {
    const cols = db.prepare(`PRAGMA table_info(payments)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'pos_order_id')) {
      db.exec('ALTER TABLE payments ADD COLUMN pos_order_id INTEGER REFERENCES pos_orders(id)');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_payments_pos_order ON payments(property_id, pos_order_id)');
  }
};
