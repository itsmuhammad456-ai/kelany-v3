import type { Migration } from '../connection.ts';

/**
 * Migration 087 — short-code pairing for the attendance sync agent.
 *
 * Copying the 48-char device token into the setup console kept
 * failing in the field (truncated paste / stale clipboard -> bare
 * 401). Instead the agent requests a 6-digit pairing code, the
 * manager types it next to the chosen device in Kelany, and the
 * freshly regenerated device token is delivered to the agent
 * encrypted to the agent's ephemeral ECDH public key. Rows are
 * single-use, expire in minutes, and the encrypted token + code
 * hash are wiped on delivery/expiry. PG twin:
 * server/db/migrations-pg/schema-aj.sql.
 */
export const migration087: Migration = {
  id: '087',
  name: 'device_pairing_codes',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS device_pairing_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code_hash TEXT NOT NULL DEFAULT '',
        poll_secret_hash TEXT NOT NULL DEFAULT '',
        agent_public_key TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','approved','consumed','expired')),
        property_id INTEGER REFERENCES properties(id),
        device_id INTEGER REFERENCES attendance_devices(id),
        encrypted_token TEXT NOT NULL DEFAULT '',
        server_public_key TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        approved_by INTEGER,
        approved_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_device_pairing_code_pending
        ON device_pairing_codes(code_hash) WHERE status = 'pending' AND code_hash != '';
      CREATE INDEX IF NOT EXISTS idx_device_pairing_status_expiry
        ON device_pairing_codes(status, expires_at);
    `);
  }
};
