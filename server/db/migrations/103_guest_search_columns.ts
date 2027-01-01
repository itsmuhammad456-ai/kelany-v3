import type { Migration } from '../connection.ts';
import { guestSearchColumnExprs } from '../guestSearchColumns.ts';

/**
 * Migration 103 — QA0101 perf: stored guest-search columns.
 * Guest name/phone search re-ran the Arabic-normalisation
 * replace() chain over every guest per query (114–366ms at 6k
 * guests). Store the normalised text/digits once, maintained by
 * triggers on any insert/update of the source fields (backup
 * restores insert rows, so they are covered too), and let the
 * search route LIKE-scan the precomputed columns. PG twin:
 * server/db/migrations-pg/schema-az.sql. The columns are internal:
 * maskGuestRow strips them from every response (search_digits
 * holds full national-ID digits).
 */
export const migration103: Migration = {
  id: '103',
  name: 'guest_search_columns',
  up: (db) => {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(guests)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    for (const column of ['search_text', 'search_digits', 'search_code_digits']) {
      if (!cols.has(column)) db.exec(`ALTER TABLE guests ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
    const exprs = guestSearchColumnExprs((c) => c, 'char(1)');
    db.exec(
      `UPDATE guests SET search_text = ${exprs.search_text},
                         search_digits = ${exprs.search_digits},
                         search_code_digits = ${exprs.search_code_digits}`
    );
    // AFTER triggers: the inner UPDATE sets only the search columns,
    // so the UPDATE OF source-column list never re-fires it.
    db.exec('DROP TRIGGER IF EXISTS trg_guests_search_insert');
    db.exec('DROP TRIGGER IF EXISTS trg_guests_search_update');
    db.exec(`
      CREATE TRIGGER trg_guests_search_insert AFTER INSERT ON guests BEGIN
        UPDATE guests SET search_text = ${exprs.search_text},
                          search_digits = ${exprs.search_digits},
                          search_code_digits = ${exprs.search_code_digits}
        WHERE id = NEW.id;
      END;
      CREATE TRIGGER trg_guests_search_update
      AFTER UPDATE OF full_name, full_name_ar, guest_code, email, phone, id_number ON guests BEGIN
        UPDATE guests SET search_text = ${exprs.search_text},
                          search_digits = ${exprs.search_digits},
                          search_code_digits = ${exprs.search_code_digits}
        WHERE id = NEW.id;
      END;
    `);
  },
};
