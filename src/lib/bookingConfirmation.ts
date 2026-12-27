/**
 * Booking confirmation helpers (batch C items 1 + 8 + tentative
 * deadline UI) — pure functions, unit-tested, shared by the wizard
 * success screen and the booking details popup.
 *
 * WhatsApp is a wa.me deep link ONLY: the receptionist taps, reviews
 * the prefilled Arabic message in WhatsApp and presses send himself.
 * Nothing is ever sent automatically.
 */

/**
 * Normalize a guest phone to wa.me international digits (no +).
 * Egyptian mobiles are the common case: 01xxxxxxxxx -> 201xxxxxxxxx,
 * 1xxxxxxxxx -> 201xxxxxxxxx, +20 / 0020 prefixes stripped to 20…;
 * any other international number keeps its country code as typed.
 * Eastern Arabic digits (٠١٢٣…) are converted first — receptionists
 * paste them from WhatsApp. Returns null when the result cannot be
 * a real international number (button hidden then).
 */
export function normalizeWhatsAppPhone(raw?: string | null): string | null {
  if (!raw) return null;
  const western = String(raw)
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[０-９]/g, (d) => String('０１２３４５６７８９'.indexOf(d)));
  // Letters in ANY script («تحويلة ٥» too) would merge into a wrong
  // number — only digits and phone punctuation may remain.
  if (!/^[+0-9][0-9\s().-]*$/.test(western.trim())) return null;
  if ((western.match(/\+/g) || []).length > 1) return null;
  const hasIntlPrefix = /^\s*(\+|00)/.test(western);
  let digits = western.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  // «+20 0100…» — country code AND trunk zero is the same EG mobile.
  if (/^2001[0125]\d{8}$/.test(digits)) digits = `20${digits.slice(3)}`;
  // Egyptian mobiles only for local forms: 010/011/012/015.
  if (/^01\d{9}$/.test(digits)) {
    if (!/^01[0125]\d{8}$/.test(digits)) return null;
    digits = `20${digits.slice(1)}`;
  } else if (/^1\d{9}$/.test(digits) && !hasIntlPrefix) {
    if (!/^1[0125]\d{8}$/.test(digits)) return null;
    digits = `20${digits}`;
  } else if (digits.startsWith('20') && digits.length === 12) {
    if (!/^201[0125]\d{8}$/.test(digits)) return null;
  } else if (!hasIntlPrefix && digits.length < 11) {
    return null;
  }
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return digits;
}

export interface ConfirmationData {
  bookingNumber: string;
  guestName: string;
  roomNumbers: string[];
  checkInDate: string;
  checkOutDate: string;
  nights: number;
  total: number;
  paid: number;
  pending?: number;
  due: number;
  currency: string;
  status: string; // CONFIRMED | TENTATIVE | …
  tentativeDeadlineAt?: string | null;
  hotelName?: string;
}

function money(n: number, currency: string): string {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`;
}

/** Prefilled Arabic confirmation message for WhatsApp. Tentative
 *  bookings say so plainly, with the confirmation deadline — never
 *  presented as confirmed. */
export function confirmationMessageAr(d: ConfirmationData): string {
  const lines: string[] = [];
  lines.push(`أهلًا ${d.guestName || 'بك'}،`);
  if (d.status === 'TENTATIVE') {
    lines.push(`حجزك في ${d.hotelName || 'الفندق'} قيد الانتظار حاليًا — الغرفة محجوزة لك مؤقتًا لحين التأكيد.`);
    if (d.tentativeDeadlineAt) {
      lines.push(`برجاء تأكيد الحجز قبل ${tentativeDeadlineLabel(d.tentativeDeadlineAt)} وإلا سيتم تحرير الغرفة.`);
    }
  } else if (d.status === 'CANCELLED') {
    lines.push(`حجزك في ${d.hotelName || 'الفندق'} ملغى — هذا إشعار بحالة الحجز وليس تأكيدًا.`);
  } else if (d.status === 'NO_SHOW') {
    lines.push(`سُجّل حجزك في ${d.hotelName || 'الفندق'} عدم حضور — تواصل معنا إن كان هناك خطأ.`);
  } else if (d.status === 'CHECKED_OUT' || d.status === 'PARTIAL_OUT') {
    lines.push(`انتهت إقامتك في ${d.hotelName || 'الفندق'} وتم تسجيل المغادرة — شكرًا لزيارتك.`);
  } else if (['CONFIRMED','CHECKED_IN','PARTIAL_IN'].includes(d.status)) {
    lines.push(`تم تأكيد حجزك في ${d.hotelName || 'الفندق'} بنجاح.`);
  } else {
    lines.push(`تفاصيل حجزك في ${d.hotelName || 'الفندق'} كما يلي.`);
  }
  lines.push(`رقم الحجز: ${d.bookingNumber}`);
  if (d.roomNumbers.length > 0) lines.push(`الغرفة: ${d.roomNumbers.join('، ')}`);
  lines.push(`الوصول: ${d.checkInDate} — المغادرة: ${d.checkOutDate} (${d.nights} ${d.nights === 1 ? 'ليلة' : 'ليالٍ'})`);
  lines.push(`الإجمالي: ${money(d.total, d.currency)}`);
  const pending = Math.max(0, Number(d.pending || 0));
  if (d.paid > 0) lines.push(`المدفوع والمؤكد: ${money(d.paid, d.currency)}`);
  if (pending > 0) lines.push(`مبلغ معلّق بانتظار التأكيد: ${money(pending, d.currency)} — لن يُطلب منك مرة أخرى.`);
  if (d.due > 0) lines.push(`المتبقي: ${money(d.due, d.currency)}`);
  else if (pending > 0) lines.push('لا متبقي عليك الآن — والمبلغ المعلّق بانتظار تأكيد الإدارة وليس مدفوعًا مؤكدًا بعد.');
  else lines.push('المبلغ مدفوع بالكامل.');
  lines.push('نتطلع لاستقبالك، وأي استفسار رد على هذه الرسالة.');
  return lines.join('\n');
}

/** wa.me deep link, or null when the phone cannot be normalized. */
export function whatsAppConfirmationLink(phone: string | null | undefined, d: ConfirmationData): string | null {
  const normalized = normalizeWhatsAppPhone(phone);
  if (!normalized) return null;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(confirmationMessageAr(d))}`;
}

/** Parse a stored deadline (space format UTC, PG +00, or ISO). */
export function parseDeadlineMs(raw?: string | null): number {
  if (!raw) return NaN;
  const text = String(raw).trim();
  const iso = text.includes('T') ? text : text.replace(' ', 'T');
  const zoned = iso.replace(/([+-]\d{2})$/, '$1:00'); // PG timestamptz '+00'
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/.test(zoned) ? zoned : `${zoned}Z`;
  return Date.parse(withZone);
}

/** «ينتهي التأكيد: 2026-12-20 18:00 (بتوقيت القاهرة) — باقي ٣ ساعات»
 *  with western digits; expired deadlines say so. */
export function tentativeDeadlineLabel(raw?: string | null, nowMs: number = Date.now()): string {
  const ms = parseDeadlineMs(raw);
  if (!Number.isFinite(ms)) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  const when = `${get('year')}-${get('month')}-${get('day')} ${String(Number(get('hour')) % 24).padStart(2, '0')}:${get('minute')}`;
  const remaining = ms - nowMs;
  if (remaining <= 0) return `${when} بتوقيت القاهرة — انتهت المهلة`;
  const minutes = Math.round(remaining / 60_000);
  const rel = minutes < 60
    ? `باقي ${minutes} دقيقة`
    : minutes < 24 * 60
      ? `باقي ${Math.floor(minutes / 60)} ساعة${minutes % 60 ? ` و${minutes % 60} دقيقة` : ''}`
      : `باقي ${Math.floor(minutes / 1440)} يوم${Math.floor((minutes % 1440) / 60) ? ` و${Math.floor((minutes % 1440) / 60)} ساعة` : ''}`;
  return `${when} بتوقيت القاهرة — ${rel}`;
}

export type CheckInNowState =
  | { kind: 'ready' }
  | { kind: 'tentative' }
  | { kind: 'not-today'; arrivalDate: string }
  | { kind: 'already-in' }
  | { kind: 'closed'; status: string };

/**
 * «تسجيل وصول الآن» eligibility on the success screen. Arrival is
 * the earliest stay date; today is the device date (the server
 * re-checks everything at check-in — blacklist warning, room
 * cleanliness, tentative refusal — this only decides what the
 * button offers, never bypasses a guard).
 */
export function checkInNowState(opts: {
  status: string;
  arrivalDate: string;
  today: string;
  checkedIn?: boolean;
}): CheckInNowState {
  if (opts.checkedIn || opts.status === 'CHECKED_IN' || opts.status === 'PARTIAL_IN') return { kind: 'already-in' };
  if (opts.status === 'TENTATIVE') return { kind: 'tentative' };
  if (opts.status !== 'CONFIRMED') return { kind: 'closed', status: opts.status };
  if (opts.arrivalDate !== opts.today) return { kind: 'not-today', arrivalDate: opts.arrivalDate };
  return { kind: 'ready' };
}
