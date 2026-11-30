import type { Migration } from '../connection.ts';

/**
 * Migration 018 — allow WALLET as a payment method on `payments`.
 *
 * The Sof-style payment window offers four methods — نقدي / بطاقة /
 * محفظة / آجل — and the wallet method maps to a WALLET/INSTAPAY
 * container, exactly like the staff and credit-customer payment
 * tables already allow ('WALLET' in their CHECKs since migrations
 * 012/013). But the main `payments` table (migration 003) still had
 * CHECK (payment_method IN ('CASH','CARD','BANK_TRANSFER','CHEQUE',
 * 'CORPORATE_AR')), so a wallet buffet payment — per-order, card, or
 * booking payment — was refused with a CHECK constraint failure even
 * though the settings service already listed WALLET as a valid
 * method. SQLite cannot alter a CHECK, so the table is rebuilt with
 * the same columns (including the FX, container and pos_order columns
 * added by migrations 006/007/016/017) plus 'WALLET' in the list.
 * 'CREDIT' (آجل) is intentionally NOT added: deferring never writes
 * a payment row — the amount simply stays on the account.
 */
export const migration018: Migration = {
  id: '018',
  name: 'wallet_payment_method',
  up: (db) => {
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payments'").get() as { sql: string } | undefined;
    if (sql && sql.sql.includes("'WALLET'")) return; // already applied
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.exec(`
      CREATE TABLE payments_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        payment_number TEXT NOT NULL,
        direction TEXT NOT NULL DEFAULT 'INBOUND' CHECK (direction IN ('INBOUND','OUTBOUND','REFUND')),
        booking_id INTEGER REFERENCES bookings(id),
        stay_id INTEGER REFERENCES stays(id),
        guest_id INTEGER REFERENCES guests(id),
        supplier_id INTEGER,
        invoice_id INTEGER,
        cash_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH','CARD','WALLET','BANK_TRANSFER','CHEQUE','CORPORATE_AR')),
        amount REAL NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL DEFAULT 'EGP',
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (
          status IN ('DRAFT','PENDING_APPROVAL','APPROVED','REJECTED','CANCELLED')
        ),
        gateway_status TEXT NOT NULL DEFAULT 'NOT_APPLICABLE' CHECK (
          gateway_status IN ('NOT_APPLICABLE','PENDING_GATEWAY','AUTHORIZED','CAPTURED','SETTLED','FAILED')
        ),
        gateway_reference TEXT DEFAULT '',
        settled_at TEXT,
        approval_request_id INTEGER REFERENCES approval_requests(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        receipt_number TEXT DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT DEFAULT '',
        rejection_reason TEXT DEFAULT '',
        recorded_by INTEGER NOT NULL REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        approved_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        original_amount REAL,
        exchange_rate REAL DEFAULT 1,
        exchange_rate_source TEXT DEFAULT '',
        exchange_rate_at TEXT DEFAULT '',
        exchange_rate_stale INTEGER DEFAULT 0,
        manual_rate_override INTEGER DEFAULT 0,
        amount_booking_currency REAL,
        booking_currency TEXT DEFAULT '',
        container_id INTEGER REFERENCES cash_containers(id),
        pos_order_id INTEGER REFERENCES pos_orders(id),
        UNIQUE(property_id, payment_number)
      );
      INSERT INTO payments_new (
        id, property_id, payment_number, direction, booking_id, stay_id, guest_id,
        supplier_id, invoice_id, cash_box_id, payment_method, amount, currency,
        status, gateway_status, gateway_reference, settled_at, approval_request_id,
        journal_entry_id, receipt_number, attachments_json, notes, rejection_reason,
        recorded_by, approved_by, approved_at, created_at, original_amount,
        exchange_rate, exchange_rate_source, exchange_rate_at, exchange_rate_stale,
        manual_rate_override, amount_booking_currency, booking_currency, container_id,
        pos_order_id
      ) SELECT
        id, property_id, payment_number, direction, booking_id, stay_id, guest_id,
        supplier_id, invoice_id, cash_box_id, payment_method, amount, currency,
        status, gateway_status, gateway_reference, settled_at, approval_request_id,
        journal_entry_id, receipt_number, attachments_json, notes, rejection_reason,
        recorded_by, approved_by, approved_at, created_at, original_amount,
        exchange_rate, exchange_rate_source, exchange_rate_at, exchange_rate_stale,
        manual_rate_override, amount_booking_currency, booking_currency, container_id,
        pos_order_id
      FROM payments;
      DROP TABLE payments;
      ALTER TABLE payments_new RENAME TO payments;
      CREATE INDEX idx_payments_status ON payments(property_id, status, booking_id);
      CREATE INDEX idx_payments_container ON payments(property_id, container_id);
      CREATE INDEX idx_payments_pos_order ON payments(property_id, pos_order_id);
      `);
    } finally {
      db.exec('PRAGMA foreign_keys=ON');
    }
  }
};
