/**
 * Guest WhatsApp messages (رسائل واتساب آلية للنزيل, migration 072).
 *
 * Three editable Arabic templates per property — booking confirmation,
 * pre-arrival reminder, thank-you after departure — with placeholders
 * ({name} {hotel} {booking} {room} {checkin} {checkout} {nights}
 * {amount} {due} {currency}, Arabic aliases accepted too).
 *
 * Events GENERATE queue rows automatically (booking confirmed,
 * tentative→confirmed, pre-arrival window, full checkout) but NOTHING
 * is ever sent automatically and there is no paid API: the
 * receptionist taps one button, WhatsApp opens with the message
 * prefilled (wa.me deep link), and he presses send himself. The row
 * is then logged SENT; a missing/invalid phone or a disabled template
 * logs SKIPPED with the Arabic reason instead of failing silently.
 *
 * Idempotency: dedup_key `WA:<template>:<bookingId>` is UNIQUE per
 * property, so duplicate events / cron ticks / page loads can never
 * create a second row. A deliberate manual re-send is the only way to
 * get another row (explicit endpoint, timestamped dedup key).
 *
 * Money: {amount}/{due} come from getBookingFinancialSummary — the
 * same live source as the folio. {due} is guestDue (pending payments
 * count as paid on the guest's account), so a message never demands a
 * pending amount as if it were unpaid. The import is dynamic because
 * reservationService calls back into this module on booking/checkout
 * events (static import would be a cycle).
 */

import type { Db } from '../db/database.ts';
import { neutralizeUrls, stripInvisibleControls } from '../utils/sensitiveText.ts';

export type WhatsAppTemplateCode = 'BOOKING_CONFIRMATION' | 'PRE_ARRIVAL' | 'THANK_YOU';
export type WhatsAppQueueStatus = 'PENDING' | 'SENT' | 'SKIPPED';

export class WhatsAppError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const WHATSAPP_TEMPLATE_CODES: WhatsAppTemplateCode[] = [
  'BOOKING_CONFIRMATION',
  'PRE_ARRIVAL',
  'THANK_YOU'
];

/** Placeholders a template may use — shown as insert-chips in Settings. */
export const WHATSAPP_PLACEHOLDERS: Array<{ token: string; labelAr: string }> = [
  { token: '{name}', labelAr: 'اسم النزيل' },
  { token: '{hotel}', labelAr: 'اسم الفندق' },
  { token: '{booking}', labelAr: 'رقم الحجز' },
  { token: '{room}', labelAr: 'الغرفة' },
  { token: '{checkin}', labelAr: 'تاريخ الوصول' },
  { token: '{checkout}', labelAr: 'تاريخ المغادرة' },
  { token: '{nights}', labelAr: 'عدد الليالي' },
  { token: '{amount}', labelAr: 'الإجمالي' },
  { token: '{due}', labelAr: 'المتبقي' },
  { token: '{currency}', labelAr: 'العملة' }
];

const PLACEHOLDER_ALIASES: Record<string, string> = {
  name: 'name', 'الاسم': 'name', 'اسم_النزيل': 'name',
  hotel: 'hotel', 'الفندق': 'hotel',
  booking: 'booking', 'رقم_الحجز': 'booking', 'الحجز': 'booking',
  room: 'room', 'الغرفة': 'room', 'غرفة': 'room',
  checkin: 'checkin', check_in: 'checkin', arrival: 'checkin', 'الوصول': 'checkin', 'تاريخ_الوصول': 'checkin',
  checkout: 'checkout', check_out: 'checkout', departure: 'checkout', 'المغادرة': 'checkout', 'تاريخ_المغادرة': 'checkout',
  nights: 'nights', 'الليالي': 'nights', 'عدد_الليالي': 'nights',
  amount: 'amount', total: 'amount', 'الإجمالي': 'amount', 'المبلغ': 'amount',
  due: 'due', remaining: 'due', 'المتبقي': 'due',
  currency: 'currency', 'العملة': 'currency'
};

export const DEFAULT_WHATSAPP_TEMPLATES: Array<{
  code: WhatsAppTemplateCode;
  nameAr: string;
  bodyAr: string;
}> = [
  {
    code: 'BOOKING_CONFIRMATION',
    nameAr: 'تأكيد حجز',
    bodyAr:
      'أهلًا {name}،\nتم تأكيد حجزك في {hotel} بنجاح.\nرقم الحجز: {booking}\nالغرفة: {room}\nالوصول: {checkin} — المغادرة: {checkout} ({nights} ليلة)\nالإجمالي: {amount} {currency}\nالمتبقي: {due} {currency}\nنتطلع لاستقبالك، وأي استفسار رد على هذه الرسالة.'
  },
  {
    code: 'PRE_ARRIVAL',
    nameAr: 'تذكير قبل الوصول',
    bodyAr:
      'أهلًا {name}،\nنذكّرك بموعد وصولك إلى {hotel} بتاريخ {checkin}.\nرقم الحجز: {booking} — الغرفة: {room}\nالمغادرة: {checkout} ({nights} ليلة)\nالمتبقي: {due} {currency}\nلو احتجت أي تعديل أو تأخير في الوصول، رد علينا هنا. في انتظارك.'
  },
  {
    code: 'THANK_YOU',
    nameAr: 'شكر بعد المغادرة',
    bodyAr:
      'أهلًا {name}،\nشكرًا لإقامتك في {hotel}، سعدنا بخدمتك.\nرقم الحجز: {booking} — الغرفة: {room}\nنتمنى أن تكون إقامتك مريحة، ونرحّب بك في أي وقت قادم.\nرأيك يهمنا — رد على هذه الرسالة بأي ملاحظة.'
  }
];

export interface WhatsAppTemplateVars {
  name?: string;
  hotel?: string;
  booking?: string;
  room?: string;
  checkin?: string;
  checkout?: string;
  nights?: string | number;
  amount?: string;
  due?: string;
  currency?: string;
}

/** Unknown {tokens} in a template body (for save-time validation). */
export function unknownPlaceholders(body: string): string[] {
  const found = new Set<string>();
  for (const m of String(body || '').matchAll(/\{([^{}]+)\}/g)) {
    const key = m[1].trim();
    if (!(key in PLACEHOLDER_ALIASES)) found.add(`{${key}}`);
  }
  return [...found];
}

/**
 * Render a template. Known placeholders with no value become empty
 * (never the raw {token} reaching a guest); unknown placeholders are
 * stripped too — save-time validation rejects them, this is the
 * belt-and-braces for rows edited outside the UI. Leftover double
 * spaces / blank lines from emptied values are collapsed.
 */
export function renderWhatsAppTemplate(body: string, vars: WhatsAppTemplateVars): string {
  const rendered = String(body || '').replace(/\{([^{}]+)\}/g, (_all, raw: string) => {
    const canonical = PLACEHOLDER_ALIASES[String(raw).trim()];
    if (!canonical) return '';
    const value = (vars as Record<string, unknown>)[canonical];
    // Cap each substituted value: a giant guest/hotel name must not
    // produce an unsendable message or a multi-KB wa.me link. Values
    // are guest-controlled data: strip bidi/zero-width spoofing and
    // any planted link — the message leaves under the hotel's name
    // (QA 2026-12-27). The template itself is staff-authored and is
    // not touched.
    return value === undefined || value === null
      ? ''
      : neutralizeUrls(stripInvisibleControls(String(value))).slice(0, 200);
  });
  return rendered
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .filter((line, i, arr) => line !== '' || (i > 0 && arr[i - 1] !== ''))
    .join('\n')
    .trim()
    .slice(0, 2000);
}

/**
 * Normalize a guest phone to wa.me international digits (no +).
 * Mirrors src/lib/bookingConfirmation.ts exactly (Egyptian mobiles
 * 01xxxxxxxxx -> 201xxxxxxxxx, Eastern Arabic digits converted,
 * 00-prefix stripped, E.164 length guard) — server copy because the
 * queue link is built server-side for the log.
 */
export function normalizeWhatsAppPhone(raw?: string | null): string | null {
  if (!raw) return null;
  const western = String(raw)
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[０-９]/g, (d) => String('０１２３４５６７８９'.indexOf(d)));
  // Letters in ANY script (e.g. "ext 123", "x123", «تحويلة ٥») mean an
  // extension or junk — merging those digits would message a wrong
  // number, so refuse outright (QA 2026-12-27: the Latin-only check
  // let Arabic extension text merge into a valid-looking number).
  // Only digits and phone punctuation may remain.
  if (!/^[+0-9][0-9\s().-]*$/.test(western.trim())) return null;
  if ((western.match(/\+/g) || []).length > 1) return null;
  const hasIntlPrefix = /^\s*(\+|00)/.test(western);
  let digits = western.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  // «+20 0100…» — country code AND trunk zero typed together is the
  // same Egyptian mobile, not a 13-digit stranger.
  if (/^2001[0125]\d{8}$/.test(digits)) digits = `20${digits.slice(3)}`;
  // Egyptian mobiles only for local forms: 01[0125]xxxxxxxx (010/011/012/015).
  if (/^01\d{9}$/.test(digits)) {
    if (!/^01[0125]\d{8}$/.test(digits)) return null;
    digits = `20${digits.slice(1)}`;
  } else if (/^1\d{9}$/.test(digits) && !hasIntlPrefix) {
    if (!/^1[0125]\d{8}$/.test(digits)) return null;
    digits = `20${digits}`;
  } else if (digits.startsWith('20') && digits.length === 12) {
    // Stored international Egyptian form must also be a real mobile.
    if (!/^201[0125]\d{8}$/.test(digits)) return null;
  } else if (!hasIntlPrefix && digits.length < 11) {
    // Bare short numbers (landlines, 8-digit junk) are not WhatsApp mobiles.
    return null;
  }
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return digits;
}

export function whatsAppLink(phone: string | null | undefined, message: string): string | null {
  const normalized = normalizeWhatsAppPhone(phone);
  if (!normalized) return null;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`;
}

function fmtMoney(n: number): string {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

/** Africa/Cairo calendar date (YYYY-MM-DD) — the hotel's "today". */
export function cairoToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* templates                                                           */
/* ------------------------------------------------------------------ */

export interface WhatsAppTemplateRow {
  id: number;
  code: WhatsAppTemplateCode;
  nameAr: string;
  bodyAr: string;
  isEnabled: boolean;
  updatedAt: string | null;
}

/** Seed the three defaults for a property that has none yet. */
export async function ensureWhatsAppTemplates(db: Db, propertyId: number): Promise<void> {
  for (const t of DEFAULT_WHATSAPP_TEMPLATES) {
    await db
      .prepare(
        `INSERT INTO whatsapp_templates (property_id, code, name_ar, body_ar, is_enabled)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (property_id, code) DO NOTHING`
      )
      .run(propertyId, t.code, t.nameAr, t.bodyAr, true);
  }
}

export async function listWhatsAppTemplates(db: Db, propertyId: number): Promise<WhatsAppTemplateRow[]> {
  await ensureWhatsAppTemplates(db, propertyId);
  const rows = (await db
    .prepare('SELECT * FROM whatsapp_templates WHERE property_id = ?')
    .all(propertyId)) as any[];
  const byCode = new Map(rows.map((r) => [r.code, r]));
  return WHATSAPP_TEMPLATE_CODES.map((code) => {
    const r = byCode.get(code);
    const def = DEFAULT_WHATSAPP_TEMPLATES.find((t) => t.code === code)!;
    return {
      id: Number(r?.id || 0),
      code,
      nameAr: r?.name_ar || def.nameAr,
      bodyAr: r?.body_ar ?? def.bodyAr,
      isEnabled: r ? r.is_enabled === true || r.is_enabled === 1 : true,
      updatedAt: r?.updated_at ? String(r.updated_at) : null
    };
  });
}

export async function updateWhatsAppTemplate(
  db: Db,
  propertyId: number,
  code: string,
  input: { bodyAr?: string; isEnabled?: boolean },
  userId: number
): Promise<WhatsAppTemplateRow> {
  if (!WHATSAPP_TEMPLATE_CODES.includes(code as WhatsAppTemplateCode)) {
    throw new WhatsAppError('TEMPLATE_NOT_FOUND', 'قالب غير معروف', 404);
  }
  await ensureWhatsAppTemplates(db, propertyId);
  const current = (await listWhatsAppTemplates(db, propertyId)).find((t) => t.code === code)!;
  const bodyAr = input.bodyAr !== undefined ? String(input.bodyAr).trim() : current.bodyAr;
  if (!bodyAr) throw new WhatsAppError('TEMPLATE_EMPTY', 'نص الرسالة لا يمكن أن يكون فارغًا');
  if (bodyAr.length > 2000) {
    throw new WhatsAppError('TEMPLATE_TOO_LONG', 'نص الرسالة طويل جدًا — الحد الأقصى 2000 حرف');
  }
  const unknown = unknownPlaceholders(bodyAr);
  if (unknown.length > 0) {
    throw new WhatsAppError(
      'TEMPLATE_UNKNOWN_PLACEHOLDER',
      `متغيرات غير معروفة: ${unknown.join('، ')} — استخدم المتغيرات المتاحة فقط (${WHATSAPP_PLACEHOLDERS.map((p) => p.token).join(' ')})`
    );
  }
  const isEnabled = input.isEnabled !== undefined ? Boolean(input.isEnabled) : current.isEnabled;
  await db
    .prepare(
      'UPDATE whatsapp_templates SET body_ar = ?, is_enabled = ?, updated_by = ?, updated_at = ? WHERE property_id = ? AND code = ?'
    )
    .run(bodyAr, isEnabled, userId, nowSql(), propertyId, code);
  return (await listWhatsAppTemplates(db, propertyId)).find((t) => t.code === code)!;
}

/* ------------------------------------------------------------------ */
/* queue                                                               */
/* ------------------------------------------------------------------ */

export interface WhatsAppQueueRow {
  id: number;
  bookingId: number;
  bookingNumber: string;
  guestId: number | null;
  guestName: string;
  templateCode: WhatsAppTemplateCode;
  templateNameAr: string;
  phone: string;
  messageBody: string;
  status: WhatsAppQueueStatus;
  skipReason: string;
  scheduledFor: string;
  waLink: string | null;
  sentByName: string;
  sentAt: string | null;
  createdAt: string;
}

function mapQueueRow(r: any): WhatsAppQueueRow {
  const phone = String(r.phone || '');
  const messageBody = String(r.message_body || '');
  return {
    id: Number(r.id),
    bookingId: Number(r.booking_id),
    bookingNumber: String(r.booking_number || ''),
    guestId: r.guest_id ? Number(r.guest_id) : null,
    guestName: String(r.guest_name_ar || r.guest_name || ''),
    templateCode: r.template_code,
    templateNameAr:
      DEFAULT_WHATSAPP_TEMPLATES.find((t) => t.code === r.template_code)?.nameAr || String(r.template_code),
    phone,
    messageBody,
    status: r.status,
    skipReason: String(r.skip_reason || ''),
    scheduledFor: String(r.scheduled_for || ''),
    waLink: r.status === 'PENDING' ? whatsAppLink(phone, messageBody) : null,
    sentByName: String(r.sent_by_name || ''),
    sentAt: r.sent_at ? String(r.sent_at) : null,
    createdAt: String(r.created_at || '')
  };
}

const QUEUE_SELECT = `
  SELECT q.*, b.booking_number,
         g.full_name AS guest_name, g.full_name_ar AS guest_name_ar,
         u.full_name AS sent_by_name
  FROM whatsapp_queue q
  JOIN bookings b ON b.id = q.booking_id
  LEFT JOIN guests g ON g.id = q.guest_id
  LEFT JOIN users u ON u.id = q.sent_by`;

export async function getQueueRow(db: Db, propertyId: number, id: number): Promise<WhatsAppQueueRow | null> {
  const row = await db.prepare(`${QUEUE_SELECT} WHERE q.property_id = ? AND q.id = ?`).get(propertyId, id);
  return row ? mapQueueRow(row) : null;
}

export async function listWhatsAppQueue(
  db: Db,
  propertyId: number,
  opts: { status?: string; dueOnly?: boolean; limit?: number; offset?: number; today?: string } = {}
): Promise<{ rows: WhatsAppQueueRow[]; total: number; pendingDue: number }> {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit || 25)));
  const offset = Math.max(0, Math.floor(opts.offset || 0));
  const today = opts.today || cairoToday();
  const where: string[] = ['q.property_id = ?'];
  const params: unknown[] = [propertyId];
  if (opts.status && ['PENDING', 'SENT', 'SKIPPED'].includes(opts.status)) {
    where.push('q.status = ?');
    params.push(opts.status);
  }
  if (opts.dueOnly) {
    where.push("(q.scheduled_for = '' OR q.scheduled_for <= ?)");
    params.push(today);
  }
  const whereSql = where.join(' AND ');
  const totalRow = (await db
    .prepare(`SELECT COUNT(*) AS cnt FROM whatsapp_queue q WHERE ${whereSql}`)
    .get(...params)) as { cnt: number };
  const rows = (await db
    .prepare(`${QUEUE_SELECT} WHERE ${whereSql} ORDER BY q.id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset)) as any[];
  const pendingRow = (await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM whatsapp_queue
       WHERE property_id = ? AND status = 'PENDING' AND (scheduled_for = '' OR scheduled_for <= ?)`
    )
    .get(propertyId, today)) as { cnt: number };
  return {
    rows: rows.map(mapQueueRow),
    total: Number(totalRow?.cnt || 0),
    pendingDue: Number(pendingRow?.cnt || 0)
  };
}

interface BookingContext {
  bookingId: number;
  bookingNumber: string;
  bookingStatus: string;
  currency: string;
  guestId: number;
  guestName: string;
  guestPhone: string;
  hotelName: string;
  rooms: string[];
  checkIn: string;
  checkOut: string;
  nights: number;
}

async function loadBookingContext(db: Db, propertyId: number, bookingId: number): Promise<BookingContext | null> {
  const booking = (await db
    .prepare(
      `SELECT b.id, b.booking_number, b.status, b.currency, b.primary_guest_id,
              g.full_name, g.full_name_ar, g.phone, p.name_ar AS hotel_name_ar, p.name_en AS hotel_name_en
       FROM bookings b
       JOIN guests g ON g.id = b.primary_guest_id
       JOIN properties p ON p.id = b.property_id
       WHERE b.id = ? AND b.property_id = ?`
    )
    .get(bookingId, propertyId)) as any;
  if (!booking) return null;
  const stays = (await db
    .prepare(
      `SELECT s.check_in_date, s.check_out_date, s.status, r.room_number
       FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = ? AND s.status != 'CANCELLED'
       ORDER BY s.check_in_date ASC, s.id ASC`
    )
    .all(bookingId)) as any[];
  const checkIn = stays.length ? String(stays[0].check_in_date) : '';
  const checkOut = stays.length ? stays.map((s) => String(s.check_out_date)).sort().slice(-1)[0] : '';
  const nights =
    checkIn && checkOut
      ? Math.max(0, Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86400000))
      : 0;
  return {
    bookingId: Number(booking.id),
    bookingNumber: String(booking.booking_number),
    bookingStatus: String(booking.status),
    currency: String(booking.currency || 'EGP'),
    guestId: Number(booking.primary_guest_id),
    guestName: String(booking.full_name_ar || booking.full_name || ''),
    guestPhone: String(booking.phone || ''),
    hotelName: String(booking.hotel_name_ar || booking.hotel_name_en || ''),
    rooms: [...new Set(stays.map((s) => String(s.room_number)))],
    checkIn,
    checkOut,
    nights
  };
}

/**
 * Generate (idempotently) the queue row for one booking + template.
 * Returns the row — existing or new — or null when the booking does
 * not exist in this property. Missing phone / disabled template still
 * produce a row, logged SKIPPED with the reason, so the desk sees
 * WHY nothing was sent instead of wondering.
 */
export async function enqueueWhatsApp(
  db: Db,
  params: {
    propertyId: number;
    bookingId: number;
    templateCode: WhatsAppTemplateCode;
    userId?: number | null;
    scheduledFor?: string;
    /** Manual re-send: bypass the one-row-per-booking dedup. */
    forceNew?: boolean;
  }
): Promise<WhatsAppQueueRow | null> {
  const ctx = await loadBookingContext(db, params.propertyId, params.bookingId);
  if (!ctx) return null;
  // Never queue a message about a dead booking (manual path included;
  // the auto-event wrapper swallows this so bookings never break).
  if (['CANCELLED', 'NO_SHOW'].includes(ctx.bookingStatus)) {
    throw new WhatsAppError('BOOKING_CANCELLED', 'الحجز ملغي أو لم يحضر النزيل — لا تُرسل له رسالة واتساب', 409);
  }
  if (params.templateCode !== 'THANK_YOU' && ctx.bookingStatus === 'CHECKED_OUT') {
    throw new WhatsAppError('BOOKING_CHECKED_OUT', 'النزيل غادر بالفعل — رسالة الشكر فقط هي المناسبة الآن', 409);
  }
  if (params.forceNew) {
    // Manual re-send cap: max 3 per booking+template per hour, so a
    // double-click storm / flood cannot spam the guest or the queue.
    const manual = (await db
      .prepare(
        `SELECT created_at FROM whatsapp_queue
         WHERE property_id = ? AND booking_id = ? AND template_code = ? AND dedup_key LIKE '%:manual:%'`
      )
      .all(params.propertyId, params.bookingId, params.templateCode)) as any[];
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recent = manual.filter((r) => {
      const t = Date.parse(String(r.created_at).replace(' ', 'T') + (String(r.created_at).includes('T') ? '' : 'Z'));
      return Number.isFinite(t) && t >= hourAgo;
    }).length;
    if (recent >= 3) {
      throw new WhatsAppError(
        'RESEND_RATE_LIMITED',
        'أُعيد إرسال هذه الرسالة 3 مرات خلال ساعة — انتظر قليلًا قبل إعادة الإرسال حتى لا تزعج النزيل',
        429
      );
    }
  }

  const dedupKey = `WA:${params.templateCode}:${params.bookingId}`;

  if (!params.forceNew) {
    const existing = await db
      .prepare('SELECT id FROM whatsapp_queue WHERE property_id = ? AND dedup_key = ?')
      .get(params.propertyId, dedupKey);
    if (existing) return getQueueRow(db, params.propertyId, Number(existing.id));
  }

  const template = (await listWhatsAppTemplates(db, params.propertyId)).find(
    (t) => t.code === params.templateCode
  )!;

  // Live money from the folio source; a failure here must not lose
  // the message — amounts degrade to empty placeholders.
  let amount = '';
  let due = '';
  let currency = ctx.currency;
  try {
    const { getBookingFinancialSummary } = await import('./reservationService.ts');
    const fin = await getBookingFinancialSummary(db, params.bookingId);
    amount = fmtMoney(fin.totalAmount || 0);
    due = fmtMoney(Math.max(0, fin.guestDue || 0));
    currency = fin.currency || currency;
  } catch {
    /* placeholders render empty */
  }

  const messageBody = renderWhatsAppTemplate(template.bodyAr, {
    name: ctx.guestName,
    hotel: ctx.hotelName,
    booking: ctx.bookingNumber,
    room: ctx.rooms.join('، '),
    checkin: ctx.checkIn,
    checkout: ctx.checkOut,
    nights: ctx.nights || '',
    amount,
    due,
    currency
  });

  const phone = normalizeWhatsAppPhone(ctx.guestPhone);
  let status: WhatsAppQueueStatus = 'PENDING';
  let skipReason = '';
  if (!template.isEnabled) {
    status = 'SKIPPED';
    skipReason = 'القالب موقوف من الإعدادات';
  } else if (!phone) {
    status = 'SKIPPED';
    skipReason = ctx.guestPhone.trim()
      ? 'رقم هاتف النزيل غير صالح لواتساب — راجع الرقم في ملف النزيل'
      : 'لا يوجد رقم هاتف مسجل للنزيل';
  } else if (!messageBody) {
    status = 'SKIPPED';
    skipReason = 'نص الرسالة فارغ بعد تعويض المتغيرات';
  }

  // Manual re-send slots (QA 2026-12-27): the rolling-hour count
  // above is check-then-insert, so a parallel flood all passed it.
  // The insert itself now claims one of 3 slot keys for the current
  // hour bucket under the UNIQUE(property_id, dedup_key) constraint —
  // at most 3 manual rows per booking+template can ever land, however
  // many requests race. The rolling count still refuses a 4th within
  // the hour across a bucket boundary.
  const candidateKeys = params.forceNew
    ? [0, 1, 2].map(
        (slot) => `${dedupKey}:manual:${Math.floor(Date.now() / 3600000)}:${slot}`
      )
    : [dedupKey];
  let insertedKey = '';
  for (const key of candidateKeys) {
    const res = await db
      .prepare(
        `INSERT INTO whatsapp_queue
           (property_id, booking_id, guest_id, template_code, dedup_key, phone,
            message_body, status, skip_reason, scheduled_for, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (property_id, dedup_key) DO NOTHING`
      )
      .run(
        params.propertyId,
        params.bookingId,
        ctx.guestId,
        params.templateCode,
        key,
        phone || '',
        messageBody,
        status,
        skipReason,
        params.scheduledFor || '',
        params.userId ?? null
      );
    if (Number((res as { changes?: number }).changes ?? 0) > 0) {
      insertedKey = key;
      break;
    }
    if (!params.forceNew) insertedKey = key; // lost the race: row exists
  }
  if (!insertedKey) {
    throw new WhatsAppError(
      'RESEND_RATE_LIMITED',
      'أُعيد إرسال هذه الرسالة 3 مرات خلال ساعة — انتظر قليلًا قبل إعادة الإرسال حتى لا تزعج النزيل',
      429
    );
  }

  const row = await db
    .prepare('SELECT id FROM whatsapp_queue WHERE property_id = ? AND dedup_key = ?')
    .get(params.propertyId, insertedKey);
  return row ? getQueueRow(db, params.propertyId, Number(row.id)) : null;
}

/**
 * Event hook used by reservationService: NEVER throws — a WhatsApp
 * queue problem must never break a booking or a checkout.
 */
export async function enqueueWhatsAppSafe(
  db: Db,
  params: Parameters<typeof enqueueWhatsApp>[1]
): Promise<void> {
  try {
    await enqueueWhatsApp(db, params);
  } catch (err) {
    console.error('[Kelany HMS] whatsapp enqueue failed', JSON.stringify({
      code: (err as { code?: string }).code || (err as Error).name,
      template: params.templateCode,
      bookingId: params.bookingId
    }));
  }
}

/**
 * Pre-arrival reminders due now: confirmed bookings arriving today or
 * tomorrow (Cairo) that have no reminder row yet. Idempotent via the
 * dedup key — safe from cron, from the queue page, from anywhere.
 */
export async function generatePreArrivalReminders(
  db: Db,
  propertyId: number,
  today: string = cairoToday()
): Promise<{ generated: number; bookingIds: number[] }> {
  const tomorrow = addDays(today, 1);
  const rows = (await db
    .prepare(
      `SELECT b.id AS booking_id, MIN(s.check_in_date) AS arrival
       FROM bookings b
       JOIN stays s ON s.booking_id = b.id AND s.status = 'CONFIRMED'
       WHERE b.property_id = ? AND b.status = 'CONFIRMED'
       GROUP BY b.id
       HAVING MIN(s.check_in_date) >= ? AND MIN(s.check_in_date) <= ?`
    )
    .all(propertyId, today, tomorrow)) as any[];
  let generated = 0;
  const bookingIds: number[] = [];
  for (const r of rows) {
    const before = await db
      .prepare('SELECT id FROM whatsapp_queue WHERE property_id = ? AND dedup_key = ?')
      .get(propertyId, `WA:PRE_ARRIVAL:${Number(r.booking_id)}`);
    await enqueueWhatsAppSafe(db, {
      propertyId,
      bookingId: Number(r.booking_id),
      templateCode: 'PRE_ARRIVAL',
      scheduledFor: today
    });
    if (!before) {
      generated += 1;
      bookingIds.push(Number(r.booking_id));
    }
  }
  return { generated, bookingIds };
}

/**
 * Mark a pending row SENT (the receptionist tapped the wa.me link).
 * Idempotent for an already-sent row. A booking cancelled / no-show
 * since generation is refused and logged SKIPPED instead — never
 * message a guest about a dead booking.
 */
export async function markWhatsAppSent(
  db: Db,
  propertyId: number,
  id: number,
  userId: number
): Promise<WhatsAppQueueRow> {
  const row = await getQueueRow(db, propertyId, id);
  if (!row) throw new WhatsAppError('QUEUE_NOT_FOUND', 'الرسالة غير موجودة', 404);
  if (row.status === 'SENT') return row;
  if (row.status === 'SKIPPED') {
    throw new WhatsAppError('QUEUE_SKIPPED', `هذه الرسالة متخطاة: ${row.skipReason || 'بدون سبب'}`, 409);
  }
  const booking = (await db
    .prepare('SELECT status FROM bookings WHERE id = ? AND property_id = ?')
    .get(row.bookingId, propertyId)) as { status: string } | undefined;
  if (booking && ['CANCELLED', 'NO_SHOW'].includes(booking.status)) {
    await db
      .prepare("UPDATE whatsapp_queue SET status = 'SKIPPED', skip_reason = ? WHERE id = ? AND property_id = ?")
      .run('أُلغي الحجز قبل الإرسال', id, propertyId);
    throw new WhatsAppError('BOOKING_CANCELLED', 'الحجز ملغي — تم تخطي الرسالة ولم تُرسل', 409);
  }
  if (!row.waLink) {
    throw new WhatsAppError('NO_PHONE', 'لا يوجد رقم واتساب صالح لهذا النزيل', 409);
  }
  await db
    .prepare(
      "UPDATE whatsapp_queue SET status = 'SENT', sent_by = ?, sent_at = ? WHERE id = ? AND property_id = ? AND status = 'PENDING'"
    )
    .run(userId, nowSql(), id, propertyId);
  return (await getQueueRow(db, propertyId, id))!;
}

export async function skipWhatsApp(
  db: Db,
  propertyId: number,
  id: number,
  reason: string,
  _userId: number
): Promise<WhatsAppQueueRow> {
  const row = await getQueueRow(db, propertyId, id);
  if (!row) throw new WhatsAppError('QUEUE_NOT_FOUND', 'الرسالة غير موجودة', 404);
  if (row.status === 'SENT') {
    throw new WhatsAppError('QUEUE_ALREADY_SENT', 'هذه الرسالة أُرسلت بالفعل ولا يمكن تخطيها', 409);
  }
  if (row.status === 'PENDING') {
    await db
      .prepare("UPDATE whatsapp_queue SET status = 'SKIPPED', skip_reason = ? WHERE id = ? AND property_id = ?")
      .run(String(reason || '').trim().slice(0, 300) || 'تخطي يدوي من الاستقبال', id, propertyId);
  }
  return (await getQueueRow(db, propertyId, id))!;
}
