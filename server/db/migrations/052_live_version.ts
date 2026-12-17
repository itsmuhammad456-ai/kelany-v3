import type { Migration } from '../connection.ts';

/**
 * Migration 052 — live_version (Vercel batch 5: live updates without a
 * shared WebSocket server).
 *
 * One row per property holding a monotonic change counter. Every
 * broadcastEvent / broadcastNotification (the same calls that push to
 * local WebSocket clients) increments it, so the counter is the
 * DB-backed twin of the in-memory broadcast: any serverless instance
 * can read the same value, and a client whose WebSocket is down (on
 * Vercel there is no shared socket server at all) polls
 * GET /api/live/version and resyncs when the number moves.
 *
 * The counter only ever increases; it carries no payload, no guest
 * data, no money — just "something in this property changed".
 *
 * Idempotent: CREATE TABLE IF NOT EXISTS. Safe to re-run.
 * No money moves in this migration.
 */
export const migration052: Migration = {
  id: '052',
  name: 'live_version',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS live_version (
        property_id INTEGER PRIMARY KEY REFERENCES properties(id),
        version INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
  }
};
