import type { Migration } from '../connection.ts';

/**
 * Migration 090 — guest voice call to reception (مكالمة صوتية من
 * بوابة النزيل إلى الريسبشن).
 *
 * WebRTC audio browser-to-browser, no phone number, no paid service:
 * signalling (SDP offer/answer + ICE candidates) rides the existing
 * server through these two tables because production (Vercel
 * serverless) has no socket server — both sides poll ~1 s, exactly
 * like the guest-request alert window. Only signalling metadata and
 * the call audit trail are stored; audio itself is peer-to-peer and
 * is never recorded.
 *
 * guest_portal_calls: one row per call attempt (RINGING → ACTIVE →
 * ENDED, or REJECTED / MISSED / CANCELLED), with who answered, who
 * ended it and the duration — the audit record.
 * guest_portal_call_signals: append-only signalling messages,
 * deleted with the call row's lifecycle (kept for debugging a call
 * that just happened; contains no audio and no guest PII beyond the
 * network candidates WebRTC needs).
 */
export const migration090: Migration = {
  id: '090',
  name: 'guest_portal_calls',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS guest_portal_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        stay_id INTEGER NOT NULL,
        booking_id INTEGER,
        guest_id INTEGER,
        room_id INTEGER,
        status TEXT NOT NULL DEFAULT 'RINGING'
          CHECK (status IN ('RINGING','ACTIVE','ENDED','REJECTED','MISSED','CANCELLED')),
        answered_by INTEGER REFERENCES users(id),
        ended_by TEXT CHECK (ended_by IN ('GUEST','STAFF','SYSTEM')),
        started_at TEXT NOT NULL,
        answered_at TEXT,
        ended_at TEXT,
        duration_sec INTEGER NOT NULL DEFAULT 0,
        guest_last_seen_at TEXT,
        staff_last_seen_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_guest_portal_calls_board
        ON guest_portal_calls(property_id, status, id);
      CREATE INDEX IF NOT EXISTS idx_guest_portal_calls_stay
        ON guest_portal_calls(stay_id, status, id);

      CREATE TABLE IF NOT EXISTS guest_portal_call_signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        call_id INTEGER NOT NULL REFERENCES guest_portal_calls(id),
        from_side TEXT NOT NULL CHECK (from_side IN ('GUEST','STAFF')),
        kind TEXT NOT NULL CHECK (kind IN ('OFFER','ANSWER','ICE')),
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_guest_portal_call_signals
        ON guest_portal_call_signals(call_id, id);
    `);
  }
};
