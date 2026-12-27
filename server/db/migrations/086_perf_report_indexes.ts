import type { Migration } from '../connection.ts';

/**
 * Migration 086 — performance: report/dashboard date indexes
 * (QA 2026-12-27, إدارة الأداء والسرعة).
 *
 * Measured locally on QA27 bulk data (9k bookings, 18k payments,
 * 8k POS orders, 8k approval requests): reports summary (365d),
 * dashboard and frontdesk board filter payments / pos_orders /
 * approval_requests / cash_box_transactions by property + date or
 * status, but none of those tables had a (property_id, created_at)
 * or (property_id, status) index — every report section planned as
 * a full scan of the table. The open-buffet-due query additionally
 * groups pos_orders by booking under (property, order_type,
 * is_archived). Indexes only; no data change.
 * PG twin: server/db/migrations-pg/schema-qa27-perf.sql.
 */
export const migration086: Migration = {
  id: '086',
  name: 'perf_report_indexes',
  up: (db) => {
    const indexes = [
      'CREATE INDEX IF NOT EXISTS idx_payments_property_created ON payments(property_id, created_at, status, direction)',
      'CREATE INDEX IF NOT EXISTS idx_pos_orders_property_created ON pos_orders(property_id, created_at, payment_status)',
      'CREATE INDEX IF NOT EXISTS idx_pos_orders_open_room ON pos_orders(property_id, order_type, is_archived, booking_id)',
      'CREATE INDEX IF NOT EXISTS idx_approvals_property_status ON approval_requests(property_id, status, id)',
      'CREATE INDEX IF NOT EXISTS idx_cbt_property_type_created ON cash_box_transactions(property_id, tx_type, created_at)'
    ];
    for (const sql of indexes) db.exec(sql);
  }
};
