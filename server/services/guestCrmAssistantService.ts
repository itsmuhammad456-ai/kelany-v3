import type { Db } from '../db/database.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency, storedRateOrNull } from './fxService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { getGuestCreditBalance } from './guestCreditService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { roundMoney } from '../utils/crypto.ts';


/**
 * Guest CRM for the Kelany assistant (read-only).
 *
 * «الضيف ده جه كام مرة؟» / «أحمد ده VIP؟» / «الضيف ده فيه مشكلة؟» —
 * one answer from live guest data: visits, last visit, total paid,
 * VIP / blacklist (with reasons), preferences, open complaints, open
 * balance, current stay.
 *
 * Every figure reuses the page's OWN source — never a parallel
 * definition that could drift:
 * - Visits + last visit: the item-16 subqueries of GET /api/guests —
 *   `COUNT(stays via stay_guests)` and `MAX(check_in_date)`.
 * - Money: `getBookingFinancialSummary` per PRIMARY booking (the same
 *   summary the booking card, the board and the collections service
 *   use). `netCollectedBase` / `pendingApprovalAmountBase` are already
 *   base currency; `guestDue` is converted to base at the latest
 *   STORED rate — a currency with no stored rate is EXCLUDED from the
 *   total and named (never 1:1). Pending never counts as collected.
 * - Guest credit: `getGuestCreditBalance` (the booking card's source).
 * - Preferences: `guests.preferences_json` + open PREFERENCE notes.
 * - Complaints: open COMPLAINT guest_notes — the «فيه مشكلة؟» answer.
 * - VIP / blacklist: `guests.vip_level` + `is_blacklisted` (migration
 *   002) and their reasons (migration 049).
 *
 * Permissions mirror the alerts/collections rules:
 * - Gate: `guests.view`. Without it the answer is refused.
 * - See-all: `approvals.view` (manager). Without it, a guest is
 *   visible only when they have a booking the user created, and
 *   visits/money are computed over ONLY the user's own bookings
 *   (the answer says «حجوزاتك فقط»). A guest with no own bookings
 *   is simply «not found» — no leak of another receptionist's
 *   bookings, totals, or guest list.
 * - Money aggregates over PRIMARY bookings only (the folio owner).
 *   Visits count every stay the guest is on (stay_guests), exactly
 *   like the guest page.
 *
 * The assistant executes nothing: answer + warning only. The
 * blacklist warning at check-in lives in the front-desk board /
 * reservations / calendar modals, not here.
 */

export interface GuestCrmStayItem {
  bookingNumber: string;
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  status: string;
}

export interface GuestCrmRich {
  kind: 'guest_crm';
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
  visits: number;
  lastVisit: string | null;
  lastVisitLabel: string;
  totalPaidBase: number;
  baseCurrency: string;
  openBalanceBase: number;
  pendingAmountBase: number;
  creditBalanceBase: number;
  unconvertedCurrencies: string[];
  preferences: string[];
  openComplaints: Array<{ title: string }>;
  openComplaintsCount: number;
  currentStay: { roomNumber: string; checkOut: string } | null;
  stays: GuestCrmStayItem[];
  ownOnly: boolean;
}

export type GuestCrmResult =
  | { status: 'ok'; rich: GuestCrmRich }
  | { status: 'not-found'; query: string }
  | {
      status: 'ambiguous';
      candidates: Array<{ id: number; code: string; name: string; nameAr: string; phone: string }>;
    };

export interface GuestCandidate {
  id: number;
  code: string;
  name: string;
  nameAr: string;
  phone: string;
}

/** The guest-CRM gate — the guest section. */
export function canSeeGuestCrm(user: AuthUser): boolean {
  return user.permissions.includes('guests.view');
}

/** Manager sees all guests; a receptionist sees only his own bookings' guests. */
export function guestCrmSeeAll(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

export function vipLabel(level: string): string {
  const v = String(level || 'STANDARD').toUpperCase();
  if (v === 'GOLD') return 'ذهبي';
  if (v === 'VIP') return 'VIP';
  if (v === 'STANDARD') return 'عادي';
  return v;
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

/**
 * Guest candidates by name / Arabic name / phone (same LIKE as
 * `findBookingsByGuestName` in the assistant). Own-only users see
 * only guests who have a booking they created (primary or stay guest)
 * — the disambiguation list must not leak other receptionists' guests.
 */
/** Arabic-letter normalisation for name matching (ى→ي، ة→ه، أ/إ/آ→ا). */
function normName(s: string): string {
  return (s || '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

export async function findGuestCandidates(db: Db, pid: number, query: string, seeAll: boolean, userId: number): Promise<GuestCandidate[]> {
  // The query arrives normalised (the extractor folds ى→ي, ة→ه) but the
  // stored names are raw — a guest called «نهى» would never match
  // «نهي» with a plain LIKE. Normalise both sides in SQL so a
  // normalised query matches the raw stored name (and vice versa).
  const like = `%${escapeLike(normName(query))}%`;
  const normExpr = (col: string) =>
    `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col}, 'ى', 'ي'), 'ة', 'ه'), 'أ', 'ا'), 'إ', 'ا'), 'آ', 'ا')`;
  const scope = seeAll
    ? ''
    : `AND EXISTS (
         SELECT 1 FROM bookings b
         WHERE b.property_id = g.property_id AND b.created_by = ?
           AND (b.primary_guest_id = g.id OR EXISTS (
             SELECT 1 FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
             WHERE s.booking_id = b.id AND sg.guest_id = g.id))
       )`;
  const params: Array<string | number> = [pid, like, like, like];
  if (!seeAll) params.push(userId);
  const rows = await db
    .prepare(
      `SELECT id, guest_code, full_name, full_name_ar, phone FROM guests g
       WHERE property_id = ? AND merged_into_guest_id IS NULL
         AND (lower(${normExpr('full_name')}) LIKE lower(?) ESCAPE '\\' OR lower(${normExpr('full_name_ar')}) LIKE lower(?) ESCAPE '\\' OR phone LIKE ? ESCAPE '\\')
         ${scope}
       ORDER BY id ASC LIMIT 5`
    )
    .all(...params) as Array<{ id: number; guest_code: string; full_name: string; full_name_ar: string; phone: string }>;
  return rows.map((r) => ({
    id: Number(r.id),
    code: String(r.guest_code || ''),
    name: String(r.full_name || ''),
    nameAr: String(r.full_name_ar || ''),
    phone: String(r.phone || '')
  }));
}

/** The primary guest of the active stay in a room (CHECKED_IN first, then CONFIRMED). */
async function findGuestByRoom(db: Db, pid: number, roomNumber: string): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT b.primary_guest_id AS guest_id
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND r.room_number = ? AND s.status IN ('CHECKED_IN','CONFIRMED')
         AND b.status NOT IN ('CANCELLED','NO_SHOW')
       ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0 ELSE 1 END, s.check_in_date DESC
       LIMIT 1`
    )
    .get(pid, roomNumber) as { guest_id: number } | undefined;
  return row ? Number(row.guest_id) : null;
}

async function buildGuestRich(db: Db, user: AuthUser, guestId: number, seeAll: boolean): Promise<GuestCrmRich | null> {
  const pid = user.propertyId;
  const guest = await db
    .prepare(
      `SELECT id, guest_code, full_name, full_name_ar, phone, vip_level, vip_reason,
              is_blacklisted, blacklist_reason, preferences_json
       FROM guests WHERE id = ? AND property_id = ? AND merged_into_guest_id IS NULL`
    )
    .get(guestId, pid) as GuestRow | undefined;
  if (!guest) return null;
  const baseCurrency = await getBaseCurrency(db, pid);
  const userId = user.id;

  // Visits + last visit — the item-16 subqueries of GET /api/guests,
  // verbatim. Own-only narrows to stays whose booking the user created.
  const scopeJoin = seeAll
    ? ''
    : `AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = s.booking_id AND b.created_by = ?)`;
  const scopeParams: Array<number> = seeAll ? [] : [userId];
  const visitsRow = await db
    .prepare(
      `SELECT COUNT(*) AS n,
              MAX(s.check_in_date) AS last_visit
       FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
       WHERE sg.guest_id = ? AND s.property_id = ? ${scopeJoin}`
    )
    .get(guestId, pid, ...scopeParams) as { n: number; last_visit: string | null };
  const visits = Number(visitsRow.n || 0);
  const lastVisit = visitsRow.last_visit ? String(visitsRow.last_visit) : null;

  // Money — primary bookings only (the folio owner), via the canonical
  // per-booking financial summary. Own-only: bookings the user created.
  const bookingRows = await db
    .prepare(
      `SELECT id, currency FROM bookings
       WHERE property_id = ? AND primary_guest_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')
       ${seeAll ? '' : 'AND created_by = ?'}
       ORDER BY id ASC`
    )
    .all(pid, guestId, ...scopeParams) as Array<{ id: number; currency: string }>;
  let totalPaidBase = 0;
  let pendingAmountBase = 0;
  let openBalanceBase = 0;
  const unconverted = new Set<string>();
  for (const b of bookingRows) {
    const fin = await getBookingFinancialSummary(db, Number(b.id));
    totalPaidBase = roundMoney(totalPaidBase + Number(fin.netCollectedBase || 0));
    pendingAmountBase = roundMoney(pendingAmountBase + Number(fin.pendingApprovalAmountBase || 0));
    const cur = String(fin.currency || b.currency || baseCurrency).toUpperCase();
    const due = Number(fin.guestDue || 0);
    if (!(due > 0)) continue;
    if (cur === baseCurrency.toUpperCase()) {
      openBalanceBase = roundMoney(openBalanceBase + due);
    } else {
      const rate = await storedRateOrNull(db, pid, cur, baseCurrency);
      if (rate === null) {
        unconverted.add(cur);
        continue;
      }
      openBalanceBase = roundMoney(openBalanceBase + roundMoney(due * rate));
    }
  }

  // Guest credit balance — the booking card's own source (base currency).
  const credit = await getGuestCreditBalance(db, pid, guestId);

  // Preferences: the JSON field (when filled) + open PREFERENCE notes.
  const preferences: string[] = [];
  try {
    const pref = JSON.parse(String(guest.preferences_json || '{}')) as Record<string, unknown>;
    for (const [k, v] of Object.entries(pref)) {
      if (v === null || v === undefined || v === '') continue;
      preferences.push(`${k}: ${String(v)}`);
      if (preferences.length >= 3) break;
    }
  } catch {
    // A malformed preferences blob is ignored — the notes below still answer.
  }
  if (preferences.length < 3) {
    const prefNotes = await db
      .prepare(
        `SELECT title FROM guest_notes
         WHERE guest_id = ? AND note_type = 'PREFERENCE' AND status IN ('OPEN','IN_PROGRESS')
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(guestId, 3 - preferences.length) as Array<{ title: string }>;
    for (const n of prefNotes) preferences.push(String(n.title || ''));
  }

  // Open complaints — the «فيه مشكلة؟» answer.
  const complaintRows = await db
    .prepare(
      `SELECT title FROM guest_notes
       WHERE guest_id = ? AND note_type = 'COMPLAINT' AND status IN ('OPEN','IN_PROGRESS')
       ORDER BY created_at DESC LIMIT 2`
    )
    .all(guestId) as Array<{ title: string }>;
  const complaintCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS n FROM guest_notes
         WHERE guest_id = ? AND note_type = 'COMPLAINT' AND status IN ('OPEN','IN_PROGRESS')`
      )
      .get(guestId) as { n: number }
  ).n;

  // Current stay (CHECKED_IN) + recent stays, same booking scope.
  const stayScope = seeAll
    ? ''
    : `AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = s.booking_id AND b.created_by = ?)`;
  const currentRow = await db
    .prepare(
      `SELECT r.room_number, s.check_out_date
       FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
       JOIN rooms r ON r.id = s.room_id
       WHERE sg.guest_id = ? AND s.property_id = ? AND s.status = 'CHECKED_IN' ${stayScope}
       ORDER BY s.check_in_date DESC LIMIT 1`
    )
    .get(guestId, pid, ...scopeParams) as { room_number: string; check_out_date: string } | undefined;
  const recentRows = await db
    .prepare(
      `SELECT b.booking_number, r.room_number, s.check_in_date, s.check_out_date, s.status
       FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE sg.guest_id = ? AND s.property_id = ? ${stayScope}
       ORDER BY s.check_in_date DESC LIMIT 3`
    )
    .all(guestId, pid, ...scopeParams) as Array<{
    booking_number: string;
    room_number: string;
    check_in_date: string;
    check_out_date: string;
    status: string;
  }>;

  const isBlacklisted = Number(guest.is_blacklisted || 0) === 1;
  return {
    kind: 'guest_crm',
    guestId: Number(guest.id),
    guestCode: String(guest.guest_code || ''),
    guestName: String(guest.full_name || ''),
    guestNameAr: String(guest.full_name_ar || ''),
    phone: String(guest.phone || ''),
    vipLevel: String(guest.vip_level || 'STANDARD'),
    vipLabel: vipLabel(String(guest.vip_level || 'STANDARD')),
    vipReason: String(guest.vip_reason || ''),
    isBlacklisted,
    blacklistReason: String(guest.blacklist_reason || ''),
    visits,
    lastVisit,
    lastVisitLabel: lastVisit ? formatDateAr(lastVisit) : '—',
    totalPaidBase: roundMoney(totalPaidBase),
    baseCurrency,
    openBalanceBase: roundMoney(openBalanceBase),
    pendingAmountBase: roundMoney(pendingAmountBase),
    creditBalanceBase: roundMoney(Number(credit.balance || 0)),
    unconvertedCurrencies: [...unconverted].sort(),
    preferences,
    openComplaints: complaintRows.map((c) => ({ title: String(c.title || '') })),
    openComplaintsCount: Number(complaintCount || 0),
    currentStay: currentRow
      ? { roomNumber: String(currentRow.room_number), checkOut: String(currentRow.check_out_date) }
      : null,
    stays: recentRows.map((s) => ({
      bookingNumber: String(s.booking_number),
      roomNumber: String(s.room_number),
      checkIn: String(s.check_in_date),
      checkOut: String(s.check_out_date),
      status: String(s.status)
    })),
    ownOnly: !seeAll
  };
}

/**
 * The guest-CRM answer. `query` is the extracted guest name/phone (or
 * empty), `roomNumber` resolves «ضيف الغرفة N». Returns null when the
 * caller may not see guests at all — the handler refuses then.
 */
export async function getGuestCrmAnswer(
  db: Db,
  user: AuthUser,
  query: string,
  roomNumber?: string
): Promise<GuestCrmResult | null> {
  if (!canSeeGuestCrm(user)) return null;
  const pid = user.propertyId;
  const seeAll = guestCrmSeeAll(user);
  if (roomNumber) {
    const guestId = await findGuestByRoom(db, pid, roomNumber);
    if (guestId === null) return { status: 'not-found', query: `غرفة ${roomNumber}` };
    const rich = await buildGuestRich(db, user, guestId, seeAll);
    if (!rich) return { status: 'not-found', query: `غرفة ${roomNumber}` };
    return { status: 'ok', rich };
  }
  const q = String(query || '').trim();
  if (!q) return { status: 'not-found', query: '' };
  const candidates = await findGuestCandidates(db, pid, q, seeAll, user.id);
  if (candidates.length === 0) return { status: 'not-found', query: q };
  if (candidates.length > 1) {
    // An exact full-name match wins over the disambiguation list.
    const exact = candidates.filter(
      (c) => c.name.toLowerCase() === q.toLowerCase() || c.nameAr === q
    );
    if (exact.length === 1) {
      const rich = await buildGuestRich(db, user, exact[0].id, seeAll);
      if (rich) return { status: 'ok', rich };
    }
    return { status: 'ambiguous', candidates };
  }
  const rich = await buildGuestRich(db, user, candidates[0].id, seeAll);
  if (!rich) return { status: 'not-found', query: q };
  return { status: 'ok', rich };
}
