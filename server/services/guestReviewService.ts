import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getSetting, setSetting } from './fxService.ts';
import { emitNotification } from './notificationService.ts';
import { normalizeWhatsAppPhone as normalizeWhatsAppPhoneStrict } from './whatsappQueueService.ts';
import { neutralizeUrls, scrubSensitiveText, stripInvisibleControls } from '../utils/sensitiveText.ts';

/**
 * Guest reviews after checkout (تقييمات النزلاء بعد المغادرة, migration 076).
 *
 * Flow: checkOutStay auto-creates one invite per checked-out stay
 * (best-effort — a review failure must never block a departure).
 * The plaintext token is NEVER stored (only its SHA-256 hash) and
 * never returned by checkout, because the check-out route is
 * idempotency-wrapped and its response is persisted — a token in it
 * would sit in idempotency_keys in clear text. Reception reveals the
 * link from the reviews page: issuing ROTATES the token, so the link
 * shown (and its QR / WhatsApp share) is always the only live one.
 *
 * The public page needs no login: the token is the credential
 * (256-bit random, hashed at rest, expiring, single-use). One review
 * per stay is enforced by UNIQUE(stay_id) on guest_reviews; the
 * friendly checks below run first, the constraint wins any race.
 *
 * A rating at or below the low threshold (Settings, default 2) emits
 * GUEST_REVIEW_LOW to the manager roles in the same transaction, so
 * the alert can still turn into a call-back while it matters.
 */

export const REVIEW_CATEGORIES = [
  { key: 'cleanliness', column: 'cleanliness_rating', labelAr: 'النظافة', labelEn: 'Cleanliness' },
  { key: 'staff', column: 'staff_rating', labelAr: 'تعامل الموظفين', labelEn: 'Staff' },
  { key: 'comfort', column: 'comfort_rating', labelAr: 'الراحة والغرفة', labelEn: 'Comfort & room' },
  { key: 'food', column: 'food_rating', labelAr: 'الأكل والبوفيه', labelEn: 'Food & buffet' },
  { key: 'value', column: 'value_rating', labelAr: 'القيمة مقابل السعر', labelEn: 'Value for money' }
] as const;

export type ReviewCategoryKey = (typeof REVIEW_CATEGORIES)[number]['key'];

export const DEFAULT_WHATSAPP_TEMPLATE =
  'أهلاً {name}، شكرًا لإقامتك معنا في {hotel}. رأيك يهمنا — قيّم إقامتك في أقل من دقيقة من الرابط ده: {link}';

export interface ReviewSettings {
  enabled: boolean;
  inviteDays: number;
  lowThreshold: number;
  whatsappTemplate: string;
}

function reviewError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

function nowIso(): string {
  return new Date().toISOString();
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export async function getReviewSettings(db: Db, propertyId: number): Promise<ReviewSettings> {
  const [enabled, days, threshold, template] = await Promise.all([
    getSetting(db, propertyId, 'review_enabled', '1'),
    getSetting(db, propertyId, 'review_invite_days', '14'),
    getSetting(db, propertyId, 'review_low_threshold', '2'),
    getSetting(db, propertyId, 'review_whatsapp_template', DEFAULT_WHATSAPP_TEMPLATE)
  ]);
  return {
    enabled: enabled !== '0',
    inviteDays: clampInt(days, 14, 1, 90),
    lowThreshold: clampInt(threshold, 2, 1, 5),
    whatsappTemplate: template && template.trim() ? template : DEFAULT_WHATSAPP_TEMPLATE
  };
}

export async function saveReviewSettings(
  db: Db,
  propertyId: number,
  user: AuthUser,
  input: Partial<ReviewSettings>
): Promise<ReviewSettings> {
  const cur = await getReviewSettings(db, propertyId);
  const next: ReviewSettings = {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : cur.enabled,
    inviteDays: input.inviteDays !== undefined ? clampInt(input.inviteDays, cur.inviteDays, 1, 90) : cur.inviteDays,
    lowThreshold:
      input.lowThreshold !== undefined ? clampInt(input.lowThreshold, cur.lowThreshold, 1, 5) : cur.lowThreshold,
    whatsappTemplate:
      typeof input.whatsappTemplate === 'string' && input.whatsappTemplate.trim()
        ? input.whatsappTemplate.trim().slice(0, 500)
        : cur.whatsappTemplate
  };
  await setSetting(db, propertyId, 'review_enabled', next.enabled ? '1' : '0', user.id);
  await setSetting(db, propertyId, 'review_invite_days', String(next.inviteDays), user.id);
  await setSetting(db, propertyId, 'review_low_threshold', String(next.lowThreshold), user.id);
  await setSetting(db, propertyId, 'review_whatsapp_template', next.whatsappTemplate, user.id);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'REVIEW_SETTINGS_UPDATED',
    entityType: 'SETTINGS',
    entityId: 'guest_reviews',
    messageAr: `تم تحديث إعدادات تقييمات النزلاء: ${next.enabled ? 'مفعّلة' : 'معطّلة'} — صلاحية الرابط ${next.inviteDays} يوم — تنبيه عند ${next.lowThreshold} نجوم أو أقل`,
    after: next
  });
  return next;
}

/* ------------------------------------------------------------------ */
/* Tokens                                                              */
/* ------------------------------------------------------------------ */

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function generateReviewToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashReviewToken(token: string): string {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function isWellFormedReviewToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token.trim());
}

/** Escape for any server-rendered context. The React pages render the
 *  comment as a text node (already inert); this is defence in depth
 *  for print/email templates that might embed it later. */
export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Plain-text comment: control characters stripped, length capped.
 *  Markup is kept verbatim — it is data, and every render path treats
 *  it as text, never HTML. */
export function sanitizeComment(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw reviewError('REVIEW_COMMENT_INVALID', 'التعليق لازم يكون نصًا');
  }
  // Control chars + bidi overrides + zero-width (manager-list
  // spoofing) stripped; planted links neutralised and card/ID-shaped
  // numbers scrubbed — the comment is echoed into the manager list
  // and the low-rating notification, neither may carry a phishing
  // link or a pasted card number (QA 2026-12-27). Spam runs (the
  // same character or word repeated endlessly) are collapsed so a
  // 1000-char flood cannot bury a real complaint.
  let cleaned = neutralizeUrls(scrubSensitiveText(stripInvisibleControls(raw))).trim();
  if (cleaned.length > 1000) {
    throw reviewError('REVIEW_COMMENT_TOO_LONG', 'التعليق طويل — الحد الأقصى 1000 حرف');
  }
  cleaned = cleaned
    .replace(/(.)\1{40,}/gu, '$1$1$1…')
    .replace(/(\S+)(?:\s+\1){15,}/gu, '$1 …');
  return cleaned;
}

function validateRating(raw: unknown, required: boolean, labelAr: string): number | null {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw reviewError('REVIEW_RATING_REQUIRED', `اختر تقييم ${labelAr} من نجمة لخمس نجوم`);
    return null;
  }
  // Strict types: true / [5] / {v:5} must not coerce into a rating.
  const n = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw)
      : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > 5) {
    throw reviewError('REVIEW_RATING_INVALID', `تقييم ${labelAr} لازم يكون من 1 ل5 نجوم`);
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* Rate limiting (public endpoints)                                    */
/* ------------------------------------------------------------------ */

/**
 * In-memory fixed-window limiter. On Vercel each instance counts its
 * own window, so this blunts spam rather than guaranteeing a global
 * cap — the hard guarantees are the unguessable token and
 * UNIQUE(stay_id). Keys are bucket + caller identity (IP / token hash).
 */
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(
  bucket: string,
  identity: string,
  limit: number,
  windowMs: number,
  now: number = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  const key = `${bucket}:${identity}`;
  const entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    if (rateBuckets.size > 10000) {
      for (const [k, v] of rateBuckets) if (v.resetAt <= now) rateBuckets.delete(k);
      // Rotating identities inside one window must not grow the map
      // without bound (memory DoS on a public endpoint): evict oldest.
      while (rateBuckets.size > 10000) {
        const oldest = rateBuckets.keys().next().value as string;
        rateBuckets.delete(oldest);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }
  entry.count += 1;
  if (entry.count > limit) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function resetReviewRateLimits(): void {
  rateBuckets.clear();
}

/* ------------------------------------------------------------------ */
/* Invites                                                             */
/* ------------------------------------------------------------------ */

interface StayForReview {
  id: number;
  booking_id: number;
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

async function loadStayForReview(db: Db, propertyId: number, stayId: number): Promise<StayForReview | undefined> {
  return (await db
    .prepare(
      `SELECT s.id, s.booking_id, s.status, s.check_in_date, s.check_out_date,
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
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId)) as StayForReview | undefined;
}

export interface IssuedReviewInvite {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  /** Plaintext, shown once to the issuer — only its hash is stored. */
  token: string;
  path: string;
  expiresAt: string;
}

/**
 * Issue (or rotate) the review link for a checked-out stay. Rotating
 * kills the previously shared link immediately. Refuses when the stay
 * has not checked out yet, when a review already exists, or when the
 * feature is disabled in Settings. Caller owns the transaction.
 */
export async function issueReviewInvite(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser
): Promise<IssuedReviewInvite> {
  const settings = await getReviewSettings(db, propertyId);
  if (!settings.enabled) {
    throw reviewError('REVIEWS_DISABLED', 'تقييمات النزلاء معطّلة من الإعدادات', 409);
  }
  const stay = await loadStayForReview(db, propertyId, stayId);
  if (!stay) throw reviewError('STAY_NOT_FOUND', 'الإقامة غير موجودة', 404);
  if (stay.status !== 'CHECKED_OUT') {
    throw reviewError(
      'REVIEW_STAY_NOT_CHECKED_OUT',
      'رابط التقييم بيتبعت بعد المغادرة بس — الإقامة دي لسه ما غادرتش',
      409
    );
  }
  // One review per BOOKING (visit), not per stay row: suite siblings
  // share one visit, so a review — or a still-live invite — on any
  // sibling stay blocks issuing another link for this booking.
  const existingReview = await db
    .prepare('SELECT id FROM guest_reviews WHERE property_id = ? AND booking_id = ?')
    .get(propertyId, stay.booking_id);
  if (existingReview) {
    throw reviewError('REVIEW_ALREADY_SUBMITTED', 'النزيل قيّم الإقامة دي بالفعل — تقييم واحد لكل إقامة', 409);
  }
  const siblingInvite = (await db
    .prepare(
      `SELECT id, expires_at FROM guest_review_invites
       WHERE property_id = ? AND booking_id = ? AND stay_id != ? AND status = 'PENDING'`
    )
    .get(propertyId, stay.booking_id, stayId)) as { id: number; expires_at: string } | undefined;
  if (siblingInvite && Date.parse(siblingInvite.expires_at) > Date.now()) {
    throw reviewError(
      'REVIEW_INVITE_EXISTS',
      'في رابط تقييم شغال بالفعل للحجز ده — تقييم واحد لكل زيارة، ابعت الرابط الموجود أو الغيه الأول',
      409
    );
  }

  const token = generateReviewToken();
  const expiresAt = new Date(Date.now() + settings.inviteDays * 86400000).toISOString();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO guest_review_invites
         (property_id, stay_id, booking_id, guest_id, token_hash, status, expires_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)
       ON CONFLICT(stay_id) DO UPDATE SET
         token_hash = excluded.token_hash,
         status = 'PENDING',
         expires_at = excluded.expires_at,
         guest_id = excluded.guest_id,
         created_by = excluded.created_by,
         updated_at = excluded.updated_at,
         submitted_at = NULL,
         revoked_at = NULL,
         revoked_by = NULL`
    )
    .run(propertyId, stayId, stay.booking_id, stay.guest_id, hashReviewToken(token), expiresAt, user.id, now, now);

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'REVIEW_LINK_ISSUED',
    entityType: 'STAY',
    entityId: stayId,
    entityLabel: stay.booking_number,
    messageAr: `تم إصدار رابط تقييم للنزيل ${stay.guest_name_ar || stay.guest_name} — حجز ${stay.booking_number} غرفة ${stay.room_number} — صالح حتى ${expiresAt.slice(0, 10)}`
  });

  return {
    stayId,
    bookingId: stay.booking_id,
    bookingNumber: stay.booking_number,
    roomNumber: stay.room_number,
    guestName: stay.guest_name_ar || stay.guest_name,
    token,
    path: `/review?token=${token}`,
    expiresAt
  };
}

/**
 * Checkout hook: create the invite row(s) automatically at departure.
 * Best-effort by contract — the caller wraps this so a review failure
 * can never block or roll back a check-out. The token is generated and
 * discarded here (hash only at rest); reception reveals a live link by
 * issuing from the reviews page, which rotates it. One invite per
 * booking: suite siblings share the first stay's invite so the guest
 * is never asked twice for one visit.
 */
export async function ensureReviewInvitesAfterCheckout(
  db: Db,
  propertyId: number,
  stayIds: number[],
  user: AuthUser
): Promise<number[]> {
  const settings = await getReviewSettings(db, propertyId);
  if (!settings.enabled) return [];
  const created: number[] = [];
  for (const stayId of stayIds) {
    const stay = await loadStayForReview(db, propertyId, stayId);
    if (!stay || stay.status !== 'CHECKED_OUT') continue;
    const sibling = await db
      .prepare('SELECT id FROM guest_review_invites WHERE property_id = ? AND booking_id = ?')
      .get(propertyId, stay.booking_id);
    if (sibling) continue;
    const reviewed = await db
      .prepare('SELECT id FROM guest_reviews WHERE property_id = ? AND booking_id = ?')
      .get(propertyId, stay.booking_id);
    if (reviewed) continue;
    const expiresAt = new Date(Date.now() + settings.inviteDays * 86400000).toISOString();
    const now = nowIso();
    await db
      .prepare(
        `INSERT INTO guest_review_invites
           (property_id, stay_id, booking_id, guest_id, token_hash, status, expires_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)
         ON CONFLICT(stay_id) DO NOTHING`
      )
      .run(
        propertyId,
        stayId,
        stay.booking_id,
        stay.guest_id,
        hashReviewToken(generateReviewToken()),
        expiresAt,
        user.id,
        now,
        now
      );
    created.push(stayId);
  }
  return created;
}

export async function revokeReviewInvite(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser
): Promise<{ stayId: number; revoked: boolean }> {
  const invite = (await db
    .prepare('SELECT id, status FROM guest_review_invites WHERE property_id = ? AND stay_id = ?')
    .get(propertyId, stayId)) as { id: number; status: string } | undefined;
  if (!invite) throw reviewError('REVIEW_INVITE_NOT_FOUND', 'لا يوجد رابط تقييم لهذه الإقامة', 404);
  if (invite.status === 'SUBMITTED') {
    throw reviewError('REVIEW_ALREADY_SUBMITTED', 'النزيل قيّم بالفعل — الرابط استُخدم وانتهى', 409);
  }
  const now = nowIso();
  await db
    .prepare(
      `UPDATE guest_review_invites SET status = 'REVOKED', revoked_at = ?, revoked_by = ?, updated_at = ?
       WHERE id = ? AND property_id = ?`
    )
    .run(now, user.id, now, invite.id, propertyId);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'REVIEW_LINK_REVOKED',
    entityType: 'STAY',
    entityId: stayId,
    messageAr: 'تم إلغاء رابط تقييم النزيل لهذه الإقامة'
  });
  return { stayId, revoked: true };
}

/* ------------------------------------------------------------------ */
/* WhatsApp share (draft link only — reception taps send)              */
/* ------------------------------------------------------------------ */

/** wa.me needs digits only with country code — leading Egyptian 0 → 20. */
export function normalizeWhatsAppPhone(phone: string): string {
  // Same strict normaliser as the WhatsApp queue (QA 2026-12-27):
  // the old digits-only version merged extension digits, accepted
  // landlines and any length, and would wa.me a wrong stranger with
  // the review link. '' = no usable number, no link is offered.
  return normalizeWhatsAppPhoneStrict(phone) || '';
}

export function buildReviewWhatsAppText(
  template: string,
  vars: { name: string; hotel: string; link: string }
): string {
  // Single-pass substitution (QA 2026-12-27): sequential replaceAll
  // let a guest first name of «{link}» expand into the review link,
  // and a planted URL in the name ride out under the hotel's number.
  // Values are data: links/bidi stripped, name capped; only the
  // server-built {link} stays a link.
  const values: Record<string, string> = {
    name: neutralizeUrls(stripInvisibleControls(vars.name || 'ضيفنا العزيز')).slice(0, 60),
    hotel: neutralizeUrls(stripInvisibleControls(vars.hotel || '')).slice(0, 120),
    link: vars.link
  };
  return template.replace(/\{(name|hotel|link)\}/g, (_all, key: string) => values[key] ?? '');
}

export async function reviewSharePayload(
  db: Db,
  propertyId: number,
  issued: IssuedReviewInvite,
  origin: string
): Promise<{ url: string; qrDataUrl: string; whatsappText: string; whatsappUrl: string | null }> {
  const settings = await getReviewSettings(db, propertyId);
  const prop = (await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(propertyId)) as { name_ar: string; name_en: string } | undefined;
  const hotel = prop?.name_ar || prop?.name_en || 'كيلاني';
  const url = `${origin}${issued.path}`;
  const stay = await loadStayForReview(db, propertyId, issued.stayId);
  const firstName = (issued.guestName || '').trim().split(/\s+/)[0] || '';
  const whatsappText = buildReviewWhatsAppText(settings.whatsappTemplate, {
    name: firstName,
    hotel,
    link: url
  });
  const digits = normalizeWhatsAppPhone(stay?.guest_phone || '');
  const whatsappUrl = digits ? `https://wa.me/${digits}?text=${encodeURIComponent(whatsappText)}` : null;
  const qrDataUrl = await QRCode.toDataURL(url, { width: 320, margin: 2, errorCorrectionLevel: 'M' });
  return { url, qrDataUrl, whatsappText, whatsappUrl };
}

/* ------------------------------------------------------------------ */
/* Public page (no login — the token is the credential)                */
/* ------------------------------------------------------------------ */

interface InviteRow {
  id: number;
  property_id: number;
  stay_id: number;
  booking_id: number;
  guest_id: number | null;
  status: string;
  expires_at: string;
}

async function loadInviteByToken(db: Db, token: unknown): Promise<InviteRow> {
  if (!isWellFormedReviewToken(token)) {
    throw reviewError('REVIEW_LINK_INVALID', 'رابط التقييم غير صالح — تأكد من الرابط أو اطلب رابطًا جديدًا من الاستقبال', 404);
  }
  const invite = (await db
    .prepare('SELECT * FROM guest_review_invites WHERE token_hash = ?')
    .get(hashReviewToken(token.trim()))) as InviteRow | undefined;
  if (!invite) {
    throw reviewError('REVIEW_LINK_INVALID', 'رابط التقييم غير صالح — تأكد من الرابط أو اطلب رابطًا جديدًا من الاستقبال', 404);
  }
  if (invite.status === 'SUBMITTED') {
    throw reviewError('REVIEW_ALREADY_SUBMITTED', 'شكرًا! تم استلام تقييمك لهذه الإقامة بالفعل', 409);
  }
  if (invite.status === 'REVOKED') {
    throw reviewError('REVIEW_LINK_INVALID', 'رابط التقييم غير صالح — تأكد من الرابط أو اطلب رابطًا جديدًا من الاستقبال', 404);
  }
  // An unparseable expiry is expired, never immortal (NaN <= now is false).
  if (!(Date.parse(invite.expires_at) > Date.now())) {
    throw reviewError('REVIEW_LINK_EXPIRED', 'انتهت صلاحية رابط التقييم — اطلب رابطًا جديدًا من الاستقبال لو حابب تقيّم', 410);
  }
  return invite;
}

export async function getPublicReviewInvite(db: Db, token: unknown) {
  const invite = await loadInviteByToken(db, token);
  const settings = await getReviewSettings(db, invite.property_id);
  if (!settings.enabled) {
    throw reviewError('REVIEWS_DISABLED', 'التقييمات متوقفة حاليًا — شكرًا لاهتمامك', 409);
  }
  const stay = await loadStayForReview(db, invite.property_id, invite.stay_id);
  const prop = (await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(invite.property_id)) as { name_ar: string; name_en: string } | undefined;
  const fullName = (stay?.guest_name_ar || stay?.guest_name || '').trim();
  return {
    hotelNameAr: prop?.name_ar || '',
    hotelNameEn: prop?.name_en || '',
    // First name only — whoever holds the link never sees more.
    guestFirstName: fullName.split(/\s+/)[0] || '',
    checkInDate: stay?.check_in_date || '',
    checkOutDate: stay?.check_out_date || '',
    expiresAt: invite.expires_at,
    categories: REVIEW_CATEGORIES.map((c) => ({ key: c.key, labelAr: c.labelAr, labelEn: c.labelEn }))
  };
}

export interface SubmitReviewInput {
  overallRating?: unknown;
  categories?: Partial<Record<ReviewCategoryKey, unknown>>;
  comment?: unknown;
  /** Honeypot: real guests never fill this hidden field. */
  website?: unknown;
}

export async function submitGuestReview(
  db: Db,
  token: unknown,
  input: SubmitReviewInput,
  ipAddress: string
): Promise<{ reviewId: number; overallRating: number; lowRatingAlert: boolean }> {
  if (
    input.website !== undefined && input.website !== null &&
    !(typeof input.website === 'string' && input.website.trim() === '')
  ) {
    throw reviewError('REVIEW_LINK_INVALID', 'رابط التقييم غير صالح', 404);
  }
  const overall = validateRating(input.overallRating, true, 'الإقامة عمومًا') as number;
  const cats = {} as Record<ReviewCategoryKey, number | null>;
  for (const c of REVIEW_CATEGORIES) {
    cats[c.key] = validateRating(input.categories?.[c.key], false, c.labelAr);
  }
  const comment = sanitizeComment(input.comment);

  const invite = await loadInviteByToken(db, token);
  const settings = await getReviewSettings(db, invite.property_id);
  if (!settings.enabled) {
    throw reviewError('REVIEWS_DISABLED', 'التقييمات متوقفة حاليًا — شكرًا لاهتمامك', 409);
  }
  // The stay must still be checked out (a reopened/corrected stay is
  // not a finished visit), and the booking must not already carry a
  // review from a sibling stay.
  const stayNow = await loadStayForReview(db, invite.property_id, invite.stay_id);
  if (!stayNow || stayNow.status !== 'CHECKED_OUT') {
    throw reviewError('REVIEW_STAY_NOT_CHECKED_OUT', 'رابط التقييم بيشتغل بعد المغادرة بس — الإقامة دي لسه ما غادرتش', 409);
  }
  const bookingReview = await db
    .prepare('SELECT id FROM guest_reviews WHERE property_id = ? AND booking_id = ?')
    .get(invite.property_id, invite.booking_id);
  if (bookingReview) {
    throw reviewError('REVIEW_ALREADY_SUBMITTED', 'شكرًا! تم استلام تقييمك لهذه الإقامة بالفعل', 409);
  }

  const now = nowIso();
  let reviewId: number;
  try {
    const res = await db
      .prepare(
        `INSERT INTO guest_reviews
           (property_id, stay_id, booking_id, guest_id, invite_id, overall_rating,
            cleanliness_rating, staff_rating, comfort_rating, food_rating, value_rating,
            comment, ip_hash, submitted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        invite.property_id,
        invite.stay_id,
        invite.booking_id,
        invite.guest_id,
        invite.id,
        overall,
        cats.cleanliness,
        cats.staff,
        cats.comfort,
        cats.food,
        cats.value,
        comment,
        ipAddress ? crypto.createHash('sha256').update(ipAddress).digest('hex') : '',
        now
      );
    reviewId = Number(res.lastInsertRowid);
  } catch (e) {
    // UNIQUE(stay_id)/UNIQUE(invite_id): a concurrent or repeated
    // submission lost the race — one review per stay, always.
    const msg = e instanceof Error ? e.message : String(e);
    if (/unique|duplicate/i.test(msg)) {
      throw reviewError('REVIEW_ALREADY_SUBMITTED', 'شكرًا! تم استلام تقييمك لهذه الإقامة بالفعل', 409);
    }
    throw e;
  }
  await db
    .prepare(
      `UPDATE guest_review_invites SET status = 'SUBMITTED', submitted_at = ?, updated_at = ? WHERE id = ?`
    )
    .run(now, now, invite.id);

  const lowRatingAlert = overall <= settings.lowThreshold;
  if (lowRatingAlert) {
    const stay = await loadStayForReview(db, invite.property_id, invite.stay_id);
    const guestName = stay?.guest_name_ar || stay?.guest_name || '';
    await emitNotification(db, {
      propertyId: invite.property_id,
      type: 'GUEST_REVIEW_LOW',
      severity: overall <= 1 ? 'error' : 'warning',
      audience: { roleCodes: ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER'] },
      titleAr: `تقييم منخفض ${overall} من 5 — غرفة ${stay?.room_number || ''}`,
      titleEn: `Low guest rating ${overall}/5 — room ${stay?.room_number || ''}`,
      bodyAr: `النزيل ${guestName} (حجز ${stay?.booking_number || ''}، غرفة ${stay?.room_number || ''}) قيّم إقامته ${overall} من 5${comment ? ` — «${comment.slice(0, 200)}»` : ''}. راجع التقييم واتصل بالنزيل لو لزم.`,
      bodyEn: `Guest ${guestName} (booking ${stay?.booking_number || ''}, room ${stay?.room_number || ''}) rated the stay ${overall}/5. Review it and call the guest back if needed.`,
      linkRoute: '/reviews',
      entityType: 'GUEST_REVIEW',
      entityId: reviewId,
      data: { reviewId, stayId: invite.stay_id, bookingId: invite.booking_id, overallRating: overall },
      dedupKey: `GUEST_REVIEW_LOW:${reviewId}`
    });
  }
  return { reviewId, overallRating: overall, lowRatingAlert };
}

/* ------------------------------------------------------------------ */
/* Manager views                                                       */
/* ------------------------------------------------------------------ */

export async function listGuestReviews(
  db: Db,
  propertyId: number,
  opts: { page?: number; pageSize?: number; rating?: number; search?: string } = {}
) {
  const page = Math.max(1, Math.floor(opts.page || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize || 20)));
  const settings = await getReviewSettings(db, propertyId);

  const summaryRow = (await db
    .prepare(
      `SELECT COUNT(*) AS total,
              AVG(overall_rating) AS avg_overall,
              AVG(cleanliness_rating) AS avg_cleanliness,
              AVG(staff_rating) AS avg_staff,
              AVG(comfort_rating) AS avg_comfort,
              AVG(food_rating) AS avg_food,
              AVG(value_rating) AS avg_value
       FROM guest_reviews WHERE property_id = ?`
    )
    .get(propertyId)) as Record<string, number | null>;
  const distRows = (await db
    .prepare(
      `SELECT overall_rating AS rating, COUNT(*) AS cnt FROM guest_reviews
       WHERE property_id = ? GROUP BY overall_rating`
    )
    .all(propertyId)) as Array<{ rating: number; cnt: number }>;
  const distribution: Record<string, number> = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
  for (const r of distRows) distribution[String(r.rating)] = Number(r.cnt);
  const inviteCounts = (await db
    .prepare(
      `SELECT status, COUNT(*) AS cnt FROM guest_review_invites
       WHERE property_id = ? GROUP BY status`
    )
    .all(propertyId)) as Array<{ status: string; cnt: number }>;
  const invitesByStatus: Record<string, number> = {};
  for (const r of inviteCounts) invitesByStatus[r.status] = Number(r.cnt);

  const where: string[] = ['gr.property_id = ?'];
  const params: unknown[] = [propertyId];
  if (opts.rating && opts.rating >= 1 && opts.rating <= 5) {
    where.push('gr.overall_rating = ?');
    params.push(opts.rating);
  }
  const search = (opts.search || '').trim();
  if (search) {
    where.push('(lower(COALESCE(g.full_name, \'\')) LIKE lower(?) ESCAPE \'\\\' OR lower(COALESCE(g.full_name_ar, \'\')) LIKE lower(?) ESCAPE \'\\\' OR lower(gr.comment) LIKE lower(?) ESCAPE \'\\\' OR b.booking_number LIKE ? ESCAPE \'\\\')');
    const like = `%${search.replace(/[%_\\]/g, '\\$&')}%`;
    params.push(like, like, like, like);
  }
  const whereSql = where.join(' AND ');
  const totalRow = (await db
    .prepare(
      `SELECT COUNT(*) AS total FROM guest_reviews gr
       JOIN bookings b ON b.id = gr.booking_id
       LEFT JOIN guests g ON g.id = gr.guest_id
       WHERE ${whereSql}`
    )
    .get(...params)) as { total: number };
  const rows = (await db
    .prepare(
      `SELECT gr.id, gr.stay_id, gr.booking_id, gr.overall_rating,
              gr.cleanliness_rating, gr.staff_rating, gr.comfort_rating,
              gr.food_rating, gr.value_rating, gr.comment, gr.submitted_at,
              b.booking_number, r.room_number,
              COALESCE(g.full_name_ar, '') AS guest_name_ar,
              COALESCE(g.full_name, '') AS guest_name
       FROM guest_reviews gr
       JOIN bookings b ON b.id = gr.booking_id
       JOIN stays s ON s.id = gr.stay_id
       JOIN rooms r ON r.id = s.room_id
       LEFT JOIN guests g ON g.id = gr.guest_id
       WHERE ${whereSql}
       ORDER BY gr.submitted_at DESC, gr.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize)) as Array<Record<string, unknown>>;

  const round2 = (v: number | null | undefined) => (v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100);
  return {
    summary: {
      totalReviews: Number(summaryRow.total || 0),
      average: round2(summaryRow.avg_overall),
      categoryAverages: {
        cleanliness: round2(summaryRow.avg_cleanliness),
        staff: round2(summaryRow.avg_staff),
        comfort: round2(summaryRow.avg_comfort),
        food: round2(summaryRow.avg_food),
        value: round2(summaryRow.avg_value)
      },
      distribution,
      lowThreshold: settings.lowThreshold,
      lowCount: Object.entries(distribution)
        .filter(([r]) => Number(r) <= settings.lowThreshold)
        .reduce((sum, [, cnt]) => sum + cnt, 0),
      invites: {
        pending: invitesByStatus.PENDING || 0,
        submitted: invitesByStatus.SUBMITTED || 0,
        revoked: invitesByStatus.REVOKED || 0
      }
    },
    reviews: rows.map((r) => ({
      id: Number(r.id),
      stayId: Number(r.stay_id),
      bookingId: Number(r.booking_id),
      bookingNumber: String(r.booking_number || ''),
      roomNumber: String(r.room_number || ''),
      guestName: String(r.guest_name_ar || r.guest_name || ''),
      overallRating: Number(r.overall_rating),
      categories: {
        cleanliness: r.cleanliness_rating === null ? null : Number(r.cleanliness_rating),
        staff: r.staff_rating === null ? null : Number(r.staff_rating),
        comfort: r.comfort_rating === null ? null : Number(r.comfort_rating),
        food: r.food_rating === null ? null : Number(r.food_rating),
        value: r.value_rating === null ? null : Number(r.value_rating)
      },
      comment: String(r.comment || ''),
      submittedAt: String(r.submitted_at || '')
    })),
    page,
    pageSize,
    total: Number(totalRow.total || 0)
  };
}

/**
 * Departures waiting for a review link to be (re)sent — invites still
 * PENDING, newest departure first. Includes the guest phone because
 * this list exists to share via WhatsApp; the route gates it behind
 * reviews.invite.
 */
export async function listPendingReviewInvites(db: Db, propertyId: number, limit = 50) {
  const rows = (await db
    .prepare(
      `SELECT i.id AS invite_id, i.stay_id, i.booking_id, i.status, i.expires_at, i.created_at,
              b.booking_number, r.room_number, s.check_out_date, s.actual_check_out_at,
              COALESCE(g.full_name_ar, '') AS guest_name_ar,
              COALESCE(g.full_name, '') AS guest_name,
              COALESCE(g.phone, '') AS guest_phone
       FROM guest_review_invites i
       JOIN bookings b ON b.id = i.booking_id
       JOIN stays s ON s.id = i.stay_id
       JOIN rooms r ON r.id = s.room_id
       LEFT JOIN guests g ON g.id = i.guest_id
       WHERE i.property_id = ? AND i.status = 'PENDING'
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT ?`
    )
    .all(propertyId, Math.min(200, Math.max(1, limit)))) as Array<Record<string, unknown>>;
  const now = Date.now();
  return rows.map((r) => ({
    inviteId: Number(r.invite_id),
    stayId: Number(r.stay_id),
    bookingId: Number(r.booking_id),
    bookingNumber: String(r.booking_number || ''),
    roomNumber: String(r.room_number || ''),
    guestName: String(r.guest_name_ar || r.guest_name || ''),
    guestPhone: String(r.guest_phone || ''),
    checkOutDate: String(r.check_out_date || ''),
    expiresAt: String(r.expires_at || ''),
    expired: Date.parse(String(r.expires_at || '')) <= now
  }));
}
