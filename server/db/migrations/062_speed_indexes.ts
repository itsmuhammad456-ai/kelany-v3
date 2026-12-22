import type { Migration } from '../connection.ts';

/**
 * Migration 062 — speed indexes (batch B, 2026-12-22).
 * Muhammad: «سيستم سريع جدا جدا جدا». The list/board/dashboard
 * queries filter stays by booking, guests by directory flags,
 * payments/charges by booking — without these indexes each EXISTS /
 * GROUP BY was a full scan (bookings list summary counts alone were
 * ~2.7s at 3,003 bookings). Indexes only; no data change.
 */
export const migration062: Migration = {
  id: '062',
  name: 'speed_indexes',
  up: (db) => {
    const indexes = [
      'CREATE INDEX IF NOT EXISTS idx_stays_booking_status ON stays(booking_id, status, check_in_date, check_out_date)',
      'CREATE INDEX IF NOT EXISTS idx_stays_property_status_in ON stays(property_id, status, check_in_date)',
      'CREATE INDEX IF NOT EXISTS idx_stays_property_status_out ON stays(property_id, status, check_out_date)',
      'CREATE INDEX IF NOT EXISTS idx_stay_guests_guest ON stay_guests(guest_id, stay_id)',
      'CREATE INDEX IF NOT EXISTS idx_ocr_docs_guest_status ON ocr_documents(property_id, guest_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_guests_directory ON guests(property_id, merged_into_guest_id, id)',
      'CREATE INDEX IF NOT EXISTS idx_bookings_property_status ON bookings(property_id, status, id)',
      'CREATE INDEX IF NOT EXISTS idx_bookings_primary_guest ON bookings(property_id, primary_guest_id)',
      'CREATE INDEX IF NOT EXISTS idx_payments_booking_status ON payments(booking_id, status, direction)',
      'CREATE INDEX IF NOT EXISTS idx_folio_booking_status ON folio_charges(booking_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_pos_orders_booking ON pos_orders(booking_id, order_type, payment_status)',
      'CREATE INDEX IF NOT EXISTS idx_channel_lines_stay ON channel_settlement_lines(property_id, stay_id)',
      'CREATE INDEX IF NOT EXISTS idx_approvals_booking_type ON approval_requests(property_id, booking_id, operation_type, status)',
      'CREATE INDEX IF NOT EXISTS idx_exchange_rates_lookup ON exchange_rates(property_id, currency_from, currency_to, fetched_at, id)',
      'CREATE INDEX IF NOT EXISTS idx_guest_notes_guest ON guest_notes(guest_id)',
      'CREATE INDEX IF NOT EXISTS idx_fd_shift_ops_shift ON fd_shift_operations(property_id, shift_id, status)'
    ];
    for (const sql of indexes) db.exec(sql);
  }
};
