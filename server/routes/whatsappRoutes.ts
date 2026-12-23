import { Router } from 'express';
import { getDb } from '../db/database.ts';
import {
  requireAuth,
  requirePermission,
  writeAuditLog,
  type AuthedRequest
} from '../middleware/auth.ts';
import {
  WHATSAPP_PLACEHOLDERS,
  WhatsAppError,
  enqueueWhatsApp,
  generatePreArrivalReminders,
  listWhatsAppQueue,
  listWhatsAppTemplates,
  markWhatsAppSent,
  skipWhatsApp,
  updateWhatsAppTemplate,
  type WhatsAppTemplateCode
} from '../services/whatsappQueueService.ts';

/**
 * Guest WhatsApp queue (migration 072). Generation is automatic on
 * booking/checkout events; sending is ALWAYS manual — the desk taps
 * the wa.me link and presses send in WhatsApp himself. No paid API.
 *
 * Permissions: whatsapp.view (queue + templates read),
 * whatsapp.send (mark sent / skip / manual re-send / generate due),
 * whatsapp.templates.manage (edit templates; admin.settings accepted
 * as the settings-page fallback, same pattern as HR settings).
 */
export const whatsappRouter = Router();

function fail(res: any, err: unknown) {
  if (err instanceof WhatsAppError) {
    res.status(err.statusCode).json({ error: err.code, message: err.message });
    return;
  }
  throw err;
}

whatsappRouter.get(
  '/whatsapp/templates',
  requireAuth,
  requirePermission('whatsapp.view', 'whatsapp.templates.manage', 'admin.settings'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const templates = await listWhatsAppTemplates(db, req.user!.propertyId);
    res.json({ templates, placeholders: WHATSAPP_PLACEHOLDERS });
  }
);

whatsappRouter.put(
  '/whatsapp/templates/:code',
  requireAuth,
  requirePermission('whatsapp.templates.manage', 'admin.settings'),
  async (req: AuthedRequest, res) => {
    try {
      const db = getDb();
      const template = await updateWhatsAppTemplate(
        db,
        req.user!.propertyId,
        String(req.params.code),
        { bodyAr: req.body?.bodyAr, isEnabled: req.body?.isEnabled },
        req.user!.id
      );
      await writeAuditLog(db, {
        propertyId: req.user!.propertyId,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'WHATSAPP_TEMPLATE_UPDATED',
        entityType: 'WHATSAPP_TEMPLATE',
        entityId: template.code,
        after: { isEnabled: template.isEnabled }
      });
      res.json({ template });
    } catch (err) {
      fail(res, err);
    }
  }
);

whatsappRouter.get(
  '/whatsapp/queue',
  requireAuth,
  requirePermission('whatsapp.view'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const result = await listWhatsAppQueue(db, req.user!.propertyId, {
      status: String(req.query.status || ''),
      dueOnly: String(req.query.dueOnly || '') === '1',
      limit: Number(req.query.limit || 25),
      offset: Number(req.query.offset || 0)
    });
    res.json(result);
  }
);

/** Idempotent: generate pre-arrival reminders that became due. */
whatsappRouter.post(
  '/whatsapp/queue/generate-due',
  requireAuth,
  requirePermission('whatsapp.send', 'whatsapp.view'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const result = await generatePreArrivalReminders(db, req.user!.propertyId);
    res.json(result);
  }
);

/** Manual (re-)send for one booking + template — explicit desk action. */
whatsappRouter.post(
  '/whatsapp/queue/enqueue',
  requireAuth,
  requirePermission('whatsapp.send'),
  async (req: AuthedRequest, res) => {
    try {
      const bookingId = Number(req.body?.bookingId);
      const templateCode = String(req.body?.templateCode || '') as WhatsAppTemplateCode;
      if (!bookingId || !['BOOKING_CONFIRMATION', 'PRE_ARRIVAL', 'THANK_YOU'].includes(templateCode)) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'حدد الحجز ونوع الرسالة' });
        return;
      }
      const db = getDb();
      const row = await enqueueWhatsApp(db, {
        propertyId: req.user!.propertyId,
        bookingId,
        templateCode,
        userId: req.user!.id,
        forceNew: Boolean(req.body?.forceNew)
      });
      if (!row) {
        res.status(404).json({ error: 'BOOKING_NOT_FOUND', message: 'الحجز غير موجود' });
        return;
      }
      res.json({ row });
    } catch (err) {
      fail(res, err);
    }
  }
);

whatsappRouter.post(
  '/whatsapp/queue/:id/sent',
  requireAuth,
  requirePermission('whatsapp.send'),
  async (req: AuthedRequest, res) => {
    try {
      const db = getDb();
      const row = await markWhatsAppSent(db, req.user!.propertyId, Number(req.params.id), req.user!.id);
      await writeAuditLog(db, {
        propertyId: req.user!.propertyId,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'WHATSAPP_SENT',
        entityType: 'WHATSAPP_QUEUE',
        entityId: row.id,
        after: { bookingId: row.bookingId, templateCode: row.templateCode }
      });
      res.json({ row });
    } catch (err) {
      fail(res, err);
    }
  }
);

whatsappRouter.post(
  '/whatsapp/queue/:id/skip',
  requireAuth,
  requirePermission('whatsapp.send'),
  async (req: AuthedRequest, res) => {
    try {
      const db = getDb();
      const row = await skipWhatsApp(
        db,
        req.user!.propertyId,
        Number(req.params.id),
        String(req.body?.reason || ''),
        req.user!.id
      );
      res.json({ row });
    } catch (err) {
      fail(res, err);
    }
  }
);
