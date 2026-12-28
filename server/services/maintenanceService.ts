import { sanitizeImageUpload } from '../utils/uploadMagic.ts';
import type { Db } from '../db/database.ts';
import { formatDateISO } from '../utils/crypto.ts';
import { stripInvisibleControls } from '../utils/sensitiveText.ts';
import { nextSequenceNumber } from './accountingService.ts';

/**
 * صيانة وأعطال الغرف — room faults (migration 074).
 *
 * One ticket = one fault. A ticket may put its room OUT OF ORDER
 * (stop_sale_room): the room goes to status MAINTENANCE, which the
 * booking core already refuses everywhere — checkRoomOverlap throws
 * ROOM_UNAVAILABLE and getAvailableRooms (the wizard/availability
 * source) excludes MAINTENANCE / OUT_OF_SERVICE. Resolving the LAST
 * open out-of-order ticket for a room returns it (DIRTY → housekeeping
 * cleans it before it sells again); resolving one of several keeps
 * the room blocked. Terminal tickets (COMPLETED / CANCELLED) are
 * immutable: a double resolve is a 409, never a silent re-close.
 * Putting a room out of order while it still has current/future stays
 * requires explicit confirmation — the caller gets the conflicting
 * bookings back as a warning first (OOO_CONFLICT), nothing is written.
 */

export class MaintenanceError extends Error {
  statusCode: number;
  code: string;
  conflicts?: OooConflict[];
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const FAULT_CATEGORIES: Record<string, string> = {
  PLUMBING: 'سباكة',
  ELECTRICAL: 'كهرباء',
  AC: 'تكييف',
  FURNITURE: 'أثاث',
  APPLIANCE: 'أجهزة',
  PAINT: 'دهان وحوائط',
  DOOR_LOCK: 'باب وقفل',
  GENERAL: 'عام',
  OTHER: 'أخرى'
};
export const FAULT_PRIORITIES: Record<string, string> = {
  LOW: 'منخفضة', MEDIUM: 'متوسطة', HIGH: 'عالية', URGENT: 'عاجلة'
};
export const FAULT_STATUSES: Record<string, string> = {
  OPEN: 'جديد',
  IN_PROGRESS: 'قيد الإصلاح',
  COMPLETED: 'تم الإصلاح',
  CANCELLED: 'ملغي'
};
export const OPEN_FAULT_STATUSES = ['OPEN', 'IN_PROGRESS'] as const;

export interface OooConflict {
  stayId: number;
  bookingNumber: string;
  guestName: string;
  checkInDate: string;
  checkOutDate: string;
  stayStatus: string;
}

export interface FaultInput {
  roomId?: number | null;
  category?: string;
  priority?: string;
  title?: string;
  description?: string;
  assignedEmployeeId?: number | null;
  assignedTo?: number | null;
  stopSaleRoom?: boolean;
  confirmOutOfOrder?: boolean;
  oooFrom?: string | null;
  oooUntil?: string | null;
  isPreventive?: boolean;
  scheduledDate?: string | null;
  photoPath?: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanDate(v: unknown, label: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).slice(0, 10);
  if (!DATE_RE.test(s)) throw new MaintenanceError('INVALID_DATE', `${label} يجب أن يكون تاريخًا صحيحًا`);
  // Real calendar date, not just shape: 2028-02-30 must not be stored.
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new MaintenanceError('INVALID_DATE', `${label} يجب أن يكون تاريخًا صحيحًا`);
  }
  return s;
}

/** Is there an OPEN out-of-order (stop-sale) ticket holding this room?
 *  The single guard every room-reopen path must consult: manual status
 *  flips, bulk status, check-out and room-move must never reopen a
 *  room maintenance still holds. */
export async function openOutOfOrderTicket(
  db: Db,
  propertyId: number,
  roomId: number
): Promise<{ id: number; ticket_number: string } | undefined> {
  return (await db
    .prepare(
      `SELECT id, ticket_number FROM maintenance_requests
       WHERE property_id = ? AND room_id = ? AND stop_sale_room = true
         AND status IN ('OPEN','IN_PROGRESS')
       ORDER BY id ASC LIMIT 1`
    )
    .get(propertyId, roomId)) as { id: number; ticket_number: string } | undefined;
}

/** Validate an optional fault photo sent as a data URL. Magic bytes
 *  decide the real type (client MIME is never trusted); 3 MB cap. */
export function parsePhotoDataUrl(
  dataUrl: unknown
): { buffer: Buffer; ext: string; mime: string } | null {
  if (dataUrl === undefined || dataUrl === null || dataUrl === '') return null;
  const text = String(dataUrl).trim();
  // QA 2026-12-26: reject by LENGTH before decoding — a 10 MB JSON
  // body must not become a giant buffer first and a check second.
  // 3 MB of image is ~4 MB of base64 plus the data: prefix.
  if (text.length > 4_200_000) {
    throw new MaintenanceError('PHOTO_TOO_LARGE', 'حجم الصورة أكبر من 3 ميجا — صغّرها وحاول تاني', 413);
  }
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(text);
  if (!m || m[2].length % 4 !== 0) {
    throw new MaintenanceError('INVALID_PHOTO', 'الصورة يجب أن تكون JPG أو PNG أو WebP');
  }
  const buffer = Buffer.from(m[2], 'base64');
  if (buffer.length === 0) throw new MaintenanceError('INVALID_PHOTO', 'الصورة فارغة');
  if (buffer.length > 3 * 1024 * 1024) {
    throw new MaintenanceError('PHOTO_TOO_LARGE', 'حجم الصورة أكبر من 3 ميجا — صغّرها وحاول تاني', 413);
  }
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8;
  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const isWebp =
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  if (isJpeg) return { buffer, ext: 'jpg', mime: 'image/jpeg' };
  if (isPng) return { buffer, ext: 'png', mime: 'image/png' };
  if (isWebp) return { buffer, ext: 'webp', mime: 'image/webp' };
  throw new MaintenanceError('INVALID_PHOTO', 'ملف الصورة غير صالح — ارفع صورة حقيقية JPG أو PNG أو WebP');
}

/** Decode + re-encode a fault photo server-side (pixel-capped): a fake
 *  header, truncated file, dimension bomb or polyglot never reaches
 *  storage — only clean image bytes of the detected format do. */
export async function reencodeFaultPhoto(
  photo: { buffer: Buffer; ext: string; mime: string }
): Promise<{ buffer: Buffer; ext: string; mime: string }> {
  const kind = photo.ext === 'jpg' ? 'jpeg' : photo.ext === 'png' ? 'png' : 'webp';
  const buffer = await sanitizeImageUpload(photo.buffer, kind, 25_000_000);
  if (!buffer) {
    throw new MaintenanceError('INVALID_PHOTO', 'ملف الصورة غير صالح — ارفع صورة حقيقية JPG أو PNG أو WebP');
  }
  return { buffer, ext: photo.ext, mime: photo.mime };
}

/** Current/future stays that an out-of-order block would collide with. */
export async function outOfOrderConflicts(
  db: Db,
  propertyId: number,
  roomId: number,
  today: string = formatDateISO()
): Promise<OooConflict[]> {
  const rows = await db
    .prepare(
      `SELECT s.id AS stay_id, s.check_in_date, s.check_out_date, s.status AS stay_status,
              b.booking_number, g.full_name_ar, g.full_name
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.room_id = ?
         AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND (s.check_out_date > ? OR s.status = 'CHECKED_IN')
       ORDER BY s.check_in_date ASC`
    )
    .all(propertyId, roomId, today) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    stayId: Number(r.stay_id),
    bookingNumber: String(r.booking_number || ''),
    guestName: String(r.full_name_ar || r.full_name || ''),
    checkInDate: String(r.check_in_date).slice(0, 10),
    checkOutDate: String(r.check_out_date).slice(0, 10),
    stayStatus: String(r.stay_status || '')
  }));
}

async function logEvent(
  db: Db,
  propertyId: number,
  ticketId: number,
  roomId: number | null,
  eventType: string,
  fromStatus: string | null,
  toStatus: string | null,
  actorUserId: number | null,
  notes = ''
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO maintenance_events
         (property_id, maintenance_request_id, room_id, event_type, from_status, to_status, actor_user_id, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(propertyId, ticketId, roomId, eventType, fromStatus, toStatus, actorUserId, notes);
}

async function validateAssignees(
  db: Db,
  propertyId: number,
  assignedEmployeeId: number | null,
  assignedTo: number | null
): Promise<void> {
  if (assignedEmployeeId !== null) {
    const emp = await db
      .prepare('SELECT id, is_active FROM employees WHERE id = ? AND property_id = ?')
      .get(assignedEmployeeId, propertyId) as { id: number; is_active: unknown } | undefined;
    if (!emp) throw new MaintenanceError('EMPLOYEE_NOT_FOUND', 'الموظف المُسند إليه غير موجود', 404);
    if (!(emp.is_active === true || Number(emp.is_active) === 1)) {
      throw new MaintenanceError('EMPLOYEE_INACTIVE', 'الموظف المُسند إليه غير نشط حاليًا', 409);
    }
  }
  if (assignedTo !== null) {
    const user = await db
      .prepare('SELECT id FROM users WHERE id = ? AND property_id = ?')
      .get(assignedTo, propertyId) as { id: number } | undefined;
    if (!user) throw new MaintenanceError('USER_NOT_FOUND', 'المستخدم المُسند إليه غير موجود', 404);
  }
}

/**
 * Create a fault ticket. Caller wraps in a transaction. When
 * stopSaleRoom is set and the room still has stays, throws
 * OOO_CONFLICT (with .conflicts) unless confirmOutOfOrder is true —
 * the warning is shown to the human first, never silently applied.
 */
export async function createFault(
  db: Db,
  propertyId: number,
  actorUserId: number,
  input: FaultInput
): Promise<{ id: number; ticketNumber: string; warnings: OooConflict[] }> {
  const title = stripInvisibleControls(String(input.title || '')).trim();
  if (!title) throw new MaintenanceError('TITLE_REQUIRED', 'وصف العطل مطلوب');
  if (title.length > 200) throw new MaintenanceError('TITLE_TOO_LONG', 'وصف العطل طويل — الحد الأقصى 200 حرف');
  if (String(input.description || '').length > 2000) {
    throw new MaintenanceError('DESCRIPTION_TOO_LONG', 'تفاصيل العطل طويلة — الحد الأقصى 2000 حرف');
  }
  const category = String(input.category || 'GENERAL').toUpperCase();
  if (!FAULT_CATEGORIES[category]) {
    throw new MaintenanceError('INVALID_CATEGORY', `تصنيف العطل غير معروف: ${category.slice(0, 40)}`);
  }
  const priority = String(input.priority || 'MEDIUM').toUpperCase();
  if (!FAULT_PRIORITIES[priority]) {
    throw new MaintenanceError('INVALID_PRIORITY', `أولوية العطل غير معروفة: ${priority.slice(0, 40)}`);
  }
  const roomId = input.roomId ? Number(input.roomId) : null;
  const stopSale = Boolean(input.stopSaleRoom);
  if (stopSale && !roomId) {
    throw new MaintenanceError('ROOM_REQUIRED_FOR_OOO', 'إخراج غرفة من الخدمة يحتاج اختيار الغرفة أولًا');
  }
  const oooFrom = cleanDate(input.oooFrom, 'تاريخ بداية الإخراج من الخدمة');
  const oooUntil = cleanDate(input.oooUntil, 'تاريخ نهاية الإخراج من الخدمة');
  if (oooFrom && oooUntil && oooUntil < oooFrom) {
    throw new MaintenanceError('INVALID_OOO_RANGE', 'نهاية الإخراج من الخدمة قبل بدايته');
  }
  if (stopSale) {
    // Out-of-order is a binary room block that starts NOW (no scheduler
    // arms it later, booking overlap does not read the window). A future
    // start would silently block from today; an ended window would
    // block until the ticket closes. Refuse both, in Arabic.
    const today = formatDateISO();
    if (oooFrom && oooFrom > today) {
      throw new MaintenanceError(
        'OOO_STARTS_FUTURE',
        `إخراج الغرفة من الخدمة يبدأ فورًا عند حفظ البلاغ — تاريخ البداية ${oooFrom} في المستقبل. لو الإصلاح لسه ما بدأش، احفظ البلاغ من غير إيقاف بيع وفعّله يوم ما يبدأ`
      );
    }
    if (oooUntil && oooUntil < today) {
      throw new MaintenanceError(
        'OOO_ALREADY_ENDED',
        `نهاية الإخراج من الخدمة (${oooUntil}) عدّت خلاص — راجع التاريخ قبل إيقاف بيع الغرفة`
      );
    }
  }
  const assignedEmployeeId = input.assignedEmployeeId ? Number(input.assignedEmployeeId) : null;
  const assignedTo = input.assignedTo ? Number(input.assignedTo) : null;
  await validateAssignees(db, propertyId, assignedEmployeeId, assignedTo);

  let warnings: OooConflict[] = [];
  if (roomId) {
    const room = await db
      .prepare('SELECT id, room_number, is_active FROM rooms WHERE id = ? AND property_id = ?')
      .get(roomId, propertyId) as { id: number; room_number: string; is_active: unknown } | undefined;
    if (!room || !(room.is_active === true || Number(room.is_active) === 1)) {
      throw new MaintenanceError('ROOM_NOT_FOUND', 'الغرفة غير موجودة أو غير نشطة', 404);
    }
    if (stopSale) {
      warnings = await outOfOrderConflicts(db, propertyId, roomId);
      if (warnings.length > 0 && !input.confirmOutOfOrder) {
        const err = new MaintenanceError(
          'OOO_CONFLICT',
          `تنبيه: الغرفة ${room.room_number} عليها ${warnings.length} حجز حالي/قادم — إخراجها من الخدمة سيمنع أي حجز جديد ولن يلغي الحجوزات الحالية. أكّد لو عايز تكمل.`,
          409
        );
        err.conflicts = warnings;
        throw err;
      }
    }
  }

  const num = await nextSequenceNumber(db, 'maintenance_requests', 'ticket_number', 'MNT', propertyId);
  const ins = await db
    .prepare(
      `INSERT INTO maintenance_requests (
         property_id, ticket_number, room_id, category, priority, title, description,
         assigned_to, assigned_employee_id, stop_sale_room, is_preventive, scheduled_date,
         photo_path, ooo_from, ooo_until, status, reported_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`
    )
    .run(
      propertyId, num, roomId, category, priority, title,
      stripInvisibleControls(String(input.description || '')).trim(),
      assignedTo, assignedEmployeeId,
      stopSale ? true : false,
      input.isPreventive ? true : false,
      cleanDate(input.scheduledDate, 'تاريخ الصيانة الوقائية'),
      input.photoPath || null, oooFrom, oooUntil,
      actorUserId, new Date().toISOString()
    );
  const id = Number(ins.lastInsertRowid);
  await logEvent(db, propertyId, id, roomId, 'CREATED', null, 'OPEN', actorUserId, title);
  if (assignedEmployeeId || assignedTo) {
    await logEvent(db, propertyId, id, roomId, 'ASSIGNED', 'OPEN', 'OPEN', actorUserId);
  }
  if (roomId && stopSale) {
    await db
      .prepare("UPDATE rooms SET status = 'MAINTENANCE' WHERE id = ? AND property_id = ?")
      .run(roomId, propertyId);
    await logEvent(
      db, propertyId, id, roomId, 'OUT_OF_ORDER', null, null, actorUserId,
      warnings.length ? `أُخرجت من الخدمة رغم ${warnings.length} حجز حالي/قادم (تأكيد يدوي)` : 'أُخرجت الغرفة من الخدمة'
    );
  }
  return { id, ticketNumber: num, warnings };
}

export interface FaultPatch {
  status?: string;
  assignedEmployeeId?: number | null;
  assignedTo?: number | null;
  priority?: string;
  resolutionNotes?: string;
  laborCost?: number;
  /** Spare-part cost already recorded by the route (stock movement). */
  addedPartsCost?: number;
}

/**
 * Transition / assign a ticket. Caller wraps in a transaction.
 * Terminal tickets reject every further change (double resolve = 409).
 * Closing the last open out-of-order ticket returns the room.
 */
export async function updateFault(
  db: Db,
  propertyId: number,
  actorUserId: number,
  ticketId: number,
  patch: FaultPatch
): Promise<{ id: number; status: string; roomReturned: boolean }> {
  const tk = await db
    .prepare('SELECT * FROM maintenance_requests WHERE id = ? AND property_id = ?')
    .get(ticketId, propertyId) as Record<string, unknown> | undefined;
  if (!tk) throw new MaintenanceError('TICKET_NOT_FOUND', 'بلاغ الصيانة غير موجود', 404);
  const current = String(tk.status);
  const next = patch.status ? String(patch.status).toUpperCase() : current;
  if (!FAULT_STATUSES[next]) {
    throw new MaintenanceError('INVALID_STATUS', `حالة البلاغ غير معروفة: ${next.slice(0, 40)}`);
  }
  if (current === 'COMPLETED' || current === 'CANCELLED') {
    throw new MaintenanceError(
      current === 'COMPLETED' ? 'ALREADY_RESOLVED' : 'ALREADY_CANCELLED',
      current === 'COMPLETED'
        ? 'البلاغ ده اتقفل خلاص (تم الإصلاح) — ما ينفعش يتقفل أو يتعدل تاني'
        : 'البلاغ ده ملغي خلاص — ما ينفعش يتعدل',
      409
    );
  }
  if (patch.priority && !FAULT_PRIORITIES[String(patch.priority).toUpperCase()]) {
    throw new MaintenanceError('INVALID_PRIORITY', `أولوية العطل غير معروفة: ${String(patch.priority).slice(0, 40)}`);
  }
  for (const [value, code, label] of [
    [patch.laborCost, 'INVALID_LABOR_COST', 'تكلفة العمالة'],
    [patch.addedPartsCost, 'INVALID_PARTS_COST', 'تكلفة قطع الغيار']
  ] as const) {
    if (value !== undefined) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 10000000) {
        throw new MaintenanceError(code, `${label} يجب أن تكون مبلغًا موجبًا معقولًا`);
      }
    }
  }
  if (String(patch.resolutionNotes || '').length > 2000) {
    throw new MaintenanceError('RESOLUTION_TOO_LONG', 'ملاحظات الإصلاح طويلة — الحد الأقصى 2000 حرف');
  }
  const assignTouched = patch.assignedEmployeeId !== undefined || patch.assignedTo !== undefined;
  const assignedEmployeeId =
    patch.assignedEmployeeId !== undefined
      ? patch.assignedEmployeeId ? Number(patch.assignedEmployeeId) : null
      : (tk.assigned_employee_id ? Number(tk.assigned_employee_id) : null);
  const assignedTo =
    patch.assignedTo !== undefined
      ? patch.assignedTo ? Number(patch.assignedTo) : null
      : (tk.assigned_to ? Number(tk.assigned_to) : null);
  if (assignTouched) await validateAssignees(db, propertyId, assignedEmployeeId, assignedTo);

  const now = new Date().toISOString();
  const closing = next === 'COMPLETED' || next === 'CANCELLED';
  await db
    .prepare(
      `UPDATE maintenance_requests SET
         status = ?,
         priority = COALESCE(?, priority),
         assigned_employee_id = ?,
         assigned_to = ?,
         labor_cost = COALESCE(?, labor_cost),
         parts_cost = parts_cost + ?,
         resolution_notes = CASE WHEN ? != '' THEN ? ELSE resolution_notes END,
         resolved_by = CASE WHEN ? = 'COMPLETED' THEN ? ELSE resolved_by END,
         started_at = CASE WHEN ? = 'IN_PROGRESS' AND started_at IS NULL THEN ? ELSE started_at END,
         completed_at = CASE WHEN ? = 'COMPLETED' THEN ? ELSE completed_at END,
         updated_at = ?
       WHERE id = ? AND property_id = ?`
    )
    .run(
      next,
      patch.priority ? String(patch.priority).toUpperCase() : null,
      assignedEmployeeId, assignedTo,
      patch.laborCost !== undefined ? Number(patch.laborCost) : null,
      Number(patch.addedPartsCost || 0),
      stripInvisibleControls(String(patch.resolutionNotes || '')), stripInvisibleControls(String(patch.resolutionNotes || '')),
      next, actorUserId,
      next, now,
      next, now,
      now, ticketId, propertyId
    );

  const roomId = tk.room_id ? Number(tk.room_id) : null;
  if (assignTouched) {
    await logEvent(db, propertyId, ticketId, roomId, 'ASSIGNED', current, next, actorUserId);
  }
  if (next !== current) {
    await logEvent(
      db, propertyId, ticketId, roomId,
      next === 'COMPLETED' ? 'RESOLVED' : next === 'CANCELLED' ? 'CANCELLED' : 'STATUS_CHANGED',
      current, next, actorUserId, String(patch.resolutionNotes || '')
    );
  }

  let roomReturned = false;
  const stopSale = tk.stop_sale_room === true || Number(tk.stop_sale_room) === 1;
  if (closing && roomId && stopSale) {
    const other = await db
      .prepare(
        `SELECT COUNT(*) AS c FROM maintenance_requests
         WHERE property_id = ? AND room_id = ? AND id != ?
           AND stop_sale_room = true AND status IN ('OPEN','IN_PROGRESS')`
      )
      .get(propertyId, roomId, ticketId) as { c: number };
    if (Number(other.c) === 0) {
      const upd = await db
        .prepare(
          "UPDATE rooms SET status = 'DIRTY', hk_status = 'DIRTY' WHERE id = ? AND property_id = ? AND status = 'MAINTENANCE'"
        )
        .run(roomId, propertyId);
      roomReturned = Number((upd as { changes?: number }).changes ?? 1) > 0;
      await db
        .prepare("UPDATE housekeeping_tasks SET status = 'PENDING' WHERE room_id = ? AND status = 'ON_HOLD'")
        .run(roomId);
      await logEvent(
        db, propertyId, ticketId, roomId, 'ROOM_RETURNED', current, next, actorUserId,
        'رجعت الغرفة للخدمة (تحتاج تنظيف قبل البيع)'
      );
    } else {
      await logEvent(
        db, propertyId, ticketId, roomId, 'ROOM_STILL_OUT', current, next, actorUserId,
        `الغرفة لسه خارج الخدمة: ${Number(other.c)} بلاغ إيقاف بيع مفتوح تاني`
      );
    }
  }
  return { id: ticketId, status: next, roomReturned };
}

const TICKET_SELECT = `
  SELECT mr.*, r.room_number, r.status AS room_status,
         u.full_name AS assigned_name,
         e.full_name AS assigned_employee_name, e.department AS assigned_employee_department,
         ru.full_name AS reported_by_name
  FROM maintenance_requests mr
  LEFT JOIN rooms r ON r.id = mr.room_id
  LEFT JOIN users u ON u.id = mr.assigned_to
  LEFT JOIN employees e ON e.id = mr.assigned_employee_id
  LEFT JOIN users ru ON ru.id = mr.reported_by`;

export async function listFaults(
  db: Db,
  propertyId: number,
  filters: { status?: string; priority?: string; roomId?: number; openOnly?: boolean } = {}
): Promise<Array<Record<string, unknown>>> {
  const conds = ['mr.property_id = ?'];
  const vals: Array<string | number> = [propertyId];
  if (filters.openOnly) conds.push("mr.status IN ('OPEN','IN_PROGRESS')");
  if (filters.status && FAULT_STATUSES[filters.status]) {
    conds.push('mr.status = ?'); vals.push(filters.status);
  }
  if (filters.priority && FAULT_PRIORITIES[filters.priority]) {
    conds.push('mr.priority = ?'); vals.push(filters.priority);
  }
  if (filters.roomId) { conds.push('mr.room_id = ?'); vals.push(filters.roomId); }
  return await db
    .prepare(
      `${TICKET_SELECT} WHERE ${conds.join(' AND ')}
       ORDER BY CASE mr.status WHEN 'OPEN' THEN 0 WHEN 'IN_PROGRESS' THEN 1 ELSE 2 END,
                CASE mr.priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END,
                mr.id DESC LIMIT 200`
    )
    .all(...vals) as Array<Record<string, unknown>>;
}

/** Full fault history for one room: tickets + their event trail. */
export async function roomFaultHistory(
  db: Db,
  propertyId: number,
  roomId: number
): Promise<{ room: Record<string, unknown>; tickets: Array<Record<string, unknown>>; events: Array<Record<string, unknown>> }> {
  const room = await db
    .prepare('SELECT id, room_number, status, hk_status FROM rooms WHERE id = ? AND property_id = ?')
    .get(roomId, propertyId) as Record<string, unknown> | undefined;
  if (!room) throw new MaintenanceError('ROOM_NOT_FOUND', 'الغرفة غير موجودة', 404);
  const tickets = await listFaults(db, propertyId, { roomId });
  const events = await db
    .prepare(
      `SELECT ev.*, u.full_name AS actor_name, mr.ticket_number
       FROM maintenance_events ev
       JOIN maintenance_requests mr ON mr.id = ev.maintenance_request_id
       LEFT JOIN users u ON u.id = ev.actor_user_id
       WHERE ev.property_id = ? AND ev.room_id = ?
       ORDER BY ev.id DESC LIMIT 200`
    )
    .all(propertyId, roomId) as Array<Record<string, unknown>>;
  return { room, tickets, events };
}

/** Manager dashboard strip: open / urgent / unassigned / out-of-order. */
export async function maintenanceSummary(
  db: Db,
  propertyId: number
): Promise<{ open: number; urgent: number; unassigned: number; outOfOrderRooms: number; inProgress: number }> {
  const row = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN status IN ('OPEN','IN_PROGRESS') THEN 1 ELSE 0 END) AS open_count,
         SUM(CASE WHEN status = 'IN_PROGRESS' THEN 1 ELSE 0 END) AS in_progress,
         SUM(CASE WHEN status IN ('OPEN','IN_PROGRESS') AND priority = 'URGENT' THEN 1 ELSE 0 END) AS urgent,
         SUM(CASE WHEN status IN ('OPEN','IN_PROGRESS')
                   AND assigned_employee_id IS NULL AND assigned_to IS NULL THEN 1 ELSE 0 END) AS unassigned
       FROM maintenance_requests WHERE property_id = ?`
    )
    .get(propertyId) as Record<string, unknown>;
  const ooo = await db
    .prepare(
      `SELECT COUNT(DISTINCT room_id) AS c FROM maintenance_requests
       WHERE property_id = ? AND stop_sale_room = true AND status IN ('OPEN','IN_PROGRESS') AND room_id IS NOT NULL`
    )
    .get(propertyId) as { c: number };
  return {
    open: Number(row?.open_count || 0),
    inProgress: Number(row?.in_progress || 0),
    urgent: Number(row?.urgent || 0),
    unassigned: Number(row?.unassigned || 0),
    outOfOrderRooms: Number(ooo?.c || 0)
  };
}

/** Staff picker for assignment — names/departments only, no salaries. */
export async function maintenanceStaff(
  db: Db,
  propertyId: number,
  seeAll = true
): Promise<Array<Record<string, unknown>>> {
  // QA28 roles: non-assigners get the maintenance department only,
  // not the whole hotel staff list.
  const scope = seeAll ? '' : `AND (department LIKE '%صيان%' OR UPPER(department) LIKE '%MAINT%'
       OR job_title LIKE '%صيان%' OR UPPER(job_title) LIKE '%MAINT%')`;
  return await db
    .prepare(
      `SELECT id, full_name, department, job_title FROM employees
       WHERE property_id = ? AND is_active = true ${scope}
       ORDER BY CASE WHEN department LIKE '%صيانة%' OR UPPER(department) LIKE '%MAINT%' THEN 0 ELSE 1 END,
                full_name ASC LIMIT 200`
    )
    .all(propertyId) as Array<Record<string, unknown>>;
}
