import { Router } from 'express';
import { getDb } from '../db/database.ts';
import { type AuthedRequest, requireAuth, requirePermission, writeArabicAuditLog } from '../middleware/auth.ts';
import {
  createSeasonalRule,
  deleteSeasonalRule,
  listSeasonalRules,
  seasonalRuleLabelAr,
  updateSeasonalRule
} from '../services/seasonalRateService.ts';

/**
 * Seasonal rates & offers (الأسعار الموسمية والعروض, migration 073).
 *
 * Writing rules is a Settings act: admin.settings only, audited in
 * Arabic, and the response carries overlap warnings (never a block —
 * specific > priority > narrower > newest decides the winner).
 * Reading is also open to reservations.view so the desk can see which
 * offer is live; the booking wizard itself needs no list call — the
 * per-night breakdown rides on POST /reservations/calculate.
 * Rule edits never reprice existing bookings (amounts frozen on the
 * stay at creation).
 */
export const seasonalRouter = Router();

seasonalRouter.get(
  '/settings/seasonal-rates',
  requireAuth,
  requirePermission('admin.settings', 'reservations.view'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const pid = req.user!.propertyId;
    const rules = await listSeasonalRules(db, pid);
    const roomTypes = await db
      .prepare('SELECT id, code, name_ar, name_en, base_rate FROM room_types WHERE property_id = ? ORDER BY id ASC')
      .all(pid);
    res.json({ rules, roomTypes });
  }
);

seasonalRouter.post(
  '/settings/seasonal-rates',
  requireAuth,
  requirePermission('admin.settings'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const pid = req.user!.propertyId;
    const { rule, warnings } = await createSeasonalRule(db, pid, req.body || {}, req.user!.id);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'SEASONAL_RATE_CREATED',
      entityType: 'SEASONAL_RATE',
      entityId: rule.id,
      entityLabel: rule.name_ar,
      messageAr: `تم إنشاء قاعدة موسمية: ${seasonalRuleLabelAr(rule)} من ${rule.start_date} إلى ${rule.end_date}${rule.room_type_name_ar ? ` (${rule.room_type_name_ar})` : ' (كل أنواع الغرف)'} — تطبق على الحجوزات الجديدة فقط`
    });
    res.status(201).json({ rule, warnings });
  }
);

seasonalRouter.patch(
  '/settings/seasonal-rates/:id',
  requireAuth,
  requirePermission('admin.settings'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const pid = req.user!.propertyId;
    const { rule, warnings } = await updateSeasonalRule(db, pid, Number(req.params.id), req.body || {});
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'SEASONAL_RATE_UPDATED',
      entityType: 'SEASONAL_RATE',
      entityId: rule.id,
      entityLabel: rule.name_ar,
      messageAr: `تم تعديل قاعدة موسمية: ${seasonalRuleLabelAr(rule)} من ${rule.start_date} إلى ${rule.end_date} — الحجوزات القائمة لا تتغير`
    });
    res.json({ rule, warnings });
  }
);

seasonalRouter.delete(
  '/settings/seasonal-rates/:id',
  requireAuth,
  requirePermission('admin.settings'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const pid = req.user!.propertyId;
    const old = await deleteSeasonalRule(db, pid, Number(req.params.id));
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'SEASONAL_RATE_DELETED',
      entityType: 'SEASONAL_RATE',
      entityId: old.id,
      entityLabel: old.name_ar,
      messageAr: `تم حذف قاعدة موسمية: ${seasonalRuleLabelAr(old)} — الحجوزات القائمة لا تتغير`
    });
    res.json({ ok: true });
  }
);
