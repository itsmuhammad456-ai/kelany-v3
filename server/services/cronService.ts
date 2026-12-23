import type { Db } from '../db/database.ts';
import { runNotificationDigests } from './notificationDigests.ts';
import { autoCheckoutOpenSessions } from './attendanceService.ts';
import { processPushOutbox, type PushSender } from './pushService.ts';
import { processTentativeDeadlines } from './reservationService.ts';
import { ensureScheduledMonthlyOwnerReport } from './ownerReportService.ts';
import { generatePreArrivalReminders } from './whatsappQueueService.ts';
import { runDailyAutoBackup } from './backupService.ts';

/**
 * Cron tick (Vercel batch 4) — the scheduled-work dispatcher for
 * serverless, where no process stays awake to run timers.
 *
 * ONE cadence-agnostic tick instead of per-job endpoints: the caller
 * (Vercel Cron daily on Hobby, the Schedules beta every 15 minutes,
 * an external pinger, or a manual curl) decides how OFTEN; the jobs
 * themselves decide what is DUE, from the Africa/Cairo wall clock —
 * never from the server timezone (Vercel runs UTC) and never from
 * how many times the tick fired. Every job is idempotent, so
 * duplicate calls in the same window send nothing twice:
 *
 * - digests: runNotificationDigests — arrivals / departures /
 *   overdue checkout / deposit unpaid / no-show / FX stale /
 *   collection due+overdue / pending-aging escalation, plus the
 *   08:00 morning-briefing catch-up. Date-scoped dedup keys keep
 *   one row per type per Cairo day, refreshed in place while
 *   unread; the briefing itself is a no-op before 08:00 Cairo, so
 *   a UTC cron schedule that lands at 07:00 Cairo in winter and
 *   08:00 in summer (Egypt DST) can never deliver it early or
 *   twice — worst case it arrives with the first tick at/after
 *   08:00, or with the login catch-up that already exists.
 * - attendance-auto-checkout: closes still-open IN sessions from
 *   previous Cairo days at scheduled shift end. Naturally
 *   idempotent (a closed session's latest event is OUT), and its
 *   notification carries a per-day dedup key.
 * - tentative-deadlines: processTentativeDeadlines — warning once
 *   per deadline, auto-release past it (skipped + manager notified
 *   when money was collected). Runs BEFORE digests/push so its
 *   notifications push in the same invocation. Local mode runs the
 *   same shared function on a 60s timer (server main block).
 * - daily-backup: runDailyAutoBackup (migration 068) — one automatic
 *   JSON snapshot per Africa/Cairo day at/after the configured Cairo
 *   hour, restore-drilled at creation, retention-pruned. Idempotent
 *   by cairo_date; a failure is reported in the tick result and
 *   cron_runs, never silently swallowed.
 * - push-drain: processPushOutbox with its atomic per-row claim —
 *   concurrent or repeated drains never double-send, and urgent-
 *   only routing is unchanged. Runs AFTER digests so notifications
 *   emitted by this same tick push in the same invocation. This
 *   matters serverless: the fire-and-forget setImmediate drain
 *   after emitNotification may be frozen when the instance scales
 *   to zero, leaving rows pending until the next tick.
 *
 * Each job upserts a cron_runs row (migration 051) keyed by the
 * Cairo date window — an observability log ("did it fire today,
 * what did it do"), not the idempotency gate.
 *
 * Local mode is unchanged: the in-process 08:00 scheduler and the
 * login/front-desk digest trigger keep working exactly as before;
 * calling the tick locally is harmless (same dedup keys).
 *
 * The clock is injectable (options.now) so due-window behaviour is
 * testable across Cairo times and the DST boundary.
 */

export interface CronTickPropertyResult {
  propertyId: number;
  /** Africa/Cairo date the jobs evaluated against. */
  cairoDate: string;
  digestsCreated: string[];
  autoCheckoutClosed: number;
  /** Tentative deadline processor outcome (migration 054). */
  tentativeWarned: number[];
  tentativeReleased: number[];
  tentativeBlockedByPayment: number[];
  /** Scheduled owner monthly summary (migration 068): month ensured + created now. */
  ownerReportMonth?: string;
  ownerReportCreated?: boolean;
  /** Guest WhatsApp pre-arrival reminders generated (migration 072). */
  whatsappPreArrivalGenerated: number;
  /** Daily automatic backup outcome (migration 068). */
  backupCreated: boolean;
  backupId?: number;
  backupReason?: string;
  backupError?: string;
  error?: string;
}

export interface CronTickResult {
  ok: boolean;
  /** ISO instant the tick evaluated (injected clock or real now). */
  at: string;
  properties: CronTickPropertyResult[];
  /** Push outbox rows still pending after the drain passes. */
  pushPendingAfter: number;
}

export interface CronTickOptions {
  now?: Date;
  /** Push transport override (tests mock it; production web-push). */
  sender?: PushSender;
}

/** Africa/Cairo calendar date (YYYY-MM-DD) for an instant. */
export function cairoDateOf(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

async function recordRun(
  db: Db,
  propertyId: number,
  job: string,
  windowKey: string,
  detail: string,
  now: Date
): Promise<void> {
  // Observability only — a missing cron_runs table (pre-051 DB) or a
  // logging failure must never fail the job itself.
  try {
    await db
      .prepare(
        `INSERT INTO cron_runs (property_id, job, window_key, detail, run_count, last_run_at)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT (property_id, job, window_key) DO UPDATE
           SET detail = excluded.detail,
               run_count = cron_runs.run_count + 1,
               last_run_at = excluded.last_run_at
         RETURNING property_id`
      )
      .run(propertyId, job, windowKey, detail.slice(0, 500), now.toISOString());
  } catch (err) {
    console.error('[cron] cron_runs log failed:', err instanceof Error ? err.message : err);
  }
}

async function pendingPushCount(db: Db): Promise<number> {
  try {
    const row = (await db
      .prepare(`SELECT COUNT(*) AS cnt FROM push_outbox WHERE status = 'pending'`)
      .get()) as { cnt: number } | undefined;
    return Number(row?.cnt || 0);
  } catch {
    return 0; // push tables missing (pre-038 DB) — nothing to drain
  }
}

export async function runCronTick(db: Db, options: CronTickOptions = {}): Promise<CronTickResult> {
  const now = options.now ?? new Date();
  const cairoDate = cairoDateOf(now);
  const properties: CronTickPropertyResult[] = [];

  const props = (await db
    .prepare('SELECT id FROM properties WHERE is_active = ? ORDER BY id')
    .all(true)) as Array<{ id: number }>;

  for (const p of props) {
    const result: CronTickPropertyResult = {
      propertyId: p.id,
      cairoDate,
      digestsCreated: [],
      autoCheckoutClosed: 0,
      tentativeWarned: [],
      tentativeReleased: [],
      tentativeBlockedByPayment: [],
      whatsappPreArrivalGenerated: 0,
      backupCreated: false
    };
    try {
      const tentative = await processTentativeDeadlines(db, p.id, now);
      result.tentativeWarned = tentative.warned;
      result.tentativeReleased = tentative.released;
      result.tentativeBlockedByPayment = tentative.blockedByPayment;
      await recordRun(
        db, p.id, 'tentative-deadlines', cairoDate,
        `warned:${tentative.warned.length} released:${tentative.released.length} blocked:${tentative.blockedByPayment.length}`,
        now
      );

      const digests = await runNotificationDigests(db, p.id, now);
      result.digestsCreated = digests.created;
      await recordRun(db, p.id, 'digests', cairoDate, digests.created.join(',') || 'none', now);

      // Scheduled owner/partner monthly summary: ensure last month's
      // stored snapshot exists (catch-up + idempotent unique key, so
      // any tick cadence produces exactly one per month).
      try {
        const ownerReport = await ensureScheduledMonthlyOwnerReport(db, p.id, cairoDate);
        result.ownerReportMonth = ownerReport.month;
        result.ownerReportCreated = ownerReport.created;
        await recordRun(
          db, p.id, 'owner-monthly-report', ownerReport.month,
          ownerReport.created ? 'created' : 'already-existed', now
        );
      } catch (err) {
        // Pre-065 DB (table missing) must not fail the whole tick.
        console.error(`[cron] owner monthly report failed for property ${p.id}:`, err instanceof Error ? err.message : err);
      }
      // Guest WhatsApp (migration 072): queue pre-arrival reminders
      // for today/tomorrow arrivals. Dedup-keyed, so repeated ticks
      // generate nothing twice; sending stays manual (wa.me).
      try {
        const wa = await generatePreArrivalReminders(db, p.id, cairoDate);
        result.whatsappPreArrivalGenerated = wa.generated;
        await recordRun(db, p.id, 'whatsapp-pre-arrival', cairoDate, `generated:${wa.generated}`, now);
      } catch (err) {
        console.error('[cron] whatsapp pre-arrival failed:', err instanceof Error ? err.message : err);
      }

      const auto = await autoCheckoutOpenSessions(db, p.id, null, now);
      result.autoCheckoutClosed = auto.closed;
      await recordRun(db, p.id, 'attendance-auto-checkout', cairoDate, `closed:${auto.closed}`, now);

      // Daily automatic backup — isolated try/catch so a backup
      // failure is loud in the result/log but never starves digests
      // or the push drain.
      try {
        const backup = await runDailyAutoBackup(db, p.id, now);
        result.backupCreated = backup.created;
        result.backupId = backup.backupId;
        result.backupReason = backup.reason;
        await recordRun(
          db, p.id, 'daily-backup', cairoDate,
          backup.created
            ? `created:${backup.backupId} pruned:${backup.prunedIds.length}${backup.storageWarningAr ? ' storage:db-fallback' : ''}`
            : `skipped:${backup.reason}`,
          now
        );
      } catch (err) {
        result.backupError = err instanceof Error ? err.message : String(err);
        console.error(`[cron] daily backup failed for property ${p.id}:`, result.backupError);
        await recordRun(db, p.id, 'daily-backup', cairoDate, `failed:${result.backupError}`, now);
      }
    } catch (err) {
      // One property failing must not starve the others or the drain.
      result.error = err instanceof Error ? err.message : String(err);
      console.error(`[cron] tick failed for property ${p.id}:`, result.error);
    }
    properties.push(result);
  }

  // Drain AFTER digests so this tick's own urgent notifications push
  // in the same invocation. processPushOutbox takes 50 rows a pass;
  // loop while rows remain, bounded so a huge backlog cannot eat
  // the whole function duration (the rest drains next tick).
  let pushPendingAfter = await pendingPushCount(db);
  for (let pass = 0; pass < 10 && pushPendingAfter > 0; pass++) {
    await processPushOutbox(db, options.sender);
    const remaining = await pendingPushCount(db);
    if (remaining >= pushPendingAfter) {
      pushPendingAfter = remaining;
      break; // no progress (e.g. all rows claimed elsewhere) — stop
    }
    pushPendingAfter = remaining;
  }
  for (const p of props) {
    await recordRun(db, p.id, 'push-drain', cairoDate, `pending-after:${pushPendingAfter}`, now);
  }

  return {
    ok: properties.every((r) => !r.error && !r.backupError),
    at: now.toISOString(),
    properties,
    pushPendingAfter
  };
}
