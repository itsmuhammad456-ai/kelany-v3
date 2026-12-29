import type { Migration } from '../connection.ts';

/**
 * Migration 102 — separate sync-agent heartbeat from fingerprint
 * terminal readability (Muhammad, 2026-12-29: «مفروض متصل ليه جايب
 * متصل»). The old single last_seen_at advanced on pairing/empty
 * ingest, so Kelany showed a bare green «متصل» while HTTP/ISAPI on
 * the terminal itself was timing out. The agent now reports its own
 * heartbeat plus whether it actually read the terminal, the last
 * punch, the transport that worked (HTTP/HTTPS/SDK 8000), and the
 * last device error. PG twin: server/db/migrations-pg/schema-ay.sql.
 */
export const migration102: Migration = {
  id: '102',
  name: 'device_health_status',
  up: (db) => {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(attendance_devices)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    const add = (column: string, ddl: string) => {
      if (!cols.has(column)) db.exec(`ALTER TABLE attendance_devices ADD COLUMN ${column} ${ddl}`);
    };
    add('agent_last_seen_at', 'TEXT');
    add('device_last_read_at', 'TEXT');
    add('last_punch_at', 'TEXT');
    add('device_last_error_at', 'TEXT');
    add('device_last_error_code', "TEXT NOT NULL DEFAULT ''");
    add('device_last_error_ar', "TEXT NOT NULL DEFAULT ''");
    add('device_transport', "TEXT NOT NULL DEFAULT ''");
    add('agent_version', "TEXT NOT NULL DEFAULT ''");
    // The legacy timestamp was an agent heartbeat (pairing/empty
    // ingest included) — never proof the terminal was readable.
    db.exec('UPDATE attendance_devices SET agent_last_seen_at = last_seen_at WHERE agent_last_seen_at IS NULL');
    db.exec(`
      UPDATE attendance_devices
      SET last_punch_at = (
        SELECT MAX(event_at) FROM device_punch_inbox
        WHERE device_punch_inbox.device_id = attendance_devices.id
      )
      WHERE last_punch_at IS NULL
    `);
  },
};
