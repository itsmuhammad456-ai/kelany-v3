import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';

/** Add a column only if it does not already exist (safe re-run). */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/**
 * Composite suites (migration 008).
 *
 * Business rule, confirmed with the hotel: a suite is a parent unit with
 * (here) 3 child rooms. Every child room keeps its own type, price,
 * capacity and bathroom info and can be booked individually; the whole
 * suite has its own nightly price and can be booked ONLY when ALL child
 * rooms are free for the requested dates.
 *
 * Model choice: a whole-suite booking is stored as ONE stay per child
 * room (same booking, suite_mode = 'WHOLE', stays.suite_id set), each
 * priced at the suite price split across the children (server-computed,
 * remainder on the last stay). This makes the blocking rule automatic:
 * every existing overlap check already blocks a room with a stay on it,
 * so a whole-suite booking blocks all children, and a single booked
 * child blocks the whole suite (its availability = all children free).
 * Check-in, folio, cancellation and the calendar all keep working per
 * room, and no new pricing system is needed: the suite price is just a
 * nightly-rate override frozen on the stays, like any other rate.
 */
export const migration008: Migration = {
  id: '008',
  name: 'composite_suites',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS suites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        building_id INTEGER REFERENCES buildings(id),
        floor_id INTEGER REFERENCES floors(id),
        whole_rate REAL NOT NULL DEFAULT 0,
        max_adults INTEGER NOT NULL DEFAULT 0,
        max_children INTEGER NOT NULL DEFAULT 0,
        description_ar TEXT DEFAULT '',
        description_en TEXT DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE IF NOT EXISTS suite_rooms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        suite_id INTEGER NOT NULL REFERENCES suites(id) ON DELETE CASCADE,
        room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        UNIQUE(property_id, suite_id, room_id),
        UNIQUE(property_id, room_id)
      );
      CREATE INDEX IF NOT EXISTS idx_suite_rooms_suite ON suite_rooms(property_id, suite_id);
    `);

    // A room belongs to at most one suite (UNIQUE on suite_rooms.room_id).
    // Bathroom info lives on the room itself: PRIVATE (inside the room),
    // SHARED (shared with other rooms) or EXTERNAL (bathroom outside the
    // room, e.g. in the corridor — the composite-suite case).
    addColumnIfMissing(db, 'rooms', 'bathroom_type', "TEXT NOT NULL DEFAULT 'PRIVATE'");
    addColumnIfMissing(db, 'stays', 'suite_id', 'INTEGER REFERENCES suites(id)');
    addColumnIfMissing(db, 'bookings', 'suite_id', 'INTEGER REFERENCES suites(id)');
    addColumnIfMissing(
      db,
      'bookings',
      'suite_mode',
      "TEXT NOT NULL DEFAULT 'NONE' CHECK (suite_mode IN ('NONE','WHOLE','ROOMS'))"
    );
  }
};
