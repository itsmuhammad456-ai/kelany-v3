import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, withTransaction } from '../db/connection.ts';
import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, writeAuditLog } from '../middleware/auth.ts';
import {
  calculateStayPricing,
  calculateWholeSuitePricing,
  bulkGroupCheckIn,
  bulkGroupCheckOut,
  cancelGroup,
  cancelStay,
  checkInStay,
  markStayNoShow,
  checkOutStay,
  createBooking,
  effectiveStayRange,
  getAvailableRooms,
  getBookingBuffetSummary,
  getBookingFinancialSummary,
  getBookingServicesSummary,
  getGroupFinancialSummary,
  getPolicyCancellationFee,
  getSuiteAvailability,
  getSuiteChildren,
  getSuiteWithChildren,
  previewBookingEdit,
  ReservationError,
  splitSuiteRate,
  syncBookingStatus,
  syncGroupStatus,
  updateBooking,
  updateStayDatesOrRoom
} from '../services/reservationService.ts';
import { ACTIVE_CURRENCIES, getBaseCurrency, getExchangeRate, getFxStaleHours, getHalfDayPercent, halfDayAmount, sumInBaseCurrency, getStoredRate, storedRateOrNull } from '../services/fxService.ts';
import {
  COLLECTION_FREQUENCY_OPTIONS,
  collectionFrequencyLabel,
  computeCollections,
  getCollectionReminderFrequency,
  getWindowState,
  recordWindowShown,
  todayInPropertyTimezone
} from '../services/collectionService.ts';
import { createApprovalRequest } from '../services/approvalService.ts';
import {
  computeExchangeQuote,
  exchangeSides,
  executeExchangeTransfer,
  getExchangeOrThrow,
  nextExchangeNumber,
  resolveExchangeContainers,
  serializeExchange
} from '../services/currencyExchangeService.ts';
import { getBoxIdByDepartment, getPortionBalance, resolveCashTarget } from '../services/cashContainerService.ts';
import { writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError, nextSequenceNumber } from '../services/accountingService.ts';
import { runDocumentOcr, OcrEngineError } from '../services/ocrService.ts';
import { PreprocessError } from '../services/ocrPreprocess.ts';
import { detectImageFormat } from '../services/ocrUploadValidation.ts';
import { broadcastEvent } from '../ws.ts';
import { emitNotification } from '../services/notificationService.ts';
import { createPaymentRecord, resolvePaymentFx } from './financeRoutes.ts';
import { getGuestCreditBalance } from '../services/guestCreditService.ts';

const uploadDir = path.resolve(process.env.KELANY_UPLOAD_DIR || './data/uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  dest: path.join(uploadDir, 'ocr'),
  limits: { fileSize: 10 * 1024 * 1024 },
  // Images only. HEIC (iPhone default) is rejected with a clear message —
  // this build cannot decode it server-side; the user retakes as JPEG/PNG.
  fileFilter: (req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      (req as unknown as Record<string, unknown>).ocrRejectedFile = true;
      cb(null, false);
    }
  }
});

export const pmsRouter = Router();

/**
 * Resolve the base→booking FX rate for pricing a booking (creation,
 * wizard quote, edit, preview). Room/suite rates live in the hotel base
 * currency; a booking in another currency converts them at the live
 * rate — never by copying base-currency numbers 1:1 under a foreign
 * label (a USD booking used to store 1,800 EGP as 1,800 USD). Unknown
 * rate (no live rate, no stored rate) blocks the operation: pricing
 * blind would silently misstate the total. A stale rate blocks too
 * unless the caller confirmed it — mirroring resolvePaymentFx.
 */
async function resolveBookingFxRate(
  db: ReturnType<typeof getDb>,
  propertyId: number,
  currency: string | undefined,
  staleRateConfirmed?: boolean
): Promise<number> {
  const base = getBaseCurrency(db, propertyId);
  const cur = String(currency || base).toUpperCase();
  if (cur === base) return 1;
  const fx = await getExchangeRate(db, propertyId, base, cur);
  if (!fx.rate) {
    throw new AccountingError(
      'FX_RATE_UNKNOWN',
      `تعذر الحصول على سعر صرف ${base} إلى ${cur} لتسعير الحجز — تحقق من الاتصال أو حدّث الأسعار`
    );
  }
  if (fx.stale && !staleRateConfirmed) {
    throw new AccountingError(
      'FX_RATE_STALE',
      `سعر صرف ${base} إلى ${cur} قديم (منذ ${fx.staleHours ?? '?'} ساعة، والحد المسموح ${getFxStaleHours(db, propertyId)} ساعة) — أكّد استخدام السعر القديم أو حدّثه قبل المتابعة`,
      409
    );
  }
  return fx.rate;
}

// ===== ROOMS & PROPERTY STRUCTURE =====
pmsRouter.get('/rooms/meta', requireAuth, requirePermission('rooms.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const buildings = db.prepare('SELECT * FROM buildings WHERE property_id = ?').all(pid);
  const floors = db.prepare('SELECT * FROM floors WHERE property_id = ? ORDER BY building_id, floor_number').all(pid);
  const roomTypes = db.prepare(
    `SELECT rt.*, (SELECT COUNT(*) FROM rooms r WHERE r.room_type_id = rt.id AND r.property_id = ? AND r.is_active = 1) AS rooms_count
     FROM room_types rt WHERE rt.property_id = ?`
  ).all(pid, pid);
  const ratePlans = db.prepare('SELECT * FROM rate_plans WHERE property_id = ? AND is_active = 1').all(pid);
  const bookingSources = db.prepare('SELECT * FROM booking_sources WHERE property_id = ? AND is_active = 1').all(pid);
  const corporateAccounts = db.prepare('SELECT * FROM corporate_accounts WHERE property_id = ? AND is_active = 1').all(pid);
  const roomStats = db.prepare(
    `SELECT status, COUNT(*) AS c FROM rooms WHERE property_id = ? AND is_active = 1 GROUP BY status`
  ).all(pid);
  res.json({ buildings, floors, roomTypes, ratePlans, bookingSources, corporateAccounts, roomStats });
});

pmsRouter.get('/rooms', requireAuth, requirePermission('rooms.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const rooms = db
    .prepare(
      `SELECT r.*, rt.code AS room_type_code, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.base_rate, COALESCE(r.base_rate_override, rt.base_rate) AS effective_rate,
              rt.max_adults, rt.max_children,
              b.name_ar AS building_name_ar, b.name_en AS building_name_en,
              f.name_ar AS floor_name_ar, f.name_en AS floor_name_en,
              (SELECT g.full_name_ar || ' (' || bk.booking_number || ')'
               FROM stays s
               JOIN bookings bk ON bk.id = s.booking_id
               JOIN guests g ON g.id = bk.primary_guest_id
               WHERE s.room_id = r.id AND s.status = 'CHECKED_IN' LIMIT 1) AS current_guest_info
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN buildings b ON b.id = r.building_id
       JOIN floors f ON f.id = r.floor_id
       WHERE r.property_id = ? AND r.is_active = 1
       ORDER BY r.room_number ASC`
    )
    .all(pid);
  res.json({ rooms });
});

pmsRouter.post('/rooms', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { buildingId, floorId, roomTypeId, roomNumber, baseRateOverride, notes, bathroomType } = req.body || {};
  if (!buildingId || !floorId || !roomTypeId || !roomNumber) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Missing required room fields' });
    return;
  }
  const bt = ['PRIVATE', 'SHARED', 'EXTERNAL'].includes(String(bathroomType || '')) ? String(bathroomType) : 'PRIVATE';
  const r = db
    .prepare(
      `INSERT INTO rooms (property_id, building_id, floor_id, room_type_id, room_number, base_rate_override, notes, bathroom_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(pid, Number(buildingId), Number(floorId), Number(roomTypeId), String(roomNumber).trim(), baseRateOverride ?? null, notes || '', bt);
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId: Number(r.lastInsertRowid) });
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

pmsRouter.patch('/rooms/:id/status', requireAuth, requirePermission('rooms.manage', 'housekeeping.operate', 'maintenance.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const roomId = Number(req.params.id);
  const { status, reason } = req.body || {};
  const allowed = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE'];
  if (!allowed.includes(status)) {
    res.status(400).json({ error: 'INVALID_STATUS', message: 'Invalid room status' });
    return;
  }
  withTransaction(db, () => {
    const rm = db.prepare('SELECT id, status FROM rooms WHERE id = ? AND property_id = ?').get(roomId, pid) as { id: number; status: string } | undefined;
    if (!rm) throw new ReservationError('ROOM_NOT_FOUND', 'Room not found', 404);
    db.prepare('UPDATE rooms SET status = ? WHERE id = ?').run(status, roomId);
    // Keep the cleanliness dimension in sync when the manual status is
    // itself a cleanliness state; the check-in gate still reads hk_status.
    if (status === 'DIRTY') db.prepare("UPDATE rooms SET hk_status = 'DIRTY' WHERE id = ?").run(roomId);
    if (status === 'CLEANING') db.prepare("UPDATE rooms SET hk_status = 'CLEANING' WHERE id = ?").run(roomId);
    if (status === 'AVAILABLE') db.prepare("UPDATE rooms SET hk_status = 'CLEAN' WHERE id = ? AND hk_status IN ('DIRTY','CLEANING')").run(roomId);
    db.prepare(
      'INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(pid, roomId, rm.status, status, reason || 'Manual update', req.user!.id);
  });
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId, status });
  res.json({ ok: true, status });
});

pmsRouter.post('/rooms/types', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { code, nameAr, nameEn, baseRate, maxAdults, maxChildren, amenities, descriptionAr, descriptionEn } = req.body || {};
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم نوع الغرفة مطلوب بالعربية والإنجليزية' });
    return;
  }
  if (Number(baseRate) < 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السعر الأساسي لا يمكن أن يكون سالباً' });
    return;
  }
  const typeCode = String(code || `RT${Date.now() % 100000}`).trim();
  const r = db
    .prepare(
      `INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pid,
      typeCode,
      nameAr,
      nameEn,
      Number(baseRate || 0),
      Number(maxAdults || 2),
      Number(maxChildren || 1),
      JSON.stringify(Array.isArray(amenities) ? amenities : []),
      descriptionAr || '',
      descriptionEn || ''
    );
  writeArabicAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'ROOM_TYPE_CREATED',
    entityType: 'ROOM_TYPE',
    entityId: Number(r.lastInsertRowid),
    entityLabel: String(nameAr),
    messageAr: `تم إنشاء نوع غرفة جديد: ${nameAr} بسعر أساسي ${Number(baseRate || 0)}`
  });
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

// ===== ROOMS / BUILDINGS / PRICING MANAGEMENT (all via popups in the UI) =====
// Price changes only ever affect FUTURE bookings: a stay stores its own
// nightly_rate at creation, so editing a type price or a room override
// never rewrites an old booking or payment.
function roomAudit(db: ReturnType<typeof getDb>, pid: number, user: NonNullable<AuthedRequest['user']>, action: string, entityType: string, entityId: number, label: string, messageAr: string, before?: unknown, after?: unknown) {
  writeArabicAuditLog(db, {
    propertyId: pid,
    userId: user!.id,
    username: user!.username,
    action,
    entityType,
    entityId,
    entityLabel: label,
    messageAr,
    before,
    after
  });
}

pmsRouter.post('/rooms/buildings', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { code, nameAr, nameEn } = req.body || {};
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم المبنى مطلوب بالعربية والإنجليزية' });
    return;
  }
  const bCode = String(code || `BLD${Date.now() % 100000}`).trim();
  try {
    const r = db
      .prepare('INSERT INTO buildings (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)')
      .run(pid, bCode, nameAr, nameEn);
    const id = Number(r.lastInsertRowid);
    roomAudit(db, pid, req.user!, 'BUILDING_CREATED', 'BUILDING', id, String(nameAr), `تم إنشاء مبنى جديد: ${nameAr}`);
    res.status(201).json({ id });
  } catch {
    res.status(409).json({ error: 'DUPLICATE_CODE', message: 'كود المبنى مستخدم من قبل' });
  }
});

pmsRouter.patch('/rooms/buildings/:id', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, isActive } = req.body || {};
  const old = db.prepare('SELECT * FROM buildings WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'المبنى غير موجود' }); return; }
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (isActive !== undefined) { sets.push('is_active = ?'); vals.push(isActive ? 1 : 0); }
  if (sets.length > 0) db.prepare(`UPDATE buildings SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  roomAudit(db, pid, req.user!, 'BUILDING_UPDATED', 'BUILDING', id, old.name_ar, `تم تعديل المبنى: ${old.name_ar} إلى ${nameAr ?? old.name_ar}`, { name_ar: old.name_ar }, { name_ar: nameAr ?? old.name_ar });
  res.json({ ok: true });
});

pmsRouter.post('/rooms/floors', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { buildingId, floorNumber, nameAr, nameEn } = req.body || {};
  const b = db.prepare('SELECT id FROM buildings WHERE id = ? AND property_id = ?').get(Number(buildingId), pid);
  if (!b) { res.status(404).json({ error: 'NOT_FOUND', message: 'المبنى غير موجود' }); return; }
  if (floorNumber === undefined || floorNumber === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'رقم الطابق مطلوب' });
    return;
  }
  try {
    const r = db
      .prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, ?, ?, ?)')
      .run(pid, Number(buildingId), Number(floorNumber), nameAr || `الطابق ${floorNumber}`, nameEn || `Floor ${floorNumber}`);
    const id = Number(r.lastInsertRowid);
    roomAudit(db, pid, req.user!, 'FLOOR_CREATED', 'FLOOR', id, String(nameAr || floorNumber), `تم إنشاء طابق جديد: ${nameAr || `الطابق ${floorNumber}`}`);
    res.status(201).json({ id });
  } catch {
    res.status(409).json({ error: 'DUPLICATE_FLOOR', message: 'هذا الطابق موجود بالفعل في المبنى' });
  }
});

pmsRouter.patch('/rooms/floors/:id', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn } = req.body || {};
  const old = db.prepare('SELECT * FROM floors WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'الطابق غير موجود' }); return; }
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (sets.length > 0) db.prepare(`UPDATE floors SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  roomAudit(db, pid, req.user!, 'FLOOR_UPDATED', 'FLOOR', id, old.name_ar, `تم تعديل الطابق: ${old.name_ar} إلى ${nameAr ?? old.name_ar}`);
  res.json({ ok: true });
});

pmsRouter.patch('/rooms/types/:id', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, baseRate, maxAdults, maxChildren, amenities, descriptionAr, descriptionEn } = req.body || {};
  const old = db.prepare('SELECT * FROM room_types WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string; base_rate: number }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'نوع الغرفة غير موجود' }); return; }
  if (baseRate !== undefined && Number(baseRate) < 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السعر الأساسي لا يمكن أن يكون سالباً' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (baseRate !== undefined) { sets.push('base_rate = ?'); vals.push(Number(baseRate)); }
  if (maxAdults !== undefined) { sets.push('max_adults = ?'); vals.push(Number(maxAdults)); }
  if (maxChildren !== undefined) { sets.push('max_children = ?'); vals.push(Number(maxChildren)); }
  if (amenities !== undefined) { sets.push('amenities_json = ?'); vals.push(JSON.stringify(Array.isArray(amenities) ? amenities : [])); }
  if (descriptionAr !== undefined) { sets.push('description_ar = ?'); vals.push(descriptionAr); }
  if (descriptionEn !== undefined) { sets.push('description_en = ?'); vals.push(descriptionEn); }
  if (sets.length > 0) db.prepare(`UPDATE room_types SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  const priceNote =
    baseRate !== undefined && Number(baseRate) !== old.base_rate
      ? ` — تم تعديل السعر الأساسي من ${old.base_rate} إلى ${Number(baseRate)} (يطبَّق على الحجوزات الجديدة فقط، ولا يغيّر حجوزات أو دفعات سابقة)`
      : '';
  roomAudit(
    db, pid, req.user!, 'ROOM_TYPE_UPDATED', 'ROOM_TYPE', id, old.name_ar,
    `تم تعديل نوع الغرفة: ${old.name_ar}${priceNote}`,
    { name_ar: old.name_ar, base_rate: old.base_rate },
    { name_ar: nameAr ?? old.name_ar, base_rate: baseRate !== undefined ? Number(baseRate) : old.base_rate }
  );
  res.json({ ok: true });
});

pmsRouter.patch('/rooms/:id', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { buildingId, floorId, roomTypeId, roomNumber, baseRateOverride, notes, status, isActive } = req.body || {};
  const old = db.prepare('SELECT * FROM rooms WHERE id = ? AND property_id = ?').get(id, pid) as
    | { room_number: string; base_rate_override: number | null; status: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'الغرفة غير موجودة' }); return; }
  if (buildingId !== undefined) {
    const b = db.prepare('SELECT id FROM buildings WHERE id = ? AND property_id = ?').get(Number(buildingId), pid);
    if (!b) { res.status(404).json({ error: 'NOT_FOUND', message: 'المبنى غير موجود' }); return; }
  }
  if (floorId !== undefined) {
    const f = db.prepare('SELECT id, building_id FROM floors WHERE id = ? AND property_id = ?').get(Number(floorId), pid) as
      | { building_id: number }
      | undefined;
    if (!f) { res.status(404).json({ error: 'NOT_FOUND', message: 'الطابق غير موجود' }); return; }
    const targetBuilding = buildingId !== undefined ? Number(buildingId) : undefined;
    if (targetBuilding !== undefined && f.building_id !== targetBuilding) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الطابق لا ينتمي إلى المبنى المختار' });
      return;
    }
  }
  if (roomTypeId !== undefined) {
    const t = db.prepare('SELECT id FROM room_types WHERE id = ? AND property_id = ?').get(Number(roomTypeId), pid);
    if (!t) { res.status(404).json({ error: 'NOT_FOUND', message: 'نوع الغرفة غير موجود' }); return; }
  }
  if (baseRateOverride !== undefined && baseRateOverride !== null && Number(baseRateOverride) < 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر الغرفة لا يمكن أن يكون سالباً' });
    return;
  }
  const allowedStatus = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE'];
  if (status !== undefined && !allowedStatus.includes(status)) {
    res.status(400).json({ error: 'INVALID_STATUS', message: 'حالة الغرفة غير صالحة' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number | null> = [];
  if (buildingId !== undefined) { sets.push('building_id = ?'); vals.push(Number(buildingId)); }
  if (floorId !== undefined) { sets.push('floor_id = ?'); vals.push(Number(floorId)); }
  if (roomTypeId !== undefined) { sets.push('room_type_id = ?'); vals.push(Number(roomTypeId)); }
  if (roomNumber !== undefined) { sets.push('room_number = ?'); vals.push(String(roomNumber).trim()); }
  if (baseRateOverride !== undefined) { sets.push('base_rate_override = ?'); vals.push(baseRateOverride === null || baseRateOverride === '' ? null : Number(baseRateOverride)); }
  // Bathroom: PRIVATE (inside the room), SHARED, or EXTERNAL (outside the
  // room — the composite-suite case, e.g. a corridor bathroom).
  if ((req.body || {}).bathroomType !== undefined) {
    const bt = String((req.body || {}).bathroomType);
    if (!['PRIVATE', 'SHARED', 'EXTERNAL'].includes(bt)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'نوع الحمام غير صالح' });
      return;
    }
    sets.push('bathroom_type = ?');
    vals.push(bt);
  }
  if (notes !== undefined) { sets.push('notes = ?'); vals.push(notes); }
  if (status !== undefined) { sets.push('status = ?'); vals.push(status); }
  if (isActive !== undefined) { sets.push('is_active = ?'); vals.push(isActive ? 1 : 0); }
  if (sets.length === 0) { res.json({ ok: true }); return; }
  try {
    db.prepare(`UPDATE rooms SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  } catch {
    res.status(409).json({ error: 'DUPLICATE_ROOM', message: 'رقم الغرفة مستخدم من قبل' });
    return;
  }
  if (status !== undefined && status !== old.status) {
    db.prepare(
      'INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(pid, id, old.status, status, 'تعديل من إدارة الغرف', req.user!.id);
  }
  const priceNote =
    baseRateOverride !== undefined && Number(baseRateOverride ?? old.base_rate_override) !== Number(old.base_rate_override ?? NaN)
      ? ` — تم تعديل سعر الغرفة (يطبَّق على الحجوزات الجديدة فقط)`
      : '';
  roomAudit(
    db, pid, req.user!, 'ROOM_UPDATED', 'ROOM', id, old.room_number,
    `تم تعديل الغرفة ${old.room_number}${roomNumber !== undefined && roomNumber !== old.room_number ? ` إلى ${roomNumber}` : ''}${priceNote}`,
    { room_number: old.room_number, base_rate_override: old.base_rate_override },
    { room_number: roomNumber ?? old.room_number, base_rate_override: baseRateOverride ?? old.base_rate_override }
  );
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId: id });
  res.json({ ok: true });
});

pmsRouter.delete('/rooms/:id', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const old = db.prepare('SELECT * FROM rooms WHERE id = ? AND property_id = ?').get(id, pid) as
    | { room_number: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'الغرفة غير موجودة' }); return; }
  const active = db
    .prepare(
      `SELECT COUNT(*) AS c FROM stays WHERE room_id = ? AND status IN ('CONFIRMED','CHECKED_IN')`
    )
    .get(id) as { c: number };
  if (active.c > 0) {
    res.status(409).json({ error: 'ROOM_IN_USE', message: 'لا يمكن إيقاف الغرفة — لديها حجوزات نشطة' });
    return;
  }
  db.prepare('UPDATE rooms SET is_active = 0 WHERE id = ?').run(id);
  roomAudit(db, pid, req.user!, 'ROOM_DEACTIVATED', 'ROOM', id, old.room_number, `تم إيقاف الغرفة ${old.room_number} (إيقاف وليس حذفاً نهائياً)`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId: id });
  res.json({ ok: true });
});

// Rate plans = seasonal / date-range pricing. A plan with dates and a
// fixed rate (or multiplier) overrides the room-type base rate for stays
// inside its range — the same table calculateStayPricing already uses.
pmsRouter.post('/rooms/rate-plans', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { code, nameAr, nameEn, mealPlan, roomTypeId, corporateAccountId, multiplier, fixedRate, startDate, endDate } = req.body || {};
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم خطة السعر مطلوب بالعربية والإنجليزية' });
    return;
  }
  if (startDate && endDate && endDate < startDate) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'تاريخ نهاية الخطة يجب أن يكون بعد تاريخ البداية' });
    return;
  }
  if (multiplier !== undefined && multiplier !== null && Number(multiplier) <= 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'معامل السعر يجب أن يكون أكبر من صفر' });
    return;
  }
  if (fixedRate !== undefined && fixedRate !== null && Number(fixedRate) < 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السعر الثابت لا يمكن أن يكون سالباً' });
    return;
  }
  const planCode = String(code || `RP${Date.now() % 100000}`).trim();
  try {
    const r = db
      .prepare(
        `INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, room_type_id, corporate_account_id, multiplier, fixed_rate, start_date, end_date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pid, planCode, nameAr, nameEn, mealPlan || 'RO',
        roomTypeId ? Number(roomTypeId) : null,
        corporateAccountId ? Number(corporateAccountId) : null,
        multiplier !== undefined && multiplier !== null && multiplier !== '' ? Number(multiplier) : 1.0,
        fixedRate !== undefined && fixedRate !== null && fixedRate !== '' ? Number(fixedRate) : null,
        startDate || null, endDate || null
      );
    const id = Number(r.lastInsertRowid);
    roomAudit(db, pid, req.user!, 'RATE_PLAN_CREATED', 'RATE_PLAN', id, String(nameAr), `تم إنشاء خطة سعر جديدة: ${nameAr}${startDate ? ` (${startDate} إلى ${endDate || '—'})` : ''}`);
    res.status(201).json({ id });
  } catch {
    res.status(409).json({ error: 'DUPLICATE_CODE', message: 'كود خطة السعر مستخدم من قبل' });
  }
});

pmsRouter.patch('/rooms/rate-plans/:id', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, mealPlan, roomTypeId, corporateAccountId, multiplier, fixedRate, startDate, endDate, isActive } = req.body || {};
  const old = db.prepare('SELECT * FROM rate_plans WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string; start_date: string | null; end_date: string | null }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'خطة السعر غير موجودة' }); return; }
  const newStart = startDate !== undefined ? startDate : old.start_date;
  const newEnd = endDate !== undefined ? endDate : old.end_date;
  if (newStart && newEnd && newEnd < newStart) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'تاريخ نهاية الخطة يجب أن يكون بعد تاريخ البداية' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number | null> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (mealPlan !== undefined) { sets.push('meal_plan = ?'); vals.push(mealPlan); }
  if (roomTypeId !== undefined) { sets.push('room_type_id = ?'); vals.push(roomTypeId ? Number(roomTypeId) : null); }
  if (corporateAccountId !== undefined) { sets.push('corporate_account_id = ?'); vals.push(corporateAccountId ? Number(corporateAccountId) : null); }
  if (multiplier !== undefined) { sets.push('multiplier = ?'); vals.push(Number(multiplier)); }
  if (fixedRate !== undefined) { sets.push('fixed_rate = ?'); vals.push(fixedRate === null || fixedRate === '' ? null : Number(fixedRate)); }
  if (startDate !== undefined) { sets.push('start_date = ?'); vals.push(startDate || null); }
  if (endDate !== undefined) { sets.push('end_date = ?'); vals.push(endDate || null); }
  if (isActive !== undefined) { sets.push('is_active = ?'); vals.push(isActive ? 1 : 0); }
  if (sets.length > 0) db.prepare(`UPDATE rate_plans SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  roomAudit(db, pid, req.user!, 'RATE_PLAN_UPDATED', 'RATE_PLAN', id, old.name_ar, `تم تعديل خطة السعر: ${old.name_ar} (يطبَّق على الحجوزات الجديدة فقط)`);
  res.json({ ok: true });
});

// ===== COMPOSITE SUITES =====
// A suite is a parent unit of 2+ child rooms. Each child keeps its own
// price and can be booked individually; the whole suite has its own
// nightly price and is bookable ONLY when every child room is free.
// A whole-suite booking is stored as one stay per child room, so the
// normal per-room overlap checks enforce the rule automatically.
pmsRouter.get('/rooms/suites', requireAuth, requirePermission('rooms.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const checkInDate = String(req.query.checkInDate || formatDateISO());
  const checkOutDate = String(req.query.checkOutDate || checkInDate);
  const suites = db.prepare('SELECT * FROM suites WHERE property_id = ? ORDER BY name_ar ASC').all(pid) as Array<{
    id: number; code: string; name_ar: string; name_en: string; building_id: number | null; floor_id: number | null;
    whole_rate: number; max_adults: number; max_children: number; description_ar: string; description_en: string; is_active: number;
  }>;
  const out = suites.map((s) => {
    const children = getSuiteChildren(db, pid, s.id);
    let status: 'FREE' | 'PARTIAL' | 'FULL' = 'FREE';
    let available = true;
    let blockedRooms: string[] = [];
    try {
      const avail = getSuiteAvailability(db, pid, s.id, checkInDate, checkOutDate);
      available = avail.available;
      blockedRooms = avail.blockedRooms;
      status = blockedRooms.length === 0 ? 'FREE' : blockedRooms.length >= children.length ? 'FULL' : 'PARTIAL';
    } catch {
      status = 'FREE';
    }
    return { ...s, children, status, available, blockedRooms, checkInDate, checkOutDate };
  });
  res.json({ suites: out });
});

pmsRouter.post('/rooms/suites', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const { nameAr, nameEn, code, buildingId, floorId, wholeRate, maxAdults, maxChildren, descriptionAr, descriptionEn, roomIds } = b;
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم السويت مطلوب بالعربية والإنجليزية' });
    return;
  }
  if (wholeRate === undefined || Number(wholeRate) <= 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر السويت الكامل يجب أن يكون أكبر من صفر' });
    return;
  }
  const rooms: number[] = Array.isArray(roomIds) ? roomIds.map(Number).filter(Boolean) : [];
  if (rooms.length < 2) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السويت يجب أن يضم غرفتين على الأقل' });
    return;
  }
  const suiteId = withTransaction(db, () => {
    for (const roomId of rooms) {
      const room = db.prepare('SELECT id, is_active FROM rooms WHERE id = ? AND property_id = ?').get(roomId, pid) as
        | { id: number; is_active: number }
        | undefined;
      if (!room || !room.is_active) throw new ReservationError('ROOM_NOT_FOUND', `Room ${roomId} not found or inactive`, 404);
      const taken = db.prepare('SELECT suite_id FROM suite_rooms WHERE room_id = ? AND property_id = ?').get(roomId, pid) as
        | { suite_id: number }
        | undefined;
      if (taken) throw new ReservationError('ROOM_IN_SUITE', `الغرفة ${roomId} تنتمي بالفعل إلى سويت آخر`, 409);
    }
    const codeVal = String(code || `SUI${Date.now() % 100000}`).trim();
    const r = db
      .prepare(
        `INSERT INTO suites (property_id, code, name_ar, name_en, building_id, floor_id, whole_rate, max_adults, max_children, description_ar, description_en)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, codeVal, nameAr, nameEn, buildingId ? Number(buildingId) : null, floorId ? Number(floorId) : null,
        Number(wholeRate), Number(maxAdults || 0), Number(maxChildren || 0), descriptionAr || '', descriptionEn || '');
    const id = Number(r.lastInsertRowid);
    rooms.forEach((roomId, idx) => {
      db.prepare('INSERT INTO suite_rooms (property_id, suite_id, room_id, sort_order) VALUES (?, ?, ?, ?)')
        .run(pid, id, roomId, idx);
    });
    return id;
  });
  roomAudit(db, pid, req.user!, 'SUITE_CREATED', 'SUITE', suiteId, nameAr, `تم إنشاء السويت: ${nameAr} بسعر كامل ${Number(wholeRate)} / ليلة (${rooms.length} غرف)`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId });
  res.status(201).json({ id: suiteId });
});

pmsRouter.patch('/rooms/suites/:id', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, buildingId, floorId, wholeRate, maxAdults, maxChildren, descriptionAr, descriptionEn, isActive } = req.body || {};
  const old = db.prepare('SELECT * FROM suites WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string; whole_rate: number }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'السويت غير موجود' }); return; }
  if (wholeRate !== undefined && Number(wholeRate) <= 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر السويت الكامل يجب أن يكون أكبر من صفر' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number | null> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (buildingId !== undefined) { sets.push('building_id = ?'); vals.push(buildingId ? Number(buildingId) : null); }
  if (floorId !== undefined) { sets.push('floor_id = ?'); vals.push(floorId ? Number(floorId) : null); }
  if (wholeRate !== undefined) { sets.push('whole_rate = ?'); vals.push(Number(wholeRate)); }
  if (maxAdults !== undefined) { sets.push('max_adults = ?'); vals.push(Number(maxAdults)); }
  if (maxChildren !== undefined) { sets.push('max_children = ?'); vals.push(Number(maxChildren)); }
  if (descriptionAr !== undefined) { sets.push('description_ar = ?'); vals.push(descriptionAr); }
  if (descriptionEn !== undefined) { sets.push('description_en = ?'); vals.push(descriptionEn); }
  if (isActive !== undefined) { sets.push('is_active = ?'); vals.push(isActive ? 1 : 0); }
  if (sets.length > 0) db.prepare(`UPDATE suites SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  if (wholeRate !== undefined && Number(wholeRate) !== old.whole_rate) {
    roomAudit(db, pid, req.user!, 'SUITE_PRICE_UPDATED', 'SUITE', id, old.name_ar,
      `تم تعديل سعر السويت الكامل "${old.name_ar}" من ${old.whole_rate} إلى ${Number(wholeRate)} / ليلة — يطبَّق على الحجوزات الجديدة فقط، ولا يغيّر أي حجز أو دفعة سابقة`,
      { wholeRate: old.whole_rate }, { wholeRate: Number(wholeRate) });
  } else {
    roomAudit(db, pid, req.user!, 'SUITE_UPDATED', 'SUITE', id, old.name_ar, `تم تعديل السويت: ${old.name_ar}`);
  }
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId: id });
  res.json({ ok: true });
});

pmsRouter.post('/rooms/suites/:id/rooms', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const suiteId = Number(req.params.id);
  const roomId = Number(req.body?.roomId);
  const suite = getSuiteWithChildren(db, pid, suiteId);
  if (!suite) { res.status(404).json({ error: 'NOT_FOUND', message: 'السويت غير موجود' }); return; }
  const room = db.prepare('SELECT id, room_number, is_active FROM rooms WHERE id = ? AND property_id = ?').get(roomId, pid) as
    | { id: number; room_number: string; is_active: number }
    | undefined;
  if (!room || !room.is_active) { res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'الغرفة غير موجودة أو غير مفعّلة' }); return; }
  const taken = db.prepare('SELECT suite_id FROM suite_rooms WHERE room_id = ? AND property_id = ?').get(roomId, pid);
  if (taken) { res.status(409).json({ error: 'ROOM_IN_SUITE', message: 'الغرفة تنتمي بالفعل إلى سويت آخر' }); return; }
  db.prepare('INSERT INTO suite_rooms (property_id, suite_id, room_id, sort_order) VALUES (?, ?, ?, ?)')
    .run(pid, suiteId, roomId, suite.children.length);
  roomAudit(db, pid, req.user!, 'SUITE_ROOM_ADDED', 'SUITE', suiteId, suite.name_ar, `تمت إضافة الغرفة #${room.room_number} إلى السويت "${suite.name_ar}"`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId });
  res.status(201).json({ ok: true });
});

pmsRouter.delete('/rooms/suites/:id/rooms/:roomId', requireAuth, requirePermission('rooms.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const suiteId = Number(req.params.id);
  const roomId = Number(req.params.roomId);
  const suite = getSuiteWithChildren(db, pid, suiteId);
  if (!suite) { res.status(404).json({ error: 'NOT_FOUND', message: 'السويت غير موجود' }); return; }
  if (suite.children.length <= 2) {
    res.status(409).json({ error: 'SUITE_TOO_SMALL', message: 'السويت يجب أن يضم غرفتين على الأقل — لا يمكن حذف هذه الغرفة' });
    return;
  }
  const activeStay = db
    .prepare(
      `SELECT s.id FROM stays s JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.suite_id = ? AND s.room_id = ? AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT') LIMIT 1`
    )
    .get(pid, suiteId, roomId);
  if (activeStay) {
    res.status(409).json({ error: 'ROOM_IN_USE', message: 'الغرفة لها حجوزات نشطة في هذا السويت — لا يمكن حذفها الآن' });
    return;
  }
  db.prepare('DELETE FROM suite_rooms WHERE property_id = ? AND suite_id = ? AND room_id = ?').run(pid, suiteId, roomId);
  roomAudit(db, pid, req.user!, 'SUITE_ROOM_REMOVED', 'SUITE', suiteId, suite.name_ar, `تمت إزالة غرفة من السويت "${suite.name_ar}"`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId });
  res.json({ ok: true });
});

// ===== GUESTS & CRM =====
pmsRouter.get('/guests', requireAuth, requirePermission('guests.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;
  const guests = db
    .prepare(
      `SELECT g.*,
              (SELECT COUNT(*) FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id WHERE sg.guest_id = g.id) AS total_stays
       FROM guests g
       WHERE g.property_id = ? AND g.merged_into_guest_id IS NULL
         AND (? = '' OR g.full_name LIKE ? OR g.full_name_ar LIKE ? OR g.id_number LIKE ? OR g.phone LIKE ? OR g.email LIKE ?)
       ORDER BY g.id DESC LIMIT 100`
    )
    .all(pid, q, like, like, like, like, like);
  res.json({ guests });
});

pmsRouter.get('/guests/:id', requireAuth, requirePermission('guests.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const gid = Number(req.params.id);
  const guest = db.prepare('SELECT * FROM guests WHERE id = ? AND property_id = ?').get(gid, pid);
  if (!guest) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Guest not found' });
    return;
  }
  const stays = db
    .prepare(
      `SELECT s.*, r.room_number, bk.booking_number
       FROM stays s
       JOIN stay_guests sg ON sg.stay_id = s.id
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings bk ON bk.id = s.booking_id
       WHERE sg.guest_id = ? AND s.property_id = ?
       ORDER BY s.check_in_date DESC`
    )
    .all(gid, pid);
  const notes = db.prepare('SELECT * FROM guest_notes WHERE guest_id = ? ORDER BY created_at DESC').all(gid);
  const payments = db
    .prepare('SELECT * FROM payments WHERE guest_id = ? AND property_id = ? ORDER BY created_at DESC')
    .all(gid, pid);
  res.json({ guest, stays, notes, payments });
});

pmsRouter.post('/guests', requireAuth, requirePermission('guests.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  if (!b.fullName && !b.fullNameAr) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Guest name is required' });
    return;
  }
  // Duplicate prevention check by ID number or phone
  if (b.idNumber) {
    const dup = db
      .prepare('SELECT id, full_name, full_name_ar, id_number FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
      .get(pid, String(b.idNumber).trim());
    if (dup && !b.forceCreate) {
      res.status(409).json({ error: 'DUPLICATE_GUEST', message: 'Guest with same ID number already exists', existingGuest: dup });
      return;
    }
  }
  const code = nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
  const r = db
    .prepare(
      `INSERT INTO guests (
        property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality,
        date_of_birth, id_issue_date, id_expiry_date, phone, email, address, company_id, vip_level, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pid,
      code,
      b.fullName || b.fullNameAr,
      b.fullNameAr || b.fullName,
      b.documentType || 'NATIONAL_ID',
      b.idNumber || '',
      b.nationality || '',
      b.dateOfBirth || '',
      b.idIssueDate || '',
      b.idExpiryDate || '',
      b.phone || '',
      b.email || '',
      b.address || '',
      b.companyId ?? null,
      b.vipLevel || 'STANDARD',
      req.user!.id
    );
  const guest = db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(r.lastInsertRowid));
  res.status(201).json({ guest });
});

pmsRouter.post('/guests/:id/notes', requireAuth, requirePermission('guests.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const gid = Number(req.params.id);
  const { noteType, title, details } = req.body || {};
  const r = db
    .prepare('INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.user!.propertyId, gid, noteType || 'NOTE', title || 'Note', details || '', req.user!.id);
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

pmsRouter.post('/guests/merge', requireAuth, requirePermission('guests.merge'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { sourceGuestId, targetGuestId, reason } = req.body || {};
  if (!sourceGuestId || !targetGuestId || sourceGuestId === targetGuestId || !reason) {
    res.status(400).json({ error: 'INVALID_MERGE', message: 'Distinct sourceGuestId, targetGuestId, and reason are required' });
    return;
  }
  withTransaction(db, () => {
    const src = db.prepare('SELECT * FROM guests WHERE id = ? AND property_id = ?').get(Number(sourceGuestId), pid);
    const tgt = db.prepare('SELECT * FROM guests WHERE id = ? AND property_id = ?').get(Number(targetGuestId), pid);
    if (!src || !tgt) throw new ReservationError('NOT_FOUND', 'Guest not found', 404);

    db.prepare('UPDATE bookings SET primary_guest_id = ? WHERE primary_guest_id = ?').run(Number(targetGuestId), Number(sourceGuestId));
    db.prepare('UPDATE OR IGNORE stay_guests SET guest_id = ? WHERE guest_id = ?').run(Number(targetGuestId), Number(sourceGuestId));
    db.prepare('DELETE FROM stay_guests WHERE guest_id = ?').run(Number(sourceGuestId));
    db.prepare('UPDATE payments SET guest_id = ? WHERE guest_id = ?').run(Number(targetGuestId), Number(sourceGuestId));
    db.prepare('UPDATE guest_notes SET guest_id = ? WHERE guest_id = ?').run(Number(targetGuestId), Number(sourceGuestId));
    db.prepare('UPDATE ocr_documents SET guest_id = ? WHERE guest_id = ?').run(Number(targetGuestId), Number(sourceGuestId));
    db.prepare('UPDATE guests SET merged_into_guest_id = ? WHERE id = ?').run(Number(targetGuestId), Number(sourceGuestId));

    db.prepare(
      'INSERT INTO guest_merge_logs (property_id, source_guest_id, target_guest_id, merged_by, reason, snapshot_json) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(pid, Number(sourceGuestId), Number(targetGuestId), req.user!.id, String(reason), JSON.stringify(src));

    writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'GUEST_MERGED',
      entityType: 'GUEST',
      entityId: targetGuestId,
      reason: String(reason),
      before: src
    });
  });
  res.json({ ok: true });
});

// ===== OCR DOCUMENTS =====
pmsRouter.get('/ocr/documents', requireAuth, requirePermission('ocr.scan', 'ocr.approve'), (req: AuthedRequest, res) => {
  const db = getDb();
  const canViewPii = req.user!.permissions.includes('ocr.view_pii');
  const docs = db
    .prepare(
      `SELECT o.*, u1.full_name AS scanned_by_name, u2.full_name AS approved_by_name
       FROM ocr_documents o
       JOIN users u1 ON u1.id = o.scanned_by
       LEFT JOIN users u2 ON u2.id = o.approved_by
       WHERE o.property_id = ? ORDER BY o.created_at DESC LIMIT 50`
    )
    .all(req.user!.propertyId) as Array<Record<string, unknown>>;

  // PII allow-list: raw_text / extracted_json / corrected_json and the
  // on-disk image_path are returned ONLY to ocr.view_pii holders. Lower
  // roles (ocr.scan) see the status/confidence metadata they need to do
  // their job and nothing that identifies the guest. image_path never
  // leaves the server for any caller.
  const sanitized = docs.map((d) => {
    const base = {
      id: d.id,
      document_type: d.document_type,
      overall_confidence: d.overall_confidence,
      status: d.status,
      requires_human_review: d.requires_human_review,
      scanned_by: d.scanned_by,
      scanned_by_name: d.scanned_by_name,
      approved_by_name: d.approved_by_name,
      created_at: d.created_at,
      guest_id: d.guest_id,
      booking_id: d.booking_id,
      image_url: canViewPii ? `/api/ocr/image/${d.id}` : null
    };
    if (!canViewPii) return base;
    return {
      ...base,
      raw_text: d.raw_text,
      extracted_json: d.extracted_json,
      confidence_json: d.confidence_json,
      corrected_json: d.corrected_json
    };
  });
  res.json({ documents: sanitized, canViewPii });
});

pmsRouter.get('/ocr/image/:id', requireAuth, requirePermission('ocr.view_pii'), (req: AuthedRequest, res) => {
  const db = getDb();
  const doc = db
    .prepare('SELECT image_path FROM ocr_documents WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { image_path: string } | undefined;
  if (!doc || !fs.existsSync(doc.image_path)) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'OCR image not found' });
    return;
  }
  // Audit every PII image view (who looked at which document, when).
  writeAuditLog(db, {
    propertyId: req.user!.propertyId,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'OCR_IMAGE_VIEWED',
    entityType: 'OCR_DOCUMENT',
    entityId: Number(req.params.id)
  });
  res.sendFile(path.resolve(doc.image_path));
});

pmsRouter.post('/ocr/scan', requireAuth, requirePermission('ocr.scan'), upload.single('image'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const file = req.file;

  if (!file) {
    if ((req as unknown as Record<string, unknown>).ocrRejectedFile) {
      res.status(400).json({
        error: 'UNSUPPORTED_FILE_TYPE',
        message: 'Only JPEG, PNG or WebP images are accepted. HEIC (iPhone) photos are not supported — please retake as JPEG/PNG.'
      });
    } else {
      res.status(400).json({ error: 'IMAGE_REQUIRED', message: 'Upload an ID/Passport image to scan' });
    }
    return;
  }

  // DoS guard (WP-1): magic bytes from the actual file content. The
  // multer MIME filter trusts the client-supplied Content-Type, so a text
  // file spoofed as image/png passes it — the baseline repro proved such
  // a file makes Tesseract's pixReadStream throw inside its worker
  // thread, uncaught, killing the whole Node process. Nothing that is
  // not a JPEG/PNG/WebP ever reaches the OCR engine.
  const uploadedBytes = fs.readFileSync(file.path);
  if (!detectImageFormat(uploadedBytes)) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // best effort cleanup of the rejected upload
    }
    res.status(400).json({
      error: 'UNSUPPORTED_FILE_TYPE',
      message: 'Only JPEG, PNG or WebP images are accepted. HEIC (iPhone) photos are not supported — please retake as JPEG/PNG.'
    });
    return;
  }

  // No rawTextOverride test hook here (removed WP-1): the parser is unit
  // tested directly in tests/mrz.test.ts / tests/egyptian-id.test.ts.
  // Engine failure is honest: 502, no DB row, uploaded file deleted.
  // The modal sends `documentSide` and `templateId` (not `side`) — read
  // those, with `side` as a fallback for older clients.
  const rawSide = typeof req.body?.documentSide === 'string' ? req.body.documentSide : req.body?.side;
  const rawTemplateId = typeof req.body?.templateId === 'string' ? req.body.templateId : undefined;
  let extraction;
  try {
    extraction = await runDocumentOcr(file.path, {
      documentType: typeof req.body?.documentType === 'string' ? req.body.documentType : undefined,
      languageHint: typeof req.body?.languageHint === 'string' ? req.body.languageHint : undefined,
      mode: req.body?.mode === 'accurate' ? 'accurate' : 'fast',
      side: rawSide === 'back' ? 'back' : rawSide === 'front' ? 'front' : undefined,
      templateId: rawTemplateId
    });
  } catch (err) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // best effort cleanup of the orphaned upload
    }
    if (err instanceof PreprocessError) {
      res.status(400).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof OcrEngineError) {
      const status = err.code === 'OCR_BUSY' ? 503 : 502;
      res.status(status).json({ error: err.code, message: `OCR engine failed: ${err.message}. Please retry.` });
      return;
    }
    // The entire OCR execution is wrapped: ANY unexpected error is an
    // honest 502, never a re-throw (a re-thrown error here used to escape
    // as an unhandled rejection) and never a process crash.
    console.error('[ocr] unexpected scan failure:', err);
    res.status(502).json({ error: 'OCR_ENGINE_FAILED', message: 'OCR engine failed. Please retry.' });
    return;
  }
  const storedPath = file.path;

  // Duplicate check against existing guests
  const idNum = extraction.fields.idNumber.value;
  const duplicateGuest = idNum
    ? db
        .prepare('SELECT id, guest_code, full_name, full_name_ar, id_number FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
        .get(pid, idNum)
    : null;

  const ins = db
    .prepare(
      `INSERT INTO ocr_documents (
        property_id, booking_id, document_type, image_path, raw_text, extracted_json,
        confidence_json, overall_confidence, status, requires_human_review, scanned_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', 1, ?)`
    )
    .run(
      pid,
      req.body?.bookingId ? Number(req.body.bookingId) : null,
      extraction.documentType,
      storedPath,
      extraction.rawText,
      // extracted_json stores the fields map PLUS the template blocks
      // (marriage / idBack) so a re-opened document still knows its
      // template. OcrPage.openReview reads both the old flat-fields
      // shape and this shape.
      JSON.stringify({
        fields: extraction.fields,
        template: extraction.template,
        ...(extraction.marriage ? { marriage: extraction.marriage } : {}),
        ...(extraction.idBack ? { idBack: extraction.idBack } : {})
      }),
      JSON.stringify({
        fullName: extraction.fields.fullName.confidence,
        idNumber: extraction.fields.idNumber.confidence,
        nationality: extraction.fields.nationality.confidence,
        dateOfBirth: extraction.fields.dateOfBirth.confidence,
        issueDate: extraction.fields.issueDate.confidence,
        expiryDate: extraction.fields.expiryDate.confidence
      }),
      extraction.overallConfidence,
      req.user!.id
    );

  const docId = Number(ins.lastInsertRowid);
  writeAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'OCR_SCANNED',
    entityType: 'OCR_DOCUMENT',
    entityId: docId,
    after: { overallConfidence: extraction.overallConfidence, idNumber: idNum }
  });

  res.status(201).json({
    documentId: docId,
    status: 'PENDING_REVIEW',
    requiresHumanReview: extraction.requiresHumanReview,
    extraction,
    duplicateGuest
  });
});

pmsRouter.post('/ocr/documents/:id/review', requireAuth, requirePermission('ocr.approve'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const docId = Number(req.params.id);
  const { decision, correctedFields, linkGuestId, bookingId, notes } = req.body || {};

  if (!['APPROVE', 'REJECT'].includes(decision)) {
    res.status(400).json({ error: 'INVALID_DECISION', message: 'decision must be APPROVE or REJECT' });
    return;
  }

  const outcome = withTransaction(db, () => {
    const doc = db.prepare('SELECT * FROM ocr_documents WHERE id = ? AND property_id = ?').get(docId, pid) as
      | { id: number; status: string; extracted_json: string; document_type: string; booking_id: number | null }
      | undefined;
    if (!doc) throw new ReservationError('NOT_FOUND', 'OCR document not found', 404);
    if (doc.status !== 'PENDING_REVIEW') {
      throw new ReservationError('ALREADY_REVIEWED', 'OCR document already reviewed', 409);
    }

    if (decision === 'REJECT') {
      db.prepare(
        "UPDATE ocr_documents SET status = 'REJECTED', reviewed_by = ?, reviewed_at = datetime('now'), notes = ? WHERE id = ?"
      ).run(req.user!.id, notes || 'Rejected by reviewer', docId);
      return { status: 'REJECTED' };
    }

    const fields = correctedFields || {};
    // The stored extraction shape (fields + template + marriage/idBack)
    // tells us whether this is a back or marriage document even when
    // the client does not send a template.
    let storedTemplate = '';
    try {
      const stored = JSON.parse(doc.extracted_json || '{}') as { template?: string };
      storedTemplate = stored.template || '';
    } catch {
      // Old rows: template unknown, fall through to the default gate.
    }
    const isBackDoc = storedTemplate === 'EGY_ID_BACK' || fields.template === 'EGY_ID_BACK';
    const isMarriageDoc = storedTemplate === 'MARRIAGE_CERT' || fields.template === 'MARRIAGE_CERT';
    // G3: a '?' placeholder must never be stored in a name — the reviewer
    // may leave whatever the machine read in the field, and MRZ '?' runs
    // used to land verbatim in guests.full_name / full_name_ar.
    const cleanName = (v: unknown): string =>
      String(v || '')
        .replace(/\?+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // G1: a national ID has no Latin name — the Arabic name IS the name.
    // Accept fullNameAr as the required name instead of 400ing.
    const fullName = cleanName(fields.fullName) || cleanName(fields.fullNameAr);
    // G3: full_name_ar is Arabic only. Never duplicate the Latin name
    // into it (the old `fullNameAr || fullName` fallback stored the
    // garbled Latin MRZ string as the "Arabic" name); leave it empty
    // when no clean Arabic name exists.
    const fullNameAr = cleanName(fields.fullNameAr);
    const idNumber = String(fields.idNumber || '').trim();
    if (isBackDoc) {
      // A back scan carries no name or ID number — it supplements an
      // existing guest (the front scan created the record). Approval
      // requires a linked guest and at least one back field to apply.
      // The factory number is NOT a guests column: it is preserved on
      // the document record (corrected_json) for review/audit.
      const linkId = linkGuestId ? Number(linkGuestId) : null;
      const hasBackField = Boolean(
        String(fields.factoryNumber || '').trim() || fields.expiryDate || fields.issueDate || fields.address
      );
      if (!linkId) {
        throw new ReservationError(
          'MISSING_OCR_FIELDS',
          'Link the back scan to an existing guest before approval (scan the front first, or open it from the guest booking)'
        );
      }
      if (!hasBackField) {
        throw new ReservationError(
          'MISSING_OCR_FIELDS',
          'No back field was read — enter the factory number, expiry date or address before approval'
        );
      }
    } else if (!fullName || !idNumber) {
      throw new ReservationError('MISSING_OCR_FIELDS', 'Full name and ID number must be verified before approval');
    }
    const spouseFullName = cleanName(fields.spouseFullName);
    const spouseIdNumber = String(fields.spouseIdNumber || '').trim();

    // One update path for every approve that lands on an EXISTING guest
    // (duplicate match or explicit link): corrected fields are applied,
    // empty ones preserve the stored value. Linking used to skip all
    // guest updates entirely, so corrections on a linked guest were lost.
    const applyCorrectedToGuest = (gid: number) => {
      db.prepare(
        `UPDATE guests SET
           full_name = COALESCE(NULLIF(?, ''), full_name),
           full_name_ar = COALESCE(NULLIF(?, ''), full_name_ar),
           nationality = COALESCE(NULLIF(?, ''), nationality),
           date_of_birth = COALESCE(NULLIF(?, ''), date_of_birth),
           id_issue_date = COALESCE(NULLIF(?, ''), id_issue_date),
           id_expiry_date = COALESCE(NULLIF(?, ''), id_expiry_date),
           gender = COALESCE(NULLIF(?, ''), gender),
           address = COALESCE(NULLIF(?, ''), address),
           spouse_full_name = COALESCE(NULLIF(?, ''), spouse_full_name),
           spouse_id_number = COALESCE(NULLIF(?, ''), spouse_id_number),
           updated_at = datetime('now')
         WHERE id = ?`
      ).run(
        fullName,
        fullNameAr,
        fields.nationality || '',
        fields.dateOfBirth || '',
        fields.issueDate || '',
        fields.expiryDate || '',
        fields.gender || '',
        fields.address || '',
        spouseFullName,
        spouseIdNumber,
        gid
      );
    };

    let guestId = linkGuestId ? Number(linkGuestId) : null;
    if (guestId) {
      const linked = db
        .prepare('SELECT id FROM guests WHERE property_id = ? AND id = ? AND merged_into_guest_id IS NULL')
        .get(pid, guestId) as { id: number } | undefined;
      if (!linked) throw new ReservationError('NOT_FOUND', 'Linked guest not found', 404);
      applyCorrectedToGuest(guestId);
    } else {
      const existing = db
        .prepare('SELECT id FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
        .get(pid, idNumber) as { id: number } | undefined;
      if (existing) {
        guestId = existing.id;
        applyCorrectedToGuest(guestId);
      } else {
        const gCode = nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
        const gIns = db
          .prepare(
            `INSERT INTO guests (
              property_id, guest_code, full_name, full_name_ar, document_type, id_number,
              nationality, date_of_birth, id_issue_date, id_expiry_date, phone, gender, address,
              spouse_full_name, spouse_id_number, created_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            pid,
            gCode,
            fullName,
            fullNameAr,
            fields.documentType || doc.document_type,
            idNumber,
            fields.nationality || '',
            fields.dateOfBirth || '',
            fields.issueDate || '',
            fields.expiryDate || '',
            fields.phone || '',
            fields.gender || '',
            fields.address || '',
            spouseFullName,
            spouseIdNumber,
            req.user!.id
          );
        guestId = Number(gIns.lastInsertRowid);
      }
    }

    // Marriage certificate: create-or-link the wife as a second guest
    // (dedup by her national ID). Her spouse fields point back at the
    // husband, and the husband's record already carries her name/ID
    // (spouse_full_name / spouse_id_number, applied above). Runs only
    // when the wife's ID and at least one marriage anchor (date or
    // certificate number) are present — otherwise the primary guest is
    // still created with the spouse fields, and the wife is linked later.
    let spouseGuestId: number | null = null;
    if (
      isMarriageDoc &&
      spouseIdNumber &&
      (String(fields.marriageDate || '').trim() || String(fields.certificateNumber || '').trim())
    ) {
      if (!spouseFullName) {
        throw new ReservationError('MISSING_OCR_FIELDS', 'Wife full name is required to link the second guest');
      }
      const spouseNameAr = /[\u0600-\u06FF]/.test(spouseFullName) ? spouseFullName : '';
      const spouseDob = String(fields.spouseDateOfBirth || '').trim();
      const spouseNat = String(fields.spouseNationality || '').trim();
      const existingSpouse = db
        .prepare('SELECT id FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
        .get(pid, spouseIdNumber) as { id: number } | undefined;
      if (existingSpouse) {
        spouseGuestId = existingSpouse.id;
        db.prepare(
          `UPDATE guests SET
             full_name = COALESCE(NULLIF(?, ''), full_name),
             full_name_ar = COALESCE(NULLIF(?, ''), full_name_ar),
             nationality = COALESCE(NULLIF(?, ''), nationality),
             date_of_birth = COALESCE(NULLIF(?, ''), date_of_birth),
             gender = COALESCE(NULLIF(?, ''), gender),
             spouse_full_name = COALESCE(NULLIF(?, ''), spouse_full_name),
             spouse_id_number = COALESCE(NULLIF(?, ''), spouse_id_number),
             updated_at = datetime('now')
           WHERE id = ?`
        ).run(spouseFullName, spouseNameAr, spouseNat, spouseDob, 'female', fullName, idNumber, spouseGuestId);
      } else {
        const sCode = nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
        const sIns = db
          .prepare(
            `INSERT INTO guests (
              property_id, guest_code, full_name, full_name_ar, document_type, id_number,
              nationality, date_of_birth, phone, gender, address,
              spouse_full_name, spouse_id_number, created_by
            ) VALUES (?, ?, ?, ?, 'NATIONAL_ID', ?, ?, ?, '', 'female', '', ?, ?, ?)`
          )
          .run(
            pid,
            sCode,
            spouseFullName,
            spouseNameAr,
            spouseIdNumber,
            spouseNat,
            spouseDob,
            fullName,
            idNumber,
            req.user!.id
          );
        spouseGuestId = Number(sIns.lastInsertRowid);
      }
    }

    db.prepare(
      `UPDATE ocr_documents
       SET status = 'APPROVED', guest_id = ?, booking_id = COALESCE(?, booking_id),
           corrected_json = ?, reviewed_by = ?, approved_by = ?,
           reviewed_at = datetime('now'), approved_at = datetime('now'), notes = ?
       WHERE id = ?`
    ).run(guestId, bookingId ? Number(bookingId) : null, JSON.stringify(fields), req.user!.id, req.user!.id, notes || '', docId);

    writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'OCR_APPROVED',
      entityType: 'OCR_DOCUMENT',
      entityId: docId,
      after: { guestId, idNumber, fullName, ...(spouseGuestId ? { spouseGuestId } : {}) }
    });

    return { status: 'APPROVED', guestId, ...(spouseGuestId ? { spouseGuestId } : {}) };
  });

  res.json(outcome);
});

// DELETE an OCR document: removes the row AND its image file from disk.
// Manager-only (ocr.approve, like review). 404 when the document does
// not exist. A missing image file never blocks deleting the row.
pmsRouter.delete('/ocr/documents/:id', requireAuth, requirePermission('ocr.approve'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const docId = Number(req.params.id);
  const doc = db.prepare('SELECT id, image_path, status FROM ocr_documents WHERE id = ? AND property_id = ?').get(docId, pid) as
    | { id: number; image_path: string; status: string }
    | undefined;
  if (!doc) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'OCR document not found' });
    return;
  }
  if (doc.image_path) {
    try {
      if (fs.existsSync(doc.image_path)) fs.unlinkSync(doc.image_path);
    } catch {
      // best effort: the row delete below still runs
    }
  }
  db.prepare('DELETE FROM ocr_documents WHERE id = ?').run(docId);
  writeAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'OCR_DOCUMENT_DELETED',
    entityType: 'OCR_DOCUMENT',
    entityId: docId,
    before: { status: doc.status }
  });
  res.json({ status: 'DELETED', documentId: docId });
});

// ===== RESERVATIONS, GROUPS & CALENDAR =====
pmsRouter.get('/reservations/availability', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const { checkInDate, checkOutDate, roomTypeId, excludeStayId } = req.query;
  const rooms = getAvailableRooms(
    db,
    req.user!.propertyId,
    String(checkInDate || ''),
    String(checkOutDate || ''),
    roomTypeId ? Number(roomTypeId) : undefined,
    excludeStayId ? Number(excludeStayId) : undefined
  );
  // Suites for the same range: a suite is bookable as a whole ONLY when
  // every child room is free; individual children stay bookable.
  const suites = (db.prepare('SELECT id FROM suites WHERE property_id = ? AND is_active = 1').all(req.user!.propertyId) as Array<{ id: number }>).map(
    (s) => {
      const suite = getSuiteWithChildren(db, req.user!.propertyId, s.id)!;
      const avail = getSuiteAvailability(db, req.user!.propertyId, s.id, String(checkInDate || ''), String(checkOutDate || ''));
      return { ...suite, children: avail.children, available: avail.available, blockedRooms: avail.blockedRooms };
    }
  );
  res.json({ rooms, suites });
});

pmsRouter.get('/reservations/calendar', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const startDate = String(req.query.startDate || formatDateISO());
  const endDate = String(req.query.endDate || startDate);

  const rooms = db
    .prepare(
      `SELECT r.id, r.room_number, r.status, r.building_id, r.floor_id, r.room_type_id,
              rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en, rt.base_rate,
              b.name_ar AS building_name_ar, f.name_ar AS floor_name_ar,
              su.id AS suite_id, su.name_ar AS suite_name_ar, su.name_en AS suite_name_en,
              su.whole_rate AS suite_whole_rate
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN buildings b ON b.id = r.building_id
       JOIN floors f ON f.id = r.floor_id
       LEFT JOIN suite_rooms sr ON sr.room_id = r.id AND sr.property_id = r.property_id
       LEFT JOIN suites su ON su.id = sr.suite_id AND su.is_active = 1
       WHERE r.property_id = ? AND r.is_active = 1
       ORDER BY r.room_number ASC`
    )
    .all(pid);

  // Suites for this range: each suite's children, its occupancy status,
  // and any whole-suite booking overlapping the range — so the calendar
  // can group a suite's rooms together and show at a glance whether the
  // suite is fully booked, partially occupied, or free.
  const suites = (db.prepare('SELECT * FROM suites WHERE property_id = ? AND is_active = 1 ORDER BY name_ar ASC').all(pid) as Array<{
    id: number; name_ar: string; name_en: string; whole_rate: number;
  }>).map((s) => {
    const children = getSuiteChildren(db, pid, s.id);
    const childIds = new Set(children.map((c) => c.room_id));
    const overlapping = (db.prepare(
      `SELECT DISTINCT s.booking_id, bk.booking_number, g.full_name_ar, g.full_name,
              MIN(s.check_in_date) AS check_in_date, MAX(s.check_out_date) AS check_out_date
       FROM stays s
       JOIN bookings bk ON bk.id = s.booking_id
       JOIN guests g ON g.id = bk.primary_guest_id
       WHERE s.property_id = ? AND s.suite_id = ? AND bk.suite_mode = 'WHOLE'
         AND s.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date <= ? AND s.check_out_date >= ?
       GROUP BY s.booking_id`
    ).all(pid, s.id, endDate, startDate) as Array<Record<string, unknown>>).map((b) => ({
      bookingId: b.booking_id, bookingNumber: b.booking_number,
      guestNameAr: b.full_name_ar, guestName: b.full_name,
      checkInDate: b.check_in_date, checkOutDate: b.check_out_date
    }));
    // Per-child occupancy in this range (any overlapping non-cancelled stay).
    const occupiedChildIds = new Set<number>();
    for (const st of db.prepare(
      `SELECT room_id FROM stays
       WHERE property_id = ? AND suite_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')
         AND check_in_date <= ? AND check_out_date >= ?`
    ).all(pid, s.id, endDate, startDate) as Array<{ room_id: number }>) occupiedChildIds.add(st.room_id);
    const occupiedCount = children.filter((c) => occupiedChildIds.has(c.room_id)).length;
    const status = occupiedCount === 0 ? 'FREE' : occupiedCount >= children.length ? 'FULL' : 'PARTIAL';
    return {
      id: s.id, nameAr: s.name_ar, nameEn: s.name_en, wholeRate: s.whole_rate,
      children: children.map((c) => ({ roomId: c.room_id, roomNumber: c.room_number, occupied: occupiedChildIds.has(c.room_id) })),
      occupiedCount, totalCount: children.length, status, wholeBookings: overlapping
    };
  });

  const stays = db
    .prepare(
      `SELECT s.*, bk.booking_number, bk.booking_group_id, bk.suite_mode, g.full_name, g.full_name_ar, g.vip_level,
              su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
       FROM stays s
       JOIN bookings bk ON bk.id = s.booking_id
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN suites su ON su.id = s.suite_id
       WHERE s.property_id = ? AND s.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date <= ? AND s.check_out_date >= ?
       ORDER BY s.check_in_date ASC`
    )
    // Widen the window by a day each side so a stay whose half-day makes
    // its effective range overlap the window is not missed.
    .all(pid, addDaysISO(endDate, 1), addDaysISO(startDate, -1)) as Array<Record<string, unknown>>;

  // Half-day widens the blocked window: expose the effective dates the
  // calendar must render so a half-day stay blocks the neighbouring day.
  const staysWithEffective = stays.map((s) => {
    const { effectiveIn, effectiveOut } = effectiveStayRange({
      check_in_date: String(s.check_in_date),
      check_out_date: String(s.check_out_date),
      half_day_before: Number(s.half_day_before || 0),
      half_day_after: Number(s.half_day_after || 0)
    });
    return { ...s, effectiveCheckInDate: effectiveIn, effectiveCheckOutDate: effectiveOut };
  });

  res.json({ rooms, stays: staysWithEffective, suites, channelBlocks: db
    .prepare(
      `SELECT cb.*, c.code AS channel_code, c.name_ar AS channel_name_ar, r.room_number
       FROM channel_blocks cb
       JOIN channel_listings cl ON cl.id = cb.channel_listing_id
       JOIN channels c ON c.id = cl.channel_id
       JOIN rooms r ON r.id = cb.room_id
       WHERE cb.property_id = ? AND cb.status IN ('ACTIVE','CONFLICT')
         AND cb.start_date <= ? AND cb.end_date >= ?
       ORDER BY cb.start_date ASC`
    )
    .all(pid, endDate, startDate) });
});

pmsRouter.get('/reservations/groups', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const q = String(req.query.q || '').trim();
  const statusFilter = String(req.query.status || '').trim();
  const where: string[] = ['bg.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (q) {
    where.push('(bg.group_name LIKE ? OR bg.group_code LIKE ? OR ca.name LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  if (statusFilter) {
    where.push('bg.status = ?');
    params.push(statusFilter);
  }
  const groups = db
    .prepare(
      `SELECT bg.*, ca.name AS corporate_name, g.full_name_ar AS leader_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.booking_group_id = bg.id) AS bookings_count,
              (SELECT COUNT(*) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS stays_count,
              (SELECT COALESCE(SUM(s.adults + s.children), 0) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS total_guests,
              (SELECT MIN(s.check_in_date) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS min_check_in,
              (SELECT MAX(s.check_out_date) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS max_check_out
       FROM booking_groups bg
       LEFT JOIN corporate_accounts ca ON ca.id = bg.corporate_account_id
       LEFT JOIN guests g ON g.id = bg.leader_guest_id
       WHERE ${where.join(' AND ')} ORDER BY bg.id DESC`
    )
    .all(...params) as Array<Record<string, unknown> & { id: number }>;
  // Group totals are expressed in the BASE currency. The old query
  // summed stay totals (each in its booking's currency) 1:1 with
  // payments.amount (base currency) — a USD group of 6,048 due with a
  // 6,045 EGP payment showed 3 remaining instead of ~5,922 USD. Sum
  // each booking's own financial summary (total and net collected, in
  // the booking currency) and convert each to base at the latest
  // stored rate before adding — never add across currencies.
  const base = getBaseCurrency(db, pid);
  const enriched = groups.map((g) => {
    // Keep the stored lifecycle status truthful: it used to never be
    // written at all, so a group stayed ACTIVE forever. Sync from the
    // bookings on read (only writes when the derived status changed).
    const derived = syncGroupStatus(db, g.id);
    const bookings = db
      .prepare('SELECT id, currency FROM bookings WHERE property_id = ? AND booking_group_id = ?')
      .all(pid, g.id) as Array<{ id: number; currency: string }>;
    // Group totals in the BASE currency. A booking in a currency with
    // NO stored rate is EXCLUDED from both totals (never added 1:1)
    // and its currency is flagged, so the group never shows a wrong
    // converted total. Pending-approval money and overpayment are
    // reported as their own figures: pending NEVER reduces the due,
    // and overpayment is shown, never netted silently (P1-11).
    const fins = bookings.map((b) => ({ fin: getBookingFinancialSummary(db, b.id), currency: String(b.currency || base) }));
    const totalConv = sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.totalAmount, currency: x.currency })));
    const paidConv = sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.netCollected, currency: x.currency })));
    const dueConv = sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.balanceDue, currency: x.currency })));
    const pendingConv = sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.pendingApprovalAmount, currency: x.currency })));
    const overConv = sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.overpayment, currency: x.currency })));
    const fxUnconvertedCurrencies = [...new Set([...totalConv.unconvertedCurrencies, ...paidConv.unconvertedCurrencies])].sort();
    return {
      ...g,
      status: derived,
      total_amount: totalConv.total,
      paid_amount: paidConv.total,
      due_amount: dueConv.total,
      pending_amount: pendingConv.total,
      overpayment_amount: overConv.total,
      totals_currency: base,
      fx_unconverted: fxUnconvertedCurrencies.length > 0 ? 1 : 0,
      fx_unconverted_currencies: fxUnconvertedCurrencies
    };
  });
  res.json({ groups: enriched });
});

pmsRouter.get('/reservations/groups/:id', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const groupId = Number(req.params.id);
  const group = db
    .prepare(
      `SELECT bg.*, ca.name AS corporate_name, g.full_name_ar AS leader_name
       FROM booking_groups bg
       LEFT JOIN corporate_accounts ca ON ca.id = bg.corporate_account_id
       LEFT JOIN guests g ON g.id = bg.leader_guest_id
       WHERE bg.id = ? AND bg.property_id = ?`
    )
    .get(groupId, pid);
  if (!group) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Group not found' });
    return;
  }
  const bookings = db
    .prepare(
      `SELECT bk.*, g.full_name, g.full_name_ar, g.phone, bs.name_ar AS source_name_ar, bs.name_en AS source_name_en
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ?
       ORDER BY bk.id DESC`
    )
    .all(pid, groupId) as Array<{ id: number }>;
  const enriched = bookings.map((b) => {
    const stays = db
      .prepare(
        `SELECT s.*, r.room_number, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
                su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
         FROM stays s JOIN rooms r ON r.id = s.room_id JOIN room_types rt ON rt.id = s.room_type_id
         LEFT JOIN suites su ON su.id = s.suite_id
         WHERE s.booking_id = ? ORDER BY s.id ASC`
      )
      .all(b.id);
    const financials = getBookingFinancialSummary(db, b.id);
    return { ...b, stays, financials };
  });
  // The group folio: one balance for the whole group (sum of the
  // bookings' summaries, FX-safe, pending shown separately) + the
  // master payment history (each group payment with its per-booking
  // allocations). The stored status is synced from the bookings.
  const summary = getGroupFinancialSummary(db, pid, groupId);
  syncGroupStatus(db, groupId);
  const groupPayments = db
    .prepare(
      `SELECT gp.*, u.full_name AS recorded_by_name, cc.name_ar AS container_name_ar
       FROM group_payments gp
       LEFT JOIN users u ON u.id = gp.recorded_by
       LEFT JOIN cash_containers cc ON cc.id = gp.container_id
       WHERE gp.property_id = ? AND gp.group_id = ? ORDER BY gp.id DESC`
    )
    .all(pid, groupId) as Array<Record<string, unknown> & { id: number }>;
  const paymentsWithAllocations = groupPayments.map((gp) => ({
    ...gp,
    allocations: db
      .prepare(
        `SELECT a.*, bk.booking_number, p.payment_number
         FROM group_payment_allocations a
         JOIN bookings bk ON bk.id = a.booking_id
         JOIN payments p ON p.id = a.payment_id
         WHERE a.group_payment_id = ? ORDER BY a.id ASC`
      )
      .all(gp.id)
  }));
  res.json({ group: { ...group, status: summary.derivedStatus }, bookings: enriched, summary, groupPayments: paymentsWithAllocations });
});

pmsRouter.post('/reservations/groups', requireAuth, requirePermission('reservations.create'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { groupName, corporateAccountId, leaderGuestId, contactPhone, contactEmail, notes } = req.body || {};
  if (!groupName) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'groupName is required' });
    return;
  }
  const code = nextSequenceNumber(db, 'booking_groups', 'group_code', 'GRP', pid);
  const r = db
    .prepare(
      `INSERT INTO booking_groups (property_id, group_code, group_name, corporate_account_id, leader_guest_id, contact_phone, contact_email, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(pid, code, groupName, corporateAccountId ?? null, leaderGuestId ?? null, contactPhone || '', contactEmail || '', notes || '', req.user!.id);
  res.status(201).json({ id: Number(r.lastInsertRowid), groupCode: code });
});

// ===== GROUP OPERATIONS (Track 1 P1) =====
// Edit the master record (rename, corporate, leader, contact, notes).
// The status lifecycle is derived from the bookings (syncGroupStatus),
// never typed in by hand.
pmsRouter.patch('/reservations/groups/:id', requireAuth, requirePermission('reservations.edit'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const groupId = Number(req.params.id);
  const group = db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, pid);
  if (!group) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Group not found' });
    return;
  }
  const b = req.body || {};
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  // A key present in the body is set (null clears); an absent key is untouched.
  const put = (col: string, value: string | number | null | undefined) => {
    if (value !== undefined) {
      sets.push(`${col} = ?`);
      params.push(value);
    }
  };
  put('group_name', typeof b.groupName === 'string' && b.groupName.trim() ? b.groupName.trim() : undefined);
  put('corporate_account_id', b.corporateAccountId === undefined ? undefined : b.corporateAccountId === null ? null : Number(b.corporateAccountId));
  put('leader_guest_id', b.leaderGuestId === undefined ? undefined : b.leaderGuestId === null ? null : Number(b.leaderGuestId));
  put('contact_phone', b.contactPhone);
  put('contact_email', b.contactEmail);
  put('notes', b.notes);
  if (sets.length === 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Nothing to update' });
    return;
  }
  sets.push("updated_at = datetime('now')");
  db.prepare(`UPDATE booking_groups SET ${sets.join(', ')} WHERE id = ?`).run(...params, groupId);
  writeArabicAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'GROUP_UPDATED',
    entityType: 'GROUP',
    entityId: groupId,
    entityLabel: `GRP-${groupId}`,
    messageAr: 'تم تعديل بيانات المجموعة',
    after: b
  });
  res.json({ ok: true, id: groupId });
});

// Bulk check-in / check-out for a whole group — one action for all its
// rooms. Per-stay guards (dirty-room gate, balance block on check-out)
// still apply per stay; the response lists what moved and what failed,
// with the reason, per room. (Check-in is not gated on the deposit —
// owner decision 2026-12-03.)
pmsRouter.post('/reservations/groups/:id/check-in', requireAuth, requirePermission('frontdesk.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const out = bulkGroupCheckIn(db, req.user!.propertyId, Number(req.params.id), req.user!);
  res.json({ ok: true, ...out });
});

pmsRouter.post('/reservations/groups/:id/check-out', requireAuth, requirePermission('frontdesk.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const out = bulkGroupCheckOut(db, req.user!.propertyId, Number(req.params.id), req.user!);
  res.json({ ok: true, ...out });
});

// Cancel a whole group (every CONFIRMED stay, policy fee each). A guest
// who is already checked in is skipped, never cancelled by a group action.
pmsRouter.post('/reservations/groups/:id/cancel', requireAuth, requirePermission('reservations.cancel'), (req: AuthedRequest, res) => {
  const db = getDb();
  const out = cancelGroup(db, req.user!.propertyId, Number(req.params.id), req.user!, (req.body || {}).reason || 'Group cancelled');
  res.json({ ok: true, ...out });
});

// Group payment (settle the master): ONE payment from the group leader
// that the server splits across the group's bookings, oldest arrival
// first, each split recorded as a normal per-booking payment (same
// approval flow, same container rule, same frozen FX). The amount is in
// the BASE currency (the group folio is base-denominated); each booking's
// share is converted to its own currency at the STORED rate — never 1:1.
// A booking with no stored rate is skipped and reported, never guessed.
// Overpaying the group due is refused, naming the due.
pmsRouter.post('/reservations/groups/:id/pay', requireAuth, requirePermission('payments.record'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const groupId = Number(req.params.id);
  const b = req.body || {};
  const summary = getGroupFinancialSummary(db, pid, groupId);
  const base = summary.baseCurrency;
  const amountBase = roundMoney(Number(b.amountBase ?? b.amount ?? 0));
  if (!(amountBase > 0)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'amountBase must be greater than zero' });
    return;
  }
  if (amountBase > summary.totalsBase.guestDue + 0.01) {
    res.status(409).json({
      error: 'GROUP_PAYMENT_EXCEEDS_DUE',
      message: `Group payment ${amountBase} ${base} exceeds the group balance due ${summary.totalsBase.guestDue} ${base} — pay at most the due`,
      due: summary.totalsBase.guestDue,
      currency: base
    });
    return;
  }
  const containerId = b.containerId ? Number(b.containerId) : null;
  if (!containerId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'containerId is required — pick the container, never the cashbox' });
    return;
  }
  const target = resolveCashTarget(db, pid, { containerId });
  if (!target) {
    res.status(404).json({ error: 'CASH_BOX_NOT_FOUND', message: 'Container not found' });
    return;
  }
  const staleRateConfirmed = Boolean(b.staleRateConfirmed);
  // Allocation plan (stored rates only): oldest arrival first.
  let remaining = amountBase;
  const plan: Array<{ line: (typeof summary.bookings)[number]; allocBase: number; allocBooking: number }> = [];
  const skipped: Array<{ bookingNumber: string; currency: string; reason: string }> = [];
  for (const line of summary.bookings) {
    if (remaining <= 0.005) break;
    // Guest view: a booking whose due is already covered by pending
    // payments owes nothing more — never allocate a new payment to it.
    if (line.guestDue <= 0.005) continue;
    const dueConv = sumInBaseCurrency(db, pid, [{ amount: line.guestDue, currency: line.currency }]);
    if (dueConv.unconvertedCurrencies.length > 0) {
      skipped.push({ bookingNumber: line.bookingNumber, currency: line.currency, reason: 'NO_FX_RATE' });
      continue;
    }
    const allocBase = Math.min(remaining, roundMoney(dueConv.total));
    if (allocBase <= 0.005) continue;
    const rate = storedRateOrNull(db, pid, base, line.currency);
    if (rate === null) {
      skipped.push({ bookingNumber: line.bookingNumber, currency: line.currency, reason: 'NO_FX_RATE' });
      continue;
    }
    let allocBooking = roundMoney(allocBase * rate);
    if (allocBooking > line.guestDue) allocBooking = roundMoney(line.guestDue);
    if (allocBooking <= 0.005) continue;
    plan.push({ line, allocBase, allocBooking });
    remaining = roundMoney(remaining - allocBase);
  }
  if (plan.length === 0) {
    res.status(409).json({
      error: 'GROUP_PAYMENT_NOT_ALLOCATED',
      message: 'Nothing could be allocated — every booking with a due is in a currency with no stored exchange rate',
      skipped
    });
    return;
  }
  // Resolve FX for every split BEFORE the transaction (live fetch is async).
  const resolved: Array<{ planItem: (typeof plan)[number]; fx: Awaited<ReturnType<typeof resolvePaymentFx>> }> = [];
  for (const planItem of plan) {
    const fx = await resolvePaymentFx(db, pid, req.user!, {
      currency: planItem.line.currency,
      originalAmount: planItem.allocBooking,
      bookingId: planItem.line.bookingId,
      staleRateConfirmed
    });
    resolved.push({ planItem, fx });
  }
  runIdempotent(req, res, (txDb) => {
    const paymentNumber = nextSequenceNumber(txDb, 'group_payments', 'payment_number', 'GRP-PAY', pid);
    const allocations: Array<{ bookingNumber: string; paymentNumber: string; amountBase: number; amountBookingCurrency: number; bookingCurrency: string }> = [];
    let totalBase = 0;
    const createdPayments: Array<{ paymentId: number; bookingId: number; amountBase: number; amountBookingCurrency: number; bookingCurrency: string }> = [];
    for (const { planItem, fx } of resolved) {
      const guestRow = txDb.prepare('SELECT primary_guest_id FROM bookings WHERE id = ?').get(planItem.line.bookingId) as { primary_guest_id: number } | undefined;
      const created = createPaymentRecord(txDb, {
        propertyId: pid,
        user: req.user!,
        body: {
          bookingId: planItem.line.bookingId,
          stayId: planItem.line.rooms[0]?.stayId ?? null,
          guestId: guestRow?.primary_guest_id ?? null,
          containerId,
          paymentMethod: b.paymentMethod || 'CASH',
          gatewayReference: b.gatewayReference || '',
          proofPhotoPath: b.proofPhotoPath || '',
          notes: `دفعة جماعية للمجموعة ${summary.groupCode}${b.notes ? ` — ${String(b.notes)}` : ''}`
        },
        fx
      });
      createdPayments.push({
        paymentId: created.paymentId,
        bookingId: planItem.line.bookingId,
        amountBase: created.accountingAmount,
        amountBookingCurrency: created.bookingAmount,
        bookingCurrency: created.bookingCurrency
      });
      totalBase = roundMoney(totalBase + created.accountingAmount);
      allocations.push({
        bookingNumber: planItem.line.bookingNumber,
        paymentNumber: created.paymentNumber,
        amountBase: created.accountingAmount,
        amountBookingCurrency: created.bookingAmount,
        bookingCurrency: created.bookingCurrency
      });
    }
    const gpId = Number(
      txDb
        .prepare(
          `INSERT INTO group_payments (property_id, group_id, payment_number, total_base, currency, container_id, payment_method, gateway_reference, notes, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(pid, groupId, paymentNumber, totalBase, base, containerId, b.paymentMethod || 'CASH', b.gatewayReference || '', b.notes || '', req.user!.id).lastInsertRowid
    );
    for (const cp of createdPayments) {
      txDb
        .prepare(
          `INSERT INTO group_payment_allocations (group_payment_id, payment_id, booking_id, amount_base, amount_booking_currency, booking_currency)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(gpId, cp.paymentId, cp.bookingId, cp.amountBase, cp.amountBookingCurrency, cp.bookingCurrency);
    }
    writeArabicAuditLog(txDb, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'GROUP_PAYMENT_RECORDED',
      entityType: 'GROUP',
      entityId: groupId,
      entityLabel: summary.groupCode,
      messageAr: `تم تسجيل دفعة جماعية ${paymentNumber} بقيمة ${totalBase} ${base} للمجموعة ${summary.groupCode} — موزعة على ${allocations.length} حجوزات — بانتظار الاعتماد`,
      after: { paymentNumber, totalBase, currency: base, allocations }
    });
    const after = getGroupFinancialSummary(txDb, pid, groupId);
    return {
      statusCode: 201,
      body: {
        ok: true,
        groupPaymentId: gpId,
        paymentNumber,
        totalBase,
        currency: base,
        allocations,
        skipped,
        dueAfter: after.totalsBase.guestDue,
        pendingAfter: after.totalsBase.pending
      }
    };
  });
});

// Quick Group Booking: create the group (or use an existing one) AND its
// rooms in one flow — "6 rooms, 3 nights, one rate". One booking with one
// stay per room, all under the new/existing group, leader as the primary
// guest. Rooms are picked from live availability (first N free rooms of
// the type); if fewer are free the request is refused naming the count.
pmsRouter.post('/reservations/groups/quick-booking', requireAuth, requirePermission('reservations.create'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const roomsCount = Number(b.roomsCount || 0);
  if (!b.leaderGuestId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'leaderGuestId is required' });
    return;
  }
  if (!b.roomTypeId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'roomTypeId is required' });
    return;
  }
  if (!(roomsCount >= 1 && roomsCount <= 20)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'roomsCount must be between 1 and 20' });
    return;
  }
  const checkInDate = String(b.checkInDate || '');
  const checkOutDate = String(b.checkOutDate || '');
  if (!checkInDate || !checkOutDate) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'checkInDate and checkOutDate are required' });
    return;
  }
  const guest = db.prepare('SELECT id FROM guests WHERE id = ? AND property_id = ?').get(Number(b.leaderGuestId), pid);
  if (!guest) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Leader guest not found' });
    return;
  }
  const available = getAvailableRooms(db, pid, checkInDate, checkOutDate, Number(b.roomTypeId));
  if (available.length < roomsCount) {
    res.status(409).json({
      error: 'ROOMS_NOT_AVAILABLE',
      message: `Only ${available.length} rooms of this type are free for ${checkInDate} → ${checkOutDate} — requested ${roomsCount}`,
      available: available.length,
      requested: roomsCount
    });
    return;
  }
  const fxRate = await resolveBookingFxRate(db, pid, b.currency, Boolean(b.staleRateConfirmed));
  runIdempotent(req, res, (txDb) => {
    let groupId = b.groupId ? Number(b.groupId) : null;
    let groupCode = '';
    if (groupId) {
      const g = txDb.prepare('SELECT group_code FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, pid) as { group_code: string } | undefined;
      if (!g) throw new ReservationError('GROUP_NOT_FOUND', 'Group not found', 404);
      groupCode = g.group_code;
    } else {
      const groupName = String(b.groupName || '').trim();
      if (!groupName) throw new ReservationError('GROUP_NAME_REQUIRED', 'groupName is required when creating a new group', 400);
      groupCode = nextSequenceNumber(txDb, 'booking_groups', 'group_code', 'GRP', pid);
      groupId = Number(
        txDb
          .prepare(
            `INSERT INTO booking_groups (property_id, group_code, group_name, corporate_account_id, leader_guest_id, contact_phone, contact_email, notes, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(pid, groupCode, groupName, b.corporateAccountId ? Number(b.corporateAccountId) : null, Number(b.leaderGuestId), b.contactPhone || '', b.contactEmail || '', b.notes || '', req.user!.id).lastInsertRowid
      );
    }
    const rooms = available.slice(0, roomsCount) as Array<{ id: number; room_number: string }>;
    const nightlyRate = b.nightlyRate !== undefined && b.nightlyRate !== null && b.nightlyRate !== '' ? Number(b.nightlyRate) : undefined;
    const out = createBooking(txDb, {
      propertyId: pid,
      primaryGuestId: Number(b.leaderGuestId),
      bookingGroupId: groupId,
      bookingSourceId: b.bookingSourceId ? Number(b.bookingSourceId) : null,
      corporateAccountId: b.corporateAccountId ? Number(b.corporateAccountId) : null,
      ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
      currency: b.currency || getBaseCurrency(txDb, pid),
      discountType: 'NONE',
      discountValue: 0,
      taxExempt: true,
      notes: b.notes || '',
      fxRate,
      stays: rooms.map((r) => ({
        roomId: r.id,
        checkInDate,
        checkOutDate,
        ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
        adults: Number(b.adults || 2),
        children: Number(b.children || 0),
        nightlyRateOverride: nightlyRate
      })),
      user: req.user!
    });
    return {
      statusCode: 201,
      body: { ok: true, groupId, groupCode, bookingId: out.bookingId, bookingNumber: out.bookingNumber, rooms: rooms.map((r) => r.room_number) }
    };
  });
});

pmsRouter.get('/reservations/bookings', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = req.query.status ? String(req.query.status) : '';
  const q = req.query.q ? `%${String(req.query.q).trim()}%` : '';
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));

  const where: string[] = ['bk.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (status) {
    where.push('bk.status = ?');
    params.push(status);
  }
  if (q) {
    where.push('(bk.booking_number LIKE ? OR g.full_name LIKE ? OR g.full_name_ar LIKE ? OR g.phone LIKE ? OR EXISTS (SELECT 1 FROM stays sq JOIN rooms rq ON rq.id = sq.room_id WHERE sq.booking_id = bk.id AND rq.room_number LIKE ?))');
    params.push(q, q, q, q, q);
  }
  if (req.query.sourceId) {
    where.push('bk.booking_source_id = ?');
    params.push(Number(req.query.sourceId));
  }
  if (req.query.roomTypeId) {
    where.push('EXISTS (SELECT 1 FROM stays st WHERE st.booking_id = bk.id AND st.room_type_id = ?)');
    params.push(Number(req.query.roomTypeId));
  }
  if (req.query.paymentMethod) {
    where.push('EXISTS (SELECT 1 FROM payments pm WHERE pm.booking_id = bk.id AND pm.payment_method = ?)');
    params.push(String(req.query.paymentMethod));
  }
  if (req.query.dateFrom) {
    where.push('EXISTS (SELECT 1 FROM stays sd WHERE sd.booking_id = bk.id AND sd.check_out_date >= ?)');
    params.push(String(req.query.dateFrom));
  }
  if (req.query.dateTo) {
    where.push('EXISTS (SELECT 1 FROM stays sd2 WHERE sd2.booking_id = bk.id AND sd2.check_in_date <= ?)');
    params.push(String(req.query.dateTo));
  }
  params.push(limit);

  const bookings = db
    .prepare(
      `SELECT bk.*, g.full_name, g.full_name_ar, g.phone, bg.group_code, bg.group_name,
              bs.name_ar AS source_name_ar, bs.name_en AS source_name_en,
              (SELECT GROUP_CONCAT(DISTINCT pm.payment_method) FROM payments pm WHERE pm.booking_id = bk.id AND pm.status != 'REJECTED') AS payment_methods
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN booking_groups bg ON bg.id = bk.booking_group_id
       LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
       WHERE ${where.join(' AND ')}
       ORDER BY bk.id DESC LIMIT ?`
    )
    .all(...params) as Array<{ id: number }>;

  const enriched = bookings.map((b) => {
    const stays = db
      .prepare(
        `SELECT s.*, r.room_number, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
                su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
         FROM stays s
         JOIN rooms r ON r.id = s.room_id
         JOIN room_types rt ON rt.id = s.room_type_id
         LEFT JOIN suites su ON su.id = s.suite_id
         WHERE s.booking_id = ? ORDER BY s.id ASC`
      )
      .all(b.id);
    const financials = getBookingFinancialSummary(db, b.id);
    // Buffet-only summary (base currency) so the booking card can say
    // "طلبات بوفيه: X — متبقي Y" and link to the buffet card.
    const buffet = getBookingBuffetSummary(db, b.id);
    return { ...b, stays, financials, buffet };
  });

  res.json({ bookings: enriched });
});

pmsRouter.get('/reservations/bookings/:id', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.id);
  const booking = db
    .prepare(
      `SELECT bk.*, g.full_name, g.full_name_ar, g.phone, g.id_number, g.nationality,
              bg.group_code, bg.group_name
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN booking_groups bg ON bg.id = bk.booking_group_id
       WHERE bk.id = ? AND bk.property_id = ?`
    )
    .get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Booking not found' });
    return;
  }

  const stays = db
    .prepare(
      `SELECT s.*, r.room_number, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN room_types rt ON rt.id = s.room_type_id
       LEFT JOIN suites su ON su.id = s.suite_id
       WHERE s.booking_id = ?`
    )
    .all(bookingId) as Array<{ id: number }>;

  const staysWithGuests = stays.map((st) => ({
    ...st,
    guests: db
      .prepare(
        `SELECT g.id, g.guest_code, g.full_name, g.full_name_ar, g.phone, sg.is_primary
         FROM stay_guests sg JOIN guests g ON g.id = sg.guest_id WHERE sg.stay_id = ?`
      )
      .all(st.id)
  }));

  const charges = db
    .prepare('SELECT * FROM folio_charges WHERE booking_id = ? ORDER BY created_at DESC')
    .all(bookingId);
  const payments = db
    .prepare(
      `SELECT p.*, cb.name_ar AS cash_box_name_ar, cb.name_en AS cash_box_name_en
       FROM payments p JOIN cash_boxes cb ON cb.id = p.cash_box_id
       WHERE p.booking_id = ? ORDER BY p.created_at DESC`
    )
    .all(bookingId);
  const history = db
    .prepare(
      `SELECT sh.*, u.full_name AS user_name
       FROM stay_history sh LEFT JOIN users u ON u.id = sh.performed_by
       WHERE sh.booking_id = ? ORDER BY sh.created_at DESC`
    )
    .all(bookingId);
  const financials = getBookingFinancialSummary(db, bookingId);
  // Guest credit (migration 041): the primary guest's balance, so the
  // booking card / room page can show it next to the folio due.
  const guestCredit = getGuestCreditBalance(db, pid, (booking as { primary_guest_id: number }).primary_guest_id);

  res.json({ booking, stays: staysWithGuests, charges, payments, history, financials, guestCredit });
});

pmsRouter.get('/reservations/bookings/:id/financials', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const bookingId = Number(req.params.id);
  const booking = db
    .prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, req.user!.propertyId);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Booking not found' });
    return;
  }
  res.json({ financials: getBookingFinancialSummary(db, bookingId), services: getBookingServicesSummary(db, bookingId) });
});

pmsRouter.get('/reservations/bookings/:id/services', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const bookingId = Number(req.params.id);
  const booking = db
    .prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, req.user!.propertyId);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Booking not found' });
    return;
  }
  res.json(getBookingServicesSummary(db, bookingId));
});

pmsRouter.get('/reservations/bookings/:id/audit', requireAuth, requirePermission('reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.id);
  const booking = db
    .prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Booking not found' });
    return;
  }
  const stayIds = db
    .prepare('SELECT id FROM stays WHERE booking_id = ?')
    .all(bookingId) as Array<{ id: number }>;
  const paymentIds = db
    .prepare('SELECT id FROM payments WHERE booking_id = ?')
    .all(bookingId) as Array<{ id: number }>;
  const stayIdStrs = stayIds.map((s) => String(s.id));
  const paymentIdStrs = paymentIds.map((p) => String(p.id));
  // Scope entity_id by entity_type: stay ids, payment ids and booking ids
  // all share one number sequence, so a bare `entity_id IN (...)` pulled
  // in other bookings' rows whenever the numbers collided (e.g. stay 4
  // appearing in the audit of the booking that owns payment 4).
  const stayPlaceholders = stayIdStrs.length > 0 ? stayIdStrs.map(() => '?').join(',') : "''";
  const payPlaceholders = paymentIdStrs.length > 0 ? paymentIdStrs.map(() => '?').join(',') : "''";
  const rows = db
    .prepare(
      `SELECT id, username, action, message_ar, entity_label, entity_type, entity_id, reason, before_json, after_json, created_at
       FROM audit_logs
       WHERE property_id = ?
         AND ((entity_type = 'BOOKING' AND entity_id = ?)
           OR (entity_type = 'STAY' AND entity_id IN (${stayPlaceholders}))
           OR (entity_type = 'PAYMENT' AND entity_id IN (${payPlaceholders})))
       ORDER BY created_at DESC, id DESC LIMIT 100`
    )
    .all(pid, String(bookingId), ...stayIdStrs, ...paymentIdStrs);
  res.json({ audit: rows });
});

pmsRouter.patch('/reservations/bookings/:id', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const b = req.body || {};
  // Price the edit in the (possibly new) booking currency — live rate,
  // resolved before the transaction (see resolveBookingFxRate).
  const bookingRow = db
    .prepare('SELECT currency FROM bookings WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { currency: string } | undefined;
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, b.currency || bookingRow?.currency, Boolean(b.staleRateConfirmed));
  const result = withTransaction(db, () =>
    updateBooking(db, {
      propertyId: req.user!.propertyId,
      bookingId: Number(req.params.id),
      user: req.user!,
      reason: b.reason,
      guest: b.guest,
      currency: b.currency,
      discountType: b.discountType,
      discountValue: b.discountValue !== undefined && b.discountValue !== null ? Number(b.discountValue) : undefined,
      depositExpected: b.depositExpected !== undefined && b.depositExpected !== null ? Number(b.depositExpected) : undefined,
      taxExempt: b.taxExempt !== undefined ? Boolean(b.taxExempt) : undefined,
      notes: b.notes,
      paymentSchedule: b.paymentSchedule,
      reminderIntervalDays: b.reminderIntervalDays !== undefined && b.reminderIntervalDays !== null ? Number(b.reminderIntervalDays) : undefined,
      payLater: b.payLater !== undefined ? Boolean(b.payLater) : undefined,
      payLaterNote: b.payLaterNote !== undefined ? String(b.payLaterNote) : undefined,
      bookingSourceId: b.bookingSourceId !== undefined && b.bookingSourceId !== null ? Number(b.bookingSourceId) : undefined,
      corporateAccountId:
        b.corporateAccountId !== undefined && b.corporateAccountId !== null ? Number(b.corporateAccountId) : undefined,
      bookingGroupId: b.bookingGroupId !== undefined && b.bookingGroupId !== null ? Number(b.bookingGroupId) : undefined,
      ratePlanId: b.ratePlanId !== undefined && b.ratePlanId !== null ? Number(b.ratePlanId) : undefined,
      halfDayMode: b.halfDayMode,
      fxRate,
      commissionTreatment: b.commissionTreatment,
      commissionAmount: b.commissionAmount !== undefined && b.commissionAmount !== null ? Number(b.commissionAmount) : undefined,
      stays: Array.isArray(b.stays)
        ? b.stays.map((s: Record<string, unknown>) => ({
            id: s.id ? Number(s.id) : undefined,
            roomId: s.roomId ? Number(s.roomId) : undefined,
            checkInDate: s.checkInDate as string | undefined,
            checkOutDate: s.checkOutDate as string | undefined,
            ratePlanId: s.ratePlanId ? Number(s.ratePlanId) : undefined,
            adults: s.adults !== undefined ? Number(s.adults) : undefined,
            children: s.children !== undefined ? Number(s.children) : undefined,
            nightlyRateOverride: s.nightlyRateOverride !== undefined ? Number(s.nightlyRateOverride) : undefined,
            guestIds: Array.isArray(s.guestIds) ? (s.guestIds as number[]) : undefined,
            notes: s.notes as string | undefined,
            channelId: s.channelId !== undefined && s.channelId !== null ? Number(s.channelId) : undefined,
            collectionMode: s.collectionMode as 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' | undefined,
            extensionOfStayId: s.extensionOfStayId ? Number(s.extensionOfStayId) : undefined,
            halfDayBefore: s.halfDayBefore !== undefined ? Boolean(s.halfDayBefore) : undefined,
            halfDayAfter: s.halfDayAfter !== undefined ? Boolean(s.halfDayAfter) : undefined
          }))
        : undefined
    })
  );
  res.json(result);
});

pmsRouter.post('/reservations/bookings', requireAuth, requirePermission('reservations.create'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const b = req.body || {};
  // FX is resolved BEFORE the idempotent transaction: the live fetch is
  // async and runIdempotent's callback is synchronous (same pattern as
  // POST /payments). Without this, a foreign-currency booking stored
  // base-currency numbers 1:1 (1,800 EGP saved as 1,800 USD).
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, b.currency, Boolean(b.staleRateConfirmed));
  runIdempotent(req, res, (db) => {
    const out = createBooking(db, {
      propertyId: req.user!.propertyId,
      primaryGuestId: Number(b.primaryGuestId),
      bookingGroupId: b.bookingGroupId ? Number(b.bookingGroupId) : null,
      bookingSourceId: b.bookingSourceId ? Number(b.bookingSourceId) : null,
      corporateAccountId: b.corporateAccountId ? Number(b.corporateAccountId) : null,
      ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
      currency: b.currency || getBaseCurrency(db, req.user!.propertyId),
      discountType: b.discountType || 'NONE',
      discountValue: Number(b.discountValue || 0),
      // Tax/service are opt-in: absent means no tax (taxExempt=true).
      taxExempt: b.taxExempt !== undefined ? Boolean(b.taxExempt) : true,
      depositExpected: Number(b.depositExpected || 0),
      notes: b.notes || '',
      halfDayMode: b.halfDayMode,
      suiteId: b.suiteId ? Number(b.suiteId) : null,
      suiteMode: b.suiteMode || 'NONE',
      fxRate,
      // Channel identity (migration 028): the booking's channel + how its
      // money is collected. Direct bookings stay PROPERTY_COLLECTED.
      channelId: b.channelId ? Number(b.channelId) : null,
      collectionMode: b.collectionMode,
      externalReservationCode: b.externalReservationCode ? String(b.externalReservationCode) : '',
      // Payment schedule + reminder rhythm + trusted pay-later (034).
      paymentSchedule: b.paymentSchedule,
      reminderIntervalDays: b.reminderIntervalDays !== undefined && b.reminderIntervalDays !== null ? Number(b.reminderIntervalDays) : undefined,
      payLater: b.payLater !== undefined ? Boolean(b.payLater) : undefined,
      payLaterNote: b.payLaterNote ? String(b.payLaterNote) : undefined,
      stays: (b.stays || []).map((s: Record<string, unknown>) => ({
        ...s,
        roomId: Number(s.roomId),
        channelId: s.channelId !== undefined && s.channelId !== null ? Number(s.channelId) : undefined,
        collectionMode: s.collectionMode as 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' | undefined,
        extensionOfStayId: s.extensionOfStayId ? Number(s.extensionOfStayId) : undefined,
        extensionOfStayIndex: s.extensionOfStayIndex !== undefined && s.extensionOfStayIndex !== null ? Number(s.extensionOfStayIndex) : undefined,
        halfDayBefore: s.halfDayBefore !== undefined ? Boolean(s.halfDayBefore) : undefined,
        halfDayAfter: s.halfDayAfter !== undefined ? Boolean(s.halfDayAfter) : undefined
      })),
      user: req.user!
    });
    return { statusCode: 201, body: out };
  });
});

pmsRouter.patch('/reservations/stays/:id', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  const db = getDb();
  // Price the edit in the booking's currency (live rate, resolved before
  // the transaction — see resolveBookingFxRate).
  const stayRow = db
    .prepare('SELECT b.currency FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE s.id = ? AND s.property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { currency: string } | undefined;
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, stayRow?.currency, Boolean(req.body?.staleRateConfirmed));
  const result = withTransaction(db, () =>
    updateStayDatesOrRoom(db, {
      propertyId: req.user!.propertyId,
      stayId: Number(req.params.id),
      newRoomId: req.body?.roomId ? Number(req.body.roomId) : undefined,
      newCheckInDate: req.body?.checkInDate,
      newCheckOutDate: req.body?.checkOutDate,
      reason: req.body?.reason,
      user: req.user!,
      fxRate
    })
  );
  res.json(result);
});

pmsRouter.post('/reservations/stays/swap', requireAuth, requirePermission('reservations.edit'), (req: AuthedRequest, res) => {
  const { stayIdA, stayIdB, reason } = req.body || {};
  if (!stayIdA || !stayIdB || stayIdA === stayIdB) {
    res.status(400).json({ error: 'INVALID_SWAP', message: 'Two distinct stay IDs required' });
    return;
  }
  const db = getDb();
  const pid = req.user!.propertyId;
  withTransaction(db, () => {
    const a = db.prepare('SELECT * FROM stays WHERE id = ? AND property_id = ?').get(Number(stayIdA), pid) as
      | { id: number; room_id: number; check_in_date: string; check_out_date: string; status: string }
      | undefined;
    const b = db.prepare('SELECT * FROM stays WHERE id = ? AND property_id = ?').get(Number(stayIdB), pid) as
      | { id: number; room_id: number; check_in_date: string; check_out_date: string; status: string }
      | undefined;
    if (!a || !b) throw new ReservationError('NOT_FOUND', 'Stay not found', 404);

    // A swap is atomic — both rooms are vacated at once — so BOTH stays
    // must be excluded from the overlap checks. (The old code only
    // excluded A here, so every same-date swap was rejected as
    // "overlapping" with B itself.)
    const conflictA = db
      .prepare(
        `SELECT id FROM stays WHERE property_id = ? AND room_id = ? AND id NOT IN (?, ?)
         AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND check_in_date < ? AND check_out_date > ? LIMIT 1`
      )
      .get(pid, b.room_id, a.id, b.id, a.check_out_date, a.check_in_date);
    if (conflictA) {
      throw new ReservationError('OVERLAPPING_BOOKING', 'Target room has another overlapping stay', 409);
    }
    // Notice: if b also overlaps with another stay on a.room_id (other than a itself), reject
    const otherConflictB = db
      .prepare(
        `SELECT id FROM stays WHERE property_id = ? AND room_id = ? AND id NOT IN (?, ?)
         AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND check_in_date < ? AND check_out_date > ? LIMIT 1`
      )
      .get(pid, a.room_id, a.id, b.id, b.check_out_date, b.check_in_date);
    if (otherConflictB) {
      throw new ReservationError('OVERLAPPING_BOOKING', 'Target room has another overlapping stay', 409);
    }

    const swapInfo = db
      .prepare(
        `SELECT s.id, s.booking_id, s.stay_number, r.room_number, b.booking_number
         FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
         WHERE s.id IN (?, ?)`
      )
      .all(a.id, b.id) as Array<{ id: number; booking_id: number; stay_number: string; room_number: string; booking_number: string }>;
    const infoA = swapInfo.find((r) => r.id === a.id);
    const infoB = swapInfo.find((r) => r.id === b.id);

    db.prepare('UPDATE stays SET room_id = ? WHERE id = ?').run(b.room_id, a.id);
    db.prepare('UPDATE stays SET room_id = ? WHERE id = ?').run(a.room_id, b.id);
    db.prepare('INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by) SELECT property_id, booking_id, id, ?, ?, ? FROM stays WHERE id IN (?, ?)').run(
      'ROOM_SWAPPED',
      reason || 'Room swap between two stays',
      req.user!.id,
      a.id,
      b.id
    );

    // Arabic audit on both stays, so the swap shows in each booking's audit view.
    if (infoA && infoB) {
      for (const [info, fromRoom, toRoom] of [
        [infoA, infoA.room_number, infoB.room_number],
        [infoB, infoB.room_number, infoA.room_number]
      ] as const) {
        writeArabicAuditLog(db, {
          propertyId: pid,
          userId: req.user!.id,
          username: req.user!.username,
          action: 'STAY_ROOM_SWAPPED',
          entityType: 'STAY',
          entityId: info.id,
          entityLabel: info.stay_number,
          messageAr: `تم تبديل غرفة الإقامة من ${fromRoom} إلى ${toRoom} في الحجز ${info.booking_number}${reason ? ` — السبب: ${reason}` : ''}`,
          reason: reason || '',
          before: { room: fromRoom },
          after: { room: toRoom }
        });
      }
    }
  });
  broadcastEvent(pid, 'RESERVATION_CHANGED', { swapped: [stayIdA, stayIdB] });
  res.json({ ok: true });
});

pmsRouter.post('/reservations/stays/:id/guests', requireAuth, requirePermission('reservations.edit'), (req: AuthedRequest, res) => {
  const db = getDb();
  const stayId = Number(req.params.id);
  const { guestId, action } = req.body || {};
  if (action === 'REMOVE') {
    db.prepare('DELETE FROM stay_guests WHERE stay_id = ? AND guest_id = ?').run(stayId, Number(guestId));
  } else {
    db.prepare('INSERT OR IGNORE INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 0)').run(stayId, Number(guestId));
  }
  // Arabic audit on the stay, so the guest change shows in the booking's audit view.
  const gInfo = db
    .prepare(
      `SELECT s.stay_number, s.booking_id, r.room_number, b.booking_number,
              COALESCE(NULLIF(g.full_name_ar, ''), g.full_name) AS guest_name
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
       LEFT JOIN guests g ON g.id = ?
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(Number(guestId), stayId, req.user!.propertyId) as
    | { stay_number: string; booking_id: number; room_number: string; booking_number: string; guest_name: string | null }
    | undefined;
  if (gInfo) {
    writeArabicAuditLog(db, {
      propertyId: req.user!.propertyId,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'STAY_GUEST_CHANGED',
      entityType: 'STAY',
      entityId: stayId,
      entityLabel: gInfo.stay_number,
      messageAr:
        action === 'REMOVE'
          ? `تم حذف النزيل ${gInfo.guest_name || ''} من إقامة غرفة ${gInfo.room_number} في الحجز ${gInfo.booking_number}`
          : `تمت إضافة النزيل ${gInfo.guest_name || ''} إلى إقامة غرفة ${gInfo.room_number} في الحجز ${gInfo.booking_number}`,
      after: { guestId: Number(guestId), action: action === 'REMOVE' ? 'REMOVE' : 'ADD' }
    });
  }
  res.json({ ok: true });
});

pmsRouter.post('/reservations/stays/:id/check-in', requireAuth, requirePermission('frontdesk.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => ({
    body: checkInStay(db, req.user!.propertyId, Number(req.params.id), req.user!, {
      forceClean: Boolean((req.body || {}).forceClean)
    })
  }));
});

pmsRouter.post('/reservations/stays/:id/check-out', requireAuth, requirePermission('frontdesk.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => ({
    body: checkOutStay(db, req.user!.propertyId, Number(req.params.id), req.user!, {
      forceWithBalance: Boolean((req.body || {}).forceWithBalance),
      overrideReason: (req.body || {}).overrideReason
    })
  }));
});

// The policy fee for a stay (read-only): the cancel dialog shows it
// before the receptionist types a fee, so a waiver is a visible choice,
// not a silent zero.
pmsRouter.get('/reservations/stays/:id/cancel-policy', requireAuth, requirePermission('reservations.cancel'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pol = getPolicyCancellationFee(db, req.user!.propertyId, Number(req.params.id));
  res.json({ ok: true, ...pol });
});

pmsRouter.post('/reservations/stays/:id/cancel', requireAuth, requirePermission('reservations.cancel'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const stayId = Number(req.params.id);
  const { reason, cancellationFee, commissionTreatment, commissionAmount } = req.body || {};
  const override = cancellationFee !== undefined && cancellationFee !== null ? Number(cancellationFee) : undefined;

  // P0 (Track 1): waiving/reducing the fee below the policy fee needs a
  // manager approval — it never cancels silently. The stay is NOT
  // cancelled here: a BOOKING_CANCEL_FEE approval request is created
  // (rule: FRONT_DESK_MANAGER, 1 level) and the manager's approval
  // executes the cancellation with the approved fee. Fees at or above
  // the policy fee, and no explicit fee (policy applies), cancel
  // directly exactly as before. A negative fee still falls through to
  // cancelStay, which rejects it.
  if (override !== undefined && !Number.isNaN(override) && override >= 0) {
    const pol = getPolicyCancellationFee(db, pid, stayId);
    const isChannelCollected = Boolean(pol.channelId) && pol.collectionMode === 'CHANNEL_COLLECTED';
    const commissionOk =
      !isChannelCollected ||
      (commissionTreatment && ['WAIVED', 'CHARGED', 'CHARGED_PARTIAL'].includes(commissionTreatment));
    if (override < pol.policyFee - 0.005 && commissionOk) {
      const waivedAmount = roundMoney(pol.policyFee - override);
      const approval = withTransaction(db, () =>
        createApprovalRequest(db, {
          propertyId: pid,
          operationType: 'BOOKING_CANCEL_FEE',
          entityType: 'STAY',
          entityId: stayId,
          bookingId: pol.bookingId,
          amount: waivedAmount,
          currency: pol.currency,
          reason: (reason || 'Cancelled').trim() || 'Cancellation fee waived below policy',
          payload: {
            stayId,
            bookingId: pol.bookingId,
            policyFee: pol.policyFee,
            requestedFee: override,
            waivedAmount,
            reason: (reason || 'Cancelled').trim() || 'Cancelled',
            commissionTreatment,
            commissionAmount: commissionAmount !== undefined && commissionAmount !== null ? Number(commissionAmount) : undefined
          },
          requestedBy: req.user!.id
        })
      );
      return res.status(202).json({
        ok: false,
        approvalRequired: true,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        policyFee: pol.policyFee,
        requestedFee: override,
        waivedAmount,
        currency: pol.currency,
        bookingNumber: pol.bookingNumber,
        message: `Waiving the cancellation fee from ${pol.policyFee} to ${override} ${pol.currency} needs a manager approval — request ${approval.requestNumber} was sent, the stay was NOT cancelled yet`
      });
    }
  }

  const result = withTransaction(db, () =>
    cancelStay(
      db,
      pid,
      stayId,
      req.user!,
      reason || 'Cancelled',
      override,
      commissionTreatment,
      commissionAmount !== undefined && commissionAmount !== null ? Number(commissionAmount) : undefined
    )
  );
  res.json({ ok: true, ...result });
});

// Mark a stay as no-show (migration 014): the guest never arrived.
// Fee = no_show_fee_nights × nightly rate (Settings, default 1 night),
// charged once as a folio charge with a balanced journal entry.
pmsRouter.post('/reservations/stays/:id/no-show', requireAuth, requirePermission('reservations.cancel'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const stayId = Number(req.params.id);
  const { reason, noShowFee } = req.body || {};
  const result = withTransaction(db, () =>
    markStayNoShow(
      db,
      pid,
      stayId,
      req.user!,
      reason || 'No-show',
      noShowFee !== undefined && noShowFee !== null ? Number(noShowFee) : undefined
    )
  );
  res.json({ ok: true, ...result });
});

pmsRouter.post('/reservations/calculate', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const { roomId, ratePlanId, checkInDate, checkOutDate, nightlyRateOverride, taxExempt, halfDayMode, suiteId, suiteMode, currency, staleRateConfirmed } = req.body || {};
  const db = getDb();
  // The quote is in the booking currency: room/suite rates are base
  // currency and convert at the live rate (see resolveBookingFxRate).
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, currency, Boolean(staleRateConfirmed));
  // Whole-suite quote: price the suite ONCE on its whole rate (tax/service
  // computed once on the suite total, distributed across the rooms) so the
  // wizard preview matches the saved booking exactly.
  if (suiteMode === 'WHOLE' && suiteId) {
    const suitePricing = calculateWholeSuitePricing(
      db,
      req.user!.propertyId,
      Number(suiteId),
      String(checkInDate),
      String(checkOutDate),
      // Tax/service are opt-in: absent means no tax (taxExempt=true).
      taxExempt !== undefined ? Boolean(taxExempt) : true,
      fxRate
    );
    const halfDayCount =
      halfDayMode === 'BOTH' ? 2 : halfDayMode === 'BEFORE' || halfDayMode === 'AFTER' ? 1 : 0;
    const halfDayPercent = getHalfDayPercent(db, req.user!.propertyId);
    const halfDayAmt = halfDayAmount(suitePricing.suiteRate, halfDayPercent, halfDayCount);
    res.json({
      nights: suitePricing.nights,
      mealPlan: 'RO',
      nightlyRate: suitePricing.suiteRate,
      subtotalRoom: suitePricing.subtotalRoom,
      serviceCharge: suitePricing.serviceChargeAmount,
      taxAmount: suitePricing.taxAmount,
      cityTaxAmount: suitePricing.cityTaxAmount,
      totalRoomAmount: suitePricing.totalRoomAmount,
      suiteMode: 'WHOLE',
      suiteRate: suitePricing.suiteRate,
      perRoom: suitePricing.perRoom,
      halfDayMode: halfDayMode || 'NONE',
      halfDayCount,
      halfDayPercent,
      halfDayAmount: halfDayAmt
    });
    return;
  }
  const pricing = calculateStayPricing(
    db,
    req.user!.propertyId,
    Number(roomId),
    ratePlanId ? Number(ratePlanId) : null,
    String(checkInDate),
    String(checkOutDate),
    nightlyRateOverride ? Number(nightlyRateOverride) : undefined,
    // Tax/service are opt-in: absent means no tax (taxExempt=true).
    taxExempt !== undefined ? Boolean(taxExempt) : true,
    fxRate
  );
  const halfDayCount =
    halfDayMode === 'BOTH' ? 2 : halfDayMode === 'BEFORE' || halfDayMode === 'AFTER' ? 1 : 0;
  const halfDayPercent = getHalfDayPercent(db, req.user!.propertyId);
  const halfDayAmt = halfDayAmount(pricing.nightlyRate, halfDayPercent, halfDayCount);
  res.json({ ...pricing, halfDayMode: halfDayMode || 'NONE', halfDayCount, halfDayPercent, halfDayAmount: halfDayAmt });
});

// Live edit preview — same pricing math as the save, read-only.
pmsRouter.post('/reservations/bookings/:id/preview', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const b = req.body || {};
  // Price the preview in the (possibly new) booking currency — live rate,
  // resolved before the read (see resolveBookingFxRate).
  const bookingRow = db
    .prepare('SELECT currency FROM bookings WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { currency: string } | undefined;
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, b.currency || bookingRow?.currency, Boolean(b.staleRateConfirmed));
  const out = previewBookingEdit(db, {
    propertyId: req.user!.propertyId,
    bookingId: Number(req.params.id),
    currency: b.currency,
    discountType: b.discountType,
    discountValue: b.discountValue !== undefined && b.discountValue !== null ? Number(b.discountValue) : undefined,
    depositExpected: b.depositExpected !== undefined && b.depositExpected !== null ? Number(b.depositExpected) : undefined,
    taxExempt: b.taxExempt !== undefined ? Boolean(b.taxExempt) : undefined,
    ratePlanId: b.ratePlanId !== undefined && b.ratePlanId !== null ? Number(b.ratePlanId) : undefined,
    halfDayMode: b.halfDayMode,
    fxRate,
    stays: Array.isArray(b.stays)
      ? b.stays.map((s: Record<string, unknown>) => ({
          id: s.id ? Number(s.id) : undefined,
          roomId: s.roomId ? Number(s.roomId) : undefined,
          checkInDate: s.checkInDate as string | undefined,
          checkOutDate: s.checkOutDate as string | undefined,
          ratePlanId: s.ratePlanId ? Number(s.ratePlanId) : undefined,
          adults: s.adults !== undefined ? Number(s.adults) : undefined,
          children: s.children !== undefined ? Number(s.children) : undefined,
          nightlyRateOverride: s.nightlyRateOverride !== undefined ? Number(s.nightlyRateOverride) : undefined,
          halfDayBefore: s.halfDayBefore !== undefined ? Boolean(s.halfDayBefore) : undefined,
          halfDayAfter: s.halfDayAfter !== undefined ? Boolean(s.halfDayAfter) : undefined
        }))
      : undefined
  });
  res.json(out);
});

// ===== FRONT DESK =====
pmsRouter.get('/frontdesk/board', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = formatDateISO();
  const tomorrow = addDaysISO(today, 1);
  const thirtyDaysAgo = addDaysISO(today, -30);
  const baseCurrency = getBaseCurrency(db, pid);

  const baseQuery = `
    SELECT s.*, r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
           bk.booking_number, bk.currency AS booking_currency, g.id AS guest_id, g.full_name, g.full_name_ar, g.phone, g.vip_level
    FROM stays s
    JOIN rooms r ON r.id = s.room_id
    JOIN room_types rt ON rt.id = s.room_type_id
    JOIN bookings bk ON bk.id = s.booking_id
    JOIN guests g ON g.id = bk.primary_guest_id
    WHERE s.property_id = ?
  `;

  // Balance still owed per booking, cached per booking_id so a booking
  // with several stays is summarised once. Approved payments only, via
  // the same summary the Reservations page and /dashboard use — pending
  // payments never reduce the OFFICIAL due balance (balance_due). The
  // guest view travels alongside it: guest_due (pending counts as paid
  // on the guest's account), pending_amount (the pending total) and
  // pending_covered_due (how much of the official due it covers), so
  // the board can show "معلّق بانتظار التأكيد" instead of "غير مدفوع".
  const finCache = new Map<number, { balanceDue: number; guestDue: number; pendingAmount: number; pendingCoveredDue: number }>();
  const finFor = (bookingId: number) => {
    const hit = finCache.get(bookingId);
    if (hit) return hit;
    const fin = getBookingFinancialSummary(db, bookingId);
    const v = {
      balanceDue: Math.max(0, roundMoney(fin.balanceDue)),
      guestDue: Math.max(0, roundMoney(fin.guestDue)),
      pendingAmount: roundMoney(fin.pendingApprovalAmount),
      pendingCoveredDue: roundMoney(fin.pendingCoveredDue)
    };
    finCache.set(bookingId, v);
    return v;
  };
  const balanceDueFor = (bookingId: number): number => finFor(bookingId).balanceDue;
  // Attach balance_due (booking currency) to every stay row. The
  // booking_currency column is internal — stripped from the payload.
  const withBalance = (rows: any[]) =>
    rows.map((row) => {
      const { booking_currency, ...rest } = row as Record<string, unknown>;
      const currency = String((booking_currency as string) || baseCurrency);
      const fin = finFor(Number((row as Record<string, unknown>).booking_id));
      return { ...rest, balance_due: fin.balanceDue, guest_due: fin.guestDue, pending_amount: fin.pendingAmount, pending_covered_due: fin.pendingCoveredDue, balance_currency: currency };
    });

  const arrivals = db.prepare(`${baseQuery} AND s.check_in_date = ? AND s.status = 'CONFIRMED' ORDER BY r.room_number`).all(pid, today);
  const departures = db.prepare(`${baseQuery} AND s.check_out_date = ? AND s.status = 'CHECKED_IN' ORDER BY r.room_number`).all(pid, today);
  const inHouse = db.prepare(`${baseQuery} AND s.status = 'CHECKED_IN' ORDER BY r.room_number`).all(pid);
  const overdue = db
    .prepare(`${baseQuery} AND ((s.check_in_date < ? AND s.status = 'CONFIRMED') OR (s.check_out_date < ? AND s.status = 'CHECKED_IN')) ORDER BY s.check_in_date`)
    .all(pid, today, today);
  const tomorrowArrivals = db
    .prepare(`${baseQuery} AND s.check_in_date = ? AND s.status = 'CONFIRMED' ORDER BY r.room_number`)
    .all(pid, tomorrow);

  // Checked out in the last 30 days, still owing money. Oldest
  // check-out first, max 20 — the balance filter runs in JS because the
  // due comes from getBookingFinancialSummary, not from a column.
  // Inclusion stays on the OFFICIAL balance due: money covered only by
  // pending payments is still unconfirmed, so the manager still needs
  // the follow-up — but each item now also carries guest_due /
  // pending_amount / pending_covered_due, so the UI shows "معلّق
  // بانتظار التأكيد" instead of "غير مدفوع" when the guest owes nothing.
  const checkedOutWithBalance: Array<{
    booking_id: number;
    booking_number: string;
    guest_name: string;
    room_number: string;
    check_out_date: string;
    balance_due: number;
    guest_due: number;
    pending_amount: number;
    pending_covered_due: number;
    currency: string;
  }> = [];
  {
    const checkedOutRows = db
      .prepare(
        `${baseQuery} AND s.status = 'CHECKED_OUT' AND s.check_out_date >= ? AND s.check_out_date <= ? ORDER BY s.check_out_date ASC, r.room_number`
      )
      .all(pid, thirtyDaysAgo, today) as any[];
    for (const row of checkedOutRows) {
      const fin = finFor(Number(row.booking_id));
      if (fin.balanceDue <= 0) continue;
      checkedOutWithBalance.push({
        booking_id: Number(row.booking_id),
        booking_number: row.booking_number,
        guest_name: row.full_name_ar || row.full_name,
        room_number: row.room_number,
        check_out_date: row.check_out_date,
        balance_due: fin.balanceDue,
        guest_due: fin.guestDue,
        pending_amount: fin.pendingAmount,
        pending_covered_due: fin.pendingCoveredDue,
        currency: String(row.booking_currency || baseCurrency)
      });
      if (checkedOutWithBalance.length >= 20) break;
    }
  }

  // ---- KPIs ----
  const arrivalsDone = (
    db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_in_date = ? AND status = 'CHECKED_IN'").get(pid, today) as {
      cnt: number;
    }
  ).cnt;
  const departuresDone = (
    db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_out_date = ? AND status = 'CHECKED_OUT'").get(pid, today) as {
      cnt: number;
    }
  ).cnt;

  // Same roomStats query as /dashboard (active rooms only).
  const roomStats = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available,
         SUM(CASE WHEN status = 'OCCUPIED' THEN 1 ELSE 0 END) AS occupied,
         SUM(CASE WHEN status = 'RESERVED' THEN 1 ELSE 0 END) AS reserved,
         SUM(CASE WHEN status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN status IN ('MAINTENANCE','OUT_OF_SERVICE') THEN 1 ELSE 0 END) AS maintenance
       FROM rooms WHERE property_id = ? AND is_active = 1`
    )
    .get(pid) as Record<string, number>;

  // POSTED revenue JE lines today (same query as /dashboard revToday).
  // JE lines are already in the base currency — no FX conversion here.
  const revenueToday = (
    db
      .prepare(
        `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS amt
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE je.property_id = ? AND je.status = 'POSTED' AND je.entry_date = ? AND coa.account_type = 'REVENUE'`
      )
      .get(pid, today) as { amt: number }
  ).amt;
  // POSTED expense JE lines today (same pattern as /dashboard expMonth).
  const expensesToday = (
    db
      .prepare(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS amt
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE je.property_id = ? AND je.status = 'POSTED' AND je.entry_date = ? AND coa.account_type = 'EXPENSE'`
      )
      .get(pid, today) as { amt: number }
  ).amt;

  // ---- Payments, FX-safe ----
  // One row per payment with everything needed to convert it and to
  // derive its collection method: the amount in the booking's currency
  // (migration 007), the booking's currency, the payment's own currency
  // and the container kind (migration 016). created_at is
  // datetime('now') — 'YYYY-MM-DD HH:MM:SS' — so date(created_at) is
  // the UTC calendar day, matching formatDateISO (also UTC-based).
  const paymentCols = `
    SELECT p.id, p.amount, p.currency, p.amount_booking_currency, p.payment_method,
           p.container_id, p.created_at,
           bk.currency AS booking_currency, cc.kind AS container_kind
    FROM payments p
    LEFT JOIN bookings bk ON bk.id = p.booking_id
    LEFT JOIN cash_containers cc ON cc.id = p.container_id
  `;
  const approvedToday = db
    .prepare(`${paymentCols} WHERE p.property_id = ? AND p.status = 'APPROVED' AND p.direction = 'INBOUND' AND date(p.created_at) = ?`)
    .all(pid, today) as any[];
  const pendingRows = db
    .prepare(`${paymentCols} WHERE p.property_id = ? AND p.status = 'PENDING_APPROVAL' AND p.direction = 'INBOUND'`)
    .all(pid) as any[];

  // Express a payment as { amount, currency } for sumInBaseCurrency.
  // Prefer amount_booking_currency + booking currency (migration 007);
  // when it was never backfilled, fall back to the original amount in
  // its own currency — never a 1:1 guess across currencies.
  const paymentBaseItem = (p: any): { amount: number; currency: string } => {
    if (p.amount_booking_currency != null && p.booking_currency) {
      return { amount: Number(p.amount_booking_currency), currency: String(p.booking_currency) };
    }
    return { amount: Number(p.amount), currency: String(p.currency) };
  };

  // Collected today: APPROVED payments created today, converted to base
  // at the latest stored rate. A currency with no stored rate is
  // EXCLUDED (never 1:1) and reported so the UI can warn.
  const collectedConv = sumInBaseCurrency(db, pid, approvedToday.map(paymentBaseItem));
  const collectedToday = roundMoney(collectedConv.total);
  const collectedFxUnconvertedCurrencies = collectedConv.unconvertedCurrencies;

  // Pending approvals: PENDING_APPROVAL payments, any date, same
  // conversion. Pending never reduces any due balance.
  const pendingConv = sumInBaseCurrency(db, pid, pendingRows.map(paymentBaseItem));
  const pendingAmount = roundMoney(pendingConv.total);
  const pendingCount = pendingRows.length;
  const pendingFxUnconvertedCurrencies = pendingConv.unconvertedCurrencies;

  // Receivables: what guests still owe, base currency, booking by
  // booking with the same summary as /dashboard (reuses the per-booking
  // balance cache built for the stay rows above). OFFICIAL (approved-
  // only) receivable: pending-covered money is still unconfirmed, so it
  // stays here; the pending total is reported separately as
  // pendingAmount/pendingCount above, and the guest view per stay is
  // guest_due on the stay rows.
  const receivablesItems: Array<{ amount: number; currency: string }> = (
    db.prepare('SELECT id, currency FROM bookings WHERE property_id = ?').all(pid) as Array<{ id: number; currency: string }>
  ).map((b) => ({ amount: balanceDueFor(b.id), currency: String(b.currency || baseCurrency) }));
  const receivablesConv = sumInBaseCurrency(db, pid, receivablesItems);
  const receivablesBase = roundMoney(Math.max(0, receivablesConv.total));
  const receivablesFxUnconvertedCurrencies = receivablesConv.unconvertedCurrencies;

  // Collected by method: APPROVED payments created today, grouped by
  // derived method. Unconverted-currency payments are excluded from
  // both amount and count (already reported above).
  const METHOD_LABELS: Record<string, string> = {
    CASH: 'نقدي',
    INSTAPAY: 'إنستاباي',
    CARD: 'بطاقة',
    BANK: 'تحويل بنكي',
    WALLET: 'محفظة',
    OTHER: 'أخرى'
  };
  const deriveMethod = (p: any): string => {
    const kind = String(p.container_kind || '').toUpperCase();
    if (kind) {
      if (kind === 'INSTAPAY') return 'INSTAPAY';
      if (kind === 'WALLET') return 'WALLET';
      if (kind === 'CASH') return 'CASH';
      if (kind === 'BANK') return 'BANK';
      if (kind === 'FAWRY') return 'OTHER';
      if (kind === 'POS_SETTLEMENT') return 'CARD';
      // POS containers carry kind OTHER — fall back to the recorded
      // payment method so a card payment is not mislabelled 'OTHER'.
      if (kind === 'OTHER') {
        const pm = String(p.payment_method || '').toUpperCase();
        if (pm === 'CARD') return 'CARD';
      }
      return 'OTHER';
    }
    const pm = String(p.payment_method || '').toUpperCase();
    if (pm === 'CASH') return 'CASH';
    if (pm === 'CARD') return 'CARD';
    if (pm === 'WALLET') return 'WALLET';
    if (pm === 'BANK_TRANSFER') return 'BANK';
    return 'OTHER';
  };
  const byMethod = new Map<string, { amount: number; count: number }>();
  for (const p of approvedToday) {
    const conv = sumInBaseCurrency(db, pid, [paymentBaseItem(p)]);
    if (conv.unconvertedCurrencies.length > 0) continue;
    const method = deriveMethod(p);
    const cur = byMethod.get(method) || { amount: 0, count: 0 };
    cur.amount = roundMoney(cur.amount + conv.total);
    cur.count += 1;
    byMethod.set(method, cur);
  }
  const collectedByMethod = [...byMethod.entries()]
    .map(([method, v]) => ({ method, label_ar: METHOD_LABELS[method] || 'أخرى', amount: roundMoney(v.amount), count: v.count }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.amount - a.amount);

  const pendingApprovalsCount = (
    db.prepare("SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'").get(pid) as { cnt: number }
  ).cnt;

  // ---- Housekeeping summary (migration 029) ----
  // Blocking arrivals = arrival today whose room is not ready (hk DIRTY /
  // CLEANING / INSPECTED). One compact object for the dashboard strip;
  // the full board lives at GET /api/housekeeping/board.
  const hkStats = db
    .prepare(
      `SELECT
         SUM(CASE WHEN hk_status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN hk_status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN hk_status IN ('CLEAN','READY') THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN hk_status = 'INSPECTED' THEN 1 ELSE 0 END) AS inspected
       FROM rooms WHERE property_id = ? AND is_active = 1`
    )
    .get(pid) as Record<string, number>;
  const hkBlocking = db
    .prepare(
      `SELECT s.id AS stay_id, s.room_id, r.room_number, r.hk_status, g.full_name_ar AS guest_name,
              s.early_check_in_requested, s.early_check_in_time,
              ht.id AS task_id, ht.status AS task_status, u.full_name AS assigned_name, ht.due_at
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN housekeeping_tasks ht ON ht.room_id = s.room_id AND ht.work_date = ?
         AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
       LEFT JOIN users u ON u.id = ht.assigned_to
       WHERE s.property_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED'
         AND r.hk_status IN ('DIRTY','CLEANING','INSPECTED')
       ORDER BY r.room_number LIMIT 5`
    )
    .all(today, pid, today) as Array<Record<string, unknown>>;
  const hkTasksToday = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'READY' THEN 1 ELSE 0 END) AS ready
       FROM housekeeping_tasks WHERE property_id = ? AND work_date = ?`
    )
    .get(pid, today) as { total: number; ready: number };
  const hkSlaDue = db
    .prepare(
      `SELECT COUNT(*) AS c FROM housekeeping_tasks
       WHERE property_id = ? AND work_date = ? AND due_at IS NOT NULL
         AND due_at <= ? AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    )
    .get(pid, today, new Date().toISOString().slice(0, 16).replace('T', ' ')) as { c: number };
  const housekeeping = {
    dirty: hkStats.dirty || 0,
    cleaning: hkStats.cleaning || 0,
    ready: hkStats.ready || 0,
    inspectedPending: hkStats.inspected || 0,
    blockingArrivals: hkBlocking.length,
    blockingList: hkBlocking,
    earlyCheckinsWaiting: 0,
    checkoutsPending: departures.length,
    slaDueNow: hkSlaDue.c || 0,
    todayProgressPct: hkTasksToday.total > 0 ? Math.round(((hkTasksToday.ready || 0) / hkTasksToday.total) * 100) : 100,
    tasksToday: hkTasksToday.total || 0
  };

  const totalRooms = roomStats.total || 1;
  const occupancyPct = roundMoney(((roomStats.occupied || 0) / totalRooms) * 100);

  res.json({
    today,
    arrivals: withBalance(arrivals),
    departures: withBalance(departures),
    inHouse: withBalance(inHouse),
    overdue: withBalance(overdue),
    tomorrowArrivals: withBalance(tomorrowArrivals),
    checkedOutWithBalance,
    kpis: {
      arrivalsTotal: arrivals.length,
      arrivalsDone,
      departuresTotal: departures.length,
      departuresDone,
      inHouse: inHouse.length,
      occupancyPct,
      roomsReady: roomStats.available || 0,
      roomsDirty: (roomStats.dirty || 0) + (roomStats.cleaning || 0),
      roomsOutOfService: roomStats.maintenance || 0,
      revenueToday: roundMoney(revenueToday),
      collectedToday,
      pendingAmount,
      pendingCount,
      receivablesBase,
      expensesToday: roundMoney(expensesToday)
    },
    collectedByMethod,
    pendingApprovalsCount,
    baseCurrency,
    housekeeping,
    // Extra fields (not in src/pages/frontdesk/types.ts BoardData):
    // currencies that could not be converted to base because no stored
    // FX rate exists — excluded from the totals, never added 1:1.
    collectedFxUnconvertedCurrencies,
    pendingFxUnconvertedCurrencies,
    receivablesFxUnconvertedCurrencies
  });
});

// GET /api/frontdesk/recent-activities — the reception activity feed:
// the latest audit rows (who did what, when), for the Today board.
// Read-only; the audit log is the single source of truth.
pmsRouter.get('/frontdesk/recent-activities', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const limit = Math.min(30, Math.max(1, Number(req.query.limit || 15)));
  const rows = db
    .prepare(
      `SELECT id, username, action, message_ar, entity_label, entity_type, entity_id, created_at
       FROM audit_logs WHERE property_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
    )
    .all(pid, limit);
  res.json({ activities: rows });
});

// ===== DAILY COLLECTION REMINDERS (migration 034) =====
// The window is an invitation, never an interruption: it appears only
// while the management-set count for the current day/shift is not yet
// reached (GET /today answers shouldShow), and the client records the
// showing with POST /mark-shown. The badge + openable list stay
// available in between. All amounts come from computeCollections —
// approved payments only, FIFO allocation, capped by the real balance
// due; pending-approval payments never reduce a due.
// GET /api/collections/today — receptionist rows (remindable due-today
// + all overdue, never trusted) + window state + frequency.
// GET /api/collections/monitor — manager monitor: expected today /
// collected today / remaining / overdue with aging + trusted follow-ups.
// POST /api/collections/mark-shown — record one window showing for the
// current period (also stamps last_reminder_at on the shown bookings).
pmsRouter.get('/collections/today', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = todayInPropertyTimezone(db, pid);
  const result = computeCollections(db, pid, today);
  const window = getWindowState(db, pid, result.rows.filter((r) => r.dueToday > 0.005).length, today);
  res.json({
    date: result.date,
    baseCurrency: result.baseCurrency,
    rows: result.rows,
    overdueRows: result.overdueRows,
    pendingRows: result.pendingRows,
    dueTodayCount: result.monitor.dueTodayCount,
    overdueCount: result.monitor.overdueCount,
    expectedTodayBase: result.monitor.expectedToday,
    overdueTotalBase: result.monitor.overdueTotal,
    unconvertedCurrencies: result.monitor.unconvertedCurrencies,
    window,
    frequency: result.frequency,
    frequencyOptions: COLLECTION_FREQUENCY_OPTIONS,
    frequencyLabelAr: collectionFrequencyLabel(result.frequency.raw, 'ar'),
    frequencyLabelEn: collectionFrequencyLabel(result.frequency.raw, 'en')
  });
});

pmsRouter.get('/collections/monitor', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const result = computeCollections(db, pid);
  const roleCode = req.user!.roleCode;
  const canSeeMonitor = roleCode === 'HOTEL_MANAGER' || roleCode === 'SYSTEM_ADMIN' || roleCode === 'FRONT_DESK_MANAGER';
  res.json({
    date: result.date,
    baseCurrency: result.baseCurrency,
    canSeeMonitor,
    rows: result.rows,
    overdueRows: result.overdueRows,
    pendingRows: result.pendingRows,
    followUpRows: result.followUpRows,
    monitor: result.monitor,
    frequency: result.frequency,
    frequencyOptions: COLLECTION_FREQUENCY_OPTIONS,
    frequencyLabelAr: collectionFrequencyLabel(result.frequency.raw, 'ar'),
    frequencyLabelEn: collectionFrequencyLabel(result.frequency.raw, 'en')
  });
});

pmsRouter.post('/collections/mark-shown', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const bookingIds = Array.isArray(b.bookingIds) ? b.bookingIds.map((n: unknown) => Number(n)).filter((n: number) => Number.isFinite(n)) : [];
  const window = recordWindowShown(db, pid, bookingIds);
  res.json({ ok: true, window, frequency: getCollectionReminderFrequency(db, pid) });
});

// ===== GUEST CURRENCY EXCHANGE (الصرافة) — front desk =====
// The guest hands the receptionist foreign cash and receives the
// base-currency equivalent from the FD drawer at the STORED rate
// (or the reverse). Money never leaves the drawer: it is a container
// transfer inside CB-FD at the FROZEN quoted amounts. SYSTEM =
// through the Approvals Center; PHONE = manager approved by phone,
// executed immediately, recorder attesting the manager by name.

// GET /api/frontdesk/exchange/options — base currency, FD box, and
// the foreign cash currencies that can be exchanged.
pmsRouter.get('/frontdesk/exchange/options', requireAuth, requirePermission('frontdesk.operate', 'cash.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = getBaseCurrency(db, pid);
  const fdBoxId = getBoxIdByDepartment(db, pid, 'FRONT_DESK');
  const fdBox = fdBoxId
    ? (db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(fdBoxId, pid) as
        | { name_ar: string }
        | undefined)
    : undefined;
  const rows = db
    .prepare(
      `SELECT id, currency, name_ar FROM cash_containers
       WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) != ? AND is_active = 1
       ORDER BY currency ASC`
    )
    .all(pid, base) as Array<{ id: number; currency: string; name_ar: string }>;
  res.json({
    baseCurrency: base,
    fdBoxId,
    fdBoxName: fdBox?.name_ar || '',
    foreignCurrencies: rows.map((r) => ({ code: r.currency, nameAr: r.name_ar, containerId: r.id }))
  });
});

// GET /api/frontdesk/exchange/quote — read-only: validates a planned
// exchange and shows its exact effect without changing any data.
// Problems are reported in `issues` (same codes as the transfer
// preview); `canExecute` is false while any error issue exists.
pmsRouter.get('/frontdesk/exchange/quote', requireAuth, requirePermission('frontdesk.operate', 'cash.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const direction = String(req.query.direction || 'FOREIGN_TO_BASE').toUpperCase();
  const foreignCurrency = String(req.query.foreignCurrency || '').toUpperCase();
  const foreignAmountRaw = Number(req.query.foreignAmount);
  const foreignAmount = Number.isFinite(foreignAmountRaw) ? roundMoney(foreignAmountRaw) : 0;
  const base = getBaseCurrency(db, pid);
  const issues: Array<{ code: string; message: string; maxAvailable?: number }> = [];

  if (!['FOREIGN_TO_BASE', 'BASE_TO_FOREIGN'].includes(direction)) {
    issues.push({ code: 'DIRECTION_INVALID', message: 'اتجاه الصرافة غير صحيح' });
  }
  if (!foreignCurrency || foreignCurrency === base || !(ACTIVE_CURRENCIES as readonly string[]).includes(foreignCurrency)) {
    issues.push({ code: 'CURRENCY_INVALID', message: `عملة الصرافة غير صحيحة — اختر عملة أجنبية من العملات النشطة وليست العملة الأساسية (${base})` });
  }
  if (!Number.isFinite(foreignAmountRaw) || foreignAmount <= 0) {
    issues.push({ code: 'AMOUNT_INVALID', message: 'مبلغ الصرافة يجب أن يكون رقمًا أكبر من صفر' });
  }

  // Containers resolve nullable here (a quote must report problems,
  // not throw) — the POST path resolves them strictly instead.
  const baseContainer = db
    .prepare(
      `SELECT * FROM cash_containers
       WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) = ? AND is_shared = 1 AND is_active = 1
       ORDER BY id ASC LIMIT 1`
    )
    .get(pid, base) as { id: number; name_ar: string; currency: string } | undefined;
  if (!baseContainer) {
    throw new AccountingError('CONTAINER_NOT_FOUND', `لا توجد حاوية نقدية مشتركة بالعملة الأساسية (${base})`, 404);
  }
  const foreignContainer = foreignCurrency
    ? (db
        .prepare(
          `SELECT * FROM cash_containers
           WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) = ? AND is_active = 1
           ORDER BY id ASC LIMIT 1`
        )
        .get(pid, foreignCurrency) as { id: number; name_ar: string; currency: string } | undefined)
    : undefined;
  const fdBoxId = getBoxIdByDepartment(db, pid, 'FRONT_DESK');
  if (!fdBoxId) {
    throw new AccountingError('CASH_BOX_NOT_FOUND', 'لا توجد خزنة استقبال (FRONT_DESK) لتنفيذ الصرافة منها', 404);
  }
  const fdBox = db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(fdBoxId, pid) as
    | { name_ar: string }
    | undefined;

  const stored = foreignCurrency && foreignCurrency !== base ? getStoredRate(db, pid, foreignCurrency, base) : null;
  if (foreignCurrency && foreignCurrency !== base && !stored) {
    issues.push({
      code: 'FX_RATE_UNKNOWN',
      message: `لا يوجد سعر صرف معروف من ${foreignCurrency} إلى ${base} — حدّث أسعار الصرف قبل الصرافة`
    });
  }
  if (foreignCurrency && foreignCurrency !== base && stored && !foreignContainer) {
    issues.push({
      code: 'CONTAINER_NOT_FOUND',
      message: `لا توجد حاوية نقدية بعملة ${foreignCurrency} — لا يمكن صرف هذه العملة`
    });
  }

  const fxRate = stored?.rate ?? null;
  const baseAmount = fxRate !== null && foreignAmount > 0 ? roundMoney(foreignAmount * fxRate) : null;

  const dir = direction as 'FOREIGN_TO_BASE' | 'BASE_TO_FOREIGN';
  const fromContainer = dir === 'FOREIGN_TO_BASE' ? baseContainer : foreignContainer ?? null;
  const toContainer = dir === 'FOREIGN_TO_BASE' ? foreignContainer ?? null : baseContainer;
  const fromAmount =
    baseAmount !== null ? (dir === 'FOREIGN_TO_BASE' ? baseAmount : foreignAmount) : null;

  let sourcePortion: number | null = null;
  if (fromContainer) {
    sourcePortion = getPortionBalance(db, pid, fromContainer.id, fdBoxId);
    if (fromAmount !== null && sourcePortion < fromAmount) {
      issues.push({
        code: 'INSUFFICIENT_PORTION',
        message: `الحصة المتاحة من حاوية ${fromContainer.name_ar} في خزنة ${fdBox?.name_ar || ''} ${sourcePortion} ${fromContainer.currency} والمبلغ المطلوب ${fromAmount} ${fromContainer.currency}`,
        maxAvailable: sourcePortion
      });
    }
  }

  const canExecute = issues.length === 0;
  const sourcePortionAfter =
    sourcePortion !== null && canExecute && fromAmount !== null ? roundMoney(sourcePortion - fromAmount) : sourcePortion;

  res.json({
    direction,
    foreignCurrency,
    foreignAmount,
    baseCurrency: base,
    baseAmount,
    fxRate,
    fxSource: stored?.source ?? null,
    fxRateAt: stored?.fetchedAt ?? null,
    fromContainerId: fromContainer?.id ?? null,
    fromContainerNameAr: fromContainer?.name_ar ?? null,
    fromContainerCurrency: fromContainer?.currency ?? null,
    toContainerId: toContainer?.id ?? null,
    toContainerNameAr: toContainer?.name_ar ?? null,
    toContainerCurrency: toContainer?.currency ?? null,
    boxId: fdBoxId,
    boxNameAr: fdBox?.name_ar || '',
    sourcePortion,
    sourcePortionAfter,
    issues,
    canExecute
  });
});

// POST /api/frontdesk/exchange — record an exchange. SYSTEM creates
// the exchange PENDING + an approval request (nothing moves until
// the manager approves in the Approvals Center). PHONE executes
// immediately (the recorder attests the manager's phone approval).
pmsRouter.post('/frontdesk/exchange', requireAuth, requirePermission('frontdesk.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db): { statusCode?: number; body: Record<string, unknown> } => {
    const pid = req.user!.propertyId;
    const b = (req.body || {}) as Record<string, unknown>;
    const guestName = String(b.guestName || '').trim();
    const direction = String(b.direction || '').toUpperCase();
    const foreignCurrency = String(b.foreignCurrency || '').toUpperCase();
    const foreignAmountRaw = Number(b.foreignAmount);
    const foreignAmount = Number.isFinite(foreignAmountRaw) ? roundMoney(foreignAmountRaw) : 0;
    const approvalMethod = String(b.approvalMethod || '').toUpperCase();
    const approverName = String(b.approverName || '').trim();
    const notes = String(b.notes || '').trim() || null;
    const base = getBaseCurrency(db, pid);

    if (!guestName) throw new AccountingError('VALIDATION', 'اسم الضيف مطلوب', 400);
    if (!['FOREIGN_TO_BASE', 'BASE_TO_FOREIGN'].includes(direction)) {
      throw new AccountingError('INVALID_DIRECTION', 'اتجاه الصرافة غير صحيح', 400);
    }
    if (!foreignCurrency || foreignCurrency === base || !(ACTIVE_CURRENCIES as readonly string[]).includes(foreignCurrency)) {
      throw new AccountingError('CURRENCY_INVALID', `عملة الصرافة غير صحيحة — اختر عملة أجنبية من العملات النشطة وليست العملة الأساسية (${base})`, 400);
    }
    if (!Number.isFinite(foreignAmountRaw) || foreignAmount <= 0) {
      throw new AccountingError('AMOUNT_INVALID', 'مبلغ الصرافة يجب أن يكون رقمًا أكبر من صفر', 400);
    }
    if (!['SYSTEM', 'PHONE'].includes(approvalMethod)) {
      throw new AccountingError('APPROVAL_METHOD_INVALID', 'طريقة الاعتماد غير صحيحة — SYSTEM أو PHONE', 400);
    }
    if (approvalMethod === 'PHONE' && !approverName) {
      throw new AccountingError('VALIDATION', 'اسم المدير المعتمِد هاتفيًا مطلوب عند الاعتماد بالهاتف', 400);
    }

    const dir = direction as 'FOREIGN_TO_BASE' | 'BASE_TO_FOREIGN';
    // Quote first: an unknown rate refuses 400 here, before any
    // container lookup (a currency with neither a rate nor a
    // container is a rate problem first).
    const quote = computeExchangeQuote(db, pid, dir, foreignCurrency, foreignAmount);
    const { baseContainer, foreignContainer, fdBoxId } = resolveExchangeContainers(db, pid, foreignCurrency);

    // Sufficiency dry-run against the FD portion (no auto-cover).
    const { from, to } = exchangeSides(dir, baseContainer, foreignContainer);
    const fromAmount = dir === 'FOREIGN_TO_BASE' ? quote.baseAmount : foreignAmount;
    const sourcePortion = getPortionBalance(db, pid, from.id, fdBoxId);
    if (sourcePortion < fromAmount) {
      throw new AccountingError(
        'INSUFFICIENT_CASH',
        `الحصة المتاحة من حاوية ${from.name_ar} في خزنة الاستقبال ${sourcePortion} ${from.currency} والمبلغ المطلوب ${fromAmount} ${from.currency}`,
        409
      );
    }

    const exchangeNumber = nextExchangeNumber(db, pid);
    const ins = db
      .prepare(
        `INSERT INTO currency_exchanges (
          property_id, exchange_number, guest_name, guest_id, booking_id, stay_id, room_number,
          direction, foreign_currency, foreign_amount, base_currency, base_amount,
          fx_rate, fx_source, fx_rate_at,
          from_container_id, to_container_id, cash_box_id,
          status, approval_method, approver_name, notes, requested_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?, ?)`
      )
      .run(
        pid,
        exchangeNumber,
        guestName,
        b.guestId ? Number(b.guestId) : null,
        b.bookingId ? Number(b.bookingId) : null,
        b.stayId ? Number(b.stayId) : null,
        b.roomNumber ? String(b.roomNumber) : null,
        dir,
        foreignCurrency,
        foreignAmount,
        quote.baseCurrency,
        quote.baseAmount,
        quote.fxRate,
        quote.fxSource,
        quote.fxRateAt,
        from.id,
        to.id,
        fdBoxId,
        approvalMethod,
        approvalMethod === 'PHONE' ? approverName : null,
        notes,
        req.user!.id
      );
    const exchangeId = Number(ins.lastInsertRowid);
    let exchange = getExchangeOrThrow(db, pid, exchangeId);

    if (approvalMethod === 'SYSTEM') {
      const approval = createApprovalRequest(db, {
        propertyId: pid,
        operationType: 'CURRENCY_EXCHANGE',
        entityType: 'CURRENCY_EXCHANGE',
        entityId: exchangeId,
        amount: quote.baseAmount,
        currency: base,
        reason: `صرافة: ${guestName} — ${foreignAmount} ${foreignCurrency} = ${quote.baseAmount} ${base} بسعر ${quote.fxRate}`,
        payload: {
          exchangeId,
          direction: dir,
          foreignCurrency,
          foreignAmount,
          baseAmount: quote.baseAmount,
          fxRate: quote.fxRate
        },
        requestedBy: req.user!.id
      });
      db.prepare('UPDATE currency_exchanges SET approval_request_id = ? WHERE id = ?').run(approval.id, exchangeId);
      exchange = getExchangeOrThrow(db, pid, exchangeId);
      return {
        statusCode: 201,
        body: {
          ok: true,
          executed: false,
          exchange: serializeExchange(exchange, { approvalRequestNumber: approval.requestNumber }),
          approvalRequestId: approval.id,
          requestNumber: approval.requestNumber,
          voucherNumber: null as string | null,
          journalEntryId: null as number | null,
          journalNumber: null as string | null
        }
      };
    }

    // PHONE: manager approved by phone — execute immediately. The
    // recorder (req.user) attests the approval; the manager's name
    // and the time are recorded in the audit log below.
    const exec = executeExchangeTransfer(db, pid, exchange, req.user!);
    db.prepare(
      `UPDATE currency_exchanges
       SET status = 'APPROVED', approval_method = 'PHONE', approver_name = ?,
           journal_entry_id = ?, approved_by = ?,
           approved_at = datetime('now'), executed_at = datetime('now'), voucher_number = ?
       WHERE id = ?`
    ).run(approverName, exec.journalEntryId, req.user!.id, exchangeNumber, exchangeId);
    writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CURRENCY_EXCHANGE_APPROVED',
      entityType: 'CURRENCY_EXCHANGE',
      entityId: exchangeId,
      entityLabel: exchangeNumber,
      messageAr: `تم تنفيذ صرف عملة بموافقة هاتفية من ${approverName} للضيف ${guestName}: ${foreignAmount} ${foreignCurrency} = ${quote.baseAmount} ${base} بسعر ${quote.fxRate} — سند الصرف ${exchangeNumber} — قيد ${exec.journalNumber}`,
      after: {
        exchangeId,
        voucherNumber: exchangeNumber,
        journalEntryId: exec.journalEntryId,
        approvalMethod: 'PHONE',
        approverName,
        foreignAmount,
        foreignCurrency,
        baseAmount: quote.baseAmount,
        baseCurrency: base,
        fxRate: quote.fxRate
      }
    });
    exchange = getExchangeOrThrow(db, pid, exchangeId);
    return {
      statusCode: 201,
      body: {
        ok: true,
        executed: true,
        exchange: serializeExchange(exchange, { journalNumber: exec.journalNumber }),
        approvalRequestId: null as number | null,
        requestNumber: null as string | null,
        voucherNumber: exchangeNumber,
        journalEntryId: exec.journalEntryId,
        journalNumber: exec.journalNumber
      }
    };
  });
});

// GET /api/frontdesk/exchange/:id — one exchange with requester /
// approver names, for the receipt modal. Serialized camelCase (see
// serializeExchange) — the raw snake_case row would render every
// field undefined in the modal.
pmsRouter.get('/frontdesk/exchange/:id', requireAuth, requirePermission('frontdesk.operate', 'cash.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT ce.*, u1.full_name AS requesterName, u2.full_name AS approverUserName,
              ar.request_number AS approvalRequestNumber, je.entry_number AS journalNumber,
              cb.name_ar AS boxNameAr
       FROM currency_exchanges ce
       LEFT JOIN users u1 ON u1.id = ce.requested_by
       LEFT JOIN users u2 ON u2.id = ce.approved_by
       LEFT JOIN approval_requests ar ON ar.id = ce.approval_request_id
       LEFT JOIN journal_entries je ON je.id = ce.journal_entry_id
       LEFT JOIN cash_boxes cb ON cb.id = ce.cash_box_id
       WHERE ce.id = ? AND ce.property_id = ?`
    )
    .get(Number(req.params.id), req.user!.propertyId) as
    | (Record<string, unknown> & {
        requesterName: string | null;
        approverUserName: string | null;
        approvalRequestNumber: string | null;
        journalNumber: string | null;
        boxNameAr: string | null;
      })
    | undefined;
  if (!row) throw new AccountingError('NOT_FOUND', 'عملية الصرافة غير موجودة', 404);
  res.json({
    exchange: serializeExchange(row as unknown as Parameters<typeof serializeExchange>[0], {
      approvalRequestNumber: row.approvalRequestNumber,
      journalNumber: row.journalNumber,
      requesterName: row.requesterName,
      approverUserName: row.approverUserName,
      boxNameAr: row.boxNameAr
    })
  });
});

pmsRouter.get('/frontdesk/handovers', requireAuth, requirePermission('frontdesk.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT sh.*, u1.full_name AS outgoing_name, u2.full_name AS incoming_name, cb.name_ar AS cash_box_name_ar
       FROM shift_handovers sh
       JOIN users u1 ON u1.id = sh.outgoing_user_id
       LEFT JOIN users u2 ON u2.id = sh.incoming_user_id
       LEFT JOIN cash_boxes cb ON cb.id = sh.cash_box_id
       WHERE sh.property_id = ? ORDER BY sh.created_at DESC LIMIT 30`
    )
    .all(req.user!.propertyId);
  res.json({ handovers: rows });
});

pmsRouter.post('/frontdesk/handovers', requireAuth, requirePermission('frontdesk.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { shiftName, cashBoxId, countedCash, openIssues, notes } = req.body || {};
  const cb = cashBoxId
    ? (db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(cashBoxId), pid) as { current_balance: number } | undefined)
    : undefined;
  const expected = cb ? cb.current_balance : 0;
  const counted = Number(countedCash || 0);
  const variance = Math.round((counted - expected) * 100) / 100;

  const r = db
    .prepare(
      `INSERT INTO shift_handovers (property_id, outgoing_user_id, shift_name, shift_date, cash_box_id, expected_cash, counted_cash, variance, open_issues, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(pid, req.user!.id, shiftName || 'MORNING', formatDateISO(), cashBoxId ? Number(cashBoxId) : null, expected, counted, variance, openIssues || '', notes || '');
  const handoverId = Number(r.lastInsertRowid);

  // Shift handover submitted: the manager must receive it (one row per
  // handover). A non-zero variance is also a cash shortage (error).
  // Amounts are in the hotel base currency — the cash box balance is.
  const baseCurrency = getBaseCurrency(db, pid);
  emitNotification(db, {
    propertyId: pid,
    type: 'SHIFT_HANDOVER_SUBMITTED',
    audience: { roleCode: 'HOTEL_MANAGER' },
    titleAr: `تسليم وردية — ${shiftName || 'MORNING'}`,
    titleEn: `Shift handover submitted — ${shiftName || 'MORNING'}`,
    bodyAr: `سلّم ${req.user!.fullName} الوردية ${shiftName || 'MORNING'} — المتوقع ${expected} ${baseCurrency} — المعدود ${counted} ${baseCurrency} — الفرق ${variance} ${baseCurrency}${openIssues ? ` — ملاحظات مفتوحة: ${openIssues}` : ''}`,
    bodyEn: `${req.user!.fullName} submitted shift handover ${shiftName || 'MORNING'} — expected ${expected} ${baseCurrency} — counted ${counted} ${baseCurrency} — variance ${variance} ${baseCurrency}`,
    linkRoute: '/frontdesk',
    entityType: 'SHIFT_HANDOVER',
    entityId: handoverId,
    data: { handoverId, shiftName: shiftName || 'MORNING', expectedCash: expected, countedCash: counted, variance, currency: baseCurrency },
    dedupKey: `SHIFT_HANDOVER:${handoverId}`
  });
  if (variance !== 0) {
    emitNotification(db, {
      propertyId: pid,
      type: 'CASH_SHORTAGE',
      severity: 'error',
      audience: { roleCodes: ['HOTEL_MANAGER', 'TREASURER', 'ACCOUNTING_MANAGER'] },
      titleAr: variance < 0 ? `عجز نقدية تسليم وردية — ${roundMoney(-variance)} ${baseCurrency}` : `زيادة نقدية تسليم وردية — ${roundMoney(variance)} ${baseCurrency}`,
      titleEn: variance < 0 ? `Shift handover cash shortage — ${roundMoney(-variance)} ${baseCurrency}` : `Shift handover cash overage — ${roundMoney(variance)} ${baseCurrency}`,
      bodyAr: `تسليم وردية ${shiftName || 'MORNING'} (${req.user!.fullName}): المتوقع ${expected} ${baseCurrency} — المعدود ${counted} ${baseCurrency} — الفرق ${variance} ${baseCurrency}`,
      bodyEn: `Shift handover ${shiftName || 'MORNING'} (${req.user!.fullName}): expected ${expected} ${baseCurrency} — counted ${counted} ${baseCurrency} — variance ${variance} ${baseCurrency}`,
      linkRoute: '/cash',
      entityType: 'SHIFT_HANDOVER',
      entityId: handoverId,
      data: { handoverId, expectedCash: expected, countedCash: counted, difference: variance, currency: baseCurrency },
      dedupKey: `CASH_SHORTAGE:HANDOVER:${handoverId}`
    });
  }

  res.status(201).json({ id: handoverId, expectedCash: expected, countedCash: counted, variance });
});
