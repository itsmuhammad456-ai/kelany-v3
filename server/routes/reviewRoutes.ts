import { Router, type Request, type Response } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import { requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.ts';
import {
  checkRateLimit,
  getPublicReviewInvite,
  getReviewSettings,
  hashReviewToken,
  issueReviewInvite,
  listGuestReviews,
  listPendingReviewInvites,
  reviewSharePayload,
  revokeReviewInvite,
  saveReviewSettings,
  submitGuestReview
} from '../services/guestReviewService.ts';

/**
 * Guest reviews (تقييمات النزلاء, migration 076).
 *
 * Public (no login — the unguessable, expiring, single-use token in
 * the link is the credential):
 *   GET  /api/public/reviews?token=…       → hotel + first name + categories
 *   POST /api/public/reviews/submit        → { token, overallRating,
 *                                              categories?, comment?, website? }
 * Both are rate-limited per IP (and per token on submit); a second
 * submission for the same stay is a 409, an expired link a 410.
 *
 * Staff (permission-gated):
 *   POST /api/reviews/invites              reviews.invite — issue/rotate
 *                                          link + QR + WhatsApp share
 *   POST /api/reviews/invites/:stayId/revoke  reviews.invite
 *   GET  /api/reviews/pending              reviews.invite (has phones)
 *   GET  /api/reviews                      reviews.view — list + averages
 *   GET  /api/reviews/settings             reviews.view | reviews.invite
 *   PUT  /api/reviews/settings             admin.settings
 */
export const reviewRouter = Router();

function clientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function rateLimited(res: Response, retryAfterSec: number): void {
  res.setHeader('Retry-After', String(retryAfterSec));
  res.status(429).json({
    error: 'REVIEW_RATE_LIMITED',
    message: 'محاولات كتير في وقت قصير — استنى شوية وحاول تاني'
  });
}

/** The origin the guest link must point at (QA 2026-12-28). The
 *  frontend sends its own origin, but it is honoured ONLY when it is
 *  this request's own Host or an origin the operator allowlisted in
 *  KELANY_ALLOWED_ORIGINS (same list as CORS) — otherwise any staff
 *  session (or a forged request) could mint a genuine guest-review
 *  token link pointing at a look-alike site. x-forwarded-proto is
 *  accepted only as plain http/https, and a malformed Host never
 *  reaches the link. */
export function resolveOrigin(req: Request, raw: unknown): string {
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  const host = /^[a-zA-Z0-9.\-]+(:\d{1,5})?$/.test(rawHost) || /^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(rawHost)
    ? rawHost
    : 'localhost';
  const fwdProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
  const proto = fwdProto === 'http' || fwdProto === 'https'
    ? fwdProto
    : req.protocol === 'https'
      ? 'https'
      : 'http';
  if (typeof raw === 'string' && raw.length <= 300) {
    try {
      const u = new URL(raw);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) {
        if (u.host.toLowerCase() === host.toLowerCase()) return u.origin;
        const allowed = (process.env.KELANY_ALLOWED_ORIGINS ?? '')
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean)
          .map((o) => {
            try { return new URL(o).origin; } catch { return o; }
          });
        if (allowed.includes(u.origin)) return u.origin;
      }
    } catch {
      // fall through to Host
    }
  }
  return `${proto}://${host}`;
}

// ---------- public guest page ----------

reviewRouter.get('/public/reviews', async (req: Request, res: Response) => {
  const rl = checkRateLimit('review-public-get', clientIp(req), 60, 5 * 60 * 1000);
  if (!rl.allowed) return rateLimited(res, rl.retryAfterSec);
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const invite = await getPublicReviewInvite(getDb(), token);
  res.json({ ok: true, ...invite });
});

reviewRouter.post('/public/reviews/submit', async (req: Request, res: Response) => {
  const ip = clientIp(req);
  const rlIp = checkRateLimit('review-public-submit-ip', ip, 10, 10 * 60 * 1000);
  if (!rlIp.allowed) return rateLimited(res, rlIp.retryAfterSec);
  const b = (req.body || {}) as Record<string, unknown>;
  const token = typeof b.token === 'string' ? b.token : '';
  const rlToken = checkRateLimit('review-public-submit-token', hashReviewToken(token), 5, 10 * 60 * 1000);
  if (!rlToken.allowed) return rateLimited(res, rlToken.retryAfterSec);
  const result = await withTransaction(async () => {
    const db = getDb();
    return submitGuestReview(
      db,
      token,
      {
        overallRating: b.overallRating,
        categories: (b.categories || {}) as Record<string, unknown>,
        comment: b.comment,
        website: b.website
      },
      ip
    );
  });
  res.status(201).json({ ok: true, ...result });
});

// ---------- staff ----------

reviewRouter.post(
  '/reviews/invites',
  requireAuth,
  requirePermission('reviews.invite'),
  async (req: AuthedRequest, res: Response) => {
    const stayId = Number((req.body || {}).stayId);
    if (!Number.isInteger(stayId) || stayId <= 0) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اختر إقامة غادرت بالفعل لإرسال رابط التقييم' });
      return;
    }
    const pid = req.user!.propertyId;
    const issued = await withTransaction(async () => {
      const db = getDb();
      return issueReviewInvite(db, pid, stayId, req.user!);
    });
    const share = await reviewSharePayload(getDb(), pid, issued, resolveOrigin(req, (req.body || {}).origin));
    res.status(201).json({ ok: true, invite: issued, ...share });
  }
);

reviewRouter.post(
  '/reviews/invites/:stayId/revoke',
  requireAuth,
  requirePermission('reviews.invite'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () => {
      const db = getDb();
      return revokeReviewInvite(db, req.user!.propertyId, Number(req.params.stayId), req.user!);
    });
    res.json({ ok: true, ...result });
  }
);

reviewRouter.get(
  '/reviews/pending',
  requireAuth,
  requirePermission('reviews.invite'),
  async (req: AuthedRequest, res: Response) => {
    const pending = await listPendingReviewInvites(
      getDb(),
      req.user!.propertyId,
      Number(req.query.limit) || 50
    );
    res.json({ ok: true, pending });
  }
);

reviewRouter.get(
  '/reviews',
  requireAuth,
  requirePermission('reviews.view'),
  async (req: AuthedRequest, res: Response) => {
    const result = await listGuestReviews(getDb(), req.user!.propertyId, {
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.pageSize) || 20,
      rating: Number(req.query.rating) || undefined,
      search: typeof req.query.q === 'string' ? req.query.q : undefined
    });
    res.json({ ok: true, ...result });
  }
);

reviewRouter.get(
  '/reviews/settings',
  requireAuth,
  requirePermission('reviews.view', 'reviews.invite'),
  async (req: AuthedRequest, res: Response) => {
    res.json({ ok: true, settings: await getReviewSettings(getDb(), req.user!.propertyId) });
  }
);

reviewRouter.put(
  '/reviews/settings',
  requireAuth,
  requirePermission('admin.settings'),
  async (req: AuthedRequest, res: Response) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const settings = await withTransaction(async () => {
      const db = getDb();
      return saveReviewSettings(db, req.user!.propertyId, req.user!, {
        enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
        inviteDays: b.inviteDays !== undefined ? Number(b.inviteDays) : undefined,
        lowThreshold: b.lowThreshold !== undefined ? Number(b.lowThreshold) : undefined,
        whatsappTemplate: typeof b.whatsappTemplate === 'string' ? b.whatsappTemplate : undefined
      });
    });
    res.json({ ok: true, settings });
  }
);
