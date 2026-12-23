-- Migration 066 — تنبيه نقص المخزون وطلبات الشراء.
-- Ships alone: live ledger holds 001-065.
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS low_stock_alert_active boolean NOT NULL DEFAULT false;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS purchase_order_id bigint;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS purchase_invoice_id bigint;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS expense_id bigint;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS rejection_reason text DEFAULT '';
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS decided_at timestamptz;
ALTER TABLE purchase_orders DROP CONSTRAINT IF EXISTS purchase_orders_status_check;
ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_status_check
  CHECK (status IN ('DRAFT','REQUESTED','APPROVED','REJECTED','PARTIAL_RECEIVED','RECEIVED','CANCELLED'));
CREATE INDEX IF NOT EXISTS idx_purchase_orders_property_status ON purchase_orders(property_id, status, id);
CREATE INDEX IF NOT EXISTS idx_purchase_order_lines_po ON purchase_order_lines(purchase_order_id);
CREATE INDEX IF NOT EXISTS idx_stock_balances_item ON stock_balances(item_id);
CREATE INDEX IF NOT EXISTS idx_expenses_purchase_order ON expenses(purchase_order_id);

INSERT INTO permissions (code, module, name_ar, name_en)
VALUES ('inventory.approve_purchase', 'inventory', 'اعتماد طلبات الشراء', 'Approve Purchase Requests')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code IN ('SYSTEM_ADMIN','HOTEL_MANAGER','ACCOUNTING_MANAGER')
  AND p.code = 'inventory.approve_purchase'
ON CONFLICT DO NOTHING;

INSERT INTO expense_categories (property_id, section, name_ar, gl_account_id)
SELECT pr.id, 'OPERATIONS', 'سداد مورد — مشتريات مخزون', coa.id
FROM properties pr
JOIN chart_of_accounts coa ON coa.property_id = pr.id
  AND coa.system_role = 'SUPPLIER_AP' AND coa.is_active = true
ON CONFLICT (property_id, section, name_ar) DO NOTHING;
