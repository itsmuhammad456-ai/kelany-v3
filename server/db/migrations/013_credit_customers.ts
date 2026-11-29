import type { Migration } from '../connection.ts';

/**
 * Migration 013 — Credit-customer cards (walk-in customers who pay
 * when they leave).
 *
 * Muhammad confirmed the flow: a walk-in customer sitting in reception
 * gets his OWN card. The employee records his orders on the card right
 * away, and he pays when he finishes and leaves — partial payments
 * allowed, the card closes when fully paid and moves to the Archive,
 * never deleted.
 *
 * Model (follows the staff on-account pattern from migration 012, not
 * a rebuild):
 * - fb_credit_customers: one row per card — name (+ phone if given),
 *   status OPEN/CLOSED, opened/closed by + at.
 * - fb_credit_payments: every partial payment against a card, with
 *   the cash box / wallet it landed in and its journal entry.
 * - pos_orders.credit_customer_id / credit_pay_status: a credit order
 *   is a WALK_IN order (buyer_type 'WALK_IN', order_type 'WALK_IN')
 *   with payment_status 'CHARGED_TO_ROOM' — charged to an account,
 *   exactly like a staff on-account order — and credit_pay_status
 *   'ON_ACCOUNT' until the card is fully paid, then 'SETTLED'. It is
 *   NOT a pay-at-the-till walk-in order, so the cards endpoint must
 *   exclude credit orders from the walk-in list (credit_customer_id
 *   IS NULL) and the cash-receipt branch in POST /fb/orders must only
 *   run for direct-pay orders (payStatus 'PAID_DIRECT').
 * - COA 1204 ذمم عملاء البوفيه الآجلين, role CREDIT_AR — the
 *   receivable debited when a credit order is posted. Balances are
 *   always computed (orders − payments), never stored, so they can
 *   never drift from the ledger.
 *
 * Accounting (same as a guest room charge — revenue is recognised
 * when the food is ordered, cash only when the customer pays):
 * - Order: Dr CREDIT_AR 1204 / Cr REV_FB + VAT_PAYABLE; Dr COGS_FB
 *   / Cr INVENTORY for stocked cost only (NON_STOCK cost was already
 *   expensed at external-purchase time).
 * - Payment: Dr cash box / Cr CREDIT_AR 1204; the cash box balance
 *   and a cash_box_transactions RECEIPT are updated.
 * - Buffet due split: credit due = all credit orders − all credit
 *   payments (open cards), shown separately from guest due and staff
 *   due, never lumped with hotel collections.
 *
 * fb_operations_log gets one new type, 'CREDIT_PAYMENT', via a safe
 * table rebuild — nothing references that table with a foreign key,
 * so dropping and recreating it (data copied across) is safe.
 */
export const migration013: Migration = {
  id: '013',
  name: 'credit_customers',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fb_credit_customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        name_ar TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
        opened_by INTEGER REFERENCES users(id),
        closed_by INTEGER REFERENCES users(id),
        opened_at TEXT NOT NULL DEFAULT (datetime('now')),
        closed_at TEXT,
        notes TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_fcc_prop ON fb_credit_customers(property_id, status);

      CREATE TABLE IF NOT EXISTS fb_credit_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        customer_id INTEGER NOT NULL REFERENCES fb_credit_customers(id),
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'CASH' CHECK (payment_method IN ('CASH','WALLET','CARD')),
        cash_box_id INTEGER REFERENCES cash_boxes(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        notes TEXT DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_fcp_cust ON fb_credit_payments(property_id, customer_id);
    `);

    const posCols = new Set(
      (db.prepare('PRAGMA table_info(pos_orders)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!posCols.has('credit_customer_id')) {
      db.exec('ALTER TABLE pos_orders ADD COLUMN credit_customer_id INTEGER REFERENCES fb_credit_customers(id)');
    }
    if (!posCols.has('credit_pay_status')) {
      db.exec(
        "ALTER TABLE pos_orders ADD COLUMN credit_pay_status TEXT NOT NULL DEFAULT 'SETTLED' CHECK (credit_pay_status IN ('SETTLED','ON_ACCOUNT'))"
      );
    }

    // New operation type for the buffet day book: a credit payment is
    // its own kind of row (not an order, not a staff payment). The
    // log table is referenced by nothing, so rebuilding it is safe.
    const logSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fb_operations_log'").get() as
      | { sql: string }
      | undefined;
    if (logSql && !logSql.sql.includes('CREDIT_PAYMENT')) {
      db.exec(`
        CREATE TABLE fb_operations_log_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          property_id INTEGER NOT NULL REFERENCES properties(id),
          log_date TEXT NOT NULL DEFAULT (datetime('now')),
          operation_type TEXT NOT NULL CHECK (operation_type IN ('ORDER','STAFF_PAYMENT','STAFF_SETTLEMENT','BUFFET_SETTLEMENT','STOCK','WASTE','EXPENSE','CREDIT_PAYMENT')),
          reference_number TEXT NOT NULL DEFAULT '',
          amount REAL NOT NULL DEFAULT 0,
          description_ar TEXT NOT NULL DEFAULT '',
          employee_id INTEGER REFERENCES users(id),
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO fb_operations_log_new (id, property_id, log_date, operation_type, reference_number, amount, description_ar, employee_id, created_at)
        SELECT id, property_id, log_date, operation_type, reference_number, amount, description_ar, employee_id, created_at FROM fb_operations_log;
        DROP TABLE fb_operations_log;
        ALTER TABLE fb_operations_log_new RENAME TO fb_operations_log;
        CREATE INDEX idx_fb_log_prop ON fb_operations_log(property_id, id DESC);
      `);
    }

    // New GL account for the credit-customer receivable (fresh installs
    // get it from seed.ts as well).
    const prop = db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
    if (prop) {
      const ex = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(prop.id, '1204') as
        | { id: number }
        | undefined;
      if (!ex) {
        db.prepare(
          "INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role) VALUES (?, '1204', 'ذمم عملاء البوفيه الآجلين', 'Credit Customer Receivable (Buffet)', 'ASSET', 1, 'CREDIT_AR')"
        ).run(prop.id);
      }
    }
  }
};
