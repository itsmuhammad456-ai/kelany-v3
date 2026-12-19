import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';

/**
 * Migration 053 — tentative bookings («قيد الانتظار») + extra beds
 * (booking-improvements batch A, items 9 + 7, backend foundation).
 *
 * Item 9: `bookings.status` and `stays.status` CHECKs gain 'TENTATIVE'.
 * A tentative stay HOLDS its room (availability/conflict queries treat
 * it exactly like CONFIRMED — they filter NOT IN
 * ('CANCELLED','NO_SHOW','CHECKED_OUT'), so no query change was needed
 * there), but it is NOT confirmed revenue/occupancy: occupancy/revenue
 * reports, dashboard arrivals/receivables and collection reminders
 * already select CONFIRMED/CHECKED_IN(/CHECKED_OUT) explicitly, so a
 * tentative stay never enters them. Check-in from TENTATIVE is refused
 * until the booking is explicitly confirmed (convert endpoint).
 *
 * Item 7: extra beds per stay, priced from the `extra_bed_price`
 * hotel setting (default 0 = feature off/hidden until management sets
 * a nightly price). The price is SNAPSHOTTED onto the stay at booking
 * time (extra_bed_price, in the booking currency) and the stay total
 * (extra_bed_amount = beds × price × nights) is stored separately —
 * exactly like half_day_amount: total_room_amount stays nights-only,
 * no tax/service applies to the extra-bed line, and the financial
 * summary adds it as its own breakdown line.
 *
 * SQLite cannot ALTER a CHECK, so both tables are rebuilt with the
 * migration-040 pattern, but generically: the live CREATE TABLE sql is
 * read from sqlite_master, the status list gains 'TENTATIVE', the
 * table is copied column-for-column, dropped, renamed, and its
 * indexes are recreated from their stored sql. That keeps every
 * column/index later migrations added, without hand-copying a schema
 * that would drift. needsForeignKeysOff: runMigrations toggles the FK
 * pragma OUTSIDE the transaction (see connection.ts).
 *
 * Idempotent: a table whose CHECK already lists 'TENTATIVE' is left
 * alone; extra-bed columns are added only when missing.
 * No money moves in this migration.
 */

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/** Widen the first `status IN (...)` CHECK of a table with 'TENTATIVE'. */
function widenStatusCheck(db: DatabaseSync, table: string): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
    .get(table) as { sql: string } | undefined;
  if (!row?.sql) return;
  if (row.sql.includes("'TENTATIVE'")) return;

  const widened = row.sql.replace(
    /status\s+IN\s*\(([^)]*)\)/i,
    (_m, list: string) => `status IN (${list.trim()},'TENTATIVE')`
  );
  if (widened === row.sql) {
    throw new Error(`migration 053: no status CHECK found on ${table}`);
  }
  const createNew = widened.replace(
    new RegExp(`^CREATE TABLE\\s+(?:IF NOT EXISTS\\s+)?"?${table}"?`, 'i'),
    `CREATE TABLE ${table}_new`
  );
  if (createNew === widened) {
    throw new Error(`migration 053: cannot rewrite CREATE TABLE for ${table}`);
  }

  const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (c) => `"${c.name}"`
  );
  const indexes = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL"
    )
    .all(table) as { sql: string }[];

  db.exec(createNew);
  db.exec(
    `INSERT INTO ${table}_new (${columns.join(', ')}) SELECT ${columns.join(', ')} FROM ${table}`
  );
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
  for (const idx of indexes) db.exec(idx.sql);
}

export const migration053: Migration = {
  id: '053',
  name: 'tentative_extra_bed',
  needsForeignKeysOff: true,
  up: (db) => {
    // Extra-bed columns first, so the stays rebuild copies them too.
    addColumnIfMissing(db, 'stays', 'extra_beds', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'stays', 'extra_bed_price', 'REAL NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'stays', 'extra_bed_amount', 'REAL NOT NULL DEFAULT 0');

    widenStatusCheck(db, 'bookings');
    widenStatusCheck(db, 'stays');
  }
};
