import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency, storedRateOrNull } from './fxService.ts';
import { getBookingFinancialSummary, getAvailableRooms } from './reservationService.ts';
import { getGuestCreditBalance } from './guestCreditService.ts';
import {
  findGuestCandidates,
  canSeeGuestCrm,
  guestCrmSeeAll,
  vipLabel,
  type GuestCandidate
} from './guestCrmAssistantService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { roundMoney } from '../utils/crypto.ts';

/**
 * Guest folio (wave-2 item 2) — read-only answers from the SAME live
 * sources as the booking card / folio (GET /api/reservations/:id):
 * - Folio explanation: POSTED folio_charges (the card's own rows) +
 *   `getBookingFinancialSummary` (the card's own totals) + the booking's
 *   payments (the card's own rows). Numbers match the card exactly.
 * - Why-due: the same figures, explained line by line — total, approved
 *   paid, credit spend, official due, pending, collectable due.
 * - Free-upgrade suggestion: the wizard's own `getAvailableRooms` for
 *   the stay dates — a better room that is actually free. SUGGESTION
 *   ONLY: the assistant never changes a booking, never moves a guest.
 * - Preferences: `guests.preferences_json` + open PREFERENCE notes
 *   (the CRM's own sources) + open REQUEST notes + visit history.
 *
 * Rules (same as the rest of the system):
 * - Pending never counts as confirmed/collected money. On the guest's
 *   account it DOES reduce the collectable due (guestDue = total −
 *   approved − pending) and is shown as its own «بانتظار التأكيد»
 *   section — the pay button must never be offered to collect it again.
 * - Guest credit is shown separately, never mixed into revenue; a
 *   folio spend settles a charge already in the folio.
 * - Base currency from settings; FX at the latest STORED rate only,
 *   never 1:1; a currency with no stored rate is excluded and named.
 * - Salaries NEVER appear (the folio has none — asserted in tests).
 * - Blacklisted guests: the warning comes first, in every answer.
 * - Permissions mirror guest CRM: gate `guests.view`; see-all via
 *   `approvals.view` (manager). Without see-all, a guest/booking is
 *   visible only when the user created the booking, and the answer
 *   says «حجوزاتك فقط». A booking the user did not create is simply
 *   «not found» — no leak of another receptionist's guests or figures.
 */

export function canSeeGuestFolio(user: AuthUser): boolean {
  return canSeeGuestCrm(user);
}

function folioSeeAll(user: AuthUser): boolean {
  return guestCrmSeeAll(user);
}

/** Local money formatter — same shape as assistantService.fmtMoney. */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

const CHARGE_TYPE_AR: Record<string, string> = {
  ROOM: 'إقامة',
  BUFFET: 'بوفيه',
  POS: 'نقاط بيع',
  LAUNDRY: 'غسيل',
  TOUR: 'جولات',
  EXTRA: 'إضافي',
  ADJUSTMENT: 'تعديل',
  CANCELLATION_FEE: 'رسوم إلغاء'
};

const PAYMENT_METHOD_AR: Record<string, string> = {
  CASH: 'نقدي',
  CARD: 'بطاقة',
  WALLET: 'محفظة إلكترونية',
  E_WALLET: 'محفظة إلكترونية',
  INSTAPAY: 'إنستاباي',
  BANK_TRANSFER: 'تحويل بنكي',
  CHEQUE: 'شيك',
  FAWRY: 'فوري',
  CORPORATE_AR: 'ذمم شركات'
};

const PAYMENT_STATUS_AR: Record<string, string> = {
  APPROVED: 'معتمد',
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  REJECTED: 'مرفوض'
};

export interface FolioChargeRow {
  label: string;
  type: string;
  amount: number;
}

export interface FolioPaymentRow {
  methodLabel: string;
  statusLabel: string;
  status: string;
  direction: string;
  amount: number;
  createdAt: string;
}

export interface FolioUpgradeCandidate {
  roomNumber: string;
  typeNameAr: string;
  nightlyRate: number;
  capacity: number;
  diffPerNight: number;
  diffTotal: number;
}

export interface FolioPreferenceRow {
  label: string;
  value: string;
  source: 'field' | 'note' | 'request';
}

export interface FolioRich {
  kind: 'folio';
  section: 'explain' | 'why_due' | 'upgrade' | 'preferences';
  guestId: number;
  guestCode: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  vipLevel: string;
  vipLabel: string;
  vipReason: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  roomNumber: string | null;
  bookingNumber: string;
  bookingStatus: string;
  currency: string;
  baseCurrency: string;
  checkIn: string | null;
  checkOut: string | null;
  checkInLabel: string;
  checkOutLabel: string;
  ownOnly: boolean;
  /** explain / why_due: POSTED folio charge lines (chronological). */
  chargeRows: FolioChargeRow[];
  chargesTruncated: number;
  roomTotal: number;
  halfDayTotal: number;
  servicesTotal: number;
  taxTotal: number;
  serviceTotal: number;
  cityTaxTotal: number;
  grossTotal: number;
  discountAmount: number;
  totalAmount: number;
  payments: FolioPaymentRow[];
  approvedPaid: number;
  pendingAmount: number;
  creditSpendApproved: number;
  creditSpendPending: number;
  creditBalance: number;
  creditAvailable: number;
  pendingTopUp: number;
  officialDue: number;
  guestDue: number;
  pendingCoveredDue: number;
  overpayment: number;
  isChannelCollected: boolean;
  channelNameAr: string | null;
  legacyFxUnknown: boolean;
  legacyFxCurrencies: string[];
  /** upgrade: the guest's current room + better free rooms. */
  currentRoom: { roomNumber: string; typeNameAr: string; nightlyRate: number } | null;
  nights: number;
  candidates: FolioUpgradeCandidate[];
  noUpgradeReason: string | null;
  /** preferences: recorded preferences + open notes + history. */
  preferences: FolioPreferenceRow[];
  visits: number;
  lastVisitLabel: string;
  openComplaintsCount: number;
  notes: string[];
}

export type FolioResult =
  | { status: 'ok'; answer: string; sources: string[]; rich: FolioRich }
  | { status: 'not-found'; message: string }
  | {
      status: 'ambiguous';
      candidates: Array<{ id: number; code: string; name: string; nameAr: string; phone: string }>;
    };

interface FolioTarget {
  bookingId: number;
  bookingNumber: string;
  bookingStatus: string;
  currency: string;
  guestId: number;
  stayId: number | null;
  roomNumber: string | null;
  checkIn: string | null;
  checkOut: string | null;
  stayStatus: string | null;
  collectionMode: string | null;
  ownOnly: boolean;
}

function emptyRich(
  section: FolioRich['section'],
  target: FolioTarget,
  guest: {
    guest_code: string;
    full_name: string;
    full_name_ar: string;
    phone: string;
    vip_level: string;
    vip_reason: string | null;
    is_blacklisted: number;
    blacklist_reason: string | null;
  },
  base: string
): FolioRich {
  return {
    kind: 'folio',
    section,
    guestId: Number(target.guestId),
    guestCode: String(guest.guest_code || ''),
    guestName: String(guest.full_name || ''),
    guestNameAr: String(guest.full_name_ar || ''),
    phone: String(guest.phone || ''),
    vipLevel: String(guest.vip_level || 'STANDARD'),
    vipLabel: vipLabel(String(guest.vip_level || 'STANDARD')),
    vipReason: String(guest.vip_reason || ''),
    isBlacklisted: Boolean(guest.is_blacklisted),
    blacklistReason: String(guest.blacklist_reason || ''),
    roomNumber: target.roomNumber,
    bookingNumber: String(target.bookingNumber || ''),
    bookingStatus: String(target.bookingStatus || ''),
    currency: String(target.currency || base),
    baseCurrency: base,
    checkIn: target.checkIn,
    checkOut: target.checkOut,
    checkInLabel: target.checkIn ? formatDateAr(target.checkIn) : '—',
    checkOutLabel: target.checkOut ? formatDateAr(target.checkOut) : '—',
    ownOnly: target.ownOnly,
    chargeRows: [],
    chargesTruncated: 0,
    roomTotal: 0,
    halfDayTotal: 0,
    servicesTotal: 0,
    taxTotal: 0,
    serviceTotal: 0,
    cityTaxTotal: 0,
    grossTotal: 0,
    discountAmount: 0,
    totalAmount: 0,
    payments: [],
    approvedPaid: 0,
    pendingAmount: 0,
    creditSpendApproved: 0,
    creditSpendPending: 0,
    creditBalance: 0,
    creditAvailable: 0,
    pendingTopUp: 0,
    officialDue: 0,
    guestDue: 0,
    pendingCoveredDue: 0,
    overpayment: 0,
    isChannelCollected: false,
    channelNameAr: null,
    legacyFxUnknown: false,
    legacyFxCurrencies: [],
    currentRoom: null,
    nights: 0,
    candidates: [],
    noUpgradeReason: null,
    preferences: [],
    visits: 0,
    lastVisitLabel: '—',
    openComplaintsCount: 0,
    notes: []
  };
}

interface GuestRow {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
  vip_level: string;
  vip_reason: string | null;
  is_blacklisted: number;
  blacklist_reason: string | null;
  preferences_json: string | null;
}

async function loadGuest(db: Db, pid: number, guestId: number): Promise<GuestRow | null> {
  const row = await db
    .prepare(
      `SELECT id, guest_code, full_name, full_name_ar, phone, vip_level, vip_reason,
              is_blacklisted, blacklist_reason, preferences_json
       FROM guests WHERE id = ? AND property_id = ? AND merged_into_guest_id IS NULL`
    )
    .get(guestId, pid) as GuestRow | undefined;
  return row || null;
}

/**
 * Resolve the folio target: a booking (with its primary guest and its
 * current/recent stay) from a BK number, a room number, or a guest name.
 * Own-only users see only bookings they created — anything else is
 * «not found», never a leak.
 */
export async function resolveFolioTarget(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<{ status: 'ok'; target: FolioTarget } | { status: 'not-found'; message: string } | { status: 'ambiguous'; candidates: GuestCandidate[] }> {
  const pid = user.propertyId;
  const seeAll = folioSeeAll(user);
  const userId = user.id;

  const buildTarget = async (bookingId: number): Promise<FolioTarget | null> => {
    const b = await db
      .prepare(
        `SELECT b.id, b.booking_number, b.status, b.currency, b.primary_guest_id, b.created_by
         FROM bookings b WHERE b.id = ? AND b.property_id = ? AND b.status NOT IN ('CANCELLED','NO_SHOW')`
      )
      .get(bookingId, pid) as
      | { id: number; booking_number: string; status: string; currency: string; primary_guest_id: number; created_by: number }
      | undefined;
    if (!b) return null;
    if (!seeAll && Number(b.created_by) !== userId) return null;
    // Current stay first (CHECKED_IN, then CONFIRMED), else the most
    // recent stay — the folio to explain is the stay the guest is on.
    const stay = await db
      .prepare(
        `SELECT s.id, s.room_id, s.check_in_date, s.check_out_date, s.status, s.collection_mode,
                r.room_number
         FROM stays s JOIN rooms r ON r.id = s.room_id
         WHERE s.booking_id = ? AND s.status NOT IN ('CANCELLED','NO_SHOW')
         ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0 WHEN s.status = 'CONFIRMED' THEN 1 ELSE 2 END,
                  s.check_in_date DESC LIMIT 1`
      )
      .get(bookingId) as
      | { id: number; room_id: number; check_in_date: string; check_out_date: string; status: string; collection_mode: string | null; room_number: string }
      | undefined;
    return {
      bookingId: Number(b.id),
      bookingNumber: String(b.booking_number || ''),
      bookingStatus: String(b.status || ''),
      currency: String(b.currency || ''),
      guestId: Number(b.primary_guest_id),
      stayId: stay ? Number(stay.id) : null,
      roomNumber: stay ? String(stay.room_number || '') : null,
      checkIn: stay ? String(stay.check_in_date || '') : null,
      checkOut: stay ? String(stay.check_out_date || '') : null,
      stayStatus: stay ? String(stay.status || '') : null,
      collectionMode: stay ? (stay.collection_mode ? String(stay.collection_mode) : null) : null,
      ownOnly: !seeAll
    };
  };

  if (opts.bookingNumber) {
    const row = await db
      .prepare('SELECT id FROM bookings WHERE property_id = ? AND UPPER(booking_number) = ?')
      .get(pid, String(opts.bookingNumber).toUpperCase()) as { id: number } | undefined;
    if (!row) return { status: 'not-found', message: `لم أجد حجزًا برقم ${opts.bookingNumber}.` };
    const target = await buildTarget(Number(row.id));
    if (!target) return { status: 'not-found', message: `لم أجد حجزًا برقم ${opts.bookingNumber}.` };
    return { status: 'ok', target };
  }

  if (opts.roomNumber) {
    const row = await db
      .prepare(
        `SELECT b.id AS booking_id
         FROM stays s
         JOIN rooms r ON r.id = s.room_id
         JOIN bookings b ON b.id = s.booking_id
         WHERE s.property_id = ? AND r.room_number = ? AND s.status IN ('CHECKED_IN','CONFIRMED')
           AND b.status NOT IN ('CANCELLED','NO_SHOW')
         ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0 ELSE 1 END, s.check_in_date DESC
         LIMIT 1`
      )
      .get(pid, opts.roomNumber) as { booking_id: number } | undefined;
    if (!row) return { status: 'not-found', message: `لم أجد ضيفًا مقيمًا في غرفة ${opts.roomNumber} حاليًا.` };
    const target = await buildTarget(Number(row.booking_id));
    if (!target) return { status: 'not-found', message: `لم أجد ضيفًا مقيمًا في غرفة ${opts.roomNumber} حاليًا.` };
    return { status: 'ok', target };
  }

  const q = String(opts.query || '').trim();
  if (!q) return { status: 'not-found', message: 'حدد الضيف باسمه أو برقم غرفته أو برقم الحجز.' };
  const candidates = await findGuestCandidates(db, pid, q, seeAll, userId);
  if (candidates.length === 0) return { status: 'not-found', message: `لم أجد ضيفًا باسم «${q}».` };
  let guestId: number | null = null;
  if (candidates.length > 1) {
    const exact = candidates.filter(
      (c) => c.name.toLowerCase() === q.toLowerCase() || c.nameAr === q
    );
    if (exact.length === 1) {
      guestId = exact[0].id;
    } else {
      return { status: 'ambiguous', candidates };
    }
  } else {
    guestId = candidates[0].id;
  }
  // The guest's booking: an active one first (CHECKED_IN, then
  // CONFIRMED), else the most recent. Own-only: only bookings the
  // user created — the guest is findable only through those anyway.
  const scope = seeAll ? '' : 'AND b.created_by = ?';
  const params: Array<number | string> = [pid, guestId];
  if (!seeAll) params.push(userId);
  const bk = await db
    .prepare(
      `SELECT b.id FROM bookings b
       WHERE b.property_id = ? AND b.primary_guest_id = ? AND b.status NOT IN ('CANCELLED','NO_SHOW') ${scope}
       ORDER BY EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = b.id AND s.status = 'CHECKED_IN') DESC,
                EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = b.id AND s.status = 'CONFIRMED') DESC,
                b.id DESC LIMIT 1`
    )
    .get(...params) as { id: number } | undefined;
  if (!bk) return { status: 'not-found', message: `الضيف «${q}» ليس له أي حجز — أو أن حجوزاته ليست من حجوزاتك.` };
  const target = await buildTarget(Number(bk.id));
  if (!target) return { status: 'not-found', message: `الضيف «${q}» ليس له أي حجز — أو أن حجوزاته ليست من حجوزاتك.` };
  return { status: 'ok', target };
}

/** Fill a rich view with the folio figures from getBookingFinancialSummary (the booking card's own totals). */
async function fillFolioFigures(
  db: Db,
  pid: number,
  rich: FolioRich,
  target: FolioTarget
): Promise<{ fin: Awaited<ReturnType<typeof getBookingFinancialSummary>>; chargeRows: FolioChargeRow[]; chargesTruncated: number; payments: FolioPaymentRow[] }> {
  const fin = await getBookingFinancialSummary(db, target.bookingId);
  const base = rich.baseCurrency;
  const bookingCur = String(fin.currency || target.currency || base);

  // Charge lines — the booking detail endpoint's own rows (POSTED only,
  // so the lines reconcile with the summary totals exactly).
  const chargeAll = await db
    .prepare(
      `SELECT charge_type, description, total_amount FROM folio_charges
       WHERE booking_id = ? AND status = 'POSTED' ORDER BY created_at ASC, id ASC`
    )
    .all(target.bookingId) as Array<{ charge_type: string; description: string | null; total_amount: number }>;
  const chargeRows: FolioChargeRow[] = chargeAll.slice(0, 8).map((c) => ({
    label: String(c.description || '').trim() || (CHARGE_TYPE_AR[String(c.charge_type)] || String(c.charge_type)),
    type: CHARGE_TYPE_AR[String(c.charge_type)] || String(c.charge_type),
    amount: roundMoney(Number(c.total_amount || 0))
  }));
  const chargesTruncated = Math.max(0, chargeAll.length - chargeRows.length);

  // Payments — the booking detail endpoint's own rows. Amounts in the
  // BOOKING currency, with the same frozen/legacy rule as the summary
  // (never 1:1, never a guessed conversion).
  const legacyRate = await storedRateOrNull(db, pid, base, bookingCur);
  const payRows = await db
    .prepare(
      `SELECT payment_method, status, direction, currency, created_at,
              COALESCE(amount_booking_currency,
                       CASE WHEN currency = ? THEN COALESCE(original_amount, amount)
                            ELSE round(amount * (? * 1.0), 2) END) AS amount_booking
       FROM payments WHERE booking_id = ? ORDER BY created_at DESC, id DESC`
    )
    .all(bookingCur, legacyRate, target.bookingId) as Array<{
    payment_method: string;
    status: string;
    direction: string;
    currency: string;
    created_at: string;
    amount_booking: number | null;
  }>;
  const payments: FolioPaymentRow[] = payRows.map((p) => {
    const signed = (Number(p.amount_booking) || 0) * (String(p.direction) === 'REFUND' ? -1 : 1);
    return {
      methodLabel: PAYMENT_METHOD_AR[String(p.payment_method)] || String(p.payment_method || ''),
      statusLabel: PAYMENT_STATUS_AR[String(p.status)] || String(p.status || ''),
      status: String(p.status || ''),
      direction: String(p.direction || ''),
      amount: roundMoney(signed),
      createdAt: String(p.created_at || '')
    };
  });

  rich.chargeRows = chargeRows;
  rich.chargesTruncated = chargesTruncated;
  rich.roomTotal = roundMoney(Number(fin.roomTotal || 0));
  rich.halfDayTotal = roundMoney(Number(fin.halfDayTotal || 0));
  rich.servicesTotal = roundMoney(Number(fin.servicesTotal || 0));
  rich.taxTotal = roundMoney(Number(fin.taxAmount || 0));
  rich.serviceTotal = roundMoney(Number(fin.serviceChargeAmount || 0));
  rich.cityTaxTotal = roundMoney(Number(fin.cityTaxAmount || 0));
  rich.grossTotal = roundMoney(Number(fin.grossTotal || 0));
  rich.discountAmount = roundMoney(Number(fin.discountAmount || 0));
  rich.totalAmount = roundMoney(Number(fin.totalAmount || 0));
  rich.payments = payments;
  rich.approvedPaid = roundMoney(Number(fin.netCollected || 0));
  rich.pendingAmount = roundMoney(Number(fin.pendingApprovalAmount || 0));
  rich.creditSpendApproved = roundMoney(Number(fin.creditSpendApproved || 0));
  rich.creditSpendPending = roundMoney(Number(fin.creditSpendPending || 0));
  rich.officialDue = roundMoney(Number(fin.balanceDue || 0));
  rich.guestDue = roundMoney(Number(fin.guestDue || 0));
  rich.pendingCoveredDue = roundMoney(Number(fin.pendingCoveredDue || 0));
  rich.overpayment = roundMoney(Number(fin.overpayment || 0));
  rich.legacyFxUnknown = Boolean(fin.legacyFxUnknown);
  rich.legacyFxCurrencies = Array.isArray(fin.legacyFxCurrencies) ? [...fin.legacyFxCurrencies] : [];

  // Channel-collected stay: the room money is the channel's, never the
  // guest's — say so plainly instead of showing a guest due for it.
  if (target.collectionMode === 'CHANNEL_COLLECTED') {
    rich.isChannelCollected = true;
    const ch = await db
      .prepare(
        `SELECT ch.name_ar FROM stays s
         JOIN bookings b ON b.id = s.booking_id
         LEFT JOIN channels ch ON ch.booking_source_id = b.booking_source_id AND ch.property_id = b.property_id
         WHERE s.id = ?`
      )
      .get(target.stayId ?? -1) as { name_ar: string | null } | undefined;
    rich.channelNameAr = ch?.name_ar ? String(ch.name_ar) : 'القناة';
  }

  // Guest credit balance (base currency) — the booking card's own
  // source, shown separately from revenue and from the folio due.
  const credit = await getGuestCreditBalance(db, pid, target.guestId);
  rich.creditBalance = roundMoney(Number(credit.balance || 0));
  rich.creditAvailable = roundMoney(Number(credit.available || 0));
  rich.pendingTopUp = roundMoney(Number(credit.pendingTopUp || 0));

  return { fin, chargeRows, chargesTruncated, payments };
}

/** Blacklist warning — first line of every folio answer, never missed. */
function blacklistLine(rich: FolioRich): string | null {
  if (!rich.isBlacklisted) return null;
  return `⚠ تحذير: هذا الضيف في القائمة السوداء — السبب: ${rich.blacklistReason || 'بدون سبب مسجل — راجع المدير'}.`;
}

function folioHeader(rich: FolioRich): string {
  const ownPart = rich.ownOnly ? ' (حجوزاتك فقط)' : '';
  const stayPart = rich.roomNumber
    ? ` — غرفة ${rich.roomNumber} (${rich.checkInLabel} → ${rich.checkOutLabel})`
    : '';
  return `فاتورة ${rich.guestNameAr || rich.guestName} (${rich.guestCode})${stayPart} — الحجز ${rich.bookingNumber}${ownPart}:`;
}

function folioTotalsLines(rich: FolioRich): string[] {
  const cur = rich.currency;
  const lines: string[] = [];
  const parts: string[] = [];
  if (rich.roomTotal > 0.005) parts.push(`إقامة ${fmtMoney(rich.roomTotal, cur)}`);
  if (rich.halfDayTotal > 0.005) parts.push(`نصف يوم ${fmtMoney(rich.halfDayTotal, cur)}`);
  if (rich.servicesTotal > 0.005) parts.push(`خدمات (بوفيه/غسيل/جولات) ${fmtMoney(rich.servicesTotal, cur)}`);
  if (rich.taxTotal > 0.005) parts.push(`ضريبة ${fmtMoney(rich.taxTotal, cur)}`);
  if (rich.serviceTotal > 0.005) parts.push(`رسوم خدمة ${fmtMoney(rich.serviceTotal, cur)}`);
  if (rich.cityTaxTotal > 0.005) parts.push(`ضريبة مدينة ${fmtMoney(rich.cityTaxTotal, cur)}`);
  lines.push(
    parts.length > 0
      ? `الإجمالي ${fmtMoney(rich.totalAmount, cur)} — ${parts.join(' + ')}${rich.discountAmount > 0.005 ? ` − خصم ${fmtMoney(rich.discountAmount, cur)}` : ''}.`
      : `لا توجد رسوم مسجلة على هذه الفاتورة بعد — الإجمالي 0.`
  );
  lines.push(
    `المدفوع المعتمد ${fmtMoney(rich.approvedPaid, cur)}${rich.creditSpendApproved > 0.005 ? ` + رصيد دائن مستخدم ${fmtMoney(rich.creditSpendApproved, cur)}` : ''} — المستحق الرسمي ${fmtMoney(rich.officialDue, cur)}.`
  );
  if (rich.pendingAmount > 0.005) {
    lines.push(
      `معلّق بانتظار الاعتماد ${fmtMoney(rich.pendingAmount, cur)} — لا يُحسب مدفوعًا رسميًا، لكنه يُنقص ما يُحصَّل من الضيف (المغطى منه ${fmtMoney(rich.pendingCoveredDue, cur)}).`
    );
  }
  if (rich.creditSpendPending > 0.005) {
    lines.push(`رصيد دائن معلّق بانتظار الاعتماد ${fmtMoney(rich.creditSpendPending, cur)} — لا يُنقص المستحق الرسمي.`);
  }
  lines.push(`المتبقي القابل للتحصيل من الضيف: ${fmtMoney(rich.guestDue, cur)}.`);
  if (rich.creditBalance > 0.005) {
    lines.push(`رصيد دائن له (منفصل عن الفاتورة): ${fmtMoney(rich.creditBalance, rich.baseCurrency)} بالعملة الأساسية.`);
  }
  if (rich.pendingTopUp > 0.005) {
    lines.push(`رصيد دائن معلّق بانتظار الاعتماد ${fmtMoney(rich.pendingTopUp, rich.baseCurrency)} بالعملة الأساسية — لا يُستخدم قبل الاعتماد.`);
  }
  if (rich.overpayment > 0.005) {
    lines.push(`وفيه زيادة مدفوعة ${fmtMoney(rich.overpayment, cur)} تحوّلت لرصيد دائن للضيف (لا تُحسب إيرادًا).`);
  }
  if (rich.isChannelCollected) {
    lines.push(`تنبيه: هذا الحجز تحصيله من ${rich.channelNameAr || 'القناة'} — الضيف لا يدفع الإقامة، والمستحق على القناة لا على الضيف.`);
  }
  if (rich.legacyFxUnknown) {
    lines.push(`تنبيه: دفعات بعملة ${rich.legacyFxCurrencies.join('، ')} بلا سعر صرف محفوظ — لم تدخل في المدفوع، والمستحق قد يكون أعلى من الحقيقي.`);
  }
  return lines;
}

/**
 * «اشرح فاتورة ضيف غرفة 101» — full folio breakdown from the booking
 * card's own sources. Returns null when the caller may not see guests
 * at all — the handler refuses then.
 */
export async function getFolioExplainAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<FolioResult | null> {
  if (!canSeeGuestFolio(user)) return null;
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const resolved = await resolveFolioTarget(db, user, opts);
  if (resolved.status !== 'ok') {
    return resolved.status === 'ambiguous'
      ? { status: 'ambiguous', candidates: resolved.candidates }
      : { status: 'not-found', message: resolved.message };
  }
  const target = resolved.target;
  const guest = await loadGuest(db, pid, target.guestId);
  if (!guest) return { status: 'not-found', message: 'لم أجد ملف الضيف.' };
  const rich = emptyRich('explain', target, guest, base);
  await fillFolioFigures(db, pid, rich, target);
  const lines: string[] = [];
  const warn = blacklistLine(rich);
  if (warn) lines.push(warn);
  lines.push(folioHeader(rich));
  if (rich.chargeRows.length > 0) {
    lines.push(
      'الرسوم: ' +
        rich.chargeRows.map((c) => `${c.label} ${fmtMoney(c.amount, rich.currency)}`).join('، ') +
        (rich.chargesTruncated > 0 ? ` — و${rich.chargesTruncated} رسوم أخرى في كشف الحساب.` : '')
    );
  }
  lines.push(...folioTotalsLines(rich));
  if (rich.payments.length > 0) {
    lines.push(
      'الدفعات: ' +
        rich.payments
          .slice(0, 5)
          .map((p) => `${p.methodLabel} ${fmtMoney(p.amount, rich.currency)} (${p.statusLabel}${p.direction === 'REFUND' ? ' — استرداد' : ''})`)
          .join('، ') +
        (rich.payments.length > 5 ? ` — و${rich.payments.length - 5} دفعات أخرى.` : '')
    );
  } else {
    lines.push('لا توجد دفعات مسجلة على هذا الحجز بعد.');
  }
  return {
    status: 'ok',
    answer: lines.join('\n'),
    sources: [`كشف حساب الضيف • ${rich.bookingNumber}`],
    rich
  };
}

/**
 * «ليه الضيف ده عليه كذا؟» — the same figures, explained line by line
 * so the due is never a mystery number.
 */
export async function getFolioWhyDueAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<FolioResult | null> {
  if (!canSeeGuestFolio(user)) return null;
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const resolved = await resolveFolioTarget(db, user, opts);
  if (resolved.status !== 'ok') {
    return resolved.status === 'ambiguous'
      ? { status: 'ambiguous', candidates: resolved.candidates }
      : { status: 'not-found', message: resolved.message };
  }
  const target = resolved.target;
  const guest = await loadGuest(db, pid, target.guestId);
  if (!guest) return { status: 'not-found', message: 'لم أجد ملف الضيف.' };
  const rich = emptyRich('why_due', target, guest, base);
  await fillFolioFigures(db, pid, rich, target);
  const cur = rich.currency;
  const lines: string[] = [];
  const warn = blacklistLine(rich);
  if (warn) lines.push(warn);
  lines.push(folioHeader(rich));
  if (rich.guestDue <= 0.005) {
    lines.push(
      rich.overpayment > 0.005
        ? `عليه 0 — مدفوع بالكامل، وفيه زيادة ${fmtMoney(rich.overpayment, cur)} تحوّلت لرصيد دائن له.`
        : 'عليه 0 — مدفوع بالكامل.'
    );
    if (rich.pendingAmount > 0.005) {
      lines.push(`وفيه معلّق بانتظار الاعتماد ${fmtMoney(rich.pendingAmount, cur)} لا يُحسب مدفوعًا رسميًا.`);
    }
  } else {
    lines.push(`عليه ${fmtMoney(rich.guestDue, cur)} — والسبب سطرًا سطرًا:`);
    lines.push(...folioTotalsLines(rich));
  }
  if (rich.isChannelCollected) {
    lines.push(`تذكير: الإقامة في هذا الحجز على ${rich.channelNameAr || 'القناة'} — المتبقي أعلاه خدمات وإضافات فقط، لا إقامة.`);
  }
  return {
    status: 'ok',
    answer: lines.join('\n'),
    sources: [`كشف حساب الضيف • ${rich.bookingNumber}`],
    rich
  };
}

/**
 * «اقترح ترقية مجانية لضيف غرفة 101» — SUGGESTION ONLY. A better room
 * that is actually free for the stay dates (the wizard's own
 * getAvailableRooms, own stay excluded), ranked cheapest-better first.
 * «Better» = a higher effective nightly rate (override ?? type base),
 * or the same rate with a bigger capacity. Suite component rooms are
 * never upgrade targets (they are parts of a suite, not standalone
 * rooms), and a room that is dirty / being cleaned is not «actually
 * free» for an immediate move. The guest pays nothing extra — the
 * forgone difference is stated so the manager knows what the hotel
 * gives away. The assistant never moves anyone; the change happens
 * from the Reservations page.
 */
export async function getFolioUpgradeAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<FolioResult | null> {
  if (!canSeeGuestFolio(user)) return null;
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const resolved = await resolveFolioTarget(db, user, opts);
  if (resolved.status !== 'ok') {
    return resolved.status === 'ambiguous'
      ? { status: 'ambiguous', candidates: resolved.candidates }
      : { status: 'not-found', message: resolved.message };
  }
  const target = resolved.target;
  const guest = await loadGuest(db, pid, target.guestId);
  if (!guest) return { status: 'not-found', message: 'لم أجد ملف الضيف.' };
  const rich = emptyRich('upgrade', target, guest, base);
  const lines: string[] = [];
  const warn = blacklistLine(rich);
  if (warn) lines.push(warn);
  lines.push(folioHeader(rich));

  if (!target.stayId || !target.checkIn || !target.checkOut || (target.stayStatus !== 'CHECKED_IN' && target.stayStatus !== 'CONFIRMED')) {
    rich.noUpgradeReason = 'لا توجد إقامة حالية للترقية — الضيف ليس مقيمًا ولا واصلًا بعد (أو أن إقامته انتهت).';
    lines.push(rich.noUpgradeReason);
    return { status: 'ok', answer: lines.join('\n'), sources: [`كشف حساب الضيف • ${rich.bookingNumber}`], rich };
  }

  // The current room + its effective nightly rate (override ?? type base).
  const current = await db
    .prepare(
      `SELECT r.id AS room_id, r.room_number, r.base_rate_override, rt.name_ar AS type_name,
              COALESCE(r.base_rate_override, rt.base_rate) AS nightly_rate, rt.max_adults
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN room_types rt ON rt.id = s.room_type_id
       WHERE s.id = ?`
    )
    .get(target.stayId) as
    | { room_id: number; room_number: string; base_rate_override: number | null; type_name: string; nightly_rate: number; max_adults: number }
    | undefined;
  if (!current) {
    rich.noUpgradeReason = 'لم أجد بيانات الغرفة الحالية للترقية.';
    lines.push(rich.noUpgradeReason);
    return { status: 'ok', answer: lines.join('\n'), sources: [`كشف حساب الضيف • ${rich.bookingNumber}`], rich };
  }
  const currentRate = roundMoney(Number(current.nightly_rate || 0));
  const currentCapacity = Number(current.max_adults || 0);
  rich.currentRoom = {
    roomNumber: String(current.room_number || ''),
    typeNameAr: String(current.type_name || ''),
    nightlyRate: currentRate
  };
  const nights = Math.max(
    1,
    Math.round(
      (new Date(`${target.checkOut}T12:00:00`).getTime() - new Date(`${target.checkIn}T12:00:00`).getTime()) / 86400000
    )
  );
  rich.nights = nights;

  // Free rooms for the stay dates (the wizard's own source), own stay
  // excluded so the guest's own room does not count as free.
  const free = await getAvailableRooms(db, pid, target.checkIn, target.checkOut, undefined, target.stayId) as Array<Record<string, unknown>>;
  const candidates: FolioUpgradeCandidate[] = [];
  for (const r of free) {
    if (Number(r.id) === Number(current.room_id)) continue;
    if (r.suite_id !== null && r.suite_id !== undefined) continue; // suite component — not a standalone upgrade
    const hkStatus = String(r.hk_status || '');
    if (!['CLEAN', 'READY', 'INSPECTED'].includes(hkStatus)) continue; // dirty / cleaning is not actually free now
    const rate = roundMoney(Number((r.base_rate_override as number | null) ?? r.base_rate ?? 0));
    const capacity = Number(r.max_adults ?? 0);
    const better = rate > currentRate || (rate === currentRate && capacity > currentCapacity);
    if (!better) continue;
    const diffPerNight = roundMoney(rate - currentRate);
    candidates.push({
      roomNumber: String(r.room_number || ''),
      typeNameAr: String(r.room_type_name_ar || ''),
      nightlyRate: rate,
      capacity,
      diffPerNight,
      diffTotal: roundMoney(diffPerNight * nights)
    });
  }
  candidates.sort((a, b) => a.nightlyRate - b.nightlyRate || b.capacity - a.capacity);
  // One candidate per room type (cheapest room of each better type) —
  // three DLX rooms in a row would say nothing new; the manager wants
  // to see the DLX step and the suite step.
  const seenTypes = new Set<string>();
  rich.candidates = candidates
    .filter((c) => {
      if (seenTypes.has(c.typeNameAr)) return false;
      seenTypes.add(c.typeNameAr);
      return true;
    })
    .slice(0, 3);

  if (rich.candidates.length === 0) {
    rich.noUpgradeReason = `غرفة ${rich.currentRoom.roomNumber} (${rich.currentRoom.typeNameAr}) بالفعل من أعلى الأنواع المتاحة في هذه التواريخ — مفيش غرفة أفضل فاضية للترقية.`;
    lines.push(rich.noUpgradeReason);
  } else {
    const vipNote = rich.vipLevel !== 'STANDARD' ? ` — ويناسب مستواه (${rich.vipLabel})` : '';
    lines.push(
      `اقتراح ترقية مجانية للضيف — الغرفة الحالية ${rich.currentRoom.roomNumber} (${rich.currentRoom.typeNameAr}) بسعر ${fmtMoney(currentRate, rich.currency)} لليلة${vipNote}:`
    );
    for (const c of rich.candidates) {
      lines.push(
        `• غرفة ${c.roomNumber} (${c.typeNameAr}) — ${fmtMoney(c.nightlyRate, rich.currency)} لليلة، الفرق ${fmtMoney(c.diffPerNight, rich.currency)} لليلة (${fmtMoney(c.diffTotal, rich.currency)} للإقامة كلها ${nights} ${nights === 1 ? 'ليلة' : 'ليالٍ'}) — مجانية للضيف، والفرق يتحمله الفندق كبادرة حسن نية.`
      );
    }
    lines.push('ده اقتراح بس — أنا ما بغيرش أي حجز. الترقية تتم من صفحة الحجوزات (تعديل الإقامة)، والفرق أعلاه هو ما يتنازل عنه الفندق إن مُنحت مجانًا.');
  }
  return {
    status: 'ok',
    answer: lines.join('\n'),
    sources: [`كشف حساب الضيف • ${rich.bookingNumber}`, `الإتاحة • ${rich.checkInLabel} → ${rich.checkOutLabel}`],
    rich
  };
}

/**
 * «إيه تفضيلات الضيف ده؟» — the recorded preferences (CRM's own
 * sources, ALL of them — not the CRM card's cap of 3) + open REQUEST
 * notes + visit history + open complaints count.
 */
export async function getFolioPreferencesAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<FolioResult | null> {
  if (!canSeeGuestFolio(user)) return null;
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const resolved = await resolveFolioTarget(db, user, opts);
  if (resolved.status !== 'ok') {
    return resolved.status === 'ambiguous'
      ? { status: 'ambiguous', candidates: resolved.candidates }
      : { status: 'not-found', message: resolved.message };
  }
  const target = resolved.target;
  const guest = await loadGuest(db, pid, target.guestId);
  if (!guest) return { status: 'not-found', message: 'لم أجد ملف الضيف.' };
  const rich = emptyRich('preferences', target, guest, base);

  // Preferences: the JSON field (all entries) + open PREFERENCE notes
  // (title + details) + open REQUEST notes.
  const preferences: FolioPreferenceRow[] = [];
  try {
    const pref = JSON.parse(String(guest.preferences_json || '{}')) as Record<string, unknown>;
    for (const [k, v] of Object.entries(pref)) {
      if (v === null || v === undefined || v === '') continue;
      preferences.push({ label: String(k), value: String(v), source: 'field' });
    }
  } catch {
    // A malformed preferences blob is ignored — notes below still answer.
  }
  const prefNotes = await db
    .prepare(
      `SELECT title, details FROM guest_notes
       WHERE guest_id = ? AND note_type = 'PREFERENCE' AND status IN ('OPEN','IN_PROGRESS')
       ORDER BY created_at DESC`
    )
    .all(target.guestId) as Array<{ title: string; details: string | null }>;
  for (const n of prefNotes) {
    const v = String(n.details || '').trim();
    preferences.push({ label: String(n.title || ''), value: v, source: 'note' });
  }
  const reqNotes = await db
    .prepare(
      `SELECT title, details FROM guest_notes
       WHERE guest_id = ? AND note_type = 'REQUEST' AND status IN ('OPEN','IN_PROGRESS')
       ORDER BY created_at DESC LIMIT 3`
    )
    .all(target.guestId) as Array<{ title: string; details: string | null }>;
  for (const n of reqNotes) {
    const v = String(n.details || '').trim();
    preferences.push({ label: String(n.title || ''), value: v, source: 'request' });
  }
  rich.preferences = preferences;

  // Visits + last visit — the guest page's own subqueries, same scope
  // as the CRM (own-only narrows to stays whose booking the user made).
  const seeAll = folioSeeAll(user);
  const scopeJoin = seeAll
    ? ''
    : `AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = s.booking_id AND b.created_by = ?)`;
  const scopeParams: Array<number> = seeAll ? [] : [user.id];
  const visitsRow = await db
    .prepare(
      `SELECT COUNT(*) AS n, MAX(s.check_in_date) AS last_visit
       FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
       WHERE sg.guest_id = ? AND s.property_id = ? ${scopeJoin}`
    )
    .get(target.guestId, pid, ...scopeParams) as { n: number; last_visit: string | null };
  rich.visits = Number(visitsRow.n || 0);
  rich.lastVisitLabel = visitsRow.last_visit ? formatDateAr(visitsRow.last_visit) : '—';

  const complaintCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS n FROM guest_notes
         WHERE guest_id = ? AND note_type = 'COMPLAINT' AND status IN ('OPEN','IN_PROGRESS')`
      )
      .get(target.guestId) as { n: number }
  ).n;
  rich.openComplaintsCount = Number(complaintCount || 0);

  const lines: string[] = [];
  const warn = blacklistLine(rich);
  if (warn) lines.push(warn);
  lines.push(folioHeader(rich));
  if (preferences.length > 0) {
    const shown = preferences.map((p) => {
      const src = p.source === 'request' ? ' (طلب مفتوح)' : p.source === 'note' ? ' (ملاحظة)' : '';
      return p.value ? `${p.label}: ${p.value}${src}` : `${p.label}${src}`;
    });
    lines.push(`التفضيلات: ${shown.join('، ')}.`);
  } else {
    lines.push('لا تفضيلات مسجلة لهذا الضيف — سجّلها من ملف الضيف في صفحة الضيوف.');
  }
  lines.push(
    rich.visits > 0
      ? `الزيارات: ${rich.visits} — آخر زيارة ${rich.lastVisitLabel}.`
      : 'بلا زيارات سابقة — ضيف جديد.'
  );
  if (rich.openComplaintsCount > 0) {
    lines.push(`تنبيه: فيه ${rich.openComplaintsCount} شكوى مفتوحة لهذا الضيف — راجعها قبل أي ترقية أو بادرة.`);
  }
  return {
    status: 'ok',
    answer: lines.join('\n'),
    sources: [`ملف الضيف • ${rich.guestCode}`],
    rich
  };
}
