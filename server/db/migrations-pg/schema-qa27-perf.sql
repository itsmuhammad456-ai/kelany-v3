-- Migration 086 (QA 2026-12-27, perf): report/dashboard date indexes.
-- Twin of server/db/migrations/086_perf_report_indexes.ts.
-- Reports summary / dashboard / frontdesk filter payments, pos_orders,
-- approval_requests and cash_box_transactions by property + date/status
-- with no matching index (full scans); open-buffet-due groups pos_orders
-- by booking under (property, order_type, is_archived).
-- Indexes only; idempotent.
CREATE INDEX IF NOT EXISTS idx_payments_property_created
  ON payments(property_id, created_at, status, direction);
CREATE INDEX IF NOT EXISTS idx_pos_orders_property_created
  ON pos_orders(property_id, created_at, payment_status);
CREATE INDEX IF NOT EXISTS idx_pos_orders_open_room
  ON pos_orders(property_id, order_type, is_archived, booking_id);
CREATE INDEX IF NOT EXISTS idx_approvals_property_status
  ON approval_requests(property_id, status, id);
CREATE INDEX IF NOT EXISTS idx_cbt_property_type_created
  ON cash_box_transactions(property_id, tx_type, created_at);
