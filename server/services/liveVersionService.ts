import { getDb, runOutsideTransaction, type Db } from '../db/database.ts';

/**
 * DB-backed live-update change marker (Vercel batch 5).
 *
 * Local mode pushes events over a real WebSocket server whose client
 * set lives in one process's memory. On Vercel Functions there is no
 * shared socket server: instances don't share memory, so an event
 * emitted on instance A could never reach a client connected to
 * instance B — a socket there would look connected while silently
 * going stale, which is worse than no socket. Holding sockets open
 * would also pin 2 GB instances provisioned (360 GB-hours/month
 * Hobby quota = ~180 instance-hours; one always-connected reception
 * tab burns it in about a week).
 *
 * So serverless live updates are honest polling: every broadcast
 * (the exact calls that push to local sockets) also increments a
 * per-property counter in the DB (migration 052). Any instance reads
 * the same value; a client with no healthy WebSocket polls
 * GET /api/live/version and resyncs when the number moves. Local
 * mode is unchanged — sockets stay instant, and the counter simply
 * also moves (one tiny upsert per broadcast).
 *
 * The upsert syntax is identical on SQLite (>= 3.24) and Postgres.
 * updated_at is bound from JS so no dialect datetime function is
 * involved.
 */

export async function bumpLiveVersion(propertyId: number): Promise<void> {
  // Outside the caller's transaction, always: broadcasts fire
  // mid-transaction (e.g. employee creation broadcasts, then reads
  // the row back), and a failed bump on the transaction client
  // would abort the whole transaction — every later statement
  // throwing 25P02. The marker is a side channel; it must never
  // share fate with the mutation. Explicit RETURNING property_id:
  // live_version has no id column.
  await runOutsideTransaction(async () => {
    const db = getDb();
    await db
      .prepare(
        `INSERT INTO live_version (property_id, version, updated_at)
         VALUES (?, 1, ?)
         ON CONFLICT(property_id) DO UPDATE
           SET version = live_version.version + 1,
               updated_at = excluded.updated_at
         RETURNING property_id`
      )
      .run(propertyId, new Date().toISOString());
  });
}

/**
 * Fire-and-forget variant for the broadcast path: a marker failure
 * must never break the mutation that triggered the broadcast. The
 * worst case of a lost bump is one poll interval of extra staleness
 * for socket-less clients; local socket clients already got the
 * event directly.
 */
export function bumpLiveVersionQuietly(propertyId: number): void {
  try {
    bumpLiveVersion(propertyId).catch(() => {
      // swallow: see above
    });
  } catch {
    // getDb() before init (unit tests, early boot) — nothing to bump.
  }
}

export async function getLiveVersion(db: Db, propertyId: number): Promise<number> {
  const row = (await db
    .prepare('SELECT version FROM live_version WHERE property_id = ?')
    .get(propertyId)) as { version: number | string } | undefined;
  if (!row) return 0;
  // Postgres bigint may arrive as string depending on the driver path.
  const n = Number(row.version);
  return Number.isFinite(n) ? n : 0;
}
