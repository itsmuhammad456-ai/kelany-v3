import type { Migration } from '../connection.ts';

/**
 * Migration 068 — automatic backup + tested restore
 * (نسخة احتياطية تلقائية واستعادة مجربة).
 *
 * The old `backups` table (001) only recorded SQLite VACUUM files and
 * the endpoint returned 501 on Postgres — i.e. no backup at all on
 * the live Supabase deployment. This migration extends the metadata
 * row so a backup is a full JSON data snapshot that works on BOTH
 * backends:
 * - kind: manual | auto (daily cron) | pre-restore (safety snapshot
 *   taken automatically before a live restore overwrites anything)
 * - storage_kind: storage (Supabase private bucket `backups`, or
 *   local disk in local mode — via server/db/storage.ts) | db
 *   (payload kept in backup_payloads when object storage is not
 *   configured, e.g. the bucket was not created yet — the UI says
 *   so honestly) | file (legacy .db rows from before this migration)
 * - checksum: SHA-256 of the canonical tables payload; a corrupted
 *   or tampered snapshot is rejected before any restore.
 * - cairo_date: the Africa/Cairo day an `auto` backup belongs to —
 *   the cron dedup key (one automatic backup per Cairo day).
 * - verified_at / verify_detail: last restore-drill result (the
 *   snapshot was restored into a throwaway test copy and the row
 *   counts matched), so «الاستعادة مجربة» is a recorded fact, not
 *   a hope.
 *
 * backup_payloads holds the snapshot JSON only when storage_kind =
 * 'db'. It is excluded from snapshots themselves (no recursion).
 */
export const migration068: Migration = {
  id: '068',
  name: 'backup_restore',
  up: (db) => {
    const cols = (db.prepare('PRAGMA table_info(backups)').all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    const add = (name: string, ddl: string) => {
      if (!cols.includes(name)) db.exec(`ALTER TABLE backups ADD COLUMN ${name} ${ddl}`);
    };
    add('kind', "TEXT NOT NULL DEFAULT 'manual'");
    add('status', "TEXT NOT NULL DEFAULT 'ready'");
    add('storage_kind', "TEXT NOT NULL DEFAULT 'file'");
    add('storage_key', 'TEXT');
    add('checksum', 'TEXT');
    add('table_count', 'INTEGER NOT NULL DEFAULT 0');
    add('row_count', 'INTEGER NOT NULL DEFAULT 0');
    add('cairo_date', 'TEXT');
    add('verified_at', 'TEXT');
    add('verify_detail', 'TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS backup_payloads (
        backup_id INTEGER PRIMARY KEY REFERENCES backups(id),
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_backups_property_kind_date
        ON backups(property_id, kind, cairo_date, id DESC);
    `);
  }
};
