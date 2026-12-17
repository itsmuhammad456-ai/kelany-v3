import type { Migration } from '../connection.ts';

/**
 * Migration 051 — cron_runs (Vercel batch 4: scheduled work via cron
 * endpoints).
 *
 * One row per (property, job, window) recording the last time a
 * scheduled job ran for that window — e.g. job 'digests', window
 * '2026-12-17' (the Africa/Cairo date). The cron tick upserts the
 * row on every invocation, so the table answers "did the 08:00 job
 * actually fire today, and what did it do?" from the DB alone.
 *
 * This table is an observability log, NOT the idempotency gate:
 * duplicate prevention already lives in the jobs themselves
 * (date-scoped notification dedup keys, pending-aging once-per-
 * request rows, atomic push-outbox claims, attendance auto-checkout
 * closing only still-open sessions). The tick therefore stays
 * correct at any cadence — daily Hobby cron, 15-minute Schedules
 * beta, an external pinger, or a manual call — and re-running a
 * window refreshes this row instead of duplicating effects.
 *
 * detail is a short machine summary (counts / type codes only —
 * never guest names, salaries or money figures beyond what the
 * notifications themselves already carry).
 *
 * Idempotent: CREATE TABLE / INDEX IF NOT EXISTS. Safe to re-run.
 * No money moves in this migration.
 */
export const migration051: Migration = {
  id: '051',
  name: 'cron_runs',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cron_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        job TEXT NOT NULL,
        window_key TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        run_count INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (property_id, job, window_key)
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cron_runs_property_job
        ON cron_runs(property_id, job, last_run_at)
    `);
  }
};
