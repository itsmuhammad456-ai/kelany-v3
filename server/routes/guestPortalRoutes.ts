import { Router, type Request, type Response } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import { requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.ts';
import { checkRateLimit, hashReviewToken } from '../services/guestReviewService.ts';
import { resolveOrigin } from './reviewRoutes.ts';
import {
  cancelPortalRequest,
  createPortalRequest,
  createPortalService,
  deletePortalService,
  listPortalAlerts,
  listPortalCatalog,
  reorderPortalServices,
  updatePortalService,
  getPortalGuideSettings,
  getPublicPortal,
  issuePortalLink,
  listPortalRequests,
  listPortalStays,
  portalSharePayload,
  revokePortalLink,
  savePortalGuideSettings,
  updatePortalRequestStatus
} from '../services/guestPortalService.ts';
import {
  answerGuestCall,
  guestCallSignal,
  guestCallState,
  guestEndCall,
  listRingingCalls,
  rejectGuestCall,
  staffCallSignal,
  staffCallState,
  staffEndCall,
  startGuestCall
} from '../services/guestCallService.ts';

/**
 * Guest service portal (بوابة خدمات النزيل بالـQR, migration 088).
 *
 * Public (no login — the per-stay token is the credential, dies at
 * checkout):
 *   GET  /api/public/guest-portal?token=…
 *   POST /api/public/guest-portal/requests
 *   POST /api/public/guest-portal/requests/:id/cancel
 * Rate-limited per IP and per token; SOS has its own tighter bucket.
 *
 * Voice call (migration 090, WebRTC signalling through this server):
 *   POST /api/public/guest-portal/call                 start (ring)
 *   GET  /api/public/guest-portal/call/:id?token=&after=  state+signals
 *   POST /api/public/guest-portal/call/:id/signal      SDP/ICE
 *   POST /api/public/guest-portal/call/:id/end         cancel/end
 *   GET  /api/guest-portal/calls/ringing               staff alert poll
 *   POST /api/guest-portal/calls/:id/answer|reject|end|signal
 *   GET  /api/guest-portal/calls/:id?after=            state+signals
 *
 * Staff:
 *   GET  /api/guest-portal/requests        guest_portal.view (dept-scoped)
 *   POST /api/guest-portal/requests/:id/status  guest_portal.manage
 *   GET  /api/guest-portal/stays           guest_portal.issue
 *   POST /api/guest-portal/tokens          guest_portal.issue (QR+WhatsApp)
 *   POST /api/guest-portal/tokens/:stayId/revoke  guest_portal.issue
 *   GET  /api/guest-portal/guide-settings  guest_portal.view
 *   PUT  /api/guest-portal/guide-settings  admin.settings
 */
export const guestPortalRouter = Router();

function clientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function rateLimited(res: Response, retryAfterSec: number): void {
  res.setHeader('Retry-After', String(retryAfterSec));
  res.status(429).json({
    error: 'PORTAL_RATE_LIMITED',
    message: 'طلبات كتير في وقت قصير — استنى دقيقة وحاول تاني، أو كلم الاستقبال'
  });
}

// ---------- public guest page ----------

guestPortalRouter.get('/public/guest-portal', async (req: Request, res: Response) => {
  const rl = checkRateLimit('portal-public-get', clientIp(req), 120, 5 * 60 * 1000);
  if (!rl.allowed) return rateLimited(res, rl.retryAfterSec);
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const portal = await getPublicPortal(getDb(), token);
  res.json({ ok: true, ...portal });
});

guestPortalRouter.post('/public/guest-portal/requests', async (req: Request, res: Response) => {
  const ip = clientIp(req);
  const b = (req.body || {}) as Record<string, unknown>;
  const token = typeof b.token === 'string' ? b.token : '';
  const isSos = typeof b.type === 'string' && b.type.trim().toUpperCase() === 'SOS';
  const rlIp = checkRateLimit('portal-public-post-ip', ip, 30, 10 * 60 * 1000);
  if (!rlIp.allowed) return rateLimited(res, rlIp.retryAfterSec);
  const rlToken = checkRateLimit(
    isSos ? 'portal-public-sos-token' : 'portal-public-post-token',
    hashReviewToken(token),
    isSos ? 3 : 20,
    10 * 60 * 1000
  );
  if (!rlToken.allowed) return rateLimited(res, rlToken.retryAfterSec);
  const result = await withTransaction(async () => {
    return createPortalRequest(getDb(), token, {
      type: b.type,
      serviceId: b.serviceId,
      details: b.details,
      location: b.location,
      quantity: b.quantity,
      scheduledAt: b.scheduledAt,
      items: b.items
    });
  });
  res.status(201).json({ ok: true, ...result });
});

guestPortalRouter.post('/public/guest-portal/requests/:id/cancel', async (req: Request, res: Response) => {
  const rl = checkRateLimit('portal-public-cancel-ip', clientIp(req), 30, 10 * 60 * 1000);
  if (!rl.allowed) return rateLimited(res, rl.retryAfterSec);
  const b = (req.body || {}) as Record<string, unknown>;
  const token = typeof b.token === 'string' ? b.token : '';
  const result = await withTransaction(async () => {
    return cancelPortalRequest(getDb(), token, Number(req.params.id));
  });
  res.json({ ok: true, ...result });
});

// ---------- staff ----------

guestPortalRouter.get(
  '/guest-portal/requests',
  requireAuth,
  requirePermission('guest_portal.view'),
  async (req: AuthedRequest, res: Response) => {
    const result = await listPortalRequests(getDb(), req.user!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      department: typeof req.query.department === 'string' ? req.query.department : undefined
    });
    res.json({ ok: true, ...result });
  }
);

// Unreceived requests for the caller's own department(s) — feeds the
// alert window + sound + nav counter (polled ~10 s, kept tiny).
guestPortalRouter.get(
  '/guest-portal/alerts',
  requireAuth,
  requirePermission('guest_portal.view'),
  async (req: AuthedRequest, res: Response) => {
    res.json({ ok: true, ...(await listPortalAlerts(getDb(), req.user!)) });
  }
);

guestPortalRouter.post(
  '/guest-portal/requests/:id/status',
  requireAuth,
  requirePermission('guest_portal.manage'),
  async (req: AuthedRequest, res: Response) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const result = await withTransaction(async () => {
      return updatePortalRequestStatus(getDb(), req.user!, Number(req.params.id), b.status, b.note);
    });
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.get(
  '/guest-portal/stays',
  requireAuth,
  requirePermission('guest_portal.issue'),
  async (req: AuthedRequest, res: Response) => {
    res.json({ ok: true, stays: await listPortalStays(getDb(), req.user!.propertyId) });
  }
);

guestPortalRouter.post(
  '/guest-portal/tokens',
  requireAuth,
  requirePermission('guest_portal.issue'),
  async (req: AuthedRequest, res: Response) => {
    const stayId = Number((req.body || {}).stayId);
    if (!Number.isInteger(stayId) || stayId <= 0) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اختر إقامة مقيمة حاليًا لإصدار رابط البوابة' });
      return;
    }
    const issued = await withTransaction(async () => {
      return issuePortalLink(getDb(), req.user!.propertyId, stayId, req.user!);
    });
    const share = await portalSharePayload(
      getDb(),
      req.user!.propertyId,
      issued,
      resolveOrigin(req, (req.body || {}).origin)
    );
    res.status(201).json({
      ok: true,
      stayId: issued.stayId,
      roomNumber: issued.roomNumber,
      guestName: issued.guestName,
      expiresAt: issued.expiresAt,
      ...share
    });
  }
);

guestPortalRouter.post(
  '/guest-portal/tokens/:stayId/revoke',
  requireAuth,
  requirePermission('guest_portal.issue'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () => {
      return revokePortalLink(getDb(), req.user!.propertyId, Number(req.params.stayId), req.user!);
    });
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.get(
  '/guest-portal/guide-settings',
  requireAuth,
  requirePermission('guest_portal.view'),
  async (req: AuthedRequest, res: Response) => {
    const settings = await getPortalGuideSettings(getDb(), req.user!.propertyId);
    // QA28 roles: guide text is staff-wide, the Wi-Fi password is not —
    // housekeeping/maintenance/buffet handle requests, reception
    // answers guest Wi-Fi questions.
    const canWifi = ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST'].includes(req.user!.roleCode)
      || (req.user!.permissions || []).includes('admin.settings');
    res.json({ ok: true, settings: canWifi ? settings : { ...settings, wifiPassword: '' } });
  }
);

guestPortalRouter.put(
  '/guest-portal/guide-settings',
  requireAuth,
  requirePermission('admin.settings'),
  async (req: AuthedRequest, res: Response) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const pick = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : undefined);
    const settings = await withTransaction(async () => {
      return savePortalGuideSettings(getDb(), req.user!.propertyId, req.user!, {
        wifiName: pick('wifiName'),
        wifiPassword: pick('wifiPassword'),
        buffetTimes: pick('buffetTimes'),
        frontDeskPhone: pick('frontDeskPhone'),
        infoAr: pick('infoAr'),
        infoEn: pick('infoEn')
      });
    });
    res.json({ ok: true, settings });
  }
);

// ---------- service catalog (manager only) ----------

guestPortalRouter.get(
  '/guest-portal/services',
  requireAuth,
  requirePermission('guest_portal.catalog'),
  async (req: AuthedRequest, res: Response) => {
    res.json({ ok: true, services: await listPortalCatalog(getDb(), req.user!.propertyId) });
  }
);

guestPortalRouter.post(
  '/guest-portal/services',
  requireAuth,
  requirePermission('guest_portal.catalog'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () =>
      createPortalService(getDb(), req.user!, (req.body || {}) as Record<string, unknown>));
    res.status(201).json({ ok: true, ...result });
  }
);

guestPortalRouter.put(
  '/guest-portal/services/order',
  requireAuth,
  requirePermission('guest_portal.catalog'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () =>
      reorderPortalServices(getDb(), req.user!, (req.body || {}).ids));
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.put(
  '/guest-portal/services/:id',
  requireAuth,
  requirePermission('guest_portal.catalog'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () =>
      updatePortalService(getDb(), req.user!, Number(req.params.id), (req.body || {}) as Record<string, unknown>));
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.delete(
  '/guest-portal/services/:id',
  requireAuth,
  requirePermission('guest_portal.catalog'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () =>
      deletePortalService(getDb(), req.user!, Number(req.params.id)));
    res.json({ ok: true, ...result });
  }
);

// ---------- voice call: guest side ----------

guestPortalRouter.post('/public/guest-portal/call', async (req: Request, res: Response) => {
  const b = (req.body || {}) as Record<string, unknown>;
  const token = typeof b.token === 'string' ? b.token : '';
  const rlIp = checkRateLimit('portal-call-start-ip', clientIp(req), 20, 10 * 60 * 1000);
  if (!rlIp.allowed) return rateLimited(res, rlIp.retryAfterSec);
  const rlToken = checkRateLimit('portal-call-start-token', hashReviewToken(token), 8, 10 * 60 * 1000);
  if (!rlToken.allowed) return rateLimited(res, rlToken.retryAfterSec);
  const result = await withTransaction(async () => startGuestCall(getDb(), token));
  res.status(201).json({ ok: true, ...result });
});

guestPortalRouter.get('/public/guest-portal/call/:id', async (req: Request, res: Response) => {
  const rl = checkRateLimit('portal-call-poll-ip', clientIp(req), 600, 5 * 60 * 1000);
  if (!rl.allowed) return rateLimited(res, rl.retryAfterSec);
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const after = Number(req.query.after || 0);
  const result = await withTransaction(async () =>
    guestCallState(getDb(), token, Number(req.params.id), after));
  res.json({ ok: true, ...result });
});

guestPortalRouter.post('/public/guest-portal/call/:id/signal', async (req: Request, res: Response) => {
  const rl = checkRateLimit('portal-call-signal-ip', clientIp(req), 600, 5 * 60 * 1000);
  if (!rl.allowed) return rateLimited(res, rl.retryAfterSec);
  const b = (req.body || {}) as Record<string, unknown>;
  const token = typeof b.token === 'string' ? b.token : '';
  const result = await withTransaction(async () =>
    guestCallSignal(getDb(), token, Number(req.params.id), b.kind, b.payload));
  res.json({ ok: true, ...result });
});

guestPortalRouter.post('/public/guest-portal/call/:id/end', async (req: Request, res: Response) => {
  const b = (req.body || {}) as Record<string, unknown>;
  const token = typeof b.token === 'string' ? b.token : '';
  const result = await withTransaction(async () =>
    guestEndCall(getDb(), token, Number(req.params.id)));
  res.json({ ok: true, ...result });
});

// ---------- voice call: staff side ----------

guestPortalRouter.get(
  '/guest-portal/calls/ringing',
  requireAuth,
  requirePermission('guest_portal.view'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () => listRingingCalls(getDb(), req.user!));
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.get(
  '/guest-portal/calls/:id',
  requireAuth,
  requirePermission('guest_portal.view'),
  async (req: AuthedRequest, res: Response) => {
    const after = Number(req.query.after || 0);
    const result = await withTransaction(async () =>
      staffCallState(getDb(), req.user!, Number(req.params.id), after));
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.post(
  '/guest-portal/calls/:id/answer',
  requireAuth,
  requirePermission('guest_portal.manage'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () =>
      answerGuestCall(getDb(), req.user!, Number(req.params.id)));
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.post(
  '/guest-portal/calls/:id/reject',
  requireAuth,
  requirePermission('guest_portal.manage'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () =>
      rejectGuestCall(getDb(), req.user!, Number(req.params.id)));
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.post(
  '/guest-portal/calls/:id/end',
  requireAuth,
  requirePermission('guest_portal.manage'),
  async (req: AuthedRequest, res: Response) => {
    const result = await withTransaction(async () =>
      staffEndCall(getDb(), req.user!, Number(req.params.id)));
    res.json({ ok: true, ...result });
  }
);

guestPortalRouter.post(
  '/guest-portal/calls/:id/signal',
  requireAuth,
  requirePermission('guest_portal.manage'),
  async (req: AuthedRequest, res: Response) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const result = await withTransaction(async () =>
      staffCallSignal(getDb(), req.user!, Number(req.params.id), b.kind, b.payload));
    res.json({ ok: true, ...result });
  }
);
