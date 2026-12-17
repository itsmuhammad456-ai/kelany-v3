import { Router, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { getDb } from '../db/database.ts';
import { runCronTick } from '../services/cronService.ts';

/**
 * Cron endpoint (Vercel batch 4): GET|POST /api/cron/tick
 *
 * Vercel Cron invokes the path with a GET and, when the CRON_SECRET
 * env var is set on the project, an `Authorization: Bearer
 * <CRON_SECRET>` header. An external pinger (cron-job.org /
 * UptimeRobot) or a manual curl uses the same header. The tick is
 * cadence-agnostic and idempotent (see cronService), so the caller
 * only decides how often due work gets a chance to run.
 *
 * Auth rules — never open:
 * - CRON_SECRET set: the Bearer token must match exactly
 *   (timing-safe compare); missing/wrong -> 401.
 * - CRON_SECRET unset: refuse with 503 CRON_NOT_CONFIGURED,
 *   everywhere. On Vercel that means the operator forgot the env
 *   var; locally it means the endpoint stays shut until a secret is
 *   configured — important because the local server is reachable
 *   through the Cloudflare tunnel, where an open tick would let
 *   anyone with the link trigger digests/push. Local schedulers
 *   (in-process 08:00 timer, login digest catch-up) are unaffected.
 */

export const cronRouter = Router();

function secretMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function handleTick(req: Request, res: Response): Promise<void> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    res.status(503).json({
      error: 'CRON_NOT_CONFIGURED',
      message: 'CRON_SECRET is not set — cron endpoints stay closed until it is configured (see VERCEL-DEPLOY.md).'
    });
    return;
  }
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  if (!token || !secretMatches(token, secret)) {
    res.status(401).json({ error: 'CRON_UNAUTHORIZED', message: 'Missing or wrong cron secret.' });
    return;
  }
  const result = await runCronTick(getDb());
  res.json(result);
}

cronRouter.get('/cron/tick', handleTick);
cronRouter.post('/cron/tick', handleTick);
