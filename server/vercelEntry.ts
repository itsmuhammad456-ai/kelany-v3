import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Express } from 'express';
import { createApp, createAppAsync } from './index.ts';
import { warmOcrEngines } from './services/ocrService.ts';

/**
 * Vercel serverless entry (batch 1 of the Vercel adaptation).
 *
 * vercel.json rewrites every /api/* request to this function; the
 * Express app's own router does the real dispatching, exactly as on
 * the always-on server. There is NO listen() here and NO timer:
 * scheduled work (morning briefing, digests, collection reminders,
 * push outbox drain) runs through the CRON_SECRET-gated,
 * idempotent GET|POST /api/cron/tick endpoint (batch 4, see
 * server/services/cronService.ts and the crons entry in
 * vercel.json), and live updates degrade to honest polling
 * (batch 5): no WebSocket is wired here because instances don't
 * share memory — a socket would look connected while silently
 * going stale, and holding one open pins a 2 GB instance against
 * the 360 GB-hours/month Hobby quota. Instead every broadcast
 * increments a DB counter (migration 052) and socket-less clients
 * poll GET /api/live/version every 45 s, resyncing when it moves.
 * Local mode is untouched: `npm start`
 * still listens on PORT (3001) with WebSocket + in-process
 * schedulers, SQLite or Postgres by DATABASE_URL.
 *
 * The app is built lazily on the first request and cached on the
 * module, so a warm instance reuses it (and its small pg pool);
 * a cold instance pays DB init + migrations once. Migrations are
 * idempotent no-ops on an already-migrated database.
 *
 * On Vercel, DATABASE_URL (Supabase Postgres) is mandatory: the
 * filesystem is read-only/ephemeral, so a local SQLite file could
 * neither persist nor be shared between instances. Missing it is a
 * configuration error answered with a clear 500, not a crash loop.
 * Outside Vercel (smoke tests, local parity checks) the handler
 * falls back to the same SQLite boot as `npm start`.
 */

let appPromise: Promise<Express> | null = null;

function getApp(): Promise<Express> {
  if (!appPromise) {
    // OCR warm-up (2026-12-23): on a cold instance, load the OCR
    // engines in the background alongside DB init so the first scan
    // does not pay model/worker load inside its wait. Fire-and-forget;
    // a warm-up failure is logged and the first scan retries lazily.
    warmOcrEngines();
    appPromise = (async () => {
      if (process.env.DATABASE_URL) {
        return createAppAsync();
      }
      if (process.env.VERCEL) {
        throw new Error(
          'DATABASE_URL is not configured on Vercel — set it to the Supabase Postgres connection string (see VERCEL-DEPLOY.md).'
        );
      }
      return createApp();
    })();
    // A failed cold start must not poison the instance forever:
    // drop the cached promise so the next request retries init.
    appPromise.catch(() => {
      appPromise = null;
    });
  }
  return appPromise;
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  try {
    const app = await getApp();
    app(req, res);
  } catch (err) {
    console.error('[Kelany HMS] Serverless init failed:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          error: 'SERVERLESS_INIT_FAILED',
          message: err instanceof Error ? err.message : 'Server initialization failed',
        })
      );
    }
  }
}
