import type { Migration } from '../connection.ts';

/**
 * Migration 066 — تنبيه نقص المخزون وطلبات الشراء.
 * - purchase_orders becomes a real request lifecycle:
 *   REQUESTED → APPROVED/REJECTED → PARTIAL_RECEIVED → RECEIVED
 *   (rejection_reason + decided_at; approved_by already existed).
 *   SQLite cannot ALTER a CHECK, so the table is rebuilt (040 pattern).
 * - inventory_items.low_stock_alert_active: one notification per
 *   low-stock episode; cleared when stock rises above the level.
 * - expenses.purchase_order_id / purchase_invoice_id and
 *   purchase_invoices.expense_id link a receipt to its supplier-payment
 *   expense (سداد مورد) without double-counting cost.
 * - permission inventory.approve_purchase (manager/admin/accounting).
 * - expense category «سداد مورد — مشتريات مخزون» mapped to the
 *   SUPPLIER_AP account: approving it pays the payable (Dr AP /
 *   Cr container), it is NOT a second expense on top of inventory.
 */
export const migration066: Migration = {
  id: '066',
  name: 'inventory_purchase_requests',
  needsForeignKeysOff: true,
  up: (db) => {
    const hasColumn = (table: string, col: string): boolean => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      return cols.some((c) => c.name === col);
    };
    const tableSql = (name: string): string => {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as
        | { sql: string }
        | undefined;
      return row?.sql || '';
    };

    if (!hasColumn('inventory_items', 'low_stock_alert_active')) {
      db.exec('ALTER TABLE inventory_items ADD COLUMN low_stock_alert_active INTEGER NOT NULL DEFAULT 0');
    }
    if (!hasColumn('expenses', 'purchase_order_id')) {
      db.exec('ALTER TABLE expenses ADD COLUMN purchase_order_id INTEGER');
    }
    if (!hasColumn('expenses', 'purchase_invoice_id')) {
      db.exec('ALTER TABLE expenses ADD COLUMN purchase_invoice_id INTEGER');
    }
    if (!hasColumn('purchase_invoices', 'expense_id')) {
      db.exec('ALTER TABLE purchase_invoices ADD COLUMN expense_id INTEGER');
    }

    if (!tableSql('purchase_orders').includes("'REJECTED'") || !hasColumn('purchase_orders', 'rejection_reason')) {
      const hasRejection = hasColumn('purchase_orders', 'rejection_reason');
      const hasDecided = hasColumn('purchase_orders', 'decided_at');
      db.exec(`
        CREATE TABLE purchase_orders_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          property_id INTEGER NOT NULL REFERENCES properties(id),
          po_number TEXT NOT NULL,
          supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
          warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
          order_date TEXT NOT NULL,
          expected_date TEXT,
          status TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('DRAFT','REQUESTED','APPROVED','REJECTED','PARTIAL_RECEIVED','RECEIVED','CANCELLED')),
          subtotal REAL NOT NULL DEFAULT 0,
          tax_amount REAL NOT NULL DEFAULT 0,
          total_amount REAL NOT NULL DEFAULT 0,
          notes TEXT DEFAULT '',
          created_by INTEGER REFERENCES users(id),
          approved_by INTEGER REFERENCES users(id),
          rejection_reason TEXT DEFAULT '',
          decided_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(property_id, po_number)
        );
        INSERT INTO purchase_orders_new (
          id, property_id, po_number, supplier_id, warehouse_id, order_date,
          expected_date, status, subtotal, tax_amount, total_amount, notes,
          created_by, approved_by, rejection_reason, decided_at, created_at
        ) SELECT
          id, property_id, po_number, supplier_id, warehouse_id, order_date,
          expected_date, status, subtotal, tax_amount, total_amount, notes,
          created_by, approved_by,
          ${hasRejection ? 'rejection_reason' : "''"},
          ${hasDecided ? 'decided_at' : 'NULL'},
          created_at
        FROM purchase_orders;
        DROP TABLE purchase_orders;
        ALTER TABLE purchase_orders_new RENAME TO purchase_orders;
      `);
    }

    db.exec('CREATE INDEX IF NOT EXISTS idx_purchase_orders_property_status ON purchase_orders(property_id, status, id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_purchase_order_lines_po ON purchase_order_lines(purchase_order_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_stock_balances_item ON stock_balances(item_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_expenses_purchase_order ON expenses(purchase_order_id)');

    // Permission + grants (existing DBs; seed.ts covers fresh DBs).
    const existingPerm = db.prepare('SELECT id FROM permissions WHERE code = ?').get('inventory.approve_purchase') as
      | { id: number }
      | undefined;
    let permId = existingPerm?.id;
    if (!permId) {
      const r = db
        .prepare('INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)')
        .run('inventory.approve_purchase', 'inventory', 'اعتماد طلبات الشراء', 'Approve Purchase Requests');
      permId = Number(r.lastInsertRowid);
    }
    const roles = db
      .prepare("SELECT id FROM roles WHERE code IN ('SYSTEM_ADMIN','HOTEL_MANAGER','ACCOUNTING_MANAGER')")
      .all() as Array<{ id: number }>;
    for (const role of roles) {
      db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(role.id, permId);
    }

    // Supplier-payment expense category per property (AP-mapped).
    const properties = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    for (const prop of properties) {
      const ap = db
        .prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND system_role = 'SUPPLIER_AP' AND is_active = 1 LIMIT 1")
        .get(prop.id) as { id: number } | undefined;
      if (!ap) continue;
      db.prepare(
        `INSERT OR IGNORE INTO expense_categories (property_id, section, name_ar, gl_account_id)
         VALUES (?, 'OPERATIONS', 'سداد مورد — مشتريات مخزون', ?)`
      ).run(prop.id, ap.id);
    }
  }
};
