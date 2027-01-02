import type { Migration } from '../connection.ts';

/**
 * Migration 105 — direct device push (Muhammad, 2027-01-02).
 * The terminal's HTTP Listening pushes each punch straight to
 * Kelany cloud over HTTPS; the per-device secret travels in the
 * URL path (the terminal cannot send headers), so only its sha256
 * hash is stored, exactly like the agent token. push_last_* is a
 * safe diagnostic: when the last push arrived and its counts —
 * never the secret or the raw event.
 * PG twin: server/db/migrations-pg/schema-bb.sql.
 */
export const migration105: Migration = {
  id: '105',
  name: 'device_push_secret',
  up: (db) => {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(attendance_devices)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    const add = (column: string, ddl: string) => {
      if (!cols.has(column)) db.exec(`ALTER TABLE attendance_devices ADD COLUMN ${column} ${ddl}`);
    };
    add('push_secret_hash', "TEXT NOT NULL DEFAULT ''");
    add('push_last_at', 'TEXT');
    add('push_last_result', "TEXT NOT NULL DEFAULT ''");
  }
};
