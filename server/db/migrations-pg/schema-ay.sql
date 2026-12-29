-- Migration 102 — separate sync-agent heartbeat from fingerprint
-- terminal readability (Muhammad, 2026-12-29: «مفروض متصل ليه جايب
-- متصل»). last_seen_at advanced on pairing/empty ingest, so the UI
-- showed a bare green «متصل» while the terminal's HTTP/ISAPI was
-- timing out. The agent now reports heartbeat + actual terminal
-- read + last punch + transport + last device error separately.

ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS agent_last_seen_at text;
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS device_last_read_at text;
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS last_punch_at text;
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS device_last_error_at text;
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS device_last_error_code text NOT NULL DEFAULT '';
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS device_last_error_ar text NOT NULL DEFAULT '';
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS device_transport text NOT NULL DEFAULT '';
ALTER TABLE attendance_devices ADD COLUMN IF NOT EXISTS agent_version text NOT NULL DEFAULT '';

UPDATE attendance_devices
SET agent_last_seen_at = last_seen_at::text
WHERE agent_last_seen_at IS NULL AND last_seen_at IS NOT NULL;

UPDATE attendance_devices d
SET last_punch_at = (
  SELECT MAX(i.event_at)::text FROM device_punch_inbox i WHERE i.device_id = d.id
)
WHERE d.last_punch_at IS NULL;
