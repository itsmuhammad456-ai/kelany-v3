import type { Migration } from '../connection.ts';

/**
 * Migration 055 — guest marital status (Batch B, OCR scan review).
 *
 * Muhammad (2026-12-20): «اظهر بس مش مطلوبه» — the marital status
 * (الحالة الاجتماعية, printed on the ID card BACK) is shown in scan
 * review and in the guest file, but it is NEVER required: an empty
 * value must never block approval or saving. Until now the extracted
 * value only lived in ocr_documents.corrected_json and was dropped
 * from the guest record on approve. A real column (like the spouse
 * fields in migration 036) so it is queryable and displayable in the
 * guest file. The husband's name keeps landing in spouse_full_name
 * (existing behaviour) — no duplicate column for it.
 * Idempotent ADD COLUMN, same helper idiom as migration 036.
 */
export const migration055: Migration = {
  id: '055',
  name: 'guest_marital_status',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    };
    addColumn('guests', 'marital_status', "marital_status TEXT DEFAULT ''");
  }
};
