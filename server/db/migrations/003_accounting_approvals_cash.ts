import type { Migration } from '../connection.ts';

export const migration003: Migration = {
  id: '003',
  name: 'accounting_approvals_cash_payments_invoices',
  up: (db) => {
    db.exec(`
      CREATE TABLE chart_of_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        account_type TEXT NOT NULL CHECK (account_type IN ('ASSET','LIABILITY','EQUITY','REVENUE','EXPENSE')),
        parent_id INTEGER REFERENCES chart_of_accounts(id),
        is_postable INTEGER NOT NULL DEFAULT 1,
        system_role TEXT DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE cost_centers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE fiscal_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        period_name TEXT NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT,
        UNIQUE(property_id, start_date, end_date)
      );

      CREATE TABLE journal_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        entry_number TEXT NOT NULL,
        entry_date TEXT NOT NULL,
        source_module TEXT NOT NULL,
        source_id TEXT DEFAULT '',
        reference_number TEXT DEFAULT '',
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT','POSTED','REVERSED')),
        is_manual INTEGER NOT NULL DEFAULT 0,
        reversal_of_entry_id INTEGER REFERENCES journal_entries(id),
        reversed_by_entry_id INTEGER REFERENCES journal_entries(id),
        total_debit REAL NOT NULL DEFAULT 0,
        total_credit REAL NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, entry_number)
      );
      CREATE INDEX idx_je_date ON journal_entries(property_id, entry_date, status);

      CREATE TABLE journal_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        journal_entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
        account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
        cost_center_id INTEGER REFERENCES cost_centers(id),
        debit REAL NOT NULL DEFAULT 0 CHECK (debit >= 0),
        credit REAL NOT NULL DEFAULT 0 CHECK (credit >= 0),
        description TEXT DEFAULT '',
        party_type TEXT DEFAULT '',
        party_id INTEGER
      );
      CREATE INDEX idx_jl_account ON journal_lines(account_id);

      CREATE TABLE cash_boxes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        box_type TEXT NOT NULL DEFAULT 'CASH' CHECK (box_type IN ('CASH','BANK','POS_SETTLEMENT')),
        currency TEXT NOT NULL DEFAULT 'EGP',
        account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
        opening_balance REAL NOT NULL DEFAULT 0,
        current_balance REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE cash_box_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        cash_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        tx_type TEXT NOT NULL CHECK (tx_type IN ('RECEIPT','PAYMENT','TRANSFER_IN','TRANSFER_OUT','DEPOSIT','WITHDRAWAL','ADJUSTMENT')),
        amount REAL NOT NULL CHECK (amount > 0),
        signed_amount REAL NOT NULL,
        balance_after REAL NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'CASH',
        reference_type TEXT DEFAULT '',
        reference_id TEXT DEFAULT '',
        description TEXT NOT NULL,
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE cash_reconciliations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        cash_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        reconcile_date TEXT NOT NULL,
        reconcile_type TEXT NOT NULL DEFAULT 'CASH_COUNT' CHECK (reconcile_type IN ('CASH_COUNT','BANK_STATEMENT')),
        system_balance REAL NOT NULL,
        actual_balance REAL NOT NULL,
        variance REAL NOT NULL,
        statement_ref TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'COMPLETED',
        performed_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE approval_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        operation_type TEXT NOT NULL,
        min_amount REAL NOT NULL DEFAULT 0,
        max_amount REAL,
        required_levels INTEGER NOT NULL DEFAULT 1,
        approver_role_code TEXT NOT NULL,
        second_approver_role_code TEXT,
        require_sod INTEGER NOT NULL DEFAULT 1,
        is_active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE approval_requests (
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
          status IN ('DRAFT','PENDING_APPROVAL','APPROVED','REJECTED','CANCELLED')
        ),
        current_level INTEGER NOT NULL DEFAULT 1,
        required_levels INTEGER NOT NULL DEFAULT 1,
        requested_by INTEGER NOT NULL REFERENCES users(id),
        requested_at TEXT NOT NULL DEFAULT (datetime('now')),
        final_decision_by INTEGER REFERENCES users(id),
        final_decision_at TEXT,
        rejection_reason TEXT DEFAULT '',
        executed_at TEXT,
        UNIQUE(property_id, request_number)
      );
      CREATE INDEX idx_approval_status ON approval_requests(property_id, status, requested_at DESC);

      CREATE TABLE approval_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        approval_request_id INTEGER NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
        level INTEGER NOT NULL DEFAULT 1,
        decision TEXT NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
        reason TEXT DEFAULT '',
        decided_by INTEGER NOT NULL REFERENCES users(id),
        decided_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE payments (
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
        payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH','CARD','BANK_TRANSFER','CHEQUE','CORPORATE_AR')),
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
        UNIQUE(property_id, payment_number)
      );
      CREATE INDEX idx_payments_status ON payments(property_id, status, booking_id);

      CREATE TABLE invoices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        invoice_number TEXT NOT NULL,
        invoice_type TEXT NOT NULL DEFAULT 'GUEST_FOLIO' CHECK (invoice_type IN ('GUEST_FOLIO','CORPORATE','POS','CREDIT_NOTE','DEBIT_NOTE')),
        booking_id INTEGER REFERENCES bookings(id),
        stay_id INTEGER REFERENCES stays(id),
        guest_id INTEGER REFERENCES guests(id),
        corporate_account_id INTEGER REFERENCES corporate_accounts(id),
        related_invoice_id INTEGER REFERENCES invoices(id),
        issue_date TEXT NOT NULL,
        due_date TEXT,
        subtotal REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        service_charge_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        paid_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('DRAFT','ISSUED','PARTIALLY_PAID','PAID','VOID_PENDING','VOIDED')),
        notes TEXT DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, invoice_number)
      );

      CREATE TABLE invoice_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        folio_charge_id INTEGER REFERENCES folio_charges(id),
        description TEXT NOT NULL,
        quantity REAL NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        line_total REAL NOT NULL DEFAULT 0
      );
    `);
  }
};
