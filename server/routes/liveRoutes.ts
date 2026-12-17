import { Router, type Response } from 'express';
import { getDb } from '../db/database.ts';
import { requireAuth, type AuthedRequest } from '../middleware/auth.ts';
import { getLiveVersion } from '../services/liveVersionService.ts';

/**
 * Live-update polling endpoint (Vercel batch 5):
 * GET /api/live/version -> { version: number }
 *
 * The polling safety net for clients without a healthy WebSocket
 * (always the case on Vercel, where there is no shared socket
 * server; transiently the case locally while a socket reconnects).
 * The marker is the per-property monotonic counter from migration
 * 052, incremented by every broadcast — the DB-backed twin of the
 * in-memory socket push, readable identically from any instance.
 *
 * Auth: any signed-in user of the property. The response reveals
 * only that something changed, never what — no guest data, no
 * money, no counts. Deliberately one PK lookup so a 45 s poll
 * cadence costs negligible Active CPU against the Hobby quota.
 */
export const liveRouter = Router();

liveRouter.get('/live/version', requireAuth, async (req: AuthedRequest, res: Response) => {
  const version = await getLiveVersion(getDb(), req.user!.propertyId);
  res.json({ version });
});
