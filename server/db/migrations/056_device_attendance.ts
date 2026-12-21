import type { Migration } from '../connection.ts';

/**
 * Migration 056 — Hikvision attendance terminal integration.
 *
 * The terminal (face/fingerprint) sits on the hotel LAN; Kelany runs
 * in the cloud and cannot reach it, so a small sync agent on the
 * hotel PC polls the device (ISAPI) and pushes punches to
 * POST /api/devices/attendance/events with a per-device Bearer token
 * (only its sha256 hash is stored here).
 *
 * - attendance_devices: one row per physical terminal.
 * - employees.device_person_id: the person number ON THE DEVICE
 *   (Hikvision employeeNoString), unique per property when set.
 * - device_punch_inbox: EVERY punch the agent delivers lands here
 *   first — mapped, unmapped or failed-auth — so nothing is ever
 *   silently dropped. dedup_key makes agent retries/overlap safe.
 * - attendance_events.source: 'hikvision' for device punches.
 *
 * Method CHECK decision: attendance_events.method is constrained to
 * ('QR','FINGERPRINT','MANUAL','KIOSK_PIN') in BOTH dialects.
 * Widening it is clean in Postgres but SQLite cannot alter a CHECK —
 * it needs a full table rebuild of the append-only attendance log
 * (with its self-reference corrects_event_id), which is real risk
 * for zero functional gain. So device punches keep
 * method='FINGERPRINT', source='hikvision', and the exact auth type
 * (face/fingerprint/card/PIN) is preserved in notes + the inbox
 * auth_type column. The UI labels FINGERPRINT «جهاز البصمة».
 */
export const migration056: Migration = {
  id: '056',
  name: 'device_attendance',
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
    addColumn('employees', 'device_person_id', "device_person_id TEXT DEFAULT ''");
    addColumn('attendance_events', 'source', "source TEXT DEFAULT ''");
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_emp_device_person_unique
        ON employees(property_id, device_person_id)
        WHERE device_person_id IS NOT NULL AND device_person_id != '';
      CREATE TABLE IF NOT EXISTS attendance_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        serial TEXT NOT NULL DEFAULT '',
        token_hash TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS device_punch_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        device_id INTEGER REFERENCES attendance_devices(id),
        person_id TEXT NOT NULL DEFAULT '',
        event_at TEXT NOT NULL,
        received_at TEXT NOT NULL DEFAULT (datetime('now')),
        auth_type TEXT NOT NULL DEFAULT '',
        result TEXT NOT NULL DEFAULT '',
        dedup_key TEXT NOT NULL UNIQUE,
        employee_id INTEGER REFERENCES employees(id),
        attendance_event_id INTEGER REFERENCES attendance_events(id),
        status TEXT NOT NULL DEFAULT 'UNMAPPED'
          CHECK (status IN ('MAPPED','UNMAPPED','FAILED'))
      );
      CREATE INDEX IF NOT EXISTS idx_punch_inbox_unmapped
        ON device_punch_inbox(property_id, status, person_id, event_at);
    `);
  }
};
