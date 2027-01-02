import type { Migration } from '../connection.ts';

/** Migration 106 — remove test unmapped punches (TEST-* and the
 * 2026-12-21 person-1 trials) so the devices page is clean.
 * PG twin: server/db/migrations-pg/schema-bc.sql. */
export const migration106: Migration = {
  id: '106',
  name: 'clean_test_punches',
  up: (db) => {
    db.exec(`DELETE FROM device_punch_inbox
      WHERE status = 'UNMAPPED'
        AND (person_id LIKE 'TEST-%'
             OR (person_id = '1' AND event_at < '2027-01-01'))`);
  }
};
