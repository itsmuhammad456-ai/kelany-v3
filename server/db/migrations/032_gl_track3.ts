import type { Migration } from '../connection.ts';

/**
 * Migration 032 — GL Track 3 (audit ~/workspace/reservations/audit-gl.md).
 *
 * - New COA accounts (insert only when the code is absent):
 *   4910 FX gains / 5910 FX losses (G1 — the exchange spread finally has
 *   somewhere to go instead of silently drifting a foreign container's
 *   GL account), 3102 retained earnings (P1-6 — real month-end close),
 *   4911 cash-count overage gain (G3 — reconcile overage), plus the
 *   P2-1 professional-COA completion: 1302 prepaid expenses, 1510 fixed
 *   assets, 1511 accumulated depreciation, 5911 depreciation expense,
 *   2303 accrued expenses, 1999 suspense.
 * - cash_reconciliations.journal_entry_id — a posted variance links to
 *   its journal entry (G3).
 * - journal_entries.approval_request_id — a DRAFT manual journal links
 *   to its Approvals Center request (G4).
 *
 * Idempotent: accounts inserted only when the code is absent, columns
 * added only when missing. Safe to re-run.
 */
export const migration032: Migration = {
  id: '032',
  name: 'gl_track3_fx_close_reconcile',
  up: (db) => {
    const tableCols = (table: string): Set<string> => {
      try {
        const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        return new Set(rows.map((r) => r.name));
      } catch {
        return new Set();
      }
    };
    const addColumn = (table: string, name: string, ddl: string) => {
      const cols = tableCols(table);
      if (!cols.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    };

    addColumn('cash_reconciliations', 'journal_entry_id', 'INTEGER REFERENCES journal_entries(id)');
    addColumn('journal_entries', 'approval_request_id', 'INTEGER REFERENCES approval_requests(id)');

    const props = db.prepare('SELECT id FROM properties ORDER BY id ASC').all() as Array<{ id: number }>;
    for (const prop of props) {
      const pid = prop.id;
      const headerId = (code: string): number | null => {
        const row = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code) as
          | { id: number }
          | undefined;
        return row ? Number(row.id) : null;
      };
      const gl: Array<[string, string, string, string, string, string]> = [
        // code, name_ar, name_en, type, role, header code
        ['4910', 'أرباح فروقات صرف العملات', 'FX Gains', 'REVENUE', 'FX_GAIN', '4000'],
        ['5910', 'خسائر فروقات صرف العملات', 'FX Losses', 'EXPENSE', 'FX_LOSS', '5000'],
        ['3102', 'أرباح محتجزة', 'Retained Earnings', 'EQUITY', 'RETAINED_EARNINGS', '3000'],
        ['4911', 'زيادة جرد الخزينة', 'Cash Count Overage', 'REVENUE', 'CASH_COUNT_GAIN', '4000'],
        ['1302', 'مصروفات مدفوعة مقدمًا', 'Prepaid Expenses', 'ASSET', 'PREPAID_EXPENSES', '1000'],
        ['1510', 'أصول ثابتة — معدات وأثاث', 'Fixed Assets — Equipment & Furniture', 'ASSET', 'FIXED_ASSETS', '1000'],
        ['1511', 'مجمع إهلاك الأصول الثابتة', 'Accumulated Depreciation', 'ASSET', 'ACCUM_DEPRECIATION', '1000'],
        ['2303', 'مصروفات مستحقة', 'Accrued Expenses', 'LIABILITY', 'ACCRUED_EXPENSES', '2000'],
        ['1999', 'حساب وسيط — معلقات', 'Suspense Account', 'ASSET', 'SUSPENSE', '1000'],
        ['5911', 'مصروف الإهلاك', 'Depreciation Expense', 'EXPENSE', 'EXP_DEPRECIATION', '5000']
      ];
      for (const [code, nameAr, nameEn, type, role, headerCode] of gl) {
        const exists = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code);
        if (!exists) {
          db.prepare(
            `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
          ).run(pid, code, nameAr, nameEn, type, headerId(headerCode), role);
        }
      }
    }
  }
};
