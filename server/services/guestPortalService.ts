import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { Db } from '../db/database.ts';
import { isPostgres } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getAuthUserById, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError, getAccountIdByRole, getCostCenterIdByCode, nextSequenceNumber, postJournalEntry, propertyToday } from './accountingService.ts';
import { getBaseCurrency, getSetting, setSetting } from './fxService.ts';
import { emitNotification } from './notificationService.ts';
import { createFbOrder, folioAmountInBookingCurrency } from './fbOrderService.ts';
import { roundMoney } from '../utils/crypto.ts';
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

export type PortalServiceKind = 'STANDARD' | 'SOS' | 'DND' | 'MANAGER_MESSAGE' | 'BUFFET_MENU';

export interface PortalCatalogService {
  id: number;
  code: string;
  kind: PortalServiceKind;
  nameAr: string;
  nameEn: string;
  descriptionAr: string;
  descriptionEn: string;
  icon: string;
  color: string;
  department: PortalDepartment;
  isPaid: boolean;
  price: number;
  needsTime: boolean;
  needsLocation: boolean;
  needsNote: boolean;
  maxQuantity: number | null;
  isActive: boolean;
  sortOrder: number;
  archivedAt: string | null;
  requestCount?: number;
}

export const PORTAL_ICONS = [
  'concierge', 'sparkles', 'calendar', 'moon', 'layers', 'droplets', 'bath',
  'plug', 'bed', 'wrench', 'clock', 'taxi', 'alarm', 'luggage', 'extend',
  'utensils', 'message', 'siren', 'shirt', 'car', 'coffee', 'gift', 'heart', 'star'
] as const;

export const PORTAL_COLORS = [
  'amber', 'violet', 'sky', 'teal', 'indigo', 'rose', 'emerald', 'orange', 'slate'
] as const;

interface CatalogSeed {
  code: string;
  kind: PortalServiceKind;
  department: PortalDepartment;
  nameAr: string;
  nameEn: string;
  icon: string;
  color: string;
  needsTime?: boolean;
  needsLocation?: boolean;
  needsNote?: boolean;
  maxQuantity?: number;
}

/** First-run seed only — afterwards the manager owns the catalog. */
const CATALOG_SEED: CatalogSeed[] = [
  { code: 'CLEANING_NOW', kind: 'STANDARD', department: 'HOUSEKEEPING', nameAr: 'تنظيف الغرفة الآن', nameEn: 'Clean my room now', icon: 'sparkles', color: 'violet' },
  { code: 'CLEANING_SCHEDULED', kind: 'STANDARD', department: 'HOUSEKEEPING', nameAr: 'تنظيف في وقت محدد', nameEn: 'Scheduled cleaning', icon: 'calendar', color: 'violet', needsTime: true },
  { code: 'DND_ON', kind: 'DND', department: 'HOUSEKEEPING', nameAr: 'عدم الإزعاج', nameEn: 'Do not disturb', icon: 'moon', color: 'indigo' },
  { code: 'TOWELS', kind: 'STANDARD', department: 'HOUSEKEEPING', nameAr: 'فوط إضافية', nameEn: 'Extra towels', icon: 'layers', color: 'sky', maxQuantity: 10 },
  { code: 'WATER', kind: 'STANDARD', department: 'HOUSEKEEPING', nameAr: 'مياه إضافية', nameEn: 'Extra water', icon: 'droplets', color: 'sky', maxQuantity: 12 },
  { code: 'TOILETRIES', kind: 'STANDARD', department: 'HOUSEKEEPING', nameAr: 'أدوات حمام', nameEn: 'Toiletries', icon: 'bath', color: 'teal' },
  { code: 'CHARGER', kind: 'STANDARD', department: 'HOUSEKEEPING', nameAr: 'شاحن', nameEn: 'Charger', icon: 'plug', color: 'amber' },
  { code: 'PILLOW_BLANKET', kind: 'STANDARD', department: 'HOUSEKEEPING', nameAr: 'مخدة / بطانية إضافية', nameEn: 'Extra pillow / blanket', icon: 'bed', color: 'indigo', maxQuantity: 4 },
  { code: 'MAINTENANCE', kind: 'STANDARD', department: 'MAINTENANCE', nameAr: 'طلب صيانة', nameEn: 'Maintenance request', icon: 'wrench', color: 'rose', needsNote: true },
  { code: 'LATE_CHECKOUT', kind: 'STANDARD', department: 'FRONT_DESK', nameAr: 'مغادرة متأخرة', nameEn: 'Late check-out', icon: 'clock', color: 'emerald', needsTime: true },
  { code: 'TAXI', kind: 'STANDARD', department: 'FRONT_DESK', nameAr: 'تاكسي / توصيلة', nameEn: 'Taxi / transfer', icon: 'taxi', color: 'amber', needsTime: true, needsLocation: true },
  { code: 'WAKEUP', kind: 'STANDARD', department: 'FRONT_DESK', nameAr: 'مكالمة إيقاظ', nameEn: 'Wake-up call', icon: 'alarm', color: 'rose', needsTime: true },
  { code: 'LUGGAGE', kind: 'STANDARD', department: 'FRONT_DESK', nameAr: 'مساعدة شنط', nameEn: 'Luggage help', icon: 'luggage', color: 'sky' },
  { code: 'EXTEND_STAY', kind: 'STANDARD', department: 'FRONT_DESK', nameAr: 'تمديد الإقامة / سؤال عن السعر', nameEn: 'Extend stay / price question', icon: 'extend', color: 'violet', needsNote: true },
  { code: 'BUFFET_ORDER', kind: 'BUFFET_MENU', department: 'BUFFET', nameAr: 'طلب بوفيه على حساب الغرفة', nameEn: 'Buffet order to room account', icon: 'utensils', color: 'orange' },
  { code: 'MANAGER_MESSAGE', kind: 'MANAGER_MESSAGE', department: 'MANAGEMENT', nameAr: 'رسالة للإدارة', nameEn: 'Message to management', icon: 'message', color: 'violet', needsNote: true },
  { code: 'SOS', kind: 'SOS', department: 'FRONT_DESK', nameAr: 'طوارئ SOS', nameEn: 'Emergency SOS', icon: 'siren', color: 'rose' }
];

interface CatalogRow {
  id: number;
  code: string;
  kind: string;
  name_ar: string;
  name_en: string;
  description_ar: string;
  description_en: string;
  icon: string;
  color: string;
  department: string;
  is_paid: boolean | number;
  price: number;
  needs_time: boolean | number;
  needs_location: boolean | number;
  needs_note: boolean | number;
  max_quantity: number | null;
  is_active: boolean | number;
  sort_order: number;
  archived_at: string | null;
  request_count?: number;
}

const truthy = (v: boolean | number | null | undefined): boolean => v === true || Number(v) === 1;

function catalogOut(r: CatalogRow): PortalCatalogService {
  return {
    id: Number(r.id),
    code: r.code,
    kind: r.kind as PortalServiceKind,
    nameAr: r.name_ar,
    nameEn: r.name_en || '',
    descriptionAr: r.description_ar || '',
    descriptionEn: r.description_en || '',
    icon: r.icon || 'concierge',
    color: r.color || 'amber',
    department: r.department as PortalDepartment,
    isPaid: truthy(r.is_paid),
    price: Number(r.price || 0),
    needsTime: truthy(r.needs_time),
    needsLocation: truthy(r.needs_location),
    needsNote: truthy(r.needs_note),
    maxQuantity: r.max_quantity == null ? null : Number(r.max_quantity),
    isActive: truthy(r.is_active),
    sortOrder: Number(r.sort_order || 0),
    archivedAt: r.archived_at || null,
    ...(r.request_count != null ? { requestCount: Number(r.request_count) } : {})
  };
}

/** Seed the approved services once per property; manager edits after. */
export async function ensurePortalCatalog(db: Db, propertyId: number): Promise<void> {
  const row = (await db
    .prepare('SELECT COUNT(*) AS c FROM guest_portal_services WHERE property_id = ?')
    .get(propertyId)) as { c: number };
  if (Number(row.c) > 0) return;
  let order = 10;
  for (const s of CATALOG_SEED) {
    await db
      .prepare(
        `INSERT INTO guest_portal_services
           (property_id, code, kind, name_ar, name_en, icon, color, department,
            is_paid, price, needs_time, needs_location, needs_note, max_quantity,
            is_active, sort_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (property_id, code) DO NOTHING`
      )
      .run(
        propertyId, s.code, s.kind, s.nameAr, s.nameEn, s.icon, s.color, s.department,
        false, !!s.needsTime, !!s.needsLocation, !!s.needsNote,
        s.maxQuantity ?? null, true, order, nowIso()
      );
    order += 10;
  }
}

export async function listPortalCatalog(
  db: Db,
  propertyId: number,
  opts: { activeOnly?: boolean } = {}
): Promise<PortalCatalogService[]> {
  await ensurePortalCatalog(db, propertyId);
  const rows = (await db
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM guest_service_requests r WHERE r.service_id = s.id) AS request_count
       FROM guest_portal_services s
       WHERE s.property_id = ? ${opts.activeOnly ? 'AND s.is_active = true AND s.archived_at IS NULL' : ''}
       ORDER BY s.sort_order, s.id`
    )
    .all(propertyId)) as CatalogRow[];
  return rows.map(catalogOut);
}

const DEPARTMENTS: PortalDepartment[] = ['FRONT_DESK', 'HOUSEKEEPING', 'MAINTENANCE', 'BUFFET', 'MANAGEMENT'];

interface CatalogInput {
  nameAr?: unknown;
  nameEn?: unknown;
  descriptionAr?: unknown;
  descriptionEn?: unknown;
  icon?: unknown;
  color?: unknown;
  department?: unknown;
  isPaid?: unknown;
  price?: unknown;
  needsTime?: unknown;
  needsLocation?: unknown;
  needsNote?: unknown;
  maxQuantity?: unknown;
  isActive?: unknown;
  sortOrder?: unknown;
}

function validateCatalogInput(input: CatalogInput, existing?: PortalCatalogService) {
  const nameAr = cleanText(input.nameAr ?? existing?.nameAr, 80);
  if (!nameAr) throw portalError('PORTAL_SERVICE_NAME_REQUIRED', 'اكتب اسم الخدمة بالعربي الأول', 400);
  const nameEn = cleanText(input.nameEn ?? existing?.nameEn ?? '', 80);
  const descriptionAr = cleanText(input.descriptionAr ?? existing?.descriptionAr ?? '', 300);
  const descriptionEn = cleanText(input.descriptionEn ?? existing?.descriptionEn ?? '', 300);
  const icon = typeof input.icon === 'string' && (PORTAL_ICONS as readonly string[]).includes(input.icon)
    ? input.icon : existing?.icon || 'concierge';
  const color = typeof input.color === 'string' && (PORTAL_COLORS as readonly string[]).includes(input.color)
    ? input.color : existing?.color || 'amber';
  let department = (typeof input.department === 'string' ? input.department : existing?.department || 'FRONT_DESK') as PortalDepartment;
  if (!DEPARTMENTS.includes(department)) {
    throw portalError('PORTAL_SERVICE_DEPARTMENT_INVALID', 'اختر القسم المستلم للخدمة من الكروت', 400);
  }
  // Special capabilities keep their routing so they never break.
  if (existing && existing.kind !== 'STANDARD') department = existing.department;
  const special = existing != null && existing.kind !== 'STANDARD';
  const isPaid = special ? false : input.isPaid === true || (input.isPaid === undefined && !!existing?.isPaid);
  let price = 0;
  if (isPaid) {
    price = Number(input.price ?? existing?.price ?? 0);
    if (!Number.isFinite(price) || price <= 0 || price > 1000000) {
      throw portalError('PORTAL_SERVICE_PRICE_INVALID', 'الخدمة المدفوعة لازم سعرها يكون أكبر من صفر', 400);
    }
    price = roundMoney(price);
  }
  let maxQuantity: number | null = null;
  const rawMax = input.maxQuantity === undefined ? existing?.maxQuantity : input.maxQuantity;
  if (rawMax !== null && rawMax !== undefined && rawMax !== '') {
    maxQuantity = Number(rawMax);
    if (!Number.isInteger(maxQuantity) || maxQuantity < 1 || maxQuantity > 99) {
      throw portalError('PORTAL_SERVICE_MAX_QTY_INVALID', 'الحد الأقصى للكمية لازم يكون رقمًا من 1 إلى 99 أو سيبه فاضي', 400);
    }
  }
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  return {
    nameAr, nameEn, descriptionAr, descriptionEn, icon, color, department,
    isPaid, price,
    needsTime: bool(input.needsTime, !!existing?.needsTime),
    needsLocation: bool(input.needsLocation, !!existing?.needsLocation),
    needsNote: bool(input.needsNote, !!existing?.needsNote),
    maxQuantity,
    isActive: bool(input.isActive, existing ? existing.isActive : true),
    sortOrder: Number.isFinite(Number(input.sortOrder ?? existing?.sortOrder))
      ? Math.max(0, Math.min(9999, Math.round(Number(input.sortOrder ?? existing?.sortOrder ?? 0))))
      : 0
  };
}

async function catalogAudit(
  db: Db, user: AuthUser, action: string, serviceId: number, messageAr: string,
  after?: Record<string, unknown>
): Promise<void> {
  await writeArabicAuditLog(db, {
    propertyId: user.propertyId, userId: user.id, username: user.username,
    action, entityType: 'GUEST_PORTAL_SERVICE', entityId: serviceId, messageAr, after
  });
}

export async function createPortalService(db: Db, user: AuthUser, input: CatalogInput) {
  await ensurePortalCatalog(db, user.propertyId);
  const v = validateCatalogInput(input);
  const code = `SVC_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const maxRow = (await db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM guest_portal_services WHERE property_id = ?')
    .get(user.propertyId)) as { m: number };
  const sortOrder = input.sortOrder === undefined ? Number(maxRow.m) + 10 : v.sortOrder;
  const ins = await db
    .prepare(
      `INSERT INTO guest_portal_services
         (property_id, code, kind, name_ar, name_en, description_ar, description_en,
          icon, color, department, is_paid, price, needs_time, needs_location,
          needs_note, max_quantity, is_active, sort_order, created_by, updated_by, updated_at)
       VALUES (?, ?, 'STANDARD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      user.propertyId, code, v.nameAr, v.nameEn, v.descriptionAr, v.descriptionEn,
      v.icon, v.color, v.department, v.isPaid, v.price, v.needsTime, v.needsLocation,
      v.needsNote, v.maxQuantity, v.isActive, sortOrder, user.id, user.id, nowIso()
    );
  const id = Number((ins as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);
  await catalogAudit(db, user, 'GUEST_PORTAL_SERVICE_CREATED', id,
    `أضاف خدمة بوابة نزيل «${v.nameAr}»${v.isPaid ? ` بسعر ${v.price}` : ' مجانية'}`, { ...v });
  const all = await listPortalCatalog(db, user.propertyId);
  return { service: all.find((s) => s.id === id), services: all };
}

export async function updatePortalService(db: Db, user: AuthUser, serviceId: number, input: CatalogInput) {
  const all = await listPortalCatalog(db, user.propertyId);
  const existing = all.find((s) => s.id === serviceId);
  if (!existing) throw portalError('PORTAL_SERVICE_NOT_FOUND', 'الخدمة غير موجودة', 404);
  const v = validateCatalogInput(input, existing);
  await db
    .prepare(
      `UPDATE guest_portal_services
       SET name_ar = ?, name_en = ?, description_ar = ?, description_en = ?,
           icon = ?, color = ?, department = ?, is_paid = ?, price = ?,
           needs_time = ?, needs_location = ?, needs_note = ?, max_quantity = ?,
           is_active = ?, sort_order = ?, archived_at = CASE WHEN ? THEN NULL ELSE archived_at END,
           updated_by = ?, updated_at = ?
       WHERE id = ? AND property_id = ?`
    )
    .run(
      v.nameAr, v.nameEn, v.descriptionAr, v.descriptionEn, v.icon, v.color, v.department,
      v.isPaid, v.price, v.needsTime, v.needsLocation, v.needsNote, v.maxQuantity,
      v.isActive, v.sortOrder, v.isActive, user.id, nowIso(), serviceId, user.propertyId
    );
  await catalogAudit(db, user, 'GUEST_PORTAL_SERVICE_UPDATED', serviceId,
    `عدّل خدمة بوابة النزيل «${existing.nameAr}»${v.isActive !== existing.isActive ? (v.isActive ? ' وفعّلها' : ' وأوقفها') : ''}`,
    { before: { ...existing }, after: { ...v } });
  const services = await listPortalCatalog(db, user.propertyId);
  return { service: services.find((s) => s.id === serviceId), services };
}

export async function deletePortalService(db: Db, user: AuthUser, serviceId: number) {
  const all = await listPortalCatalog(db, user.propertyId);
  const existing = all.find((s) => s.id === serviceId);
  if (!existing) throw portalError('PORTAL_SERVICE_NOT_FOUND', 'الخدمة غير موجودة', 404);
  if (existing.kind !== 'STANDARD') {
    throw portalError('PORTAL_SERVICE_SPECIAL', 'الخدمة دي أساسية ومش بتتحذف — تقدر توقفها من التعديل', 409);
  }
  const used = Number(existing.requestCount || 0);
  if (used > 0) {
    // Archive: old requests keep their snapshot name/price.
    await db
      .prepare(
        `UPDATE guest_portal_services SET is_active = ?, archived_at = ?, updated_by = ?, updated_at = ?
         WHERE id = ? AND property_id = ?`
      )
      .run(false, nowIso(), user.id, nowIso(), serviceId, user.propertyId);
    await catalogAudit(db, user, 'GUEST_PORTAL_SERVICE_ARCHIVED', serviceId,
      `أرشف خدمة بوابة النزيل «${existing.nameAr}» لأن لها ${used} طلب سابق`);
    return { deleted: false, archived: true, services: await listPortalCatalog(db, user.propertyId) };
  }
  await db.prepare('DELETE FROM guest_portal_services WHERE id = ? AND property_id = ?')
    .run(serviceId, user.propertyId);
  await catalogAudit(db, user, 'GUEST_PORTAL_SERVICE_DELETED', serviceId,
    `حذف خدمة بوابة النزيل «${existing.nameAr}»`);
  return { deleted: true, archived: false, services: await listPortalCatalog(db, user.propertyId) };
}

export async function reorderPortalServices(db: Db, user: AuthUser, ids: unknown) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200) {
    throw portalError('PORTAL_SERVICE_ORDER_INVALID', 'ترتيب الخدمات غير صالح', 400);
  }
  const clean = ids.map((x) => Number(x));
  if (clean.some((x) => !Number.isInteger(x) || x <= 0) || new Set(clean).size !== clean.length) {
    throw portalError('PORTAL_SERVICE_ORDER_INVALID', 'ترتيب الخدمات غير صالح', 400);
  }
  const all = await listPortalCatalog(db, user.propertyId);
  const known = new Set(all.map((s) => s.id));
  if (clean.some((id) => !known.has(id))) {
    throw portalError('PORTAL_SERVICE_NOT_FOUND', 'في خدمة في الترتيب غير موجودة', 404);
  }
  let order = 10;
  for (const id of clean) {
    await db.prepare('UPDATE guest_portal_services SET sort_order = ?, updated_by = ?, updated_at = ? WHERE id = ? AND property_id = ?')
      .run(order, user.id, nowIso(), id, user.propertyId);
    order += 10;
  }
  await catalogAudit(db, user, 'GUEST_PORTAL_SERVICES_REORDERED', clean[0],
    'غيّر ترتيب عرض خدمات بوابة النزيل', { ids: clean });
  return { services: await listPortalCatalog(db, user.propertyId) };
}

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
  // QA30: guest text is data, never markup — angle brackets are
  // stripped at the choke point so a stored <script>/<img onerror>
  // can never ride into any staff surface that renders HTML.
  return neutralizeUrls(scrubSensitiveText(stripInvisibleControls(v)))
    .replace(/[<>]/g, '').trim().slice(0, max);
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
  currency: string;
}

async function loadStay(db: Db, propertyId: number | null, stayId: number): Promise<StayRow | undefined> {
  const where = propertyId === null ? 's.id = ?' : 's.id = ? AND s.property_id = ?';
  const params = propertyId === null ? [stayId] : [stayId, propertyId];
  return (await db
    .prepare(
      `SELECT s.id, s.booking_id, s.room_id, s.status, s.check_in_date, s.check_out_date,
              r.room_number, b.booking_number, b.currency,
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

export async function resolvePortalToken(db: Db, token: unknown): Promise<TokenContext> {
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
  service_id?: number | null;
  quantity?: number;
  unit_price?: number;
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
    serviceId: r.service_id == null ? null : Number(r.service_id),
    quantity: Number(r.quantity || 1),
    unitPrice: Number(r.unit_price || 0),
    staffNote: r.staff_note || '',
    createdAt: r.created_at
  };
}

async function listStayRequests(db: Db, stayId: number): Promise<RequestRow[]> {
  return (await db
    .prepare(
      `SELECT id, type, department, status, title_ar, title_en, details, scheduled_at,
              amount, service_id, quantity, unit_price, staff_note, created_at
       FROM guest_service_requests WHERE stay_id = ? ORDER BY id DESC LIMIT 50`
    )
    .all(stayId)) as RequestRow[];
}


interface MenuRow {
  id: number; name_ar: string; name_en: string; price: number; category: string;
  item_type: string; inventory_item_id: number | null;
  stock_qty_per_sale: number; warehouse_id: number | null;
}

/**
 * How many of each menu item can actually be sold right now, from
 * the same stock createFbOrder deducts (FB warehouses, fridge first
 * there — here summed, plus the item's preferred warehouse):
 * - NON_STOCK: unlimited (availableQty null).
 * - STOCK: linked raw-material balance / qty-per-sale, floored.
 * - RECIPE: the scarcest ingredient decides; a recipe with no
 *   ingredients cannot sell at all (same guard as the till).
 */
async function withMenuAvailability(db: Db, propertyId: number, rows: MenuRow[]) {
  const fbWarehouses = (await db
    .prepare("SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB'")
    .all(propertyId)) as Array<{ id: number }>;
  const fbIds = new Set(fbWarehouses.map((w) => Number(w.id)));
  const balances = (await db
    .prepare(
      `SELECT sb.warehouse_id, sb.item_id, sb.quantity
       FROM stock_balances sb JOIN warehouses w ON w.id = sb.warehouse_id
       WHERE w.property_id = ?`
    )
    .all(propertyId)) as Array<{ warehouse_id: number; item_id: number; quantity: number }>;
  const balanceFor = (itemId: number, preferredWarehouseId: number | null): number =>
    balances
      .filter((b) => Number(b.item_id) === itemId &&
        (fbIds.has(Number(b.warehouse_id)) || Number(b.warehouse_id) === Number(preferredWarehouseId)))
      .reduce((sum, b) => sum + Number(b.quantity || 0), 0);

  const out = [];
  for (const m of rows) {
    let availableQty: number | null = null;
    if (m.item_type === 'STOCK') {
      const per = Number(m.stock_qty_per_sale || 1) > 0 ? Number(m.stock_qty_per_sale) : 1;
      availableQty = m.inventory_item_id
        ? Math.max(0, Math.floor(balanceFor(Number(m.inventory_item_id), m.warehouse_id) / per))
        : 0;
    } else if (m.item_type === 'RECIPE') {
      const ingredients = (await db
        .prepare('SELECT inventory_item_id, quantity FROM recipe_ingredients WHERE menu_item_id = ?')
        .all(m.id)) as Array<{ inventory_item_id: number; quantity: number }>;
      availableQty = ingredients.length === 0
        ? 0
        : Math.max(0, Math.min(...ingredients.map((ing) =>
            Math.floor(balanceFor(Number(ing.inventory_item_id), m.warehouse_id) / Math.max(Number(ing.quantity) || 0, 0.0001)))));
    }
    out.push({
      id: m.id,
      nameAr: m.name_ar,
      nameEn: m.name_en,
      price: Number(m.price || 0),
      category: m.category,
      available: availableQty === null || availableQty > 0,
      availableQty
    });
  }
  return out;
}

export async function getPublicPortal(db: Db, token: unknown) {
  const ctx = await resolvePortalToken(db, token);
  const prop = (await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(ctx.propertyId)) as { name_ar: string; name_en: string } | undefined;
  const guide = await getPortalGuideSettings(db, ctx.propertyId);
  const services = await listPortalCatalog(db, ctx.propertyId, { activeOnly: true });
  const baseCurrency = await getBaseCurrency(db, ctx.propertyId);
  // The guest buffet menu IS the real buffet menu (menu_items) — no
  // duplicate list: a price change, a deactivation or a new item in
  // the buffet shows here on the next load, and availability is the
  // same stock the till deducts from (FB warehouses + the item's own
  // warehouse), so a sold-out item is shown «نفد» and cannot be
  // ordered instead of failing after the guest taps send.
  const menuRows = (await db
    .prepare(
      `SELECT mi.id, mi.name_ar, mi.name_en, mi.sale_price AS price,
              mi.item_type, mi.inventory_item_id, mi.stock_qty_per_sale,
              mi.warehouse_id,
              COALESCE(mc.name_ar, '') AS category
       FROM menu_items mi
       LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.property_id = ? AND mi.is_active = true AND mi.sale_price > 0
       ORDER BY mc.sort_order, mi.name_ar LIMIT 100`
    )
    .all(ctx.propertyId)) as Array<{
    id: number; name_ar: string; name_en: string; price: number; category: string;
    item_type: string; inventory_item_id: number | null;
    stock_qty_per_sale: number; warehouse_id: number | null;
  }>;
  const menu = await withMenuAvailability(db, ctx.propertyId, menuRows);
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
    baseCurrency,
    services,
    guide,
    menu: services.some((x) => x.kind === 'BUFFET_MENU') ? menu : [],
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
  def: PortalCatalogService,
  requestId: number,
  roomNumber: string,
  details: string
): Promise<void> {
  const isSos = def.kind === 'SOS';
  await emitNotification(db, {
    propertyId,
    type: isSos ? 'GUEST_SOS' : 'GUEST_SERVICE_REQUEST',
    severity: isSos ? 'error' : 'info',
    audience: { roleCodes: DEPT_ROLES[def.department] },
    titleAr: isSos ? `🆘 طوارئ من غرفة ${roomNumber}` : `طلب نزيل — غرفة ${roomNumber}: ${def.nameAr}`,
    titleEn: isSos ? `SOS from room ${roomNumber}` : `Guest request — room ${roomNumber}: ${def.nameEn}`,
    bodyAr: details || def.nameAr,
    bodyEn: def.nameEn,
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
    serviceId?: unknown;
    details?: unknown;
    location?: unknown;
    quantity?: unknown;
    scheduledAt?: unknown;
    items?: unknown;
  }
) {
  const ctx = await resolvePortalToken(db, token);
  // QA30: serialize request creation per stay on Postgres so the
  // open-cap / duplicate / SOS checks below cannot race two inserts
  // past the limit (SQLite write transactions already serialize).
  if (isPostgres()) {
    await db.prepare('SELECT pg_advisory_xact_lock(727030, hashtext(?))')
      .get(`guest-portal-stay:${ctx.stay.id}`);
  }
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

  const catalog = await listPortalCatalog(db, ctx.propertyId);
  const wantedId = Number(input.serviceId);
  const def = Number.isInteger(wantedId) && wantedId > 0
    ? catalog.find((x) => x.id === wantedId)
    : catalog.find((x) => x.code === type);
  if (!def) {
    throw portalError('PORTAL_SERVICE_UNKNOWN', 'الخدمة دي مش متاحة — اختر خدمة من الكروت الظاهرة', 400);
  }
  if (!def.isActive || def.archivedAt) {
    throw portalError('PORTAL_SERVICE_INACTIVE', `خدمة «${def.nameAr}» موقوفة حاليًا — اختر خدمة تانية أو كلم الاستقبال`, 409);
  }
  let note = cleanText(input.details, 500);
  let location = cleanText(input.location, 200);
  // Legacy clients sent the taxi destination as details.
  if (def.needsLocation && !location && note && !def.needsNote) {
    location = note.slice(0, 200);
    note = '';
  }
  if (def.needsNote && !note) {
    throw portalError('PORTAL_DETAILS_REQUIRED', 'اكتب تفاصيل الطلب الأول عشان نقدر ننفذه', 400);
  }
  if (def.needsLocation && !location) {
    throw portalError('PORTAL_LOCATION_REQUIRED', 'اكتب المكان الأول عشان نقدر ننفذ الطلب', 400);
  }
  const details = [location ? `المكان: ${location}` : '', note].filter(Boolean).join('\n');
  let quantity = 1;
  if (def.maxQuantity != null && def.maxQuantity > 1) {
    quantity = input.quantity === undefined ? 1 : Number(input.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > def.maxQuantity) {
      throw portalError('PORTAL_QUANTITY_INVALID', `الكمية لازم تكون من 1 إلى ${def.maxQuantity}`, 400);
    }
  }
  let scheduledAt: string | null = null;
  if (typeof input.scheduledAt === 'string' && input.scheduledAt.trim()) {
    const d = new Date(input.scheduledAt);
    if (Number.isNaN(d.getTime())) {
      throw portalError('PORTAL_SCHEDULE_INVALID', 'الوقت المختار غير صالح — اختر وقتًا صحيحًا', 400);
    }
    // QA30: a wake-up yesterday or a taxi in year 2999 is garbage
    // that pollutes the staff board forever — bound the schedule to
    // a sane window around now (12h grace for same-day late asks).
    if (d.getTime() < Date.now() - 12 * 3600_000 || d.getTime() > Date.now() + 60 * 86_400_000) {
      throw portalError('PORTAL_SCHEDULE_INVALID', 'الوقت المختار بعيد زيادة أو عدى — اختر وقتًا قريبًا صحيحًا', 400);
    }
    scheduledAt = d.toISOString();
  }
  if (def.needsTime && !scheduledAt) {
    throw portalError('PORTAL_SCHEDULE_REQUIRED', 'اختر الوقت الأول عشان نسجل الطلب', 400);
  }

  // QA30: SOS cap enforced in the SERVICE, not only the route —
  // the route bucket keyed on type='SOS', so sending the SOS
  // serviceId with no type flooded 20 SOS/10min past the intended
  // 3. Count this stay's SOS rows in the last 10 minutes however
  // they were addressed (type or serviceId).
  if (def.kind === 'SOS') {
    const recentSos = (await db
      .prepare(
        `SELECT created_at FROM guest_service_requests
         WHERE stay_id = ? AND type = 'SOS' ORDER BY id DESC LIMIT 10`
      )
      .all(ctx.stay.id)) as Array<{ created_at: string }>;
    const cutoff = Date.now() - 10 * 60_000;
    const inWindow = recentSos.filter((r) => {
      const ms = new Date(String(r.created_at).replace(' ', 'T')
        + (String(r.created_at).includes('T') ? '' : 'Z')).getTime();
      return Number.isFinite(ms) && ms >= cutoff;
    }).length;
    if (inWindow >= 3) {
      throw portalError(
        'PORTAL_SOS_RATE_LIMITED',
        'وصلنا بلاغ الطوارئ بتاعك وبيتابع دلوقتي — لو في خطر فوري كلم الاستقبال تليفونيًا',
        429
      );
    }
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
  // Buffet orders are exempt from the duplicate guard: each one is
  // a paid, frozen-price order on the room account, and a guest who
  // ordered coffee may legitimately order food ten minutes later
  // while the first is still being prepared. The open cap and the
  // route rate limits still bound flooding.
  if (def.kind !== 'SOS' && def.kind !== 'BUFFET_MENU' && openRows.some((r) => r.type === def.code)) {
    throw portalError(
      'PORTAL_DUPLICATE_OPEN',
      `طلب «${def.nameAr}» مسجل بالفعل ولسه بيتنفذ — تقدر تتابع حالته في «طلباتي»`,
      409
    );
  }

  let amount = 0;
  let fbOrderId: number | null = null;
  let payload: Record<string, unknown> = {};

  if (def.kind === 'BUFFET_MENU') {
    const items = Array.isArray(input.items) ? input.items : [];
    // QA30: giant carts, garbage ids silently dropped, and merged
    // lines silently capped at 20 (guest charged for less than he
    // tapped, kitchen sees a different order) — all refused loudly.
    if (items.length > 50) {
      throw portalError('PORTAL_ITEMS_TOO_MANY', 'أصناف كتير في طلب واحد — قسّم الطلب أو كلم الاستقبال', 400);
    }
    const merged = new Map<number, number>();
    for (const it of items) {
      const o = (it || {}) as Record<string, unknown>;
      const menuItemId = Number(o.menuItemId);
      const quantity = Number(o.quantity);
      if (!Number.isInteger(menuItemId) || menuItemId <= 0) {
        throw portalError('PORTAL_ITEM_INVALID', 'في صنف غير صالح في الطلب — حدّث الصفحة واختر من القائمة', 400);
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        throw portalError('PORTAL_QUANTITY_INVALID', 'كمية كل صنف لازم تكون رقمًا صحيحًا من 1 إلى 20', 400);
      }
      const total = (merged.get(menuItemId) || 0) + quantity;
      if (total > 20) {
        throw portalError('PORTAL_QUANTITY_INVALID', 'كمية كل صنف لازم تكون رقمًا صحيحًا من 1 إلى 20', 400);
      }
      merged.set(menuItemId, total);
    }
    const lines = [...merged.entries()].map(([menuItemId, quantity]) => ({ menuItemId, quantity }));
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
    let order;
    try {
      order = await createFbOrder(db, ctx.propertyId, actor, {
        orderType: 'ROOM_CHARGE',
        bookingId: ctx.stay.booking_id,
        stayId: ctx.stay.id,
        items: lines,
        customerName: ctx.stay.guest_name_ar || ctx.stay.guest_name
      });
    } catch (e) {
      // The till's messages talk to staff («فعّله المدير», recipe
      // links, warehouse balances) — the guest gets one clear line
      // and the menu on his phone refreshes to the truth.
      const code = (e as { code?: string })?.code || '';
      if (['NEGATIVE_STOCK_BLOCKED', 'RECIPE_MISSING', 'STOCK_LINK_MISSING', 'MENU_ITEM_INACTIVE'].includes(code)) {
        throw portalError(
          'PORTAL_ITEM_UNAVAILABLE',
          'صنف من اللي اخترته خلص أو اتوقف دلوقتي — حدّث الصفحة واختر من المتاح، أو كلم الاستقبال',
          409
        );
      }
      throw e;
    }
    amount = order.body.totalAmount;
    fbOrderId = order.body.orderId;
    payload = { orderNumber: order.body.orderNumber, items: lines };
  }

  const unitPrice = def.isPaid ? def.price : 0;
  if (def.isPaid) {
    amount = roundMoney(unitPrice * quantity);
    payload = { serviceCode: def.code, quantity, unitPrice };
  }

  const ins = await db
    .prepare(
      `INSERT INTO guest_service_requests
         (property_id, stay_id, booking_id, guest_id, room_id, type, department, status,
          title_ar, title_en, details, scheduled_at, payload_json, amount, fb_order_id,
          service_id, quantity, unit_price, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'NEW', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ctx.propertyId,
      ctx.stay.id,
      ctx.stay.booking_id,
      ctx.stay.guest_id,
      ctx.stay.room_id,
      def.code,
      def.department,
      def.nameAr,
      def.nameEn,
      details,
      scheduledAt,
      JSON.stringify(payload),
      amount,
      fbOrderId,
      def.id,
      quantity,
      unitPrice,
      nowIso()
    );
  const requestId = Number((ins as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);

  if (def.isPaid && amount > 0) {
    // Paid catalog service: frozen price on the room account —
    // balanced journal (Dr guest AR / Cr other revenue, base
    // currency) + folio charge in the booking currency.
    let actor: AuthUser | undefined;
    if (ctx.issuedBy) actor = (await getAuthUserById(db, ctx.issuedBy)) ?? undefined;
    if (!actor) actor = await loadActorFallback(db, ctx.propertyId);
    if (!actor) {
      throw portalError('PORTAL_ORDER_UNAVAILABLE', 'الخدمة المدفوعة غير متاحة دلوقتي — كلم الاستقبال', 503);
    }
    const je = await postJournalEntry(db, {
      propertyId: ctx.propertyId,
      sourceModule: 'GUEST_PORTAL',
      sourceId: requestId,
      referenceNumber: `GP-${requestId}`,
      description: `خدمة بوابة نزيل — غرفة ${ctx.stay.room_number}: ${def.nameAr} × ${quantity}`,
      createdBy: actor.id,
      lines: [
        {
          accountId: await getAccountIdByRole(db, ctx.propertyId, 'GUEST_AR'),
          debit: amount, credit: 0,
          description: def.nameAr, partyType: 'GUEST', partyId: ctx.stay.guest_id ?? undefined
        },
        {
          accountId: await getAccountIdByRole(db, ctx.propertyId, 'REV_OTHER'),
          debit: 0, credit: amount,
          description: def.nameAr,
          costCenterId: await getCostCenterIdByCode(db, ctx.propertyId, 'CC-ROOMS')
        }
      ]
    });
    const folioTotal = await folioAmountInBookingCurrency(db, ctx.propertyId, ctx.stay.currency, amount);
    const folioUnit = await folioAmountInBookingCurrency(db, ctx.propertyId, ctx.stay.currency, unitPrice);
    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'EXTRA', 'GUEST_PORTAL', ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    ).run(
      ctx.propertyId, ctx.stay.booking_id, ctx.stay.id, ctx.stay.guest_id,
      String(requestId), `${def.nameAr} (بوابة النزيل)`, quantity, folioUnit,
      folioTotal, await propertyToday(db, ctx.propertyId), je.id, actor.id
    );
  }

  // Link into the existing department boards.
  if (def.code === 'CLEANING_NOW' || def.code === 'CLEANING_SCHEDULED') {
    await db
      .prepare(
        `INSERT INTO housekeeping_tasks
           (property_id, room_id, stay_id, task_type, status, notes, work_date, priority, due_at)
         SELECT ?, ?, ?, 'STAYOVER', 'PENDING', ?, ?, 'MEDIUM', ?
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
        // QA31: was date('now') = UTC day — a cleaning request at
        // 00:30 Cairo Jan 1 landed on Dec 31's board and vanished
        // from «غرفي النهاردة». Work date is the Cairo hotel day.
        await propertyToday(db, ctx.propertyId),
        scheduledAt,
        ctx.propertyId,
        ctx.stay.room_id
      );
  }
  if (def.code === 'MAINTENANCE') {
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
    action: def.kind === 'SOS' ? 'GUEST_PORTAL_SOS' : 'GUEST_PORTAL_REQUEST_CREATED',
    entityType: 'GUEST_SERVICE_REQUEST',
    entityId: requestId,
    messageAr: `طلب نزيل من البوابة — غرفة ${ctx.stay.room_number}: ${def.nameAr}${amount > 0 ? ` — ${amount} على حساب الغرفة` : ''}`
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
  if (row.type === 'BUFFET_ORDER' || Number(row.amount || 0) > 0) {
    throw portalError('PORTAL_ORDER_NOT_CANCELLABLE', 'الطلب ده اتسجل على حساب الغرفة — للإلغاء كلم الاستقبال', 409);
  }
  if (!OPEN_STATUSES.includes(row.status)) {
    throw portalError('PORTAL_REQUEST_CLOSED', 'الطلب ده اتقفل بالفعل ومش قابل للإلغاء', 409);
  }
  // QA30: conditional close — a staff DONE landing in the same
  // instant must win over the guest cancel (and vice versa), never
  // both succeed with the last writer silently overwriting.
  const res = await db
    .prepare(
      `UPDATE guest_service_requests SET status = 'CANCELLED', updated_at = ?
       WHERE id = ? AND status IN ('NEW','RECEIVED','IN_PROGRESS')`
    )
    .run(nowIso(), requestId);
  if (Number((res as { changes?: number }).changes ?? 0) === 0) {
    throw portalError('PORTAL_REQUEST_CLOSED', 'الطلب ده اتقفل بالفعل ومش قابل للإلغاء', 409);
  }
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

/**
 * Departments whose NEW requests must interrupt this user with the
 * alert window + sound. Deliberately narrower than allowedDepartments
 * (the board): reception can *see* housekeeping/maintenance tasks on
 * the board, but only the owning department gets woken up for them —
 * otherwise every towel request rings the whole hotel and staff mute
 * the sound. Managers/admins hear everything; SOS is FRONT_DESK, so
 * reception + managers get it.
 */
export function alertDepartments(user: AuthUser): PortalDepartment[] {
  switch (user.roleCode) {
    case 'SYSTEM_ADMIN':
    case 'HOTEL_MANAGER':
      return ['FRONT_DESK', 'HOUSEKEEPING', 'MAINTENANCE', 'BUFFET', 'MANAGEMENT'];
    case 'FRONT_DESK_MANAGER':
    case 'RECEPTIONIST':
      return ['FRONT_DESK'];
    case 'HOUSEKEEPING_SUPERVISOR':
    case 'HOUSEKEEPING_STAFF':
      return ['HOUSEKEEPING'];
    case 'MAINTENANCE_STAFF':
      return ['MAINTENANCE'];
    case 'BUFFET_STAFF':
    case 'RESTAURANT_MANAGER':
      return ['BUFFET'];
    default:
      return [];
  }
}

/**
 * Unreceived (NEW) requests for this user's alert departments — the
 * payload behind the alert window/sound and the nav counter. Polled
 * every ~10 s by the client, so it stays tiny: no guest name, no
 * details beyond what the banner shows. Once any colleague marks a
 * request RECEIVED it leaves this list for everyone, which is what
 * stops the sound on all devices.
 */
export async function listPortalAlerts(db: Db, user: AuthUser) {
  const depts = alertDepartments(user);
  if (depts.length === 0) return { alerts: [], count: 0, sosCount: 0 };
  const placeholders = depts.map(() => '?').join(',');
  const rows = (await db
    .prepare(
      `SELECT gsr.id, gsr.type, gsr.department, gsr.title_ar, gsr.title_en,
              gsr.details, gsr.created_at, r.room_number
       FROM guest_service_requests gsr
       LEFT JOIN rooms r ON r.id = gsr.room_id
       WHERE gsr.property_id = ? AND gsr.department IN (${placeholders})
         AND gsr.status = 'NEW'
       ORDER BY CASE WHEN gsr.type = 'SOS' THEN 0 ELSE 1 END, gsr.id ASC
       LIMIT 50`
    )
    .all(user.propertyId, ...depts)) as Array<{
    id: number;
    type: string;
    department: PortalDepartment;
    title_ar: string;
    title_en: string;
    details: string;
    created_at: string;
    room_number: string | null;
  }>;
  const alerts = rows.map((r) => ({
    id: r.id,
    type: r.type,
    isSos: r.type === 'SOS',
    department: r.department,
    titleAr: r.title_ar,
    titleEn: r.title_en,
    details: r.details || '',
    roomNumber: r.room_number || '',
    createdAt: r.created_at
  }));
  return { alerts, count: alerts.length, sosCount: alerts.filter((a) => a.isSos).length };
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
  // QA30: forward-only transitions, claimed once. RECEIVED (claim)
  // only from NEW — a second claim used to silently overwrite
  // handled_by; IN_PROGRESS never goes back to RECEIVED; DONE /
  // REJECTED close exactly once. The conditional UPDATE makes the
  // same guarantees under concurrent staff on Postgres.
  const allowedFrom: Record<string, string[]> = {
    RECEIVED: ['NEW'],
    IN_PROGRESS: ['NEW', 'RECEIVED'],
    DONE: ['NEW', 'RECEIVED', 'IN_PROGRESS'],
    REJECTED: ['NEW', 'RECEIVED', 'IN_PROGRESS']
  };
  const from = allowedFrom[next];
  const upd = await db
    .prepare(
      `UPDATE guest_service_requests
       SET status = ?, staff_note = CASE WHEN ? != '' THEN ? ELSE staff_note END,
           handled_by = ?, handled_at = ?, updated_at = ?
       WHERE id = ? AND status IN (${from.map(() => '?').join(',')})`
    )
    .run(next, staffNote, staffNote, user.id, nowIso(), nowIso(), requestId, ...from);
  if (Number((upd as { changes?: number }).changes ?? 0) === 0) {
    throw portalError(
      'PORTAL_REQUEST_CLOSED',
      next === 'RECEIVED'
        ? 'زميل استلم الطلب ده قبلك خلاص — تابع حالته في اللوحة'
        : 'حالة الطلب اتغيرت أو اتقفل بالفعل — حدّث اللوحة وشوف آخر حالة',
      409
    );
  }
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
