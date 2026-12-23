import type { Migration } from '../connection.ts';

/**
 * Migration 064 — e-invoice ETA-aligned format/export (2026-12-23).
 * Extends the existing invoices/invoice_lines (no parallel system):
 * issuer snapshot from settings, receiver type/tax id, document type
 * i/c/d, currency + FX, local UUID (NOT an ETA UUID — official UUID
 * comes only from real ETA submission, a separate step), amount in
 * Arabic words, credit-note reason/linkage. Properties gain the ETA
 * issuer fields (activity code, branch, structured address), all
 * editable in Settings; nothing is assumed or pre-filled with tax data.
 */
export const migration064: Migration = {
  id: '064',
  name: 'einvoice_eta_format',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    // Issuer (hotel) ETA fields — settings-editable, empty until Muhammad fills them.
    addColumn('properties', 'taxpayer_activity_code', "taxpayer_activity_code TEXT NOT NULL DEFAULT ''");
    addColumn('properties', 'branch_id', "branch_id TEXT NOT NULL DEFAULT '0'");
    addColumn('properties', 'governate', "governate TEXT NOT NULL DEFAULT ''");
    addColumn('properties', 'region_city', "region_city TEXT NOT NULL DEFAULT ''");
    addColumn('properties', 'street', "street TEXT NOT NULL DEFAULT ''");
    addColumn('properties', 'building_number', "building_number TEXT NOT NULL DEFAULT ''");
    addColumn('properties', 'postal_code', "postal_code TEXT NOT NULL DEFAULT ''");
    // Invoice document fields.
    addColumn('invoices', 'document_type', "document_type TEXT NOT NULL DEFAULT 'i'");
    addColumn('invoices', 'currency', "currency TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'fx_rate', 'fx_rate REAL NOT NULL DEFAULT 1');
    addColumn('invoices', 'issuer_name', "issuer_name TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'issuer_tax_number', "issuer_tax_number TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'issuer_activity_code', "issuer_activity_code TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'issuer_branch_id', "issuer_branch_id TEXT NOT NULL DEFAULT '0'");
    addColumn('invoices', 'receiver_type', "receiver_type TEXT NOT NULL DEFAULT 'P'");
    addColumn('invoices', 'receiver_name', "receiver_name TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'receiver_tax_id', "receiver_tax_id TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'receiver_address', "receiver_address TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'internal_uuid', "internal_uuid TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'issued_at', 'issued_at TEXT');
    addColumn('invoices', 'credit_reason', "credit_reason TEXT NOT NULL DEFAULT ''");
    addColumn('invoices', 'amount_in_words', "amount_in_words TEXT NOT NULL DEFAULT ''");
    // Line fields.
    addColumn('invoice_lines', 'discount_amount', 'discount_amount REAL NOT NULL DEFAULT 0');
    addColumn('invoice_lines', 'service_amount', 'service_amount REAL NOT NULL DEFAULT 0');
    addColumn('invoice_lines', 'tax_rate', 'tax_rate REAL NOT NULL DEFAULT 0');
    addColumn('invoice_lines', 'item_code', "item_code TEXT NOT NULL DEFAULT ''");
    addColumn('invoice_lines', 'item_type', "item_type TEXT NOT NULL DEFAULT 'EGS'");
    addColumn('invoice_lines', 'unit_type', "unit_type TEXT NOT NULL DEFAULT 'EA'");
    db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_property_status ON invoices(property_id, status, id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_related ON invoices(related_invoice_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_invoice_lines_invoice ON invoice_lines(invoice_id)');
  }
};
