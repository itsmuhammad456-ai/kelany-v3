import type { Migration } from '../connection.ts';

/**
 * Migration 036 — spouse fields on guests (Track 4 OCR, marriage certs).
 *
 * The OCR review modal already sent spouseFullName / spouseIdNumber for
 * marriage certificates and stored them in ocr_documents.corrected_json,
 * but they never landed on the guest: the guests table had no spouse
 * columns, so the second person's name and ID were silently dropped on
 * approve. Real columns (not a JSON blob) so the spouse is queryable
 * like any other guest field. Idempotent ADD COLUMN, same helper idiom
 * as migration 016.
 */
export const migration036: Migration = {
  id: '036',
  name: 'ocr_spouse_fields',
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
    addColumn('guests', 'spouse_full_name', "spouse_full_name TEXT DEFAULT ''");
    addColumn('guests', 'spouse_id_number', "spouse_id_number TEXT DEFAULT ''");
  }
};
