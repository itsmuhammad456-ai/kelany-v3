import type { Db } from '../db/database.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency } from './fxService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import {
  findGuestCandidates,
  canSeeGuestCrm,
  guestCrmSeeAll,
  vipLabel
} from './guestCrmAssistantService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { roundMoney } from '../utils/crypto.ts';

/**
 * Natural-language search (wave-2 item 4) — read-only answers from the
 * SAME live sources as the top-bar global search (`GET /api/search`) and
 * the pages it points to. The assistant never posts / approves / moves
 * money and never changes a record — it only FINDS things:
 *
 * - Guests by name / phone («دوّر على أحمد») — `findGuestCandidates`
 *   (the CRM's own matcher, with ى/ة normalisation on both sides).
 * - A booking by number («حجز BK-2026-0001 فين؟») — the booking card's
 *   own figures via `getBookingFinancialSummary`, numbers matching the
 *   card exactly. An invoice by number (INV-…) — the invoice row
 *   itself, gated by `invoices.view`.
 * - A room's bookings («إيه حجوزات الغرفة 101؟») — the room's stays.
 * - Guest notes by keyword («دوّر على كلمة عسل في ملاحظات الضيوف») —
 *   `guest_notes` title/details.
 * - Employees by name («مين الموظف اللي اسمه مصطفى؟») — the employees
 *   table, WITHOUT any salary column ever selected.
 *
 * Rules (same as the rest of the system):
 * - Permissions mirror the entity's own page gate: guests →
 *   `guests.view`, bookings/rooms → `reservations.view`, invoices →
 *   `invoices.view`, employees → `hr.view`. A user without the gate
 *   gets the standard permission refusal — no names, no numbers.
 * - See-all is `approvals.view` (manager), exactly like guest CRM /
 *   folio. Without it, a guest/booking/note is visible only when the
 *   user created the booking — and a hidden record is simply «not
 *   found», never leaked by the disambiguation list.
 * - Pending never counts as confirmed/collected money. On the guest's
 *   account it DOES reduce the collectable due (guestDue = total −
 *   approved − pending) and is shown as its own «بانتظار التأكيد»
 *   figure — the pay button must never be offered to collect it again.
 * - Base currency from settings; FX at the latest STORED rate only,
 *   never 1:1; a currency with no stored rate is excluded and named.
 * - Salaries NEVER appear (no salary column is read at all — asserted
 *   in tests; seed salaries 9500/7800/8500/7500 must never surface).
 * - Blacklisted guests: the warning comes first, in every answer that
 *   names one.
 */

export function canSeeSearchGuest(user: AuthUser): boolean {
  return canSeeGuestCrm(user);
}

export function canSeeSearchBooking(user: AuthUser): boolean {
  return user.permissions.includes('reservations.view');
}

export function canSeeSearchInvoice(user: AuthUser): boolean {
  return user.permissions.includes('invoices.view');
}

export function canSeeSearchEmployee(user: AuthUser): boolean {
  return user.permissions.includes('hr.view');
}

/** Manager sees all; a receptionist sees only his own bookings' records. */
function searchSeeAll(user: AuthUser): boolean {
  return guestCrmSeeAll(user);
}

/** Local money formatter — same shape as assistantService.fmtMoney. */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

const BOOKING_STATUS_AR: Record<string, string> = {
  CHECKED_IN: 'مقيم الآن',
  CONFIRMED: 'مؤكد',
  CHECKED_OUT: 'غادر',
  CANCELLED: 'ملغي',
  NO_SHOW: 'لم يحضر'
};

const NOTE_TYPE_AR: Record<string, string> = {
  NOTE: 'ملاحظة',
  PREFERENCE: 'تفضيل',
  COMPLAINT: 'شكوى',
  REQUEST: 'طلب'
};

const NOTE_STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة',
  IN_PROGRESS: 'قيد المعالجة',
  RESOLVED: 'محلولة'
};

const INVOICE_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  ISSUED: 'صادرة',
  PAID: 'مدفوعة',
  PARTIALLY_PAID: 'مدفوعة جزئيًا',
  VOID_PENDING: 'إلغاء معلّق',
  VOIDED: 'ملغاة'
};

export type SearchSection = 'guest' | 'booking' | 'room' | 'notes' | 'employee';

export interface SearchResultItem {
  kind: 'guest' | 'booking' | 'note' | 'employee';
  title: string;
  subtitle: string;
  badge?: string;
  route: 'guests' | 'reservations' | 'rooms' | 'hr_employees' | 'accounting';
  blacklisted?: boolean;
}

export interface SearchRich {
  kind: 'search';
  section: SearchSection;
  query: string;
  ownOnly: boolean;
  items: SearchResultItem[];
  total: number;
  truncated: number;
}

export type SearchResult =
  | { status: 'ok'; answer: string; sources: string[]; rich: SearchRich }
  | { status: 'not-found'; message: string };

/** Arabic-letter normalisation for name matching (ى→ي، ة→ه، أ/إ/آ→ا) — same as guest CRM. */
function normExpr(col: string): string {
  return `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col}, 'ى', 'ي'), 'ة', 'ه'), 'أ', 'ا'), 'إ', 'ا'), 'آ', 'ا')`;
}

interface StayBrief {
  roomNumber: string;
  bookingNumber: string;
  checkIn: string;
  checkOut: string;
}

/** The guest's active stay (CHECKED_IN first, then CONFIRMED), if any. */
async function currentStayOf(db: Db, pid: number, guestId: number): Promise<StayBrief | null> {
  const row = await db
    .prepare(
      `SELECT r.room_number, b.booking_number, s.check_in_date, s.check_out_date
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN stay_guests sg ON sg.stay_id = s.id
       WHERE s.property_id = ? AND sg.guest_id = ? AND s.status IN ('CHECKED_IN', 'CONFIRMED')
         AND b.status NOT IN ('CANCELLED', 'NO_SHOW')
       ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0 ELSE 1 END, s.check_in_date DESC
       LIMIT 1`
    )
    .get(pid, guestId) as
    | { room_number: string; booking_number: string; check_in_date: string; check_out_date: string }
    | undefined;
  if (!row) return null;
  return {
    roomNumber: String(row.room_number || ''),
    bookingNumber: String(row.booking_number || ''),
    checkIn: String(row.check_in_date || ''),
    checkOut: String(row.check_out_date || '')
  };
}

interface GuestDetailRow {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
  vip_level: string;
  vip_reason: string | null;
  is_blacklisted: number;
  blacklist_reason: string | null;
}

async function loadGuestDetail(db: Db, pid: number, guestId: number): Promise<GuestDetailRow | null> {
  const row = await db
    .prepare(
      `SELECT id, guest_code, full_name, full_name_ar, phone, vip_level, vip_reason,
              is_blacklisted, blacklist_reason
       FROM guests WHERE id = ? AND property_id = ? AND merged_into_guest_id IS NULL`
    )
    .get(guestId, pid) as GuestDetailRow | undefined;
  return row || null;
}

function emptyRich(section: SearchSection, query: string, ownOnly: boolean): SearchRich {
  return { kind: 'search', section, query, ownOnly, items: [], total: 0, truncated: 0 };
}

function moreNote(total: number): string {
  return total >= 5 ? ' — أعرض أول 5 نتائج؛ حدد الاسم أكتر لو لقيت أكتر من واحد.' : '';
}

/**
 * «دوّر على أحمد» — guests by name / phone (+ their visible bookings).
 * A search lists every match (up to 5) — unlike guest CRM, which asks
 * for disambiguation; listing matches IS the point of a search.
 */
export async function searchGuestsAnswer(
  db: Db,
  user: AuthUser,
  query: string
): Promise<SearchResult> {
  const pid = user.propertyId;
  const seeAll = searchSeeAll(user);
  const ownOnly = !seeAll;
  const candidates = await findGuestCandidates(db, pid, query, seeAll, user.id);
  if (candidates.length === 0) {
    return { status: 'not-found', message: `لم أجد ضيفًا باسم «${query}».` };
  }
  const rich = emptyRich('guest', query, ownOnly);
  const lines: string[] = [];
  let anyBlacklisted = false;
  for (const c of candidates) {
    const detail = await loadGuestDetail(db, pid, c.id);
    const nameAr = detail?.full_name_ar || c.nameAr || c.name;
    const name = detail?.full_name || c.name;
    const isBlacklisted = Boolean(detail?.is_blacklisted);
    if (isBlacklisted) anyBlacklisted = true;
    const stay = await currentStayOf(db, pid, c.id);
    const vip = String(detail?.vip_level || 'STANDARD').toUpperCase();
    const subtitleParts: string[] = [`${c.code || ''}${c.phone ? ` — ${c.phone}` : ''}`];
    if (stay) subtitleParts.push(`مقيم: غرفة ${stay.roomNumber} (${stay.checkIn} → ${stay.checkOut})`);
    rich.items.push({
      kind: 'guest',
      title: nameAr || name,
      subtitle: subtitleParts.filter(Boolean).join(' — '),
      badge: vip !== 'STANDARD' ? vipLabel(vip) : undefined,
      route: 'guests',
      blacklisted: isBlacklisted
    });
  }
  rich.total = candidates.length;
  rich.truncated = 0;
  if (anyBlacklisted) {
    lines.push('⚠ تحذير: من النتائج ضيف في القائمة السوداء — راجع السبب قبل أي تعامل.');
  }
  lines.push(
    candidates.length === 1
      ? `وجدت ضيفًا واحدًا باسم «${query}»:`
      : `وجدت ${candidates.length} ضيوف باسم «${query}»:`
  );
  for (const item of rich.items) {
    lines.push(
      `  ${item.blacklisted ? '⚠ ' : ''}${item.title} (${item.subtitle})${item.badge ? ` — ${item.badge}` : ''}.`
    );
  }
  // Single guest: list their visible bookings too (the search found the
  // guest — the bookings are what the user usually wants next).
  if (candidates.length === 1) {
    const guestId = candidates[0].id;
    const scope = seeAll ? '' : 'AND b.created_by = ?';
    const params: Array<number> = [pid, guestId];
    if (!seeAll) params.push(user.id);
    const bks = await db
      .prepare(
        `SELECT b.booking_number, b.status, r.room_number, s.check_in_date, s.check_out_date
         FROM bookings b
         JOIN stays s ON s.booking_id = b.id
         JOIN rooms r ON r.id = s.room_id
         WHERE b.property_id = ? AND b.primary_guest_id = ? AND b.status NOT IN ('CANCELLED', 'NO_SHOW') ${scope}
         ORDER BY s.check_in_date DESC LIMIT 3`
      )
      .all(...params) as Array<{
      booking_number: string;
      status: string;
      room_number: string;
      check_in_date: string;
      check_out_date: string;
    }>;
    if (bks.length > 0) {
      lines.push(
        `حجوزاته: ${bks
          .map(
            (b) =>
              `${b.booking_number} — غرفة ${b.room_number} (${b.check_in_date} → ${b.check_out_date}) — ${BOOKING_STATUS_AR[String(b.status)] || b.status}`
          )
          .join('، ')}.`
      );
    }
  }
  lines.push(moreNote(candidates.length).replace(/^ — /, ''));
  return {
    status: 'ok',
    answer: lines.filter((l) => l.length > 0).join('\n'),
    sources: [`بحث الضيوف • «${query}»`],
    rich
  };
}

interface BookingRow {
  id: number;
  booking_number: string;
  status: string;
  currency: string;
  primary_guest_id: number;
  created_by: number;
}

async function loadBooking(db: Db, pid: number, bookingNumber: string): Promise<BookingRow | null> {
  const row = await db
    .prepare(
      `SELECT id, booking_number, status, currency, primary_guest_id, created_by
       FROM bookings WHERE property_id = ? AND UPPER(booking_number) = ?`
    )
    .get(pid, String(bookingNumber).toUpperCase()) as BookingRow | undefined;
  return row || null;
}

/** «حجز BK-2026-0001 فين؟» — the booking card's own figures. */
export async function searchBookingAnswer(
  db: Db,
  user: AuthUser,
  bookingNumber: string
): Promise<SearchResult> {
  const pid = user.propertyId;
  const seeAll = searchSeeAll(user);
  const ownOnly = !seeAll;
  const b = await loadBooking(db, pid, bookingNumber);
  if (!b) {
    return { status: 'not-found', message: `لم أجد حجزًا برقم ${bookingNumber}.` };
  }
  // Own-only: a booking another receptionist created is simply not found.
  if (!seeAll && Number(b.created_by) !== user.id) {
    return { status: 'not-found', message: `لم أجد حجزًا برقم ${bookingNumber}.` };
  }
  const fin = await getBookingFinancialSummary(db, Number(b.id));
  const guest = await loadGuestDetail(db, pid, Number(b.primary_guest_id));
  const guestName = guest ? guest.full_name_ar || guest.full_name : '—';
  const isBlacklisted = guest ? Boolean(guest.is_blacklisted) : false;
  const stays = await db
    .prepare(
      `SELECT r.room_number, s.check_in_date, s.check_out_date, s.status
       FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = ? ORDER BY s.check_in_date ASC`
    )
    .all(Number(b.id)) as Array<{
    room_number: string;
    check_in_date: string;
    check_out_date: string;
    status: string;
  }>;
  const roomsPart =
    stays.length > 0
      ? stays.map((s) => `غرفة ${s.room_number} (${s.check_in_date} → ${s.check_out_date})`).join('، ')
      : 'بلا غرف مسجلة';
  const cur = String(fin.currency || b.currency || await getBaseCurrency(db, pid));
  const rich = emptyRich('booking', bookingNumber, ownOnly);
  rich.items.push({
    kind: 'booking',
    title: String(b.booking_number),
    subtitle: `${guestName} — ${roomsPart}`,
    badge: BOOKING_STATUS_AR[String(b.status)] || String(b.status),
    route: 'reservations',
    blacklisted: isBlacklisted
  });
  rich.total = 1;
  const lines: string[] = [];
  if (isBlacklisted) {
    lines.push(
      `⚠ تحذير: هذا الضيف في القائمة السوداء — السبب: ${guest?.blacklist_reason || 'بدون سبب مسجل — راجع المدير'}.`
    );
  }
  lines.push(
    `الحجز ${b.booking_number} — ${guestName} — ${roomsPart} — الحالة: ${BOOKING_STATUS_AR[String(b.status)] || b.status}.`
  );
  lines.push(
    `الإجمالي ${fmtMoney(Number(fin.totalAmount || 0), cur)} — المدفوع المعتمد ${fmtMoney(Number(fin.netCollected || 0), cur)} — المتبقي عليه ${fmtMoney(Number(fin.guestDue || 0), cur)}${Number(fin.pendingApprovalAmount || 0) > 0.005 ? ` — منها معلّق بانتظار التأكيد ${fmtMoney(Number(fin.pendingApprovalAmount || 0), cur)} (لا يُحصَّل مرة أخرى)` : ''}.`
  );
  return {
    status: 'ok',
    answer: lines.join('\n'),
    sources: [`حجز ${b.booking_number}`],
    rich
  };
}

/** «فين فاتورة رقم INV-…؟» — the invoice row itself. */
export async function searchInvoiceAnswer(
  db: Db,
  user: AuthUser,
  invoiceNumber: string
): Promise<SearchResult> {
  const pid = user.propertyId;
  const seeAll = searchSeeAll(user);
  const ownOnly = !seeAll;
  const inv = await db
    .prepare(
      `SELECT id, invoice_number, invoice_type, booking_id, guest_id, total_amount, status, issue_date
       FROM invoices WHERE property_id = ? AND UPPER(invoice_number) = ?`
    )
    .get(pid, String(invoiceNumber).toUpperCase()) as
    | {
        id: number;
        invoice_number: string;
        invoice_type: string;
        booking_id: number | null;
        guest_id: number | null;
        total_amount: number;
        status: string;
        issue_date: string;
      }
    | undefined;
  if (!inv) {
    return { status: 'not-found', message: `لم أجد فاتورة برقم ${invoiceNumber}.` };
  }
  const base = await getBaseCurrency(db, pid);
  const rich = emptyRich('booking', invoiceNumber, ownOnly);
  let guestName = '';
  let bookingNumber = '';
  let isBlacklisted = false;
  if (inv.booking_id) {
    const b = await db
      .prepare('SELECT booking_number, primary_guest_id, created_by FROM bookings WHERE id = ? AND property_id = ?')
      .get(Number(inv.booking_id), pid) as
      | { booking_number: string; primary_guest_id: number; created_by: number }
      | undefined;
    if (b) {
      bookingNumber = String(b.booking_number || '');
      // The guest name is shown only when the linked booking is visible
      // to this user (same own-only rule as a booking search).
      const bookingVisible = seeAll || Number(b.created_by) === user.id;
      if (bookingVisible && user.permissions.includes('guests.view')) {
        const guest = await loadGuestDetail(db, pid, Number(b.primary_guest_id));
        if (guest) {
          guestName = guest.full_name_ar || guest.full_name;
          isBlacklisted = Boolean(guest.is_blacklisted);
        }
      }
    }
  }
  rich.items.push({
    kind: 'booking',
    title: String(inv.invoice_number),
    subtitle: `${guestName ? `${guestName} — ` : ''}${bookingNumber ? `حجز ${bookingNumber} — ` : ''}صدرت ${inv.issue_date ? formatDateAr(String(inv.issue_date).slice(0, 10)) : '—'}`,
    badge: INVOICE_STATUS_AR[String(inv.status)] || String(inv.status),
    route: 'accounting',
    blacklisted: isBlacklisted
  });
  rich.total = 1;
  const lines: string[] = [];
  if (isBlacklisted) {
    lines.push('⚠ تحذير: ضيف هذه الفاتورة في القائمة السوداء — راجع المدير قبل أي تعامل.');
  }
  lines.push(
    `الفاتورة ${inv.invoice_number}${bookingNumber ? ` — حجز ${bookingNumber}` : ''}${guestName ? ` — ${guestName}` : ''} — الإجمالي ${fmtMoney(Number(inv.total_amount || 0), base)} — الحالة: ${INVOICE_STATUS_AR[String(inv.status)] || inv.status}.`
  );
  return {
    status: 'ok',
    answer: lines.join('\n'),
    sources: [`فاتورة ${inv.invoice_number}`],
    rich
  };
}

/** «إيه حجوزات الغرفة 101؟» — every stay ever booked in that room. */
export async function searchRoomBookingsAnswer(
  db: Db,
  user: AuthUser,
  roomNumber: string
): Promise<SearchResult> {
  const pid = user.propertyId;
  const seeAll = searchSeeAll(user);
  const ownOnly = !seeAll;
  const room = await db
    .prepare('SELECT id, room_number, status FROM rooms WHERE property_id = ? AND room_number = ?')
    .get(pid, roomNumber) as { id: number; room_number: string; status: string } | undefined;
  if (!room) {
    return { status: 'not-found', message: `لم أجد غرفة برقم ${roomNumber}.` };
  }
  const scope = seeAll ? '' : 'AND b.created_by = ?';
  const params: Array<number | string> = [pid, Number(room.id)];
  if (!seeAll) params.push(user.id);
  const rows = await db
    .prepare(
      `SELECT b.booking_number, b.status, g.full_name_ar, g.full_name,
              s.check_in_date, s.check_out_date, s.status AS stay_status
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.room_id = ? AND b.status NOT IN ('CANCELLED', 'NO_SHOW') ${scope}
       ORDER BY s.check_in_date DESC LIMIT 5`
    )
    .all(...params) as Array<{
    booking_number: string;
    status: string;
    full_name_ar: string;
    full_name: string;
    check_in_date: string;
    check_out_date: string;
    stay_status: string;
  }>;
  const rich = emptyRich('room', roomNumber, ownOnly);
  for (const r of rows) {
    rich.items.push({
      kind: 'booking',
      title: String(r.booking_number),
      subtitle: `${r.full_name_ar || r.full_name} — ${r.check_in_date} → ${r.check_out_date}`,
      badge: BOOKING_STATUS_AR[String(r.status)] || String(r.status),
      route: 'reservations'
    });
  }
  rich.total = rows.length;
  if (rows.length === 0) {
    return {
      status: 'ok',
      answer: `لا توجد حجوزات مسجلة لغرفة ${roomNumber}${ownOnly ? ' من حجوزاتك' : ''}.`,
      sources: [`حجوزات الغرفة ${roomNumber}`],
      rich
    };
  }
  const lines: string[] = [
    `حجوزات الغرفة ${roomNumber}${ownOnly ? ' (حجوزاتك فقط)' : ''} (${rows.length}):`
  ];
  for (const r of rows) {
    lines.push(
      `  ${r.booking_number} — ${r.full_name_ar || r.full_name} — ${r.check_in_date} → ${r.check_out_date} — ${BOOKING_STATUS_AR[String(r.status)] || r.status}.`
    );
  }
  lines.push(moreNote(rows.length).replace(/^ — /, ''));
  return {
    status: 'ok',
    answer: lines.filter((l) => l.length > 0).join('\n'),
    sources: [`حجوزات الغرفة ${roomNumber}`],
    rich
  };
}

/**
 * «دوّر على كلمة عسل في ملاحظات الضيوف» — guest_notes title/details.
 * Notes belong to guests, so own-only scoping follows the guest's
 * bookings (same EXISTS pattern as the guest matcher).
 */
export async function searchNotesAnswer(
  db: Db,
  user: AuthUser,
  keyword: string
): Promise<SearchResult> {
  const pid = user.propertyId;
  const seeAll = searchSeeAll(user);
  const ownOnly = !seeAll;
  const like = `%${escapeLike(keyword)}%`;
  const scope = seeAll
    ? ''
    : `AND EXISTS (
         SELECT 1 FROM bookings b
         WHERE b.property_id = gn.property_id AND b.created_by = ?
           AND (b.primary_guest_id = gn.guest_id OR EXISTS (
             SELECT 1 FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
             WHERE s.booking_id = b.id AND sg.guest_id = gn.guest_id))
       )`;
  const params: Array<string | number> = [pid, like, like];
  if (!seeAll) params.push(user.id);
  const rows = await db
    .prepare(
      `SELECT gn.id, gn.note_type, gn.title, gn.details, gn.status, gn.created_at,
              g.full_name_ar, g.full_name, g.guest_code, g.is_blacklisted
       FROM guest_notes gn
       JOIN guests g ON g.id = gn.guest_id
       WHERE gn.property_id = ? AND g.merged_into_guest_id IS NULL
         AND (lower(${normExpr('gn.title')}) LIKE lower(?) ESCAPE '\\' OR lower(${normExpr('gn.details')}) LIKE lower(?) ESCAPE '\\')
         ${scope}
       ORDER BY gn.created_at DESC LIMIT 5`
    )
    .all(...params) as Array<{
    id: number;
    note_type: string;
    title: string;
    details: string;
    status: string;
    created_at: string;
    full_name_ar: string;
    full_name: string;
    guest_code: string;
    is_blacklisted: number;
  }>;
  if (rows.length === 0) {
    return { status: 'not-found', message: `لم أجد ملاحظات فيها كلمة «${keyword}».` };
  }
  const rich = emptyRich('notes', keyword, ownOnly);
  const lines: string[] = [];
  let anyBlacklisted = false;
  for (const r of rows) {
    const guestName = r.full_name_ar || r.full_name;
    const isBlacklisted = Boolean(r.is_blacklisted);
    if (isBlacklisted) anyBlacklisted = true;
    const excerpt = String(r.details || '').trim();
    rich.items.push({
      kind: 'note',
      title: String(r.title || ''),
      subtitle: `${guestName} — ${NOTE_TYPE_AR[String(r.note_type)] || r.note_type} (${NOTE_STATUS_AR[String(r.status)] || r.status})${excerpt ? ` — ${excerpt.slice(0, 120)}` : ''}`,
      route: 'guests',
      blacklisted: isBlacklisted
    });
  }
  rich.total = rows.length;
  if (anyBlacklisted) {
    lines.push('⚠ تحذير: من النتائج ملاحظة لضيف في القائمة السوداء — راجع السبب قبل أي تعامل.');
  }
  lines.push(`وجدت ${rows.length} ملاحظات فيها «${keyword}»${ownOnly ? ' (ضيوف حجوزاتك فقط)' : ''}:`);
  for (const item of rich.items) {
    lines.push(`  ${item.blacklisted ? '⚠ ' : ''}${item.title} — ${item.subtitle}.`);
  }
  lines.push(moreNote(rows.length).replace(/^ — /, ''));
  return {
    status: 'ok',
    answer: lines.filter((l) => l.length > 0).join('\n'),
    sources: [`ملاحظات الضيوف • «${keyword}»`],
    rich
  };
}

/**
 * «مين الموظف اللي اسمه مصطفى؟» — employees by name. The SELECT never
 * touches a salary column: a search answer can never leak one, for any
 * role that holds `hr.view` (manager, accountant, reception included).
 */
export async function searchEmployeesAnswer(
  db: Db,
  user: AuthUser,
  name: string
): Promise<SearchResult> {
  const pid = user.propertyId;
  const like = `%${escapeLike(name)}%`;
  const rows = await db
    .prepare(
      `SELECT employee_code, full_name, department, job_title, shift_name
       FROM employees
       WHERE property_id = ? AND lower(${normExpr('full_name')}) LIKE lower(?) ESCAPE '\\'
       ORDER BY full_name ASC LIMIT 5`
    )
    .all(pid, like) as Array<{
    employee_code: string;
    full_name: string;
    department: string;
    job_title: string;
    shift_name: string;
  }>;
  if (rows.length === 0) {
    return { status: 'not-found', message: `لم أجد موظفًا باسم «${name}».` };
  }
  const rich = emptyRich('employee', name, false);
  for (const r of rows) {
    rich.items.push({
      kind: 'employee',
      title: String(r.full_name || ''),
      subtitle: `${r.department || ''} — ${r.job_title || ''}${r.shift_name ? ` — وردية ${r.shift_name}` : ''}`,
      badge: String(r.employee_code || ''),
      route: 'hr_employees'
    });
  }
  rich.total = rows.length;
  const lines: string[] = [
    rows.length === 1 ? `وجدت موظفًا واحدًا باسم «${name}»:` : `وجدت ${rows.length} موظفين باسم «${name}»:`
  ];
  for (const item of rich.items) {
    lines.push(`  ${item.title} — ${item.subtitle}.`);
  }
  lines.push(moreNote(rows.length).replace(/^ — /, ''));
  return {
    status: 'ok',
    answer: lines.filter((l) => l.length > 0).join('\n'),
    sources: [`الموظفون • «${name}»`],
    rich
  };
}
