import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getAuthUserById, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError, nextSequenceNumber } from './accountingService.ts';
import { getSetting, setSetting } from './fxService.ts';
import { emitNotification } from './notificationService.ts';
import { createFbOrder } from './fbOrderService.ts';
import { normalizeWhatsAppPhone } from './whatsappQueueService.ts';
import { neutralizeUrls, scrubSensitiveText, stripInvisibleControls } from '../utils/sensitiveText.ts';

/**
 * Guest service portal (بوابة خدمات النزيل بالـQR, migration 088).
 *
 * Fitted to this hotel — no smart-room hardware. Reception issues a
 * per-stay QR/link; the guest opens it on their phone with no login
 * (256-bit token, SHA-256 hash at rest, re-issue rotates, dies at
 * checkout/cancel) and requests services as big cards. Every request
 * becomes a department task (front desk / housekeeping / maintenance
 * / buffet / management) with status the guest can follow:
 * NEW (استلمنا) → RECEIVED → IN_PROGRESS (جاري التنفيذ) → DONE (تم),
 * or REJECTED / CANCELLED.
 *
 * Paid buffet orders go through createFbOrder as ROOM_CHARGE so the
 * money, stock and journal follow the exact same path as the till —
 * charged to the room account, never cash. The actor recorded is
 * the staff member who issued the portal link.
 *
 * Anti-flood: per-stay open-request cap + duplicate guard (same type
 * already open), on top of route-level IP/token rate limits. SOS is
 * exempt from the duplicate guard but rate-limited at the route.
 */

export type PortalDepartment = 'FRONT_DESK' | 'HOUSEKEEPING' | 'MAINTENANCE' | 'BUFFET' | 'MANAGEMENT';

export interface PortalServiceDef {
  type: string;
  department: PortalDepartment;
  titleAr: string;
  titleEn: string;
  needsDetails?: boolean;
  needsSchedule?: boolean;
}

export const PORTAL_SERVICES: PortalServiceDef[] = [
  { type: 'CLEANING_NOW', department: 'HOUSEKEEPING', titleAr: 'تنظيف الغرفة الآن', titleEn: 'Clean my room now' },
  { type: 'CLEANING_SCHEDULED', department: 'HOUSEKEEPING', titleAr: 'تنظيف في وقت محدد', titleEn: 'Scheduled cleaning', needsSchedule: true },
  { type: 'DND_ON', department: 'HOUSEKEEPING', titleAr: 'عدم الإزعاج', titleEn: 'Do not disturb' },
  { type: 'TOWELS', department: 'HOUSEKEEPING', titleAr: 'فوط إضافية', titleEn: 'Extra towels' },
  { type: 'WATER', department: 'HOUSEKEEPING', titleAr: 'مياه إضافية', titleEn: 'Extra water' },
  { type: 'TOILETRIES', department: 'HOUSEKEEPING', titleAr: 'أدوات حمام', titleEn: 'Toiletries' },
  { type: 'CHARGER', department: 'HOUSEKEEPING', titleAr: 'شاحن', titleEn: 'Charger' },
  { type: 'PILLOW_BLANKET', department: 'HOUSEKEEPING', titleAr: 'مخدة / بطانية إضافية', titleEn: 'Extra pillow / blanket' },
  { type: 'MAINTENANCE', department: 'MAINTENANCE', titleAr: 'طلب صيانة', titleEn: 'Maintenance request', needsDetails: true },
  { type: 'LATE_CHECKOUT', department: 'FRONT_DESK', titleAr: 'مغادرة متأخرة', titleEn: 'Late check-out', needsSchedule: true },
  { type: 'TAXI', department: 'FRONT_DESK', titleAr: 'تاكسي / توصيلة', titleEn: 'Taxi / transfer', needsSchedule: true, needsDetails: true },
  { type: 'WAKEUP', department: 'FRONT_DESK', titleAr: 'مكالمة إيقاظ', titleEn: 'Wake-up call', needsSchedule: true },
  { type: 'LUGGAGE', department: 'FRONT_DESK', titleAr: 'مساعدة شنط', titleEn: 'Luggage help' },
  { type: 'EXTEND_STAY', department: 'FRONT_DESK', titleAr: 'تمديد الإقامة / سؤال عن السعر', titleEn: 'Extend stay / price question' },
  { type: 'BUFFET_ORDER', department: 'BUFFET', titleAr: 'طلب بوفيه على حساب الغرفة', titleEn: 'Buffet order to room account' },
  { type: 'MANAGER_MESSAGE', department: 'MANAGEMENT', titleAr: 'رسالة للإدارة', titleEn: 'Message to management', needsDetails: true },
  { type: 'SOS', department: 'FRONT_DESK', titleAr: 'طوارئ SOS', titleEn: 'Emergency SOS' }
];

const SERVICE_BY_TYPE = new Map(PORTAL_SERVICES.map((s) => [s.type, s]));
const OPEN_STATUSES = ['NEW', 'RECEIVED', 'IN_PROGRESS'];
const MAX_OPEN_PER_STAY = 12;
const OVERDUE_MINUTES = 45;

function portalError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

function nowIso(): string {
  return new Date().toISOString();
}

function cleanText(v: unknown, max = 500): string {
  if (typeof v !== 'string') return '';
  return neutralizeUrls(scrubSensitiveText(stripInvisibleControls(v))).trim().slice(0, max);
}

/* ------------------------------------------------------------------ */
/* Guide settings (hotel_settings KV — empty until the manager fills)  */
/* ------------------------------------------------------------------ */

export interface PortalGuideSettings {
  wifiName: string;
  wifiPassword: string;
  buffetTimes: string;
  frontDeskPhone: string;
  infoAr: string;
  infoEn: string;
}

const GUIDE_KEYS: Array<[keyof PortalGuideSettings, string]> = [
  ['wifiName', 'portal_wifi_name'],
  ['wifiPassword', 'portal_wifi_password'],
  ['buffetTimes', 'portal_buffet_times'],
  ['frontDeskPhone', 'portal_frontdesk_phone'],
  ['infoAr', 'portal_info_ar'],
  ['infoEn', 'portal_info_en']
];

export async function getPortalGuideSettings(db: Db, propertyId: number): Promise<PortalGuideSettings> {
  const out = {} as PortalGuideSettings;
  for (const [field, key] of GUIDE_KEYS) {
    out[field] = await getSetting(db, propertyId, key, '');
  }
  return out;
}

export async function savePortalGuideSettings(
  db: Db,
  propertyId: number,
  user: AuthUser,
  input: Partial<PortalGuideSettings>
): Promise<PortalGuideSettings> {
  for (const [field, key] of GUIDE_KEYS) {
    const v = input[field];
    if (typeof v === 'string') {
      await setSetting(db, propertyId, key, v.trim().slice(0, 500), user.id);
    }
  }
  const settings = await getPortalGuideSettings(db, propertyId);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'GUEST_PORTAL_GUIDE_UPDATED',
    entityType: 'SETTINGS',
    entityId: 'guest_portal_guide',
    messageAr: 'تم تحديث دليل بوابة النزيل (واي فاي / مواعيد بوفيه / تليفون الاستقبال / معلومات)',
    after: { ...settings, wifiPassword: settings.wifiPassword ? '***' : '' }
  });
  return settings;
}

/* ------------------------------------------------------------------ */
/* Tokens                                                              */
/* ------------------------------------------------------------------ */

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function generatePortalToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashPortalToken(token: string): string {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

interface StayRow {
  id: number;
  booking_id: number;
  room_id: number;
  status: string;
  check_in_date: string;
  check_out_date: string;
  room_number: string;
  booking_number: string;
  guest_id: number | null;
  guest_name: string;
  guest_name_ar: string;
  guest_phone: string;
}

async function loadStay(db: Db, propertyId: number | null, stayId: number): Promise<StayRow | undefined> {
  const where = propertyId === null ? 's.id = ?' : 's.id = ? AND s.property_id = ?';
  const params = propertyId === null ? [stayId] : [stayId, propertyId];
  return (await db
    .prepare(
      `SELECT s.id, s.booking_id, s.room_id, s.status, s.check_in_date, s.check_out_date,
              r.room_number, b.booking_number,
              COALESCE(sg.guest_id, b.primary_guest_id) AS guest_id,
              COALESCE(g.full_name, '') AS guest_name,
              COALESCE(g.full_name_ar, '') AS guest_name_ar,
              COALESCE(g.phone, '') AS guest_phone
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       LEFT JOIN stay_guests sg ON sg.stay_id = s.id AND sg.is_primary = true
       LEFT JOIN guests g ON g.id = COALESCE(sg.guest_id, b.primary_guest_id)
       WHERE ${where}`
    )
    .get(...params)) as StayRow | undefined;
}

export interface IssuedPortalLink {
  stayId: number;
  roomNumber: string;
  guestName: string;
  /** Plaintext, shown once to the issuer — only its hash is stored. */
  token: string;
  path: string;
  expiresAt: string;
}

export async function issuePortalLink(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser
): Promise<IssuedPortalLink> {
  const stay = await loadStay(db, propertyId, stayId);
  if (!stay) throw portalError('STAY_NOT_FOUND', 'الإقامة غير موجودة', 404);
  if (stay.status !== 'CHECKED_IN') {
    throw portalError(
      'PORTAL_STAY_NOT_CHECKED_IN',
      'رابط بوابة النزيل بيتصدر للنزيل المسجل دخوله حاليًا بس — الإقامة دي مش مقيمة دلوقتي',
      409
    );
  }
  const token = generatePortalToken();
  // Expires the day after the planned checkout at the latest; the
  // stay-status check kills it the moment the guest actually leaves.
  const expiresAt = new Date(`${stay.check_out_date}T23:59:59.000Z`);
  expiresAt.setUTCDate(expiresAt.getUTCDate() + 1);
  // An overdue guest still in-house (planned checkout already past)
  // must get a working link — floor the expiry a week out; the
  // stay-status check still kills it at actual checkout.
  const floor = new Date(Date.now() + 7 * 24 * 3600 * 1000);
  if (expiresAt < floor) expiresAt.setTime(floor.getTime());
  const existing = (await db
    .prepare('SELECT id FROM guest_portal_tokens WHERE stay_id = ?')
    .get(stayId)) as { id: number } | undefined;
  if (existing) {
    await db
      .prepare(
        `UPDATE guest_portal_tokens
         SET token_hash = ?, status = 'ACTIVE', expires_at = ?, created_by = ?,
             updated_at = ?, revoked_at = NULL, revoked_by = NULL
         WHERE id = ?`
      )
      .run(hashPortalToken(token), expiresAt.toISOString(), user.id, nowIso(), existing.id);
  } else {
    await db
      .prepare(
        `INSERT INTO guest_portal_tokens
           (property_id, stay_id, booking_id, guest_id, token_hash, status, expires_at, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
      )
      .run(propertyId, stayId, stay.booking_id, stay.guest_id, hashPortalToken(token), expiresAt.toISOString(), user.id, nowIso());
  }
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'GUEST_PORTAL_LINK_ISSUED',
    entityType: 'STAY',
    entityId: stayId,
    messageAr: `تم إصدار رابط بوابة نزيل لغرفة ${stay.room_number} (إقامة ${stayId}) — أي رابط قديم اتلغى`
  });
  return {
    stayId,
    roomNumber: stay.room_number,
    guestName: stay.guest_name_ar || stay.guest_name,
    token,
    path: `/guest?token=${token}`,
    expiresAt: expiresAt.toISOString()
  };
}

export async function portalSharePayload(
  db: Db,
  propertyId: number,
  issued: IssuedPortalLink,
  origin: string
): Promise<{ link: string; qrDataUrl: string; whatsappUrl: string | null }> {
  const prop = (await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(propertyId)) as { name_ar: string; name_en: string } | undefined;
  const hotel = prop?.name_ar || prop?.name_en || 'كيلاني';
  const link = `${origin}${issued.path}`;
  const stay = await loadStay(db, propertyId, issued.stayId);
  const firstName = (issued.guestName || '').trim().split(/\s+/)[0] || '';
  const text = `أهلاً ${firstName}، أهلاً بيك في ${hotel}. من الرابط ده تقدر تطلب تنظيف أو خدمة غرفة أو بوفيه أو مساعدة من الريسبشن وتتابع طلبك: ${link}`;
  const digits = normalizeWhatsAppPhone(stay?.guest_phone || '');
  const whatsappUrl = digits ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}` : null;
  const qrDataUrl = await QRCode.toDataURL(link, { width: 360, margin: 2, errorCorrectionLevel: 'M' });
  return { link, qrDataUrl, whatsappUrl };
}

export async function revokePortalLink(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser
): Promise<{ revoked: boolean }> {
  const res = await db
    .prepare(
      `UPDATE guest_portal_tokens SET status = 'REVOKED', revoked_at = ?, revoked_by = ?, updated_at = ?
       WHERE stay_id = ? AND property_id = ? AND status = 'ACTIVE'`
    )
    .run(nowIso(), user.id, nowIso(), stayId, propertyId);
  const revoked = Number((res as { changes?: number }).changes ?? 0) > 0;
  if (revoked) {
    await writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'GUEST_PORTAL_LINK_REVOKED',
      entityType: 'STAY',
      entityId: stayId,
      messageAr: `تم إلغاء رابط بوابة النزيل للإقامة ${stayId}`
    });
  }
  return { revoked };
}

interface TokenContext {
  propertyId: number;
  stay: StayRow;
  issuedBy: number | null;
}

async function resolvePortalToken(db: Db, token: unknown): Promise<TokenContext> {
  if (typeof token !== 'string' || !TOKEN_RE.test(token.trim())) {
    throw portalError('PORTAL_LINK_INVALID', 'رابط البوابة غير صالح — امسح رمز QR من جديد أو اطلب رابطًا من الاستقبال', 404);
  }
  const row = (await db
    .prepare('SELECT * FROM guest_portal_tokens WHERE token_hash = ?')
    .get(hashPortalToken(token.trim()))) as
    | { property_id: number; stay_id: number; status: string; expires_at: string; created_by: number | null }
    | undefined;
  if (!row || row.status !== 'ACTIVE') {
    throw portalError('PORTAL_LINK_INVALID', 'رابط البوابة غير صالح أو اتلغى — اطلب رابطًا جديدًا من الاستقبال', 404);
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw portalError('PORTAL_LINK_EXPIRED', 'انتهت صلاحية رابط البوابة — شكرًا لإقامتك معنا', 410);
  }
  const stay = await loadStay(db, row.property_id, row.stay_id);
  if (!stay || stay.status !== 'CHECKED_IN') {
    throw portalError('PORTAL_LINK_EXPIRED', 'انتهت الإقامة فانتهى رابط البوابة — شكرًا لإقامتك معنا، ونتمنى نشوفك قريب', 410);
  }
  return { propertyId: row.property_id, stay, issuedBy: row.created_by };
}

/* ------------------------------------------------------------------ */
/* Requests                                                            */
/* ------------------------------------------------------------------ */

interface RequestRow {
  id: number;
  type: string;
  department: string;
  status: string;
  title_ar: string;
  title_en: string;
  details: string;
  scheduled_at: string | null;
  amount: number;
  staff_note: string;
  created_at: string;
}

function publicRequest(r: RequestRow) {
  return {
    id: r.id,
    type: r.type,
    department: r.department,
    status: r.status,
    titleAr: r.title_ar,
    titleEn: r.title_en,
    details: r.details,
    scheduledAt: r.scheduled_at,
    amount: Number(r.amount || 0),
    staffNote: r.staff_note || '',
    createdAt: r.created_at
  };
}

async function listStayRequests(db: Db, stayId: number): Promise<RequestRow[]> {
  return (await db
    .prepare(
      `SELECT id, type, department, status, title_ar, title_en, details, scheduled_at,
              amount, staff_note, created_at
       FROM guest_service_requests WHERE stay_id = ? ORDER BY id DESC LIMIT 50`
    )
    .all(stayId)) as RequestRow[];
}

export async function getPublicPortal(db: Db, token: unknown) {
  const ctx = await resolvePortalToken(db, token);
  const prop = (await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(ctx.propertyId)) as { name_ar: string; name_en: string } | undefined;
  const guide = await getPortalGuideSettings(db, ctx.propertyId);
  const menu = (await db
    .prepare(
      `SELECT mi.id, mi.name_ar, mi.name_en, mi.sale_price AS price,
              COALESCE(mc.name_ar, '') AS category
       FROM menu_items mi
       LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.property_id = ? AND mi.is_active = true AND mi.sale_price > 0
       ORDER BY mc.sort_order, mi.name_ar LIMIT 100`
    )
    .all(ctx.propertyId)) as Array<{ id: number; name_ar: string; name_en: string; price: number; category: string }>;
  const requests = await listStayRequests(db, ctx.stay.id);
  const dndActive = requests.some(
    (r) => r.type === 'DND_ON' && OPEN_STATUSES.includes(r.status)
  );
  const guestName = ctx.stay.guest_name_ar || ctx.stay.guest_name;
  return {
    hotelNameAr: prop?.name_ar || '',
    hotelNameEn: prop?.name_en || '',
    guestFirstName: guestName.trim().split(/\s+/)[0] || '',
    roomNumber: ctx.stay.room_number,
    checkOutDate: ctx.stay.check_out_date,
    dndActive,
    guide,
    menu: menu.map((m) => ({
      id: m.id,
      nameAr: m.name_ar,
      nameEn: m.name_en,
      price: Number(m.price || 0),
      category: m.category
    })),
    requests: requests.map(publicRequest)
  };
}

const DEPT_ROLES: Record<PortalDepartment, string[]> = {
  FRONT_DESK: ['RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'],
  HOUSEKEEPING: ['HOUSEKEEPING_SUPERVISOR', 'HOUSEKEEPING_STAFF', 'RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'],
  MAINTENANCE: ['MAINTENANCE_STAFF', 'RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'],
  BUFFET: ['BUFFET_STAFF', 'RESTAURANT_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'],
  MANAGEMENT: ['HOTEL_MANAGER', 'SYSTEM_ADMIN']
};

async function notifyDepartment(
  db: Db,
  propertyId: number,
  def: PortalServiceDef,
  requestId: number,
  roomNumber: string,
  details: string
): Promise<void> {
  const isSos = def.type === 'SOS';
  await emitNotification(db, {
    propertyId,
    type: isSos ? 'GUEST_SOS' : 'GUEST_SERVICE_REQUEST',
    severity: isSos ? 'error' : 'info',
    audience: { roleCodes: DEPT_ROLES[def.department] },
    titleAr: isSos ? `🆘 طوارئ من غرفة ${roomNumber}` : `طلب نزيل — غرفة ${roomNumber}: ${def.titleAr}`,
    titleEn: isSos ? `SOS from room ${roomNumber}` : `Guest request — room ${roomNumber}: ${def.titleEn}`,
    bodyAr: details || def.titleAr,
    bodyEn: def.titleEn,
    linkRoute: '/guest_requests',
    entityType: 'GUEST_SERVICE_REQUEST',
    entityId: requestId
  });
}

export async function createPortalRequest(
  db: Db,
  token: unknown,
  input: {
    type?: unknown;
    details?: unknown;
    scheduledAt?: unknown;
    items?: unknown;
  }
) {
  const ctx = await resolvePortalToken(db, token);
  const type = typeof input.type === 'string' ? input.type.trim().toUpperCase() : '';

  // DND off closes the open DND row instead of creating a new task.
  if (type === 'DND_OFF') {
    const open = (await db
      .prepare(
        `SELECT id FROM guest_service_requests
         WHERE stay_id = ? AND type = 'DND_ON' AND status IN ('NEW','RECEIVED','IN_PROGRESS')
         ORDER BY id DESC LIMIT 1`
      )
      .get(ctx.stay.id)) as { id: number } | undefined;
    if (open) {
      await db
        .prepare(`UPDATE guest_service_requests SET status = 'DONE', updated_at = ? WHERE id = ?`)
        .run(nowIso(), open.id);
    }
    return { dndActive: false, closedRequestId: open?.id ?? null };
  }

  const def = SERVICE_BY_TYPE.get(type);
  if (!def) {
    throw portalError('PORTAL_SERVICE_UNKNOWN', 'الخدمة دي مش متاحة — اختر خدمة من الكروت الظاهرة', 400);
  }
  const details = cleanText(input.details, 500);
  if (def.needsDetails && !details) {
    throw portalError('PORTAL_DETAILS_REQUIRED', 'اكتب تفاصيل الطلب الأول عشان نقدر ننفذه', 400);
  }
  let scheduledAt: string | null = null;
  if (typeof input.scheduledAt === 'string' && input.scheduledAt.trim()) {
    const d = new Date(input.scheduledAt);
    if (Number.isNaN(d.getTime())) {
      throw portalError('PORTAL_SCHEDULE_INVALID', 'الوقت المختار غير صالح — اختر وقتًا صحيحًا', 400);
    }
    scheduledAt = d.toISOString();
  }
  if (def.needsSchedule && !scheduledAt) {
    throw portalError('PORTAL_SCHEDULE_REQUIRED', 'اختر الوقت الأول عشان نسجل الطلب', 400);
  }

  // Anti-flood: open cap + same-type duplicate guard (SOS exempt
  // from the duplicate guard, still capped by route rate limits).
  const openRows = (await db
    .prepare(
      `SELECT type FROM guest_service_requests
       WHERE stay_id = ? AND status IN ('NEW','RECEIVED','IN_PROGRESS')`
    )
    .all(ctx.stay.id)) as Array<{ type: string }>;
  if (openRows.length >= MAX_OPEN_PER_STAY) {
    throw portalError(
      'PORTAL_TOO_MANY_OPEN',
      'عندك طلبات مفتوحة كتير لسه بتتنفذ — استنى لما تخلص أو كلم الاستقبال',
      429
    );
  }
  if (def.type !== 'SOS' && openRows.some((r) => r.type === def.type)) {
    throw portalError(
      'PORTAL_DUPLICATE_OPEN',
      `طلب «${def.titleAr}» مسجل بالفعل ولسه بيتنفذ — تقدر تتابع حالته في «طلباتي»`,
      409
    );
  }

  let amount = 0;
  let fbOrderId: number | null = null;
  let payload: Record<string, unknown> = {};

  if (def.type === 'BUFFET_ORDER') {
    const items = Array.isArray(input.items) ? input.items : [];
    const lines = items
      .map((it) => {
        const o = (it || {}) as Record<string, unknown>;
        return { menuItemId: Number(o.menuItemId), quantity: Number(o.quantity) };
      })
      .filter((l) => Number.isInteger(l.menuItemId) && l.menuItemId > 0 && Number.isFinite(l.quantity) && l.quantity > 0 && l.quantity <= 20);
    if (lines.length === 0) {
      throw portalError('PORTAL_ITEMS_REQUIRED', 'اختر صنفًا واحدًا على الأقل من قائمة البوفيه', 400);
    }
    // Actor = the staff member who issued the link (money path needs
    // a real user for the journal); fall back to any manager.
    let actor: AuthUser | undefined;
    if (ctx.issuedBy) {
      actor = (await getAuthUserById(db, ctx.issuedBy)) ?? undefined;
    }
    if (!actor) {
      actor = await loadActorFallback(db, ctx.propertyId);
    }
    if (!actor) {
      throw portalError('PORTAL_ORDER_UNAVAILABLE', 'طلب البوفيه غير متاح دلوقتي — كلم الاستقبال', 503);
    }
    const order = await createFbOrder(db, ctx.propertyId, actor, {
      orderType: 'ROOM_CHARGE',
      bookingId: ctx.stay.booking_id,
      stayId: ctx.stay.id,
      items: lines,
      customerName: ctx.stay.guest_name_ar || ctx.stay.guest_name
    });
    amount = order.body.totalAmount;
    fbOrderId = order.body.orderId;
    payload = { orderNumber: order.body.orderNumber, items: lines };
  }

  const ins = await db
    .prepare(
      `INSERT INTO guest_service_requests
         (property_id, stay_id, booking_id, guest_id, room_id, type, department, status,
          title_ar, title_en, details, scheduled_at, payload_json, amount, fb_order_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'NEW', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ctx.propertyId,
      ctx.stay.id,
      ctx.stay.booking_id,
      ctx.stay.guest_id,
      ctx.stay.room_id,
      def.type,
      def.department,
      def.titleAr,
      def.titleEn,
      details,
      scheduledAt,
      JSON.stringify(payload),
      amount,
      fbOrderId,
      nowIso()
    );
  const requestId = Number((ins as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);

  // Link into the existing department boards.
  if (def.type === 'CLEANING_NOW' || def.type === 'CLEANING_SCHEDULED') {
    await db
      .prepare(
        `INSERT INTO housekeeping_tasks
           (property_id, room_id, stay_id, task_type, status, notes, work_date, priority, due_at)
         SELECT ?, ?, ?, 'STAYOVER', 'PENDING', ?, date('now'), 'MEDIUM', ?
         WHERE NOT EXISTS (
           SELECT 1 FROM housekeeping_tasks
           WHERE property_id = ? AND room_id = ?
             AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
         )`
      )
      .run(
        ctx.propertyId,
        ctx.stay.room_id,
        ctx.stay.id,
        `طلب تنظيف من بوابة النزيل #${requestId}${scheduledAt ? ` — الوقت المطلوب ${scheduledAt}` : ''}`,
        scheduledAt,
        ctx.propertyId,
        ctx.stay.room_id
      );
  }
  if (def.type === 'MAINTENANCE') {
    const ticket = await nextSequenceNumber(db, 'maintenance_requests', 'ticket_number', 'MNT', ctx.propertyId);
    await db
      .prepare(
        `INSERT INTO maintenance_requests
           (property_id, ticket_number, room_id, location_text, category, priority, title, description, status)
         VALUES (?, ?, ?, ?, 'GENERAL', 'MEDIUM', ?, ?, 'OPEN')`
      )
      .run(
        ctx.propertyId,
        ticket,
        ctx.stay.room_id,
        `غرفة ${ctx.stay.room_number}`,
        `صيانة من بوابة النزيل — غرفة ${ctx.stay.room_number}`,
        details
      );
  }

  await notifyDepartment(db, ctx.propertyId, def, requestId, ctx.stay.room_number, details);
  await writeArabicAuditLog(db, {
    propertyId: ctx.propertyId,
    username: 'guest-portal',
    action: def.type === 'SOS' ? 'GUEST_PORTAL_SOS' : 'GUEST_PORTAL_REQUEST_CREATED',
    entityType: 'GUEST_SERVICE_REQUEST',
    entityId: requestId,
    messageAr: `طلب نزيل من البوابة — غرفة ${ctx.stay.room_number}: ${def.titleAr}${amount > 0 ? ` — ${amount} على حساب الغرفة` : ''}`
  });

  const row = (await db
    .prepare('SELECT * FROM guest_service_requests WHERE id = ?')
    .get(requestId)) as RequestRow;
  return { request: publicRequest(row) };
}

async function loadActorFallback(db: Db, propertyId: number): Promise<AuthUser | undefined> {
  const row = (await db
    .prepare(
      `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.property_id = ? AND r.code IN ('HOTEL_MANAGER','SYSTEM_ADMIN','FRONT_DESK_MANAGER')
       ORDER BY u.id LIMIT 1`
    )
    .get(propertyId)) as { id: number } | undefined;
  if (!row) return undefined;
  return (await getAuthUserById(db, row.id)) ?? undefined;
}

export async function cancelPortalRequest(db: Db, token: unknown, requestId: number) {
  const ctx = await resolvePortalToken(db, token);
  const row = (await db
    .prepare('SELECT * FROM guest_service_requests WHERE id = ? AND stay_id = ?')
    .get(requestId, ctx.stay.id)) as (RequestRow & { type: string }) | undefined;
  if (!row) throw portalError('PORTAL_REQUEST_NOT_FOUND', 'الطلب غير موجود', 404);
  if (row.type === 'BUFFET_ORDER') {
    throw portalError('PORTAL_ORDER_NOT_CANCELLABLE', 'طلب البوفيه اتسجل على حساب الغرفة — للإلغاء كلم الاستقبال', 409);
  }
  if (!OPEN_STATUSES.includes(row.status)) {
    throw portalError('PORTAL_REQUEST_CLOSED', 'الطلب ده اتقفل بالفعل ومش قابل للإلغاء', 409);
  }
  await db
    .prepare(`UPDATE guest_service_requests SET status = 'CANCELLED', updated_at = ? WHERE id = ?`)
    .run(nowIso(), requestId);
  return { cancelled: true, requestId };
}

/* ------------------------------------------------------------------ */
/* Staff board                                                         */
/* ------------------------------------------------------------------ */

export function allowedDepartments(user: AuthUser): PortalDepartment[] {
  switch (user.roleCode) {
    case 'SYSTEM_ADMIN':
    case 'HOTEL_MANAGER':
      return ['FRONT_DESK', 'HOUSEKEEPING', 'MAINTENANCE', 'BUFFET', 'MANAGEMENT'];
    case 'FRONT_DESK_MANAGER':
    case 'RECEPTIONIST':
      return ['FRONT_DESK', 'HOUSEKEEPING', 'MAINTENANCE', 'BUFFET'];
    case 'HOUSEKEEPING_SUPERVISOR':
    case 'HOUSEKEEPING_STAFF':
      return ['HOUSEKEEPING'];
    case 'MAINTENANCE_STAFF':
      return ['MAINTENANCE'];
    case 'BUFFET_STAFF':
    case 'RESTAURANT_MANAGER':
      return ['BUFFET'];
    default:
      return user.permissions.includes('guest_portal.view')
        ? ['FRONT_DESK', 'HOUSEKEEPING', 'MAINTENANCE', 'BUFFET']
        : [];
  }
}

export async function listPortalRequests(
  db: Db,
  user: AuthUser,
  opts: { status?: string; department?: string }
) {
  const depts = allowedDepartments(user);
  if (depts.length === 0) return { requests: [], counts: { open: 0, sos: 0, overdue: 0 } };
  const wanted = opts.department && depts.includes(opts.department as PortalDepartment)
    ? [opts.department]
    : depts;
  const placeholders = wanted.map(() => '?').join(',');
  const statusClause = opts.status === 'all' ? '' : `AND gsr.status IN ('NEW','RECEIVED','IN_PROGRESS')`;
  const rows = (await db
    .prepare(
      `SELECT gsr.*, r.room_number,
              COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM guest_service_requests gsr
       LEFT JOIN rooms r ON r.id = gsr.room_id
       LEFT JOIN guests g ON g.id = gsr.guest_id
       WHERE gsr.property_id = ? AND gsr.department IN (${placeholders}) ${statusClause}
       ORDER BY CASE WHEN gsr.type = 'SOS' AND gsr.status IN ('NEW','RECEIVED','IN_PROGRESS') THEN 0 ELSE 1 END,
                gsr.id DESC
       LIMIT 200`
    )
    .all(user.propertyId, ...wanted)) as Array<RequestRow & { room_number: string; guest_name: string }>;
  const now = Date.now();
  const requests = rows.map((r) => {
    const createdMs = new Date(r.created_at.replace(' ', 'T') + (r.created_at.includes('T') ? '' : 'Z')).getTime();
    const ageMinutes = Number.isFinite(createdMs) ? Math.max(0, Math.round((now - createdMs) / 60000)) : 0;
    return {
      ...publicRequest(r),
      roomNumber: r.room_number || '',
      guestName: r.guest_name || '',
      ageMinutes,
      overdue: OPEN_STATUSES.includes(r.status) && ageMinutes >= OVERDUE_MINUTES
    };
  });
  const open = requests.filter((r) => OPEN_STATUSES.includes(r.status));
  return {
    requests,
    counts: {
      open: open.length,
      sos: open.filter((r) => r.type === 'SOS').length,
      overdue: open.filter((r) => r.overdue).length
    }
  };
}

const STAFF_STATUSES = ['RECEIVED', 'IN_PROGRESS', 'DONE', 'REJECTED'];

export async function updatePortalRequestStatus(
  db: Db,
  user: AuthUser,
  requestId: number,
  status: unknown,
  note: unknown
) {
  const next = typeof status === 'string' ? status.trim().toUpperCase() : '';
  if (!STAFF_STATUSES.includes(next)) {
    throw portalError('PORTAL_STATUS_INVALID', 'حالة الطلب غير صالحة', 400);
  }
  const row = (await db
    .prepare('SELECT * FROM guest_service_requests WHERE id = ? AND property_id = ?')
    .get(requestId, user.propertyId)) as (RequestRow & { department: PortalDepartment }) | undefined;
  if (!row) throw portalError('PORTAL_REQUEST_NOT_FOUND', 'الطلب غير موجود', 404);
  if (!allowedDepartments(user).includes(row.department)) {
    throw portalError('PORTAL_DEPARTMENT_FORBIDDEN', 'الطلب ده تابع لقسم تاني — مش من صلاحياتك متابعته', 403);
  }
  if (['DONE', 'REJECTED', 'CANCELLED'].includes(row.status)) {
    throw portalError('PORTAL_REQUEST_CLOSED', 'الطلب ده اتقفل بالفعل', 409);
  }
  const staffNote = cleanText(note, 300);
  await db
    .prepare(
      `UPDATE guest_service_requests
       SET status = ?, staff_note = CASE WHEN ? != '' THEN ? ELSE staff_note END,
           handled_by = ?, handled_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(next, staffNote, staffNote, user.id, nowIso(), nowIso(), requestId);
  await writeArabicAuditLog(db, {
    propertyId: user.propertyId,
    userId: user.id,
    username: user.username,
    action: 'GUEST_PORTAL_REQUEST_STATUS',
    entityType: 'GUEST_SERVICE_REQUEST',
    entityId: requestId,
    messageAr: `طلب بوابة النزيل #${requestId} (${row.title_ar}) بقى ${next}${staffNote ? ` — ${staffNote}` : ''}`
  });
  const updated = (await db
    .prepare('SELECT * FROM guest_service_requests WHERE id = ?')
    .get(requestId)) as RequestRow;
  return { request: publicRequest(updated) };
}

export async function listPortalStays(db: Db, propertyId: number) {
  const rows = (await db
    .prepare(
      `SELECT s.id AS stay_id, r.room_number, s.check_out_date,
              COALESCE(g.full_name_ar, g.full_name, '') AS guest_name,
              CASE WHEN t.id IS NOT NULL AND t.status = 'ACTIVE' THEN 1 ELSE 0 END AS has_token
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       LEFT JOIN stay_guests sg ON sg.stay_id = s.id AND sg.is_primary = true
       LEFT JOIN guests g ON g.id = COALESCE(sg.guest_id, b.primary_guest_id)
       LEFT JOIN guest_portal_tokens t ON t.stay_id = s.id
       WHERE s.property_id = ? AND s.status = 'CHECKED_IN'
       ORDER BY r.room_number LIMIT 200`
    )
    .all(propertyId)) as Array<{
    stay_id: number;
    room_number: string;
    check_out_date: string;
    guest_name: string;
    has_token: number;
  }>;
  return rows.map((r) => ({
    stayId: r.stay_id,
    roomNumber: r.room_number,
    guestName: r.guest_name,
    checkOutDate: r.check_out_date,
    hasToken: Number(r.has_token) === 1
  }));
}
