import type { Migration } from '../connection.ts';

/**
 * Migration 010 — POS room cards + laundry pipeline timestamps.
 *
 * POS cards (no new system — the same pos_orders / folio rules):
 * - pos_orders.is_archived / archived_at: a room card closes when the
 *   guest has paid and the cashier closes it; the card then moves to the
 *   archive tab. Nothing is ever deleted — archived orders stay queryable.
 * - Walk-in orders are PAID_DIRECT at creation, so they are archived
 *   immediately (backfilled below for existing rows).
 *
 * Laundry pipeline (same laundry_orders table, same CHECK constraint
 * RECEIVED / PROCESSING / READY / DELIVERED / CANCELLED — PROCESSING is
 * the "washing" step, labelled قيد الغسيل in the UI):
 * - processing_at / ready_at: timestamps for the washing and ready steps.
 *   received is covered by received_date/created_at, delivery by
 *   delivered_at (already set by the status endpoint).
 * - Billing rule is UNCHANGED: a ROOM_CHARGE laundry order posts its
 *   folio charge (and journal) at creation, not at delivery — see
 *   operationsRoutes POST /laundry/orders. The pipeline only tracks the
 *   physical work, never the money.
 */
export const migration010: Migration = {
  id: '010',
  name: 'pos_cards_laundry_pipeline',
  up: (db) => {
    const posCols = new Set(
      (db.prepare('PRAGMA table_info(pos_orders)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!posCols.has('is_archived')) db.exec('ALTER TABLE pos_orders ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0');
    if (!posCols.has('archived_at')) db.exec('ALTER TABLE pos_orders ADD COLUMN archived_at TEXT');

    const lndCols = new Set(
      (db.prepare('PRAGMA table_info(laundry_orders)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!lndCols.has('processing_at')) db.exec('ALTER TABLE laundry_orders ADD COLUMN processing_at TEXT');
    if (!lndCols.has('ready_at')) db.exec('ALTER TABLE laundry_orders ADD COLUMN ready_at TEXT');

    // Walk-in orders were paid at the till the moment they were created.
    db.prepare(
      `UPDATE pos_orders SET is_archived = 1, archived_at = COALESCE(archived_at, created_at)
       WHERE payment_status = 'PAID_DIRECT' AND is_archived = 0`
    ).run();
  }
};
