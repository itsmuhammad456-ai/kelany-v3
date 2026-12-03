import type { Migration } from '../connection.ts';

/**
 * Migration 040 — approval reversal (عكس معاملة معتمَدة).
 *
 * Track: Approvals Center — professional full details (§7.2).
 * Number: 040 — 039 belongs to the parallel personal-board track,
 * so 040 is the first free number after it (local tree tops at 038).
 *
 * SQLite cannot ALTER a CHECK, so the four status CHECKs that must
 * accept the new `REVERSED` state are rebuilt table-by-table with the
 * migration-018 pattern (*_new table, copy, DROP, RENAME, recreate
 * indexes). The rebuilds need FK enforcement OFF — but `PRAGMA
 * foreign_keys` is a no-op inside a transaction, and runMigrations
 * wraps every migration in one, so this migration sets
 * `needsForeignKeysOff` and connection.ts toggles the pragma OUTSIDE
 * the transaction (migration 040 failed on a real DB before this:
 * `FOREIGN KEY constraint failed` on DROP with live child rows).
 *
 * - `approval_requests`: status CHECK gains 'REVERSED' + four reversal
 *   columns (`reversed_at`, `reversed_by`, `reversal_reason`,
 *   `reversal_journal_entry_id`).
 * - `payments`: status CHECK gains 'REVERSED'. A reversed payment is
 *   automatically excluded from the guest due: `getBookingFinancialSummary`
 *   only sums payments with status = 'APPROVED', so no due logic changes.
 * - `expenses`: status CHECK gains 'REVERSED'.
 * - `employee_advances`: status CHECK gains 'REVERSED'.
 * - `currency_exchanges`: its status column has NO CHECK, so it accepts
 *   'REVERSED' already — no rebuild. `payroll_runs` already lists
 *   'REVERSED' (migration 037). `journal_entries` already lists
 *   'REVERSED' (migration 003) and `reverseJournalEntry` already flips
 *   an original entry to it.
 */
export const migration040: Migration = {
  id: '040',
  name: 'approval_reversal',
  // Table rebuilds: FK enforcement is disabled OUTSIDE the transaction
  // by runMigrations (see connection.ts). Do NOT toggle the pragma
  // here — inside the transaction it is a no-op.
  needsForeignKeysOff: true,
  up: (db) => {
    const tableSql = (name: string): string => {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as
        | { sql: string }
        | undefined;
      return row?.sql || '';
    };
    const hasColumn = (table: string, col: string): boolean => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      return cols.some((c) => c.name === col);
    };

    // NOTE: no PRAGMA foreign_keys toggle here — it is a no-op inside
    // the transaction runMigrations wraps this migration in; the
    // pragma is toggled outside the transaction (needsForeignKeysOff).
    {
      // ---- approval_requests ----
      if (!tableSql('approval_requests').includes("'REVERSED'") || !hasColumn('approval_requests', 'reversed_at')) {
        db.exec(`
      CREATE TABLE approval_requests_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        request_number TEXT NOT NULL,
        operation_type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        booking_id INTEGER,
        guest_id INTEGER,
        supplier_id INTEGER,
        cash_box_id INTEGER REFERENCES cash_boxes(id),
        payment_method TEXT DEFAULT '',
        amount REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'EGP',
        reason TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (
          status IN ('DRAFT','PENDING_APPROVAL','APPROVED','REJECTED','CANCELLED','REVERSED')
        ),
        current_level INTEGER NOT NULL DEFAULT 1,
        required_levels INTEGER NOT NULL DEFAULT 1,
        requested_by INTEGER NOT NULL REFERENCES users(id),
        requested_at TEXT NOT NULL DEFAULT (datetime('now')),
        final_decision_by INTEGER REFERENCES users(id),
        final_decision_at TEXT,
        rejection_reason TEXT DEFAULT '',
        executed_at TEXT,
        reversed_at TEXT,
        reversed_by INTEGER REFERENCES users(id),
        reversal_reason TEXT DEFAULT '',
        reversal_journal_entry_id INTEGER REFERENCES journal_entries(id),
        UNIQUE(property_id, request_number)
      );
      INSERT INTO approval_requests_new (
        id, property_id, request_number, operation_type, entity_type, entity_id,
        booking_id, guest_id, supplier_id, cash_box_id, payment_method,
        amount, currency, reason, payload_json, attachments_json,
        status, current_level, required_levels, requested_by, requested_at,
        final_decision_by, final_decision_at, rejection_reason, executed_at,
        reversed_at, reversed_by, reversal_reason, reversal_journal_entry_id
      ) SELECT
        id, property_id, request_number, operation_type, entity_type, entity_id,
        booking_id, guest_id, supplier_id, cash_box_id, payment_method,
        amount, currency, reason, payload_json, attachments_json,
        status, current_level, required_levels, requested_by, requested_at,
        final_decision_by, final_decision_at, rejection_reason, executed_at,
        NULL, NULL, '', NULL
      FROM approval_requests;
      DROP TABLE approval_requests;
      ALTER TABLE approval_requests_new RENAME TO approval_requests;
      CREATE INDEX idx_approval_status ON approval_requests(property_id, status, requested_at DESC);
      `);
      }

      // ---- payments ----
      if (!tableSql('payments').includes("'REVERSED'")) {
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
          status IN ('DRAFT','PENDING_APPROVAL','APPROVED','REJECTED','CANCELLED','REVERSED')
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
        proof_photo_path TEXT,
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
        pos_order_id, proof_photo_path
      ) SELECT
        id, property_id, payment_number, direction, booking_id, stay_id, guest_id,
        supplier_id, invoice_id, cash_box_id, payment_method, amount, currency,
        status, gateway_status, gateway_reference, settled_at, approval_request_id,
        journal_entry_id, receipt_number, attachments_json, notes, rejection_reason,
        recorded_by, approved_by, approved_at, created_at, original_amount,
        exchange_rate, exchange_rate_source, exchange_rate_at, exchange_rate_stale,
        manual_rate_override, amount_booking_currency, booking_currency, container_id,
        pos_order_id, proof_photo_path
      FROM payments;
      DROP TABLE payments;
      ALTER TABLE payments_new RENAME TO payments;
      CREATE INDEX idx_payments_status ON payments(property_id, status, booking_id);
      CREATE INDEX idx_payments_container ON payments(property_id, container_id);
      CREATE INDEX idx_payments_pos_order ON payments(property_id, pos_order_id);
      `);
      }

      // ---- expenses ----
      if (!tableSql('expenses').includes("'REVERSED'")) {
        db.exec(`
      CREATE TABLE expenses_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL,
        voucher_number TEXT NOT NULL,
        section TEXT NOT NULL CHECK (section IN ('BUFFET', 'OPERATIONS', 'FIXED')),
        category_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL,
        container_id INTEGER NOT NULL,
        payee TEXT NOT NULL DEFAULT '',
        expense_date TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        receipt_path TEXT NULL,
        no_receipt_reason TEXT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
          CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'REVERSED')),
        recorded_by INTEGER NOT NULL,
        approved_by INTEGER NULL,
        journal_entry_id INTEGER NULL,
        approval_request_id INTEGER NULL,
        rejection_reason TEXT NULL,
        generated_from_template_id INTEGER NULL,
        generated_month TEXT NULL,
        duplicate_warning INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, voucher_number)
      );
      INSERT INTO expenses_new (
        id, property_id, voucher_number, section, category_id, amount, currency,
        container_id, payee, expense_date, notes, receipt_path, no_receipt_reason,
        status, recorded_by, approved_by, journal_entry_id, approval_request_id,
        rejection_reason, generated_from_template_id, generated_month,
        duplicate_warning, created_at, updated_at
      ) SELECT
        id, property_id, voucher_number, section, category_id, amount, currency,
        container_id, payee, expense_date, notes, receipt_path, no_receipt_reason,
        status, recorded_by, approved_by, journal_entry_id, approval_request_id,
        rejection_reason, generated_from_template_id, generated_month,
        duplicate_warning, created_at, updated_at
      FROM expenses;
      DROP TABLE expenses;
      ALTER TABLE expenses_new RENAME TO expenses;
      CREATE INDEX idx_expenses_property_status_date ON expenses(property_id, status, expense_date);
      CREATE INDEX idx_expenses_property_section ON expenses(property_id, section);
      CREATE UNIQUE INDEX idx_expenses_template_month ON expenses(property_id, generated_from_template_id, generated_month)
         WHERE generated_from_template_id IS NOT NULL;
      `);
      }

      // ---- employee_advances ----
      if (!tableSql('employee_advances').includes("'REVERSED'")) {
        db.exec(`
      CREATE TABLE employee_advances_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        voucher_number TEXT NOT NULL,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        amount REAL NOT NULL CHECK (amount > 0),
        installments INTEGER NOT NULL DEFAULT 1 CHECK (installments >= 1),
        installment_amount REAL NOT NULL,
        installments_paid INTEGER NOT NULL DEFAULT 0,
        remaining REAL NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
          CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED','DISBURSED','RECOVERING','SETTLED','CANCELLED','REVERSED')),
        approval_request_id INTEGER REFERENCES approval_requests(id),
        disbursed_at TEXT DEFAULT NULL,
        disbursed_by INTEGER REFERENCES users(id),
        disbursed_container_id INTEGER REFERENCES cash_containers(id),
        disbursed_journal_entry_id INTEGER REFERENCES journal_entries(id),
        requested_by INTEGER NOT NULL REFERENCES users(id),
        rejection_reason TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, voucher_number)
      );
      INSERT INTO employee_advances_new (
        id, property_id, voucher_number, employee_id, amount, installments,
        installment_amount, installments_paid, remaining, reason, status,
        approval_request_id, disbursed_at, disbursed_by, disbursed_container_id,
        disbursed_journal_entry_id, requested_by, rejection_reason, created_at
      ) SELECT
        id, property_id, voucher_number, employee_id, amount, installments,
        installment_amount, installments_paid, remaining, reason, status,
        approval_request_id, disbursed_at, disbursed_by, disbursed_container_id,
        disbursed_journal_entry_id, requested_by, rejection_reason, created_at
      FROM employee_advances;
      DROP TABLE employee_advances;
      ALTER TABLE employee_advances_new RENAME TO employee_advances;
      CREATE INDEX idx_adv_emp ON employee_advances(property_id, employee_id, status);
      `);
      }
    }
  }
};
