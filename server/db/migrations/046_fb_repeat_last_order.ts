import type { Migration } from '../connection.ts';

/**
 * Migration 046 — repeat-last-order lookup index (program item 7, GAP §7).
 *
 * The buffet already had recipes end to end (recipe_ingredients table
 * since migration 004, PUT /fb/menu/:id/recipe, the recipe editor in the
 * Menu & Recipes tab, and recipe deduction at order confirmation in
 * createFbOrder) — so no new recipe table is needed. What item 7 adds
 * on the data side is the "repeat last order" lookup: the latest
 * non-voided ROOM_CHARGE order of a booking, fetched on every guest
 * card render (GET /fb/cards) and on every repeat (POST
 * /fb/orders/repeat). pos_orders had no index on (property, booking,
 * type, status), so this migration adds exactly that one index.
 *
 * Idempotent: CREATE INDEX IF NOT EXISTS. Safe to re-run.
 * No money moves in this migration, ever.
 */
export const migration046: Migration = {
  id: '046',
  name: 'fb_repeat_last_order',
  up: (db) => {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_pos_orders_booking_last
       ON pos_orders(property_id, booking_id, order_type, payment_status, id)`
    );
  }
};
