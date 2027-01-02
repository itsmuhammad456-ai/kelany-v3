-- Migration 105 (PG twin): direct Hikvision HTTP Listening push.
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS push_secret_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS push_last_at TEXT;
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS push_last_result TEXT NOT NULL DEFAULT '';
