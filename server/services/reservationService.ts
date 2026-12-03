import type { DatabaseSync } from 'node:sqlite';
import { addDaysISO, diffDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { emitNotification } from './notificationService.ts';
import { getAccountIdByRole, getCostCenterIdByCode, nextSequenceNumber, postJournalEntry, type JournalLineInput } from './accountingService.ts';
import { withTransaction } from '../db/connection.ts';
import { computeChannelMoney, findBlockingBlock, getChannelById, getChannelNightlyRate } from './channelService.ts';
import { getActiveCurrencies, getBaseCurrency, getHalfDayPercent, getSetting, halfDayAmount, storedRateOrNull, sumInBaseCurrency } from './fxService.ts';
import { getBookingPolicy, getTaxPolicy } from './settingsService.ts';
import { broadcastEvent } from '../ws.ts';

export class ReservationError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function validateDateRange(checkInDate: string, checkOutDate: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkInDate) || !/^\d{4}-\d{2}-\d{2}$/.test(checkOutDate)) {
    throw new ReservationError('INVALID_DATES', 'Dates must be in YYYY-MM-DD format');
  }
  const nights = diffDaysISO(checkInDate, checkOutDate);
  if (nights <= 0) {
    throw new ReservationError('INVALID_DATE_RANGE', 'Check-out date must be after check-in date');
  }
  return nights;
}

export type HalfDayMode = 'NONE' | 'BEFORE' | 'AFTER' | 'BOTH';

/**
 * Payment schedule (migration 034 — daily collection reminders).
 * FULL = pay everything (the old behaviour); DEPOSIT_BALANCE = deposit
 * now, balance at checkout; PER_DAY = one night's amount due each
 * morning, paid day by day. First-class on the booking: chosen in the
 * wizard, shown on the card, editable.
 */
export type PaymentSchedule = 'FULL' | 'DEPOSIT_BALANCE' | 'PER_DAY';

export function normalizePaymentSchedule(raw?: string | null): PaymentSchedule {
  if (raw === 'PER_DAY' || raw === 'DEPOSIT_BALANCE') return raw;
  return 'FULL';
}

/** Per-booking reminder rhythm, in days (1 = daily). Clamped to 1–30. */
export function clampReminderInterval(raw?: number | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(30, Math.max(1, Math.floor(n)));
}

export function halfDayFlagsFromMode(mode?: HalfDayMode | string | null): { before: boolean; after: boolean } {
  return {
    before: mode === 'BEFORE' || mode === 'BOTH',
    after: mode === 'AFTER' || mode === 'BOTH'
  };
}

export function halfDayModeLabel(mode?: HalfDayMode | string | null): string {
  switch (mode) {
    case 'BEFORE':
      return 'نصف يوم قبل الوصول';
    case 'AFTER':
      return 'نصف يوم بعد المغادرة';
    case 'BOTH':
      return 'نصف يوم قبل الوصول وبعد المغادرة';
    default:
      return 'بدون نصف يوم';
  }
}

/**
 * A half-day before arrival blocks the room from the previous day and a
 * half-day after departure blocks it for one extra day, so the room is
 * effectively occupied over the widened range.
 */
export function effectiveStayRange(stay: {
  check_in_date: string;
  check_out_date: string;
  half_day_before?: number | boolean | null;
  half_day_after?: number | boolean | null;
}): { effectiveIn: string; effectiveOut: string } {
  return {
    effectiveIn: stay.half_day_before ? addDaysISO(stay.check_in_date, -1) : stay.check_in_date,
    effectiveOut: stay.half_day_after ? addDaysISO(stay.check_out_date, 1) : stay.check_out_date
  };
}

function rangesOverlap(aIn: string, aOut: string, bIn: string, bOut: string): boolean {
  return aIn < bOut && aOut > bIn;
}

export function checkRoomOverlap(
  db: DatabaseSync,
  propertyId: number,
  roomId: number,
  checkInDate: string,
  checkOutDate: string,
  excludeStayId?: number,
  halfDayBefore = false,
  halfDayAfter = false
) {
  const room = db
    .prepare('SELECT id, room_number, status, is_active FROM rooms WHERE id = ? AND property_id = ?')
    .get(roomId, propertyId) as { id: number; room_number: string; status: string; is_active: number } | undefined;

  if (!room || !room.is_active) {
    throw new ReservationError('ROOM_NOT_FOUND', 'Room not found or inactive', 404);
  }
  if (room.status === 'MAINTENANCE' || room.status === 'OUT_OF_SERVICE') {
    throw new ReservationError(
      'ROOM_UNAVAILABLE',
      `Room ${room.room_number} is currently in ${room.status} and cannot be booked`,
      409
    );
  }

  // Widen the SQL pre-filter by one day on each side: a neighbouring stay
  // with a half-day can block this room even when the plain dates do not
  // overlap. The exact test below uses effective ranges.
  const candidates = db
    .prepare(
      `SELECT s.id, s.stay_number, s.check_in_date, s.check_out_date,
              COALESCE(s.half_day_before, 0) AS half_day_before,
              COALESCE(s.half_day_after, 0) AS half_day_after,
              b.booking_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.room_id = ?
         AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND s.check_in_date < ? AND s.check_out_date > ?
         AND (? IS NULL OR s.id != ?)`
    )
    .all(
      propertyId,
      roomId,
      addDaysISO(checkOutDate, 1),
      addDaysISO(checkInDate, -1),
      excludeStayId ?? null,
      excludeStayId ?? null
    ) as Array<{
    id: number;
    stay_number: string;
    check_in_date: string;
    check_out_date: string;
    half_day_before: number;
    half_day_after: number;
    booking_number: string;
  }>;

  const candidateRange = effectiveStayRange({
    check_in_date: checkInDate,
    check_out_date: checkOutDate,
    half_day_before: halfDayBefore,
    half_day_after: halfDayAfter
  });
  const conflict = candidates.find((c) => {
    const other = effectiveStayRange(c);
    return rangesOverlap(candidateRange.effectiveIn, candidateRange.effectiveOut, other.effectiveIn, other.effectiveOut);
  });

  if (conflict) {
    throw new ReservationError(
      'OVERLAPPING_BOOKING',
      `Room ${room.room_number} is already booked (${conflict.booking_number}: ${conflict.check_in_date} -> ${conflict.check_out_date})`,
      409
    );
  }

  // Channel blocks occupy free dates exactly like a CONFIRMED stay
  // (design §5 rule 3 / §6.7): a new Kelany booking overlapping an ACTIVE
  // channel block is refused with CHANNEL_BLOCKED. Kelany stays are never
  // moved by a feed — the overlap the other way round is a conflict, not
  // a refusal (see channelService.detectConflictsForBlock).
  const channelBlock = findBlockingBlock(db, propertyId, roomId, candidateRange.effectiveIn, candidateRange.effectiveOut);
  if (channelBlock) {
    throw new ReservationError(
      'CHANNEL_BLOCKED',
      `Room ${room.room_number} is blocked by ${channelBlock.channelName} (${channelBlock.startDate} → ${channelBlock.endDate})`,
      409
    );
  }
}

export function getAvailableRooms(
  db: DatabaseSync,
  propertyId: number,
  checkInDate: string,
  checkOutDate: string,
  roomTypeId?: number,
  excludeStayId?: number
) {
  validateDateRange(checkInDate, checkOutDate);
  const typeFilter = roomTypeId ? 'AND r.room_type_id = ?' : '';
  const roomParams: (string | number)[] = [propertyId];
  if (roomTypeId) roomParams.push(roomTypeId);

  const rooms = db
    .prepare(
      `SELECT r.*, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.base_rate, rt.max_adults, rt.max_children,
              b.name_ar AS building_name_ar, b.name_en AS building_name_en,
              f.name_ar AS floor_name_ar, f.name_en AS floor_name_en,
              su.id AS suite_id, su.name_ar AS suite_name_ar, su.name_en AS suite_name_en,
              su.whole_rate AS suite_whole_rate
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN buildings b ON b.id = r.building_id
       JOIN floors f ON f.id = r.floor_id
       LEFT JOIN suite_rooms sr ON sr.room_id = r.id AND sr.property_id = r.property_id
       LEFT JOIN suites su ON su.id = sr.suite_id AND su.is_active = 1
       WHERE r.property_id = ? AND r.is_active = 1
         AND r.status NOT IN ('MAINTENANCE','OUT_OF_SERVICE')
         ${typeFilter}
       ORDER BY r.room_number ASC`
    )
    .all(...roomParams) as Array<{ id: number } & Record<string, unknown>>;

  // Candidate pre-filter, widened by one day on each side (same window
  // checkRoomOverlap uses): a neighbouring stay with a half-day can block
  // this room even when the plain dates do not overlap. The exact test
  // below uses effective ranges, so a stay with NO half-day does NOT
  // block its checkout day — back-to-back stays stay available — while
  // a stay with half_day_after still blocks its checkout day.
  const candidates = db
    .prepare(
      `SELECT s.room_id, s.check_in_date, s.check_out_date,
              COALESCE(s.half_day_before, 0) AS half_day_before,
              COALESCE(s.half_day_after, 0) AS half_day_after
       FROM stays s
       WHERE s.property_id = ?
         AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND s.check_in_date < ? AND s.check_out_date > ?
         AND (? IS NULL OR s.id != ?)`
    )
    .all(
      propertyId,
      addDaysISO(checkOutDate, 1),
      addDaysISO(checkInDate, -1),
      excludeStayId ?? null,
      excludeStayId ?? null
    ) as Array<{
    room_id: number;
    check_in_date: string;
    check_out_date: string;
    half_day_before: number;
    half_day_after: number;
  }>;
  const blockedRoomIds = new Set<number>();
  for (const c of candidates) {
    const other = effectiveStayRange(c);
    if (rangesOverlap(checkInDate, checkOutDate, other.effectiveIn, other.effectiveOut)) {
      blockedRoomIds.add(c.room_id);
    }
  }
  // Channel blocks occupy their room for their night range, exactly like
  // a CONFIRMED stay (design §6.7).
  const channelBlocks = db
    .prepare(
      `SELECT room_id FROM channel_blocks
       WHERE property_id = ? AND status IN ('ACTIVE','CONFLICT')
         AND start_date < ? AND end_date > ?`
    )
    .all(propertyId, checkOutDate, checkInDate) as Array<{ room_id: number }>;
  for (const b of channelBlocks) blockedRoomIds.add(b.room_id);
  return rooms.filter((r) => !blockedRoomIds.has(r.id));
}

export type SuiteMode = 'NONE' | 'WHOLE' | 'ROOMS';

export interface SuiteChild {
  id: number;
  room_id: number;
  room_number: string;
  room_type_id: number;
  room_type_name_ar: string;
  room_type_name_en: string;
  building_id: number;
  floor_id: number;
  status: string;
  bathroom_type: string;
  effective_rate: number;
  max_adults: number;
  max_children: number;
  sort_order: number;
}

export interface SuiteRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  building_id: number | null;
  floor_id: number | null;
  building_name_ar?: string;
  floor_name_ar?: string;
  whole_rate: number;
  max_adults: number;
  max_children: number;
  description_ar: string;
  description_en: string;
  is_active: number;
  children: SuiteChild[];
}

export function getSuiteChildren(db: DatabaseSync, propertyId: number, suiteId: number): SuiteChild[] {
  return db
    .prepare(
      `SELECT sr.room_id, sr.sort_order, r.room_number, r.room_type_id, r.building_id, r.floor_id,
              r.status, COALESCE(r.bathroom_type, 'PRIVATE') AS bathroom_type,
              COALESCE(r.base_rate_override, rt.base_rate) AS effective_rate,
              rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.max_adults, rt.max_children
       FROM suite_rooms sr
       JOIN rooms r ON r.id = sr.room_id
       JOIN room_types rt ON rt.id = r.room_type_id
       WHERE sr.property_id = ? AND sr.suite_id = ? AND r.is_active = 1
       ORDER BY sr.sort_order ASC, r.room_number ASC`
    )
    .all(propertyId, suiteId) as unknown as SuiteChild[];
}

export function getSuiteWithChildren(db: DatabaseSync, propertyId: number, suiteId: number): SuiteRow | undefined {
  const suite = db
    .prepare(
      `SELECT s.*, b.name_ar AS building_name_ar, f.name_ar AS floor_name_ar
       FROM suites s
       LEFT JOIN buildings b ON b.id = s.building_id
       LEFT JOIN floors f ON f.id = s.floor_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(suiteId, propertyId) as (Omit<SuiteRow, 'children'> & { children?: SuiteChild[] }) | undefined;
  if (!suite) return undefined;
  return { ...suite, children: getSuiteChildren(db, propertyId, suiteId) };
}

/**
 * Suite availability for a date range (effective ranges, half-day aware).
 * A suite is available ONLY when every child room is free; a single
 * booked child makes the whole suite unavailable, while the other
 * children stay individually bookable.
 */
export function getSuiteAvailability(
  db: DatabaseSync,
  propertyId: number,
  suiteId: number,
  checkInDate: string,
  checkOutDate: string,
  halfDayBefore = false,
  halfDayAfter = false,
  excludeStayId?: number
): { available: boolean; blockedRooms: string[]; unavailableRooms: string[]; children: Array<SuiteChild & { available: boolean }> } {
  const children = getSuiteChildren(db, propertyId, suiteId);
  const blockedRooms: string[] = [];
  // A room in maintenance is NOT "booked" — report it separately so the
  // caller (and the guest) is not told a free room is already taken.
  const unavailableRooms: string[] = [];
  const childrenWithAvailability = children.map((c) => {
    let available = true;
    try {
      checkRoomOverlap(db, propertyId, c.room_id, checkInDate, checkOutDate, excludeStayId, halfDayBefore, halfDayAfter);
    } catch (e) {
      available = false;
      if (e instanceof ReservationError && e.code === 'ROOM_UNAVAILABLE') unavailableRooms.push(c.room_number);
      else blockedRooms.push(c.room_number);
    }
    return { ...c, available };
  });
  return { available: blockedRooms.length === 0 && unavailableRooms.length === 0 && children.length > 0, blockedRooms, unavailableRooms, children: childrenWithAvailability };
}

export function checkSuiteOverlap(
  db: DatabaseSync,
  propertyId: number,
  suiteId: number,
  checkInDate: string,
  checkOutDate: string,
  halfDayBefore = false,
  halfDayAfter = false
): SuiteRow {
  const suite = getSuiteWithChildren(db, propertyId, suiteId);
  if (!suite || !suite.is_active) {
    throw new ReservationError('SUITE_NOT_FOUND', 'Suite not found or inactive', 404);
  }
  if (suite.children.length === 0) {
    throw new ReservationError('SUITE_EMPTY', 'Suite has no rooms', 409);
  }
  const avail = getSuiteAvailability(db, propertyId, suiteId, checkInDate, checkOutDate, halfDayBefore, halfDayAfter);
  if (!avail.available) {
    const parts: string[] = [];
    if (avail.blockedRooms.length > 0) {
      parts.push(`room(s) ${avail.blockedRooms.join(', ')} already booked for these dates (the other rooms can still be booked individually)`);
    }
    if (avail.unavailableRooms.length > 0) {
      parts.push(`room(s) ${avail.unavailableRooms.join(', ')} unavailable (maintenance / out of service)`);
    }
    throw new ReservationError(
      'OVERLAPPING_BOOKING',
      `Suite ${suite.name_ar} is not available as a whole: ${parts.join('; ')}`,
      409
    );
  }
  return suite;
}

/**
 * Split a whole-suite nightly rate across its child rooms, to the cent,
 * so the stays sum exactly to the suite rate (remainder on the last stay).
 */
export function splitSuiteRate(wholeRate: number, childCount: number): number[] {
  const per = Math.floor((roundMoney(wholeRate) / childCount) * 100) / 100;
  const rates = Array.from({ length: childCount }, () => per);
  const remainder = roundMoney(roundMoney(wholeRate) - roundMoney(per * childCount));
  if (rates.length > 0) rates[rates.length - 1] = roundMoney(rates[rates.length - 1] + remainder);
  return rates;
}

/**
 * Distribute a suite-level amount across child rooms, proportional to
 * their split nightly rates, to the cent — the parts sum exactly to the
 * total (remainder on the last room). Used so tax / service are computed
 * ONCE on the whole-suite total, never per room.
 */
function distributeAmount(total: number, weights: number[]): number[] {
  const weightSum = weights.reduce((a, w) => a + w, 0);
  if (weightSum <= 0 || weights.length === 0) return weights.map(() => 0);
  const parts = weights.map((w) => Math.floor((roundMoney(total) * w) / weightSum * 100) / 100);
  const remainder = roundMoney(roundMoney(total) - roundMoney(parts.reduce((a, p) => a + p, 0)));
  if (parts.length > 0) parts[parts.length - 1] = roundMoney(parts[parts.length - 1] + remainder);
  return parts;
}

/**
 * Half-day amounts for a whole-suite booking, to the cent.
 *
 * Each child's half-day is priced off its split nightly rate, then the
 * rounding residual is fixed on the last stay that actually has a
 * half-day — so the stays sum EXACTLY to the suite-level half-day
 * (suite rate × percent × half-day count). Pricing half-day per child
 * without this step drifted: a 3,000/night suite ÷ 7 rooms at 50% gave
 * 214.29 × 7 = 1,500.03 instead of 1,500.00.
 */
/**
 * Per-child half-day amounts for a whole-suite booking, with the rounding
 * residual fixed on the last stay that has a half-day, so the parts sum
 * EXACTLY to the suite-level half-day.
 *
 * A whole-suite half-day is ONE slot (before and/or after) on the WHOLE
 * rate — not one per child room. Charging the whole rate once per child
 * (7 × 1,500 = 10,500 for a 3,000 suite) is the same class of error as
 * pricing tax per child room. Each child's amount comes from its split
 * nightly rate (suite rate ÷ children, to the cent); the residual
 * (a few piasters of rounding) lands on the last flagged child.
 *
 * The residual fix applies only when every child carries the same flags
 * (the uniform case the wizard and the sibling propagation produce).
 * With mixed flags the per-child amounts stand as computed.
 */
function suiteHalfDayAmounts(
  suiteRate: number,
  percent: number,
  hdBeforeFlags: boolean[],
  hdAfterFlags: boolean[],
  splitRates: number[]
): number[] {
  const parts = hdBeforeFlags.map((b, i) =>
    halfDayAmount(splitRates[i], percent, (b ? 1 : 0) + (hdAfterFlags[i] ? 1 : 0))
  );
  const uniform =
    hdBeforeFlags.length > 0 &&
    hdBeforeFlags.every((b) => b === hdBeforeFlags[0]) &&
    hdAfterFlags.every((a) => a === hdAfterFlags[0]);
  if (!uniform) return parts;
  const slots = (hdBeforeFlags[0] ? 1 : 0) + (hdAfterFlags[0] ? 1 : 0);
  const totalExpected = roundMoney(halfDayAmount(suiteRate, percent, slots));
  const drift = roundMoney(totalExpected - parts.reduce((a, b) => roundMoney(a + b), 0));
  if (drift !== 0) {
    const lastIdx = hdBeforeFlags.map((b, i) => (b || hdAfterFlags[i] ? i : -1)).filter((i) => i >= 0).pop();
    if (lastIdx !== undefined) parts[lastIdx] = roundMoney(parts[lastIdx] + drift);
  }
  return parts;
}

export interface SuitePricingPerRoom {
  roomId: number;
  nightlyRate: number;
  subtotalRoom: number;
  taxAmount: number;
  serviceChargeAmount: number;
  cityTaxAmount: number;
  totalRoomAmount: number;
}

export interface SuitePricing {
  nights: number;
  suiteRate: number;
  subtotalRoom: number;
  taxAmount: number;
  serviceChargeAmount: number;
  cityTaxAmount: number;
  totalRoomAmount: number;
  perRoom: SuitePricingPerRoom[];
}

/**
 * Whole-suite pricing, computed ONCE on the suite total — this is the fix
 * for the "3,500 suite charged ~4,200/4,410" bug. Previously every child
 * stay ran calculateStayPricing on its own, so tax (14%) + service (12%)
 * were added per room and the wizard showed only the tax-inclusive total
 * labelled as "nights total", with no breakdown anywhere. Now:
 *   subtotal = whole_rate x nights (exactly the suite price),
 *   tax/service = the property's configured rates applied to that
 *   subtotal (0 unless the hotel configures rates AND the booking
 *   opts in — tax is opt-in, never automatic),
 *   total    = subtotal + tax + service,
 * and the three amounts are distributed across the child stays so the
 * per-stay rows still sum exactly to the suite-level figures.
 */
export function calculateWholeSuitePricing(
  db: DatabaseSync,
  propertyId: number,
  suiteId: number,
  checkInDate: string,
  checkOutDate: string,
  taxExempt = true,
  // Base→booking FX rate (1 = booking in base currency). Room/suite rates
  // are stored in the hotel base currency; a booking in another currency
  // must be priced in THAT currency, never by copying base-currency
  // numbers 1:1 under a foreign label (a USD booking used to store
  // 1,800 EGP as 1,800 USD). The split math below then runs entirely in
  // the booking currency, so the parts still sum exactly.
  currencyRate = 1
): SuitePricing {
  const suite = getSuiteWithChildren(db, propertyId, suiteId);
  if (!suite || !suite.is_active) throw new ReservationError('SUITE_NOT_FOUND', 'Suite not found or inactive', 404);
  if (suite.children.length === 0) throw new ReservationError('SUITE_EMPTY', 'السويت لا يضم أي غرف', 400);
  const nights = validateDateRange(checkInDate, checkOutDate);
  // Tax/service apply ONLY when the hotel enabled them in Settings AND
  // the booking opts in (taxExempt=false). A hotel that never charges tax
  // (tax_enabled=0) never adds it, whatever the booking says.
  const taxPolicy = getTaxPolicy(db, propertyId);
  const suiteRate = roundMoney(suite.whole_rate * currencyRate);
  const subtotal = roundMoney(suiteRate * nights);
  const taxAmount = taxExempt || !taxPolicy.taxEnabled ? 0 : roundMoney((subtotal * taxPolicy.taxRate) / 100);
  const serviceChargeAmount = taxExempt || !taxPolicy.serviceEnabled ? 0 : roundMoney((subtotal * taxPolicy.serviceRate) / 100);
  // City tax (migration 014): same opt-in gates as VAT/service — only
  // when the hotel enabled it in Settings AND the booking opts in.
  const cityTaxAmount = taxExempt || !taxPolicy.cityTaxEnabled ? 0 : roundMoney((subtotal * taxPolicy.cityTaxRate) / 100);
  const totalAmount = roundMoney(subtotal + taxAmount + serviceChargeAmount + cityTaxAmount);
  const splitRates = splitSuiteRate(suiteRate, suite.children.length);
  const subParts = distributeAmount(subtotal, splitRates);
  const taxParts = distributeAmount(taxAmount, splitRates);
  const svcParts = distributeAmount(serviceChargeAmount, splitRates);
  const cityParts = distributeAmount(cityTaxAmount, splitRates);
  const perRoom: SuitePricingPerRoom[] = suite.children.map((c, i) => ({
    roomId: c.room_id,
    nightlyRate: splitRates[i],
    subtotalRoom: subParts[i],
    taxAmount: taxParts[i],
    serviceChargeAmount: svcParts[i],
    cityTaxAmount: cityParts[i],
    totalRoomAmount: roundMoney(subParts[i] + taxParts[i] + svcParts[i] + cityParts[i])
  }));
  return { nights, suiteRate, subtotalRoom: subtotal, taxAmount, serviceChargeAmount, cityTaxAmount, totalRoomAmount: totalAmount, perRoom };
}

export function calculateStayPricing(
  db: DatabaseSync,
  propertyId: number,
  roomId: number,
  ratePlanId: number | null,
  checkInDate: string,
  checkOutDate: string,
  nightlyRateOverride?: number,
  taxExempt = true,
  // Base→booking FX rate (1 = booking in base currency). The room/rate-plan
  // rate is in base currency and is converted; an explicit nightly-rate
  // override is NOT converted — it is typed by the user in the booking
  // currency (what the wizard shows). See calculateWholeSuitePricing.
  currencyRate = 1
) {
  const nights = validateDateRange(checkInDate, checkOutDate);
  // Settings-driven tax: the hotel-level toggles are the master switch;
  // the per-booking opt-in (taxExempt) is the second gate.
  const taxPolicy = getTaxPolicy(db, propertyId);

  const roomRow = db
    .prepare(
      `SELECT r.base_rate_override, rt.base_rate
       FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
       WHERE r.id = ? AND r.property_id = ?`
    )
    .get(roomId, propertyId) as { base_rate_override: number | null; base_rate: number } | undefined;

  if (!roomRow) throw new ReservationError('ROOM_NOT_FOUND', 'Room not found', 404);

  let baseNightly = roomRow.base_rate_override ?? roomRow.base_rate;
  let mealPlan = 'RO';

  if (ratePlanId) {
    const rp = db
      .prepare('SELECT meal_plan, multiplier, fixed_rate FROM rate_plans WHERE id = ? AND property_id = ?')
      .get(ratePlanId, propertyId) as { meal_plan: string; multiplier: number; fixed_rate: number | null } | undefined;
    if (rp) {
      mealPlan = rp.meal_plan;
      baseNightly = rp.fixed_rate !== null ? rp.fixed_rate : roundMoney(baseNightly * rp.multiplier);
    }
  }

  // Convert the base-currency nightly rate into the booking currency
  // BEFORE any per-night math; everything downstream (subtotal, tax,
  // service) is then in the booking currency. An override skips the
  // conversion — it is already in the booking currency.
  if (currencyRate !== 1) baseNightly = roundMoney(baseNightly * currencyRate);

  const nightlyRate = nightlyRateOverride !== undefined && nightlyRateOverride > 0 ? roundMoney(nightlyRateOverride) : roundMoney(baseNightly);
  const subtotalRoom = roundMoney(nightlyRate * nights);
  const serviceCharge = taxExempt || !taxPolicy.serviceEnabled ? 0 : roundMoney((subtotalRoom * taxPolicy.serviceRate) / 100);
  const taxAmount = taxExempt || !taxPolicy.taxEnabled ? 0 : roundMoney((subtotalRoom * taxPolicy.taxRate) / 100);
  // City tax (migration 014): same opt-in gates as VAT/service — the
  // hotel must enable it in Settings AND the booking must opt in.
  const cityTaxAmount = taxExempt || !taxPolicy.cityTaxEnabled ? 0 : roundMoney((subtotalRoom * taxPolicy.cityTaxRate) / 100);
  const totalRoomAmount = roundMoney(subtotalRoom + serviceCharge + taxAmount + cityTaxAmount);

  return { nights, mealPlan, nightlyRate, subtotalRoom, serviceCharge, taxAmount, cityTaxAmount, totalRoomAmount };
}

export interface StayInput {
  id?: number;
  roomId: number;
  checkInDate: string;
  checkOutDate: string;
  ratePlanId?: number | null;
  adults?: number;
  children?: number;
  nightlyRateOverride?: number;
  guestIds?: number[];
  notes?: string;
  halfDayBefore?: boolean;
  halfDayAfter?: boolean;
  /** Per-stay channel override (default: the booking's channel). Null = direct (extension nights). */
  channelId?: number | null;
  collectionMode?: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';
  extensionOfStayId?: number | null;
  /** Index into the same request's stays array — resolves to the created stay id (extension nights). */
  extensionOfStayIndex?: number | null;
}

export function createBooking(
  db: DatabaseSync,
  params: {
    propertyId: number;
    primaryGuestId: number;
    bookingGroupId?: number | null;
    bookingSourceId?: number | null;
    corporateAccountId?: number | null;
    ratePlanId?: number | null;
    currency?: string;
    discountType?: 'NONE' | 'PERCENT' | 'FIXED';
    discountValue?: number;
    taxExempt?: boolean;
    depositExpected?: number;
    notes?: string;
    halfDayMode?: HalfDayMode;
    /** Composite suite: WHOLE books every child room at the suite price (server-split); ROOMS books listed rooms individually. */
    suiteId?: number | null;
    suiteMode?: SuiteMode;
    /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
    fxRate?: number;
    /** Channel identity (design §7.1/§7.7): null = direct booking, always PROPERTY_COLLECTED. */
    channelId?: number | null;
    collectionMode?: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';
    externalReservationCode?: string;
    /** Daily collection reminders (migration 034). */
    paymentSchedule?: PaymentSchedule;
    reminderIntervalDays?: number;
    payLater?: boolean;
    payLaterNote?: string;
    stays: StayInput[];
    user: AuthUser;
  }
) {
  if (!params.stays || params.stays.length === 0) {
    throw new ReservationError('STAYS_REQUIRED', 'At least one room stay is required');
  }

  // Deposit must be a non-negative amount. The upper bound (<= total) is
  // checked after pricing, once the total planned room amount is known.
  if (params.depositExpected !== undefined && params.depositExpected !== null && Number(params.depositExpected) < 0) {
    throw new ReservationError('INVALID_DEPOSIT', 'Deposit expected cannot be negative');
  }

  // Ensure no duplicate rooms with overlapping dates inside the same request payload
  // (effective ranges: a half-day on either stay widens the blocked window).
  const modeFlags = halfDayFlagsFromMode(params.halfDayMode);
  for (let i = 0; i < params.stays.length; i++) {
    for (let j = i + 1; j < params.stays.length; j++) {
      const a = params.stays[i];
      const b = params.stays[j];
      if (a.roomId === b.roomId) {
        const ra = effectiveStayRange({
          check_in_date: a.checkInDate,
          check_out_date: a.checkOutDate,
          half_day_before: a.halfDayBefore ?? modeFlags.before,
          half_day_after: a.halfDayAfter ?? modeFlags.after
        });
        const rb = effectiveStayRange({
          check_in_date: b.checkInDate,
          check_out_date: b.checkOutDate,
          half_day_before: b.halfDayBefore ?? modeFlags.before,
          half_day_after: b.halfDayAfter ?? modeFlags.after
        });
        if (rangesOverlap(ra.effectiveIn, ra.effectiveOut, rb.effectiveIn, rb.effectiveOut)) {
          throw new ReservationError('DUPLICATE_ROOM_IN_BOOKING', 'Cannot book the same room twice for overlapping dates');
        }
      }
    }
  }

  // --- Composite suite validation (before anything is written). ---
  // WHOLE: the stays must be exactly the suite's child rooms, and the
  // whole suite must be free (every child free). The server — never the
  // client — splits the suite nightly rate across the children.
  const suiteMode: SuiteMode = params.suiteMode || 'NONE';
  let suite: SuiteRow | undefined;
  if (params.suiteId) {
    suite = getSuiteWithChildren(db, params.propertyId, params.suiteId);
    if (!suite || !suite.is_active) {
      throw new ReservationError('SUITE_NOT_FOUND', 'Suite not found or inactive', 404);
    }
  }
  if (suiteMode === 'WHOLE') {
    if (!suite) throw new ReservationError('SUITE_NOT_FOUND', 'Suite is required for a whole-suite booking', 400);
    const childIds = new Set(suite.children.map((c) => c.room_id));
    const stayIds = new Set(params.stays.map((s) => s.roomId));
    if (stayIds.size !== childIds.size || [...stayIds].some((id) => !childIds.has(id))) {
      throw new ReservationError(
        'SUITE_INCOMPLETE',
        'حجز السويت الكامل يجب أن يشمل كل غرف السويت',
        400
      );
    }
    const first = params.stays[0];
    const modeFlags0 = halfDayFlagsFromMode(params.halfDayMode);
    checkSuiteOverlap(
      db,
      params.propertyId,
      suite.id,
      first.checkInDate,
      first.checkOutDate,
      first.halfDayBefore ?? modeFlags0.before,
      first.halfDayAfter ?? modeFlags0.after
    );
  }

  // Tax / service charge are OPT-IN: a booking is tax-free unless the
  // caller explicitly opts in (taxExempt=false). Old bookings keep their
  // stored flag and amounts exactly as they were.
  const taxExempt = params.taxExempt ?? true;

  const bookingNumber = nextSequenceNumber(db, 'bookings', 'booking_number', 'BK', params.propertyId);
  // Channel identity: a booking with a channel defaults to the channel's
  // default collection mode; a DIRECT booking is always PROPERTY_COLLECTED
  // (the field is hidden for direct bookings — design §7.7).
  const bookingChannel = params.channelId ? getChannelById(db, params.propertyId, params.channelId) : undefined;
  if (params.channelId && !bookingChannel) {
    throw new ReservationError('CHANNEL_NOT_FOUND', 'Channel not found', 404);
  }
  const bookingCollectionMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' = bookingChannel
    ? params.collectionMode || bookingChannel.default_collection_mode
    : 'PROPERTY_COLLECTED';
  const bkRes = db
    .prepare(
      `INSERT INTO bookings (
        property_id, booking_number, booking_group_id, primary_guest_id,
        booking_source_id, corporate_account_id, rate_plan_id, status,
        currency, discount_type, discount_value, deposit_expected, tax_exempt, notes, half_day_mode, created_by,
        suite_id, suite_mode, channel_id, collection_mode, external_reservation_code,
        payment_schedule, reminder_interval_days, pay_later, pay_later_note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.propertyId,
      bookingNumber,
      params.bookingGroupId ?? null,
      params.primaryGuestId,
      params.bookingSourceId ?? bookingChannel?.booking_source_id ?? null,
      params.corporateAccountId ?? null,
      params.ratePlanId ?? null,
      params.currency || 'EGP',
      params.discountType || 'NONE',
      roundMoney(params.discountValue || 0),
      roundMoney(params.depositExpected || 0),
      taxExempt ? 1 : 0,
      params.notes || '',
      params.halfDayMode || 'NONE',
      params.user.id,
      suite ? suite.id : null,
      suiteMode,
      bookingChannel ? bookingChannel.id : null,
      bookingCollectionMode,
      params.externalReservationCode || '',
      normalizePaymentSchedule(params.paymentSchedule),
      clampReminderInterval(params.reminderIntervalDays),
      params.payLater ? 1 : 0,
      params.payLater && params.payLaterNote ? params.payLaterNote.trim() : ''
    );

  const bookingId = Number(bkRes.lastInsertRowid);
  const createdStays: Array<Record<string, unknown>> = [];

  // Whole-suite pricing is computed ONCE on the suite total (see
  // calculateWholeSuitePricing): the suite nightly price is exactly
  // whole_rate, tax/service are computed once on that total and then
  // distributed across the child stays — never priced per room.
  const suitePricing =
    suiteMode === 'WHOLE' && suite && params.stays.length > 0
      ? calculateWholeSuitePricing(
          db,
          params.propertyId,
          suite.id,
          params.stays[0].checkInDate,
          params.stays[0].checkOutDate,
          taxExempt,
          params.fxRate ?? 1
        )
      : null;

  params.stays.forEach((st, idx) => {
    validateDateRange(st.checkInDate, st.checkOutDate);
    const hdBefore = st.halfDayBefore ?? modeFlags.before;
    const hdAfter = st.halfDayAfter ?? modeFlags.after;
    checkRoomOverlap(db, params.propertyId, st.roomId, st.checkInDate, st.checkOutDate, undefined, hdBefore, hdAfter);

    const room = db
      .prepare('SELECT id, room_type_id, room_number, status FROM rooms WHERE id = ?')
      .get(st.roomId) as { id: number; room_type_id: number; room_number: string; status: string };

    // Whole-suite stays take their amounts from the suite-level pricing
    // (server-computed, never from the room type rate or a client override).
    const suitePerRoom =
      suitePricing && suiteMode === 'WHOLE'
        ? suitePricing.perRoom.find((p) => p.roomId === st.roomId)
        : undefined;
    // Channel pricing (design §7.1): a channel stay prices at THAT
    // channel's rate, never silently at the direct rate. The wizard passes
    // the channel rate as nightlyRateOverride; if it did not, resolve it
    // here from channel_room_rates.
    let effectiveOverride = st.nightlyRateOverride;
    const stayChannelId = st.channelId !== undefined ? st.channelId : bookingChannel?.id ?? null;
    if (stayChannelId && effectiveOverride === undefined && !suitePerRoom) {
      const chRate = getChannelNightlyRate(db, params.propertyId, stayChannelId, room.room_type_id, st.checkInDate);
      if (chRate !== null && chRate > 0) effectiveOverride = chRate;
    }
    const pricing = suitePerRoom
      ? {
          nights: suitePricing!.nights,
          mealPlan: 'RO',
          nightlyRate: suitePerRoom.nightlyRate,
          subtotalRoom: suitePerRoom.subtotalRoom,
          serviceCharge: suitePerRoom.serviceChargeAmount,
          taxAmount: suitePerRoom.taxAmount,
          cityTaxAmount: suitePerRoom.cityTaxAmount,
          totalRoomAmount: suitePerRoom.totalRoomAmount
        }
      : calculateStayPricing(
          db,
          params.propertyId,
          st.roomId,
          st.ratePlanId ?? params.ratePlanId ?? null,
          st.checkInDate,
          st.checkOutDate,
          effectiveOverride,
          taxExempt,
          params.fxRate ?? 1
        );

    // Half-day amount is priced off the nightly rate and stored separately:
    // total_room_amount stays nights-only so existing pricing/journal logic
    // is untouched; the summary adds half_day_amount to the planned total.
    const hdCount = (hdBefore ? 1 : 0) + (hdAfter ? 1 : 0);
    const stayHalfDayAmount = halfDayAmount(pricing.nightlyRate, getHalfDayPercent(db, params.propertyId), hdCount);

    const stayNumber = `${bookingNumber.replace('BK', 'ST')}-${idx + 1}`;
    // Per-stay channel money snapshot (design §7.2): gross = channel nights
    // × channel nightly rate (ex-tax room rate); commission at the channel's
    // settings rate, snapshotted so a later settings change never rewrites
    // history. Extension stays are DIRECT (channel null, property-collected).
    const stayCollectionMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' = st.collectionMode
      || (stayChannelId ? bookingCollectionMode : 'PROPERTY_COLLECTED');
    const extensionOfStayId = st.extensionOfStayId
      ? Number(st.extensionOfStayId)
      : st.extensionOfStayIndex !== undefined && st.extensionOfStayIndex !== null
        ? Number((createdStays[st.extensionOfStayIndex] as { id?: number } | undefined)?.id ?? 0) || null
        : null;
    const isChannelStay = Boolean(stayChannelId) && stayCollectionMode === 'CHANNEL_COLLECTED' && !extensionOfStayId;
    const channelMoney = isChannelStay && bookingChannel
      ? computeChannelMoney(pricing.subtotalRoom + stayHalfDayAmount, bookingChannel.commission_rate)
      : { gross: 0, commission: 0, net: 0 };
    const stayRes = db
      .prepare(
        `INSERT INTO stays (
          property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
          check_in_date, check_out_date, adults, children, nightly_rate, subtotal_room,
          tax_amount, service_charge_amount, city_tax_amount, total_room_amount, half_day_before, half_day_after,
          half_day_amount, status, notes, suite_id,
          collection_mode, extension_of_stay_id, channel_gross, channel_commission,
          channel_commission_rate, channel_net_receivable
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.propertyId,
        bookingId,
        stayNumber,
        st.roomId,
        room.room_type_id,
        suiteMode === 'WHOLE' ? null : (st.ratePlanId ?? params.ratePlanId ?? null),
        pricing.mealPlan,
        st.checkInDate,
        st.checkOutDate,
        st.adults || 1,
        st.children || 0,
        pricing.nightlyRate,
        pricing.subtotalRoom,
        pricing.taxAmount,
        pricing.serviceCharge,
        pricing.cityTaxAmount ?? 0,
        pricing.totalRoomAmount,
        hdBefore ? 1 : 0,
        hdAfter ? 1 : 0,
        stayHalfDayAmount,
        st.notes || '',
        suite ? suite.id : null,
        stayCollectionMode,
        extensionOfStayId,
        channelMoney.gross,
        channelMoney.commission,
        isChannelStay && bookingChannel ? bookingChannel.commission_rate : 0,
        channelMoney.net
      );

    const stayId = Number(stayRes.lastInsertRowid);
    const assignedGuests = st.guestIds && st.guestIds.length > 0 ? st.guestIds : [params.primaryGuestId];
    assignedGuests.forEach((gid, gIdx) => {
      db.prepare('INSERT OR IGNORE INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, ?)').run(
        stayId,
        gid,
        gIdx === 0 ? 1 : 0
      );
    });

    // If room was AVAILABLE and check-in is today, mark RESERVED
    if (room.status === 'AVAILABLE' && st.checkInDate <= formatDateISO()) {
      db.prepare("UPDATE rooms SET status = 'RESERVED' WHERE id = ?").run(room.id);
    }

    db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, new_data_json, performed_by)
       VALUES (?, ?, ?, 'CREATED', ?, ?, ?)`
    ).run(
      params.propertyId,
      bookingId,
      stayId,
      `Created stay ${stayNumber} in room ${room.room_number} (${st.checkInDate} to ${st.checkOutDate})`,
      JSON.stringify({ roomId: st.roomId, checkInDate: st.checkInDate, checkOutDate: st.checkOutDate, total: pricing.totalRoomAmount }),
      params.user.id
    );

    createdStays.push({
      id: stayId,
      stayNumber,
      roomNumber: room.room_number,
      halfDayBefore: hdBefore,
      halfDayAfter: hdAfter,
      halfDayAmount: stayHalfDayAmount,
      suiteId: suite ? suite.id : null,
      suiteMode,
      ...pricing
    });
  });

  // Whole-suite half-day: reconcile the per-child amounts so they sum
  // exactly to the suite-level half-day (see suiteHalfDayAmounts).
  // Must run BEFORE the deposit cap below, which reads halfDayAmount.
  if (suiteMode === 'WHOLE' && suitePricing && createdStays.length > 0) {
    const hdBefores = createdStays.map((s) => Boolean(s.halfDayBefore));
    const hdAfters = createdStays.map((s) => Boolean(s.halfDayAfter));
    // Align split rates with the created stays by roomId: perRoom is in
    // suite-children order, stays are in request order — they may differ.
    const splitRates = createdStays.map((_, i) => {
      const per = suitePricing.perRoom.find((p) => p.roomId === params.stays[i].roomId);
      return per ? per.nightlyRate : 0;
    });
    const fixed = suiteHalfDayAmounts(
      suitePricing.suiteRate,
      getHalfDayPercent(db, params.propertyId),
      hdBefores,
      hdAfters,
      splitRates
    );
    createdStays.forEach((s, i) => {
      const fixedAmount = roundMoney(fixed[i] || 0);
      if (fixedAmount !== Number(s.halfDayAmount || 0)) {
        db.prepare('UPDATE stays SET half_day_amount = ? WHERE id = ?').run(fixedAmount, Number(s.id));
        (s as { halfDayAmount?: number }).halfDayAmount = fixedAmount;
      }
    });
  }

  // Deposit cannot exceed the total the guest will actually owe: the
  // planned room + half-day amount MINUS the booking discount. The old
  // cap ignored the discount, so a 50%-discounted 2,000 booking (real
  // total 1,000) accepted a 1,500 deposit and forced a 500 overpayment
  // before check-in. updateBooking already caps against the full
  // (discounted) total — this matches it.
  const totalPlanned = roundMoney(
    createdStays.reduce(
      (sum, s) =>
        sum +
        Number((s as { totalRoomAmount?: number }).totalRoomAmount || 0) +
        Number((s as { halfDayAmount?: number }).halfDayAmount || 0),
      0
    )
  );
  const discountType = params.discountType || 'NONE';
  const discountValue = Number(params.discountValue || 0);
  const discountAmount =
    discountType === 'PERCENT'
      ? roundMoney((totalPlanned * Math.max(0, discountValue)) / 100)
      : discountType === 'FIXED'
        ? roundMoney(Math.min(Math.max(0, discountValue), totalPlanned))
        : 0;
  const depositCap = roundMoney(Math.max(totalPlanned - discountAmount, 0));
  const depositExpected = roundMoney(params.depositExpected || 0);
  if (depositExpected > depositCap + 0.01) {
    throw new ReservationError(
      'DEPOSIT_EXCEEDS_TOTAL',
      `Deposit expected (${depositExpected}) cannot exceed the total planned amount after discount (${depositCap})`
    );
  }

  writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'BOOKING_CREATED',
    entityType: 'BOOKING',
    entityId: bookingId,
    entityLabel: bookingNumber,
    messageAr: `تم إنشاء الحجز ${bookingNumber} بعدد ${createdStays.length} غرفة`,
    after: { bookingNumber, staysCount: createdStays.length }
  });

  // Audience widened: the receptionist who works the desk sees new
  // bookings too, not only the front-desk manager.
  emitNotification(db, {
    propertyId: params.propertyId,
    type: 'NEW_BOOKING',
    audience: { roleCodes: ['FRONT_DESK_MANAGER', 'RECEPTIONIST'] },
    titleAr: `حجز جديد ${bookingNumber}`,
    titleEn: `New Reservation ${bookingNumber}`,
    bodyAr: `تم إنشاء حجز بعدد ${createdStays.length} غرفة`,
    bodyEn: `Created reservation with ${createdStays.length} stay(s)`,
    linkRoute: '/reservations',
    entityType: 'BOOKING',
    entityId: bookingId,
    data: { bookingId, bookingNumber, staysCount: createdStays.length },
    dedupKey: `NEW_BOOKING:${bookingId}`
  });

  // Deposit unpaid at creation: check-in is no longer gated on the
  // deposit (owner decision 2026-12-03), so this is now just a heads-up
  // that money is still owed — the desk collects it, the reminder keeps
  // tracking it, but the door is open. At creation nothing is paid yet,
  // so remaining == expected.
  if (depositExpected > 0) {
    const earliestCheckIn = params.stays.map((s) => s.checkInDate).sort()[0];
    const todayStr = formatDateISO();
    if (earliestCheckIn <= addDaysISO(todayStr, 1)) {
      const currency = params.currency || 'EGP';
      emitNotification(db, {
        propertyId: params.propertyId,
        type: 'DEPOSIT_UNPAID',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `عربون غير مدفوع — ${bookingNumber}`,
        titleEn: `Deposit unpaid — ${bookingNumber}`,
        bodyAr: `الحجز ${bookingNumber} وصوله ${earliestCheckIn} وعربونه ${roundMoney(depositExpected)} ${currency} غير مدفوع — الدخول مسموح، والمبلغ مستحق ويُتابَع في التذكير`,
        bodyEn: `Booking ${bookingNumber} arrives ${earliestCheckIn} with deposit ${roundMoney(depositExpected)} ${currency} unpaid — check-in is allowed; the amount is still due and tracked in the reminder`,
        linkRoute: '/reservations',
        entityType: 'BOOKING',
        entityId: bookingId,
        data: { bookingId, bookingNumber, depositExpected, depositRemaining: depositExpected, currency, checkInDate: earliestCheckIn },
        dedupKey: `DEPOSIT_UNPAID:${bookingId}`
      });
    }
  }

  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { bookingId, bookingNumber });
  return { bookingId, bookingNumber, stays: createdStays };
}

export type StayUpdateInput = {
  propertyId: number;
  stayId: number;
  newRoomId?: number;
  newCheckInDate?: string;
  newCheckOutDate?: string;
  newAdults?: number;
  newChildren?: number;
  newNightlyRateOverride?: number;
  newRatePlanId?: number | null;
  halfDayBefore?: boolean;
  halfDayAfter?: boolean;
  reason?: string;
  user: AuthUser;
  /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
  fxRate?: number;
  /** True when the booking currency changed: the stored nightly rate is in
   * the OLD currency and must not be reused as an override. */
  forceReprice?: boolean;
};

type StayRow = {
  id: number;
  booking_id: number;
  stay_number: string;
  room_id: number;
  room_number: string;
  rate_plan_id: number | null;
  check_in_date: string;
  check_out_date: string;
  adults: number;
  children: number;
  nightly_rate: number;
  total_room_amount: number;
  half_day_before: number;
  half_day_after: number;
  half_day_amount: number;
  status: string;
  tax_exempt: number;
};

/**
 * Shared stay-update core: availability (effective ranges), repricing,
 * half-day repricing and the ADJUSTMENT folio when a room charge was
 * already posted. Writes no audit/history — callers add their own.
 */
/**
 * Balanced journal entry for a stay-price adjustment (room or half-day),
 * mirroring the check-in entry: Guest AR vs Room Revenue (+ VAT / Service).
 *
 * postJournalEntry rejects negative lines, so a negative diff flips the
 * whole entry (credit Guest AR, debit the revenue lines) instead of
 * posting negative amounts. Each component line goes on the side its own
 * sign dictates, so debits always equal credits. Returns the journal
 * entry id, or null when there is nothing to post.
 */
function postStayAdjustmentJournal(
  db: DatabaseSync,
  args: {
    propertyId: number;
    stay: StayRow;
    user: { id: number };
    reference: string;
    description: string;
    /** Signed guest-AR total; must equal the signed sum of components. */
    totalDiff: number;
    /** Signed revenue-side split of the total. */
    components: Array<{ role: 'REV_ROOM' | 'VAT_PAYABLE' | 'SERVICE_PAYABLE' | 'CITY_TAX_PAYABLE'; amount: number }>;
  }
): number | null {
  const diff = roundMoney(args.totalDiff);
  if (Math.abs(diff) <= 0.01) return null;
  const lines: JournalLineInput[] = [];
  const arAccount = getAccountIdByRole(db, args.propertyId, 'GUEST_AR');
  const roomsCc = getCostCenterIdByCode(db, args.propertyId, 'CC-ROOMS');
  const guestId = (args.stay as { primary_guest_id?: number }).primary_guest_id ?? null;
  if (diff > 0) {
    lines.push({ accountId: arAccount, debit: diff, credit: 0, description: args.description, partyType: 'GUEST', partyId: guestId });
  } else {
    lines.push({ accountId: arAccount, debit: 0, credit: -diff, description: args.description, partyType: 'GUEST', partyId: guestId });
  }
  for (const comp of args.components) {
    const amt = roundMoney(comp.amount);
    if (amt === 0) continue;
    const accountId = getAccountIdByRole(db, args.propertyId, comp.role);
    // Same sign as the total -> opposite side from the AR line;
    // opposite sign -> same side as the AR line.
    const sameSideAsAr = (amt > 0) !== (diff > 0);
    if (sameSideAsAr) {
      lines.push({ accountId, debit: Math.abs(amt), credit: 0, description: args.description, costCenterId: roomsCc });
    } else {
      lines.push({ accountId, debit: 0, credit: Math.abs(amt), description: args.description, costCenterId: roomsCc });
    }
  }
  if (lines.length < 2) return null;
  const je = postJournalEntry(db, {
    propertyId: args.propertyId,
    entryDate: formatDateISO(),
    sourceModule: 'FRONT_DESK',
    sourceId: args.stay.id,
    referenceNumber: args.reference,
    description: args.description,
    createdBy: args.user.id,
    lines
  });
  return je.id;
}

function updateStayCore(db: DatabaseSync, params: StayUpdateInput) {
  const stay = db
    .prepare(
      `SELECT s.*, b.tax_exempt, r.room_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(params.stayId, params.propertyId) as StayRow | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status === 'CANCELLED' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('STAY_CLOSED', `Cannot modify stay in ${stay.status} status`, 409);
  }

  const targetRoomId = params.newRoomId ?? stay.room_id;
  const targetIn = params.newCheckInDate ?? stay.check_in_date;
  const targetOut = params.newCheckOutDate ?? stay.check_out_date;
  const targetAdults = params.newAdults ?? stay.adults;
  const targetChildren = params.newChildren ?? stay.children;
  const targetRatePlanId = params.newRatePlanId !== undefined ? params.newRatePlanId : stay.rate_plan_id;
  const targetHdBefore = params.halfDayBefore ?? stay.half_day_before === 1;
  const targetHdAfter = params.halfDayAfter ?? stay.half_day_after === 1;

  validateDateRange(targetIn, targetOut);
  checkRoomOverlap(db, params.propertyId, targetRoomId, targetIn, targetOut, stay.id, targetHdBefore, targetHdAfter);

  const newRoom = db
    .prepare('SELECT id, room_type_id, room_number, status FROM rooms WHERE id = ?')
    .get(targetRoomId) as { id: number; room_type_id: number; room_number: string; status: string };

  // Suite membership (StayRow's type omits suite_id, so it is read via a
  // cast) — needed both for pricing and for the half-day reconciliation.
  const staySuiteId = (stay as unknown as { suite_id?: number | null }).suite_id;
  const bookingSuiteMode = staySuiteId
    ? (db.prepare('SELECT suite_mode FROM bookings WHERE id = ?').get(stay.booking_id) as
        | { suite_mode: string }
        | undefined)?.suite_mode
    : undefined;

  // Pricing in the booking currency (params.fxRate, base→booking).
  // - Unchanged room, no explicit override: keep the stored nightly rate
  //   (existing bookings keep their price; also immune to FX drift).
  // - Changed room: reprice from the new room's base rate, converted.
  // - Currency change (forceReprice): the stored rate is in the OLD
  //   currency, so it must NOT be reused — reprice from base rates, and
  //   for a whole-suite stay from the suite split (never the per-room rate).
  let pricing: ReturnType<typeof calculateStayPricing>;
  if (
    params.forceReprice &&
    staySuiteId &&
    bookingSuiteMode === 'WHOLE' &&
    (params.newRoomId === undefined || params.newRoomId === stay.room_id)
  ) {
    const sp = calculateWholeSuitePricing(
      db,
      params.propertyId,
      staySuiteId,
      targetIn,
      targetOut,
      stay.tax_exempt === 1,
      params.fxRate ?? 1
    );
    const per = sp.perRoom.find((p) => p.roomId === targetRoomId);
    if (!per) throw new ReservationError('SUITE_ROOM_NOT_FOUND', 'Room is not part of the suite', 400);
    pricing = {
      nights: sp.nights,
      mealPlan: 'RO',
      nightlyRate: per.nightlyRate,
      subtotalRoom: per.subtotalRoom,
      serviceCharge: per.serviceChargeAmount,
      taxAmount: per.taxAmount,
      cityTaxAmount: per.cityTaxAmount,
      totalRoomAmount: per.totalRoomAmount
    };
  } else {
    pricing = calculateStayPricing(
      db,
      params.propertyId,
      targetRoomId,
      targetRatePlanId,
      targetIn,
      targetOut,
      params.newNightlyRateOverride !== undefined
        ? params.newNightlyRateOverride
        : !params.forceReprice && targetRoomId === stay.room_id
          ? stay.nightly_rate
          : undefined,
      stay.tax_exempt === 1,
      params.fxRate ?? 1
    );
  }
  const hdCount = (targetHdBefore ? 1 : 0) + (targetHdAfter ? 1 : 0);
  let newHalfDayAmount = halfDayAmount(pricing.nightlyRate, getHalfDayPercent(db, params.propertyId), hdCount);

  // Whole-suite half-day: reconcile this stay's amount against its
  // siblings so the booking total equals the suite-level half-day
  // exactly (see suiteHalfDayAmounts). Without this, a split nightly
  // rate with fractional cents drifted the total by a few piasters.
  if (staySuiteId) {
    if (bookingSuiteMode === 'WHOLE') {
      // Direct read (not getSuiteWithChildren, which throws for an
      // inactive suite): a missing/inactive suite just skips the
      // reconciliation instead of breaking the stay edit.
      const suiteRow = db
        .prepare('SELECT whole_rate FROM suites WHERE id = ? AND is_active = 1')
        .get(staySuiteId) as { whole_rate: number } | undefined;
      if (suiteRow) {
        const siblings = db
          .prepare(
            `SELECT id, half_day_before, half_day_after, half_day_amount FROM stays
           WHERE booking_id = ? AND suite_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')`
          )
          .all(stay.booking_id, staySuiteId) as Array<{
          id: number;
          half_day_before: number;
          half_day_after: number;
          half_day_amount: number;
        }>;
        const pct = getHalfDayPercent(db, params.propertyId);
        // Suite-level half-day = ONE slot (before/after) on the whole
        // rate, not one per child (see suiteHalfDayAmounts). Only
        // reconcile when the siblings' flags are uniform — the case the
        // wizard and the sibling propagation produce.
        const flags = siblings.map((sib) => ({
          before: sib.id === stay.id ? targetHdBefore : sib.half_day_before === 1,
          after: sib.id === stay.id ? targetHdAfter : sib.half_day_after === 1
        }));
        const uniform = flags.every((f) => f.before === flags[0].before && f.after === flags[0].after);
        if (uniform) {
          const slots = (flags[0].before ? 1 : 0) + (flags[0].after ? 1 : 0);
          // whole_rate is base currency; the half-day amounts are in the
          // booking currency, so convert first (fxRate = 1 for EGP).
          const suiteRateBooking = roundMoney(suiteRow.whole_rate * (params.fxRate ?? 1));
          const expected = roundMoney(halfDayAmount(suiteRateBooking, pct, slots));
          const actual = roundMoney(
            siblings.reduce(
              (s, sib) => s + (sib.id === stay.id ? newHalfDayAmount : Number(sib.half_day_amount || 0)),
              0
            )
          );
          const residual = roundMoney(expected - actual);
          if (residual !== 0) newHalfDayAmount = roundMoney(newHalfDayAmount + residual);
        }
      }
    }
  }

  db.prepare(
    `UPDATE stays
     SET room_id = ?, room_type_id = ?, rate_plan_id = ?, check_in_date = ?, check_out_date = ?,
         adults = ?, children = ?, nightly_rate = ?, subtotal_room = ?, tax_amount = ?,
         service_charge_amount = ?, city_tax_amount = ?, total_room_amount = ?,
         half_day_before = ?, half_day_after = ?, half_day_amount = ?,
         updated_at = datetime('now')
     WHERE id = ?`
  ).run(
    targetRoomId,
    newRoom.room_type_id,
    targetRatePlanId,
    targetIn,
    targetOut,
    targetAdults,
    targetChildren,
    pricing.nightlyRate,
    pricing.subtotalRoom,
    pricing.taxAmount,
    pricing.serviceCharge,
    pricing.cityTaxAmount ?? 0,
    pricing.totalRoomAmount,
    targetHdBefore ? 1 : 0,
    targetHdAfter ? 1 : 0,
    newHalfDayAmount,
    stay.id
  );

  // If checked in and room changed, swap physical room statuses
  if (stay.status === 'CHECKED_IN' && targetRoomId !== stay.room_id) {
    db.prepare("UPDATE rooms SET status = 'DIRTY', hk_status = 'DIRTY' WHERE id = ?").run(stay.room_id);
    db.prepare("UPDATE rooms SET status = 'OCCUPIED', hk_status = 'CLEAN' WHERE id = ?").run(targetRoomId);
  }

  // If room folio charge already posted, adjust difference cleanly.
  // "Posted" MUST include earlier ADJUSTMENT rows (same stay, description
  // 'تعديل إقامة …'): the old query counted only charge_type='ROOM', so a
  // SECOND edit computed its diff against the ORIGINAL total and posted
  // the first adjustment again — e.g. 5,200 → 7,800 → 10,400 came out as
  // 13,000. The half-day adjustment rows ('تعديل نصف يوم…') are excluded
  // here by description and counted in the half-day block below.
  // The adjustment also posts a balanced journal entry (like check-in):
  // without it the folio balance moved while GL Guest AR did not.
  const existingRoomCharge = db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS posted FROM folio_charges
       WHERE stay_id = ? AND status = 'POSTED'
       AND (charge_type = 'ROOM' OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %'))`
    )
    .get(stay.id) as { posted: number };
  const diff = roundMoney(pricing.totalRoomAmount - existingRoomCharge.posted);
  if (existingRoomCharge.posted > 0 && Math.abs(diff) > 0.01) {
    // (StayRow's type omits the stored pricing columns; read via cast.)
    const stayPricing = stay as unknown as {
      subtotal_room?: number;
      tax_amount?: number;
      service_charge_amount?: number;
      city_tax_amount?: number;
    };
    const subDiff = roundMoney(pricing.subtotalRoom - (stayPricing.subtotal_room || 0));
    const taxDiff = roundMoney(pricing.taxAmount - (stayPricing.tax_amount || 0));
    const svcDiff = roundMoney(pricing.serviceCharge - (stayPricing.service_charge_amount || 0));
    const cityDiff = roundMoney((pricing.cityTaxAmount ?? 0) - (stayPricing.city_tax_amount || 0));
    const adjDesc = `تعديل إقامة ${stay.stay_number} (${newRoom.room_number}: ${targetIn} → ${targetOut})`;
    const jeId = postStayAdjustmentJournal(db, {
      propertyId: params.propertyId,
      stay,
      user: params.user,
      reference: stay.stay_number,
      description: adjDesc,
      totalDiff: diff,
      components: [
        { role: 'REV_ROOM', amount: subDiff },
        { role: 'VAT_PAYABLE', amount: taxDiff },
        { role: 'SERVICE_PAYABLE', amount: svcDiff },
        { role: 'CITY_TAX_PAYABLE', amount: cityDiff }
      ]
    });
    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, 'ADJUSTMENT', 'RESERVATIONS', ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.propertyId,
      stay.booking_id,
      stay.id,
      String(stay.id),
      adjDesc,
      diff,
      roundMoney(taxDiff + svcDiff + cityDiff),
      diff,
      formatDateISO(),
      jeId,
      params.user.id
    );
  }

  // Same for an already-posted half-day charge (EXTRA 'نصف يوم…'), also
  // counting earlier half-day ADJUSTMENT rows so a second edit does not
  // double-count. Half-day carries no tax and joins the room revenue
  // line in the journal, exactly like check-in does.
  const existingHalfDay = db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS posted FROM folio_charges
       WHERE stay_id = ? AND status = 'POSTED'
       AND ((charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
         OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل نصف يوم%'))`
    )
    .get(stay.id) as { posted: number };
  const hdDiff = roundMoney(newHalfDayAmount - existingHalfDay.posted);
  if (existingHalfDay.posted > 0 && Math.abs(hdDiff) > 0.01) {
    const hdDesc = `تعديل نصف يوم إقامة ${stay.stay_number}`;
    const hdJeId = postStayAdjustmentJournal(db, {
      propertyId: params.propertyId,
      stay,
      user: params.user,
      reference: stay.stay_number,
      description: hdDesc,
      totalDiff: hdDiff,
      components: [{ role: 'REV_ROOM', amount: hdDiff }]
    });
    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, 'ADJUSTMENT', 'RESERVATIONS', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      params.propertyId,
      stay.booking_id,
      stay.id,
      String(stay.id),
      hdDesc,
      hdDiff,
      hdDiff,
      formatDateISO(),
      hdJeId,
      params.user.id
    );
  }

  return {
    oldStay: stay,
    newRoom,
    targetRoomId,
    targetIn,
    targetOut,
    targetAdults,
    targetChildren,
    targetRatePlanId,
    targetHdBefore,
    targetHdAfter,
    newHalfDayAmount,
    pricing
  };
}

export function updateStayDatesOrRoom(
  db: DatabaseSync,
  params: {
    propertyId: number;
    stayId: number;
    newRoomId?: number;
    newCheckInDate?: string;
    newCheckOutDate?: string;
    newAdults?: number;
    newChildren?: number;
    newNightlyRateOverride?: number;
    newRatePlanId?: number | null;
    halfDayBefore?: boolean;
    halfDayAfter?: boolean;
    reason?: string;
    user: AuthUser;
    fxRate?: number;
    forceReprice?: boolean;
  }
) {
  const result = updateStayCore(db, params);
  const { oldStay: stay, newRoom, targetRoomId, targetIn, targetOut, pricing } = result;

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, old_data_json, new_data_json, performed_by)
     VALUES (?, ?, ?, 'MODIFIED', ?, ?, ?, ?)`
  ).run(
    params.propertyId,
    stay.booking_id,
    stay.id,
    params.reason || `Moved/resized to Room ${newRoom.room_number} (${targetIn} -> ${targetOut})`,
    JSON.stringify({ roomId: stay.room_id, checkInDate: stay.check_in_date, checkOutDate: stay.check_out_date, total: stay.total_room_amount }),
    JSON.stringify({ roomId: targetRoomId, checkInDate: targetIn, checkOutDate: targetOut, total: pricing.totalRoomAmount }),
    params.user.id
  );

  const bookingRow = db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(stay.booking_id) as
    | { booking_number: string }
    | undefined;
  const bookingNumber = bookingRow?.booking_number || '';
  const changeParts: string[] = [];
  if (targetRoomId !== stay.room_id) {
    changeParts.push(`تم تغيير الغرفة من ${stay.room_number} إلى ${newRoom.room_number}`);
  }
  if (targetIn !== stay.check_in_date) {
    changeParts.push(`تم تعديل تاريخ الوصول من ${stay.check_in_date} إلى ${targetIn}`);
  }
  if (targetOut !== stay.check_out_date) {
    changeParts.push(`تم تعديل تاريخ المغادرة من ${stay.check_out_date} إلى ${targetOut}`);
  }
  if (pricing.nightlyRate !== stay.nightly_rate) {
    changeParts.push(`تم تعديل سعر الليلة من ${stay.nightly_rate} إلى ${pricing.nightlyRate}`);
  }
  writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'STAY_MODIFIED',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr:
      changeParts.length > 0
        ? `${changeParts.join(' — ')} (الحجز ${bookingNumber})`
        : `تم تعديل إقامة ${stay.stay_number} في الحجز ${bookingNumber}`,
    reason: params.reason || '',
    before: { room: stay.room_number, in: stay.check_in_date, out: stay.check_out_date, nightlyRate: stay.nightly_rate },
    after: { room: newRoom.room_number, in: targetIn, out: targetOut, nightlyRate: pricing.nightlyRate }
  });

  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, bookingId: stay.booking_id });
  return { stayId: stay.id, roomNumber: newRoom.room_number, checkInDate: targetIn, checkOutDate: targetOut, pricing };
}

/**
 * One stay row as loaded for check-in. The target stay and the
 * whole-suite siblings share the shape.
 */
type CheckInStayRow = {
  id: number;
  booking_id: number;
  booking_number: string;
  currency: string;
  stay_number: string;
  room_id: number;
  room_number: string;
  room_status: string;
  room_hk_status: string;
  primary_guest_id: number;
  check_in_date: string;
  check_out_date: string;
  nightly_rate: number;
  subtotal_room: number;
  tax_amount: number;
  service_charge_amount: number;
  total_room_amount: number;
  half_day_before: number;
  half_day_after: number;
  half_day_amount: number;
  status: string;
  suite_id: number | null;
  suite_mode: string;
  // Channel money (migration 028): the booking's channel + this stay's
  // collection mode decide which journal the check-in posts.
  channel_id: number | null;
  collection_mode: string;
  extension_of_stay_id: number | null;
  channel_gross: number;
  channel_commission: number;
  channel_commission_rate: number;
  channel_net_receivable: number;
};

/**
 * Check in ONE stay: stay CHECKED_IN + room OCCUPIED + status history +
 * room-charge posting (balanced journal entry) + stay history + Arabic
 * audit row. Called by checkInStay for the target stay and, for a
 * WHOLE-suite booking, for every CONFIRMED sibling stay as well.
 */
function checkInOneStay(db: DatabaseSync, propertyId: number, stay: CheckInStayRow, user: AuthUser): void {
  db.prepare("UPDATE stays SET status = 'CHECKED_IN', actual_check_in_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(stay.id);
  db.prepare("UPDATE rooms SET status = 'OCCUPIED', hk_status = 'CLEAN' WHERE id = ?").run(stay.room_id);
  db.prepare(
    `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
     VALUES (?, ?, ?, 'OCCUPIED', ?, ?)`
  ).run(propertyId, stay.room_id, stay.room_status, `Check-in ${stay.stay_number}`, user.id);

  // Post room charge + balanced journal entry if not posted yet
  // Channel money (design §7.5): the receivable for a CHANNEL_COLLECTED
  // stay is from the CHANNEL (1205/1206), never the guest — so no folio
  // ROOM charge is posted for it (the guest owes 0 for the room rate)
  // and the "already posted" check looks at the journal, not the folio.
  const isChannelStay = Boolean(stay.channel_id) && !stay.extension_of_stay_id;
  const isChannelCollected = isChannelStay && stay.collection_mode === 'CHANNEL_COLLECTED';
  const isChannelProperty = isChannelStay && stay.collection_mode === 'PROPERTY_COLLECTED';
  const channelRow = isChannelStay ? getChannelById(db, propertyId, stay.channel_id!) : undefined;
  const alreadyPosted = isChannelCollected
    ? db.prepare("SELECT id FROM journal_entries WHERE source_module = 'FRONT_DESK' AND source_id = ? LIMIT 1").get(String(stay.id))
    : db.prepare("SELECT id FROM folio_charges WHERE stay_id = ? AND charge_type = 'ROOM' AND status = 'POSTED' LIMIT 1").get(stay.id);

  // Half-day amount is posted with the room charge so the guest balance
  // does not drop when the stay leaves CONFIRMED: it is an EXTRA folio
  // charge ('نصف يوم…') and its value joins the room revenue line, so
  // the journal stays balanced. No tax/service charge applies to it.
  const hdAmount = roundMoney(stay.half_day_amount || 0);
  const roomChargeTotal = roundMoney(stay.total_room_amount + hdAmount);
  if (!alreadyPosted) {
    const nights = diffDaysISO(stay.check_in_date, stay.check_out_date);
    const hdCount = (stay.half_day_before ? 1 : 0) + (stay.half_day_after ? 1 : 0);
    // Channel money snapshot at consumption (design §7.2): gross is the
    // ex-tax room rate; commission at the snapshotted settings rate.
    let channelMoney: { gross: number; commission: number; net: number } | null = null;
    if (isChannelStay && channelRow) {
      const gross = stay.channel_gross > 0 ? stay.channel_gross : roundMoney(stay.subtotal_room + hdAmount);
      const rate = stay.channel_commission_rate > 0 ? stay.channel_commission_rate : channelRow.commission_rate;
      channelMoney = computeChannelMoney(gross, rate);
      db.prepare(
        `UPDATE stays SET channel_gross = ?, channel_commission = ?, channel_commission_rate = ?, channel_net_receivable = ? WHERE id = ?`
      ).run(channelMoney.gross, channelMoney.commission, rate, channelMoney.net, stay.id);
    }
    const receivableRole = isChannelCollected && channelRow
      ? channelRow.code === 'AIRBNB' ? 'CHANNEL_AR_AIRBNB' : 'CHANNEL_AR_BOOKING_COM'
      : 'GUEST_AR';
    const lines: JournalLineInput[] = [
      {
        accountId: getAccountIdByRole(db, propertyId, receivableRole),
        debit: roundMoney(stay.total_room_amount + hdAmount),
        credit: 0,
        description: isChannelCollected
          ? `إقامة ${stay.stay_number} - غرفة ${stay.room_number} (مستحق من ${channelRow?.name_ar || 'القناة'})`
          : `إقامة ${stay.stay_number} - غرفة ${stay.room_number}`,
        partyType: isChannelCollected ? 'CHANNEL' : 'GUEST',
        partyId: isChannelCollected ? (channelRow?.id ?? null) : stay.primary_guest_id
      },
      {
        accountId: getAccountIdByRole(db, propertyId, 'REV_ROOM'),
        debit: 0,
        credit: roundMoney(stay.subtotal_room + hdAmount),
        description: `إيراد غرفة ${stay.room_number}`,
        costCenterId: getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
      }
    ];
    if (stay.tax_amount > 0) {
      lines.push({
        accountId: getAccountIdByRole(db, propertyId, 'VAT_PAYABLE'),
        debit: 0,
        credit: stay.tax_amount,
        description: 'ضريبة القيمة المضافة'
      });
    }
    if (stay.service_charge_amount > 0) {
      lines.push({
        accountId: getAccountIdByRole(db, propertyId, 'SERVICE_PAYABLE'),
        debit: 0,
        credit: stay.service_charge_amount,
        description: 'رسوم الخدمة'
      });
    }
    // City tax (migration 014): credited to its own liability account,
    // like VAT and service — never folded into room revenue.
    const stayCityTax = (stay as { city_tax_amount?: number }).city_tax_amount || 0;
    if (stayCityTax > 0) {
      lines.push({
        accountId: getAccountIdByRole(db, propertyId, 'CITY_TAX_PAYABLE'),
        debit: 0,
        credit: stayCityTax,
        description: 'ضريبة المدينة'
      });
    }

    const je = postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `تسجيل وصول واستحقاق إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines
    });

    // Commission JE (design §7.5) — recognised when the stay is consumed.
    // CHANNEL_COLLECTED: Dr 5205 / Cr channel receivable (net = gross − commission).
    // PROPERTY_COLLECTED: Dr 5205 / Cr 2110 commission payable (a liability —
    // the guest is never charged the commission).
    if (channelMoney && channelMoney.commission > 0 && channelRow) {
      postJournalEntry(db, {
        propertyId,
        entryDate: formatDateISO(),
        sourceModule: 'FRONT_DESK',
        sourceId: stay.id,
        referenceNumber: `${stay.stay_number}-COMM`,
        description: `عمولة ${channelRow.name_ar} — إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
        createdBy: user.id,
        lines: [
          {
            accountId: getAccountIdByRole(db, propertyId, 'EXP_CHANNEL_COMMISSION'),
            debit: channelMoney.commission,
            credit: 0,
            description: `عمولة ${channelRow.name_ar} ${channelMoney.commission} على ${channelMoney.gross}`,
            costCenterId: getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
          },
          {
            accountId: getAccountIdByRole(
              db,
              propertyId,
              isChannelCollected
                ? channelRow.code === 'AIRBNB' ? 'CHANNEL_AR_AIRBNB' : 'CHANNEL_AR_BOOKING_COM'
                : 'CHANNEL_COMMISSION_PAYABLE'
            ),
            debit: 0,
            credit: channelMoney.commission,
            description: `عمولة ${channelRow.name_ar} مستحقة`
          }
        ]
      });
    }

    // CHANNEL_COLLECTED: the guest owes 0 for the room rate — no folio
    // ROOM charge (the receivable lives on the channel, §7.4 rule 1).
    // Guest-payable extras (buffet/laundry/tours) still post to the folio
    // through their own flows.
    if (!isChannelCollected) {
    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'ROOM', 'FRONT_DESK', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `إقامة غرفة ${stay.room_number} (${nights} ليلة)`,
      nights,
      stay.nightly_rate,
      roundMoney(stay.tax_amount + stay.service_charge_amount + ((stay as { city_tax_amount?: number }).city_tax_amount || 0)),
      stay.total_room_amount,
      formatDateISO(),
      je.id,
      user.id
    );

    if (hdAmount > 0) {
      const hdLabel =
        stay.half_day_before && stay.half_day_after
          ? 'نصف يوم قبل الوصول وبعد المغادرة'
          : stay.half_day_before
            ? 'نصف يوم قبل الوصول'
            : 'نصف يوم بعد المغادرة';
      db.prepare(
        `INSERT INTO folio_charges (
          property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
          description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
        ) VALUES (?, ?, ?, ?, 'EXTRA', 'FRONT_DESK', ?, ?, ?, ?, 0, ?, ?, ?, ?)`
      ).run(
        propertyId,
        stay.booking_id,
        stay.id,
        stay.primary_guest_id,
        String(stay.id),
        `${hdLabel} — غرفة ${stay.room_number} (${stay.stay_number})`,
        hdCount,
        roundMoney(hdAmount / hdCount),
        hdAmount,
        formatDateISO(),
        je.id,
        user.id
      );
    }
    }
  }

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CHECKED_IN', ?, ?)`
  ).run(propertyId, stay.booking_id, stay.id, `Checked in Room ${stay.room_number}`, user.id);

  writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_CHECKED_IN',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr: alreadyPosted
      ? `تم تسجيل دخول النزيل في الحجز ${stay.booking_number} — غرفة ${stay.room_number}`
      : `تم تسجيل دخول النزيل في الحجز ${stay.booking_number} — غرفة ${stay.room_number} — تم ترحيل الإقامة بقيمة ${roomChargeTotal} ${stay.currency}`,
    after: { roomNumber: stay.room_number, status: 'CHECKED_IN', roomChargeTotal }
  });
}

export function checkInStay(db: DatabaseSync, propertyId: number, stayId: number, user: AuthUser, opts?: { forceClean?: boolean }) {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode, b.channel_id
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as CheckInStayRow | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status !== 'CONFIRMED') {
    throw new ReservationError('INVALID_CHECKIN', `Cannot check in stay with status ${stay.status}`, 409);
  }
  if (stay.room_status === 'MAINTENANCE' || stay.room_status === 'OUT_OF_SERVICE' || stay.room_status === 'OCCUPIED') {
    throw new ReservationError('ROOM_NOT_READY', `Room ${stay.room_number} is currently ${stay.room_status}`, 409);
  }

  // Cleanliness gate (migration 029, HK-01 — the P0): a guest must never
  // be checked into a DIRTY / CLEANING room. The gate reads hk_status,
  // not rooms.status, so no manual status flip can smuggle a guest in.
  // A manager (housekeeping.operate + reservations.edit) may force it
  // from the error dialog; the override is audit-logged with a reason.
  const requireClean = getSetting(db, propertyId, 'hk_require_clean_for_checkin', '1') === '1';
  const assertClean = (roomNumber: string, hkStatus: string | undefined) => {
    if (!requireClean) return;
    if (hkStatus !== 'DIRTY' && hkStatus !== 'CLEANING') return;
    if (opts?.forceClean) {
      const perms = user.permissions || [];
      if (!perms.includes('housekeeping.operate') || !perms.includes('reservations.edit')) {
        throw new ReservationError('CLEAN_OVERRIDE_DENIED', 'Only a manager (housekeeping.operate + reservations.edit) can force check-in into a dirty room', 403);
      }
      writeArabicAuditLog(db, {
        propertyId,
        userId: user.id,
        username: user.username,
        action: 'CHECKIN_DIRTY_OVERRIDE',
        entityType: 'STAY',
        entityId: stay.id,
        entityLabel: stay.stay_number,
        messageAr: `تم تسجيل دخول قسري في غرفة ${roomNumber} رغم أن حالتها ${hkStatus === 'DIRTY' ? 'متسخة' : 'قيد التنظيف'} — تجاوز مدير`,
        after: { roomNumber, hkStatus }
      });
      return;
    }
    throw new ReservationError(
      'ROOM_NOT_CLEAN',
      `Room ${roomNumber} is ${hkStatus === 'DIRTY' ? 'dirty' : 'being cleaned'} — housekeeping must finish it first`,
      409
    );
  };
  assertClean(stay.room_number, stay.room_hk_status);

  // Deposit: check-in is NOT gated on the deposit any more (owner decision
  // 2026-12-03: "لا دخول عادي مش شرط انه دافع" — plain check-in, no
  // deposit condition). The deposit stays visible on the booking/room
  // card and the collection reminder keeps tracking the real due; only
  // the door is open. The old deposit_block_checkin setting is now
  // inert (kept in the DB so no migration is needed).
  //
  // (Previously: if getBookingPolicy(db, propertyId).depositBlockCheckin
  // && depositRemaining > 0, check-in threw DEPOSIT_REQUIRED 409.)

  // Whole-suite booking: a WHOLE suite is one unit — checking in one
  // room checks in every CONFIRMED room of the suite together, so the
  // booking lands on CHECKED_IN (not PARTIAL_IN) and every room becomes
  // OCCUPIED. All-or-nothing: every sibling room is validated BEFORE
  // anything is mutated, so a blocked room rejects the whole check-in.
  const suiteSiblings: CheckInStayRow[] =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (db
          .prepare(
            `SELECT s.*, r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode, b.channel_id
             FROM stays s
             JOIN rooms r ON r.id = s.room_id
             JOIN bookings b ON b.id = s.booking_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CONFIRMED'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as CheckInStayRow[])
      : [];
  for (const sib of suiteSiblings) {
    if (sib.room_status === 'MAINTENANCE' || sib.room_status === 'OUT_OF_SERVICE' || sib.room_status === 'OCCUPIED') {
      throw new ReservationError('ROOM_NOT_READY', `Room ${sib.room_number} is currently ${sib.room_status}`, 409);
    }
    assertClean(sib.room_number, sib.room_hk_status);
  }

  const staysToCheckIn = [stay, ...suiteSiblings];
  for (const s of staysToCheckIn) {
    checkInOneStay(db, propertyId, s, user);
  }

  // Sync booking status once, after all stays moved.
  syncBookingStatus(db, stay.booking_id);

  broadcastEvent(propertyId, 'FRONTDESK_CHANGED', { stayId: stay.id, action: 'CHECK_IN', stayIds: staysToCheckIn.map((s) => s.id) });
  return { stayId: stay.id, status: 'CHECKED_IN', roomNumber: stay.room_number, checkedInStayIds: staysToCheckIn.map((s) => s.id) };
}

/**
 * One stay row as loaded for check-out. The target stay and the
 * whole-suite siblings share the shape.
 */
type CheckOutStayRow = {
  id: number;
  booking_id: number;
  booking_number: string;
  stay_number: string;
  room_id: number;
  room_number: string;
  room_status: string;
  status: string;
  suite_id: number | null;
  suite_mode: string;
};

/**
 * Check out ONE stay: stay CHECKED_OUT + room DIRTY + status history +
 * automatic housekeeping task + stay history + Arabic audit row +
 * housekeeping notification. Called by checkOutStay for the target
 * stay and, for a WHOLE-suite booking, for every CHECKED_IN sibling.
 */
function checkOutOneStay(db: DatabaseSync, propertyId: number, stay: CheckOutStayRow, user: AuthUser): void {
  db.prepare("UPDATE stays SET status = 'CHECKED_OUT', actual_check_out_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(stay.id);
  db.prepare("UPDATE rooms SET status = 'DIRTY', hk_status = 'DIRTY' WHERE id = ?").run(stay.room_id);
  db.prepare(
    `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
     VALUES (?, ?, ?, 'DIRTY', ?, ?)`
  ).run(propertyId, stay.room_id, stay.room_status, `Check-out ${stay.stay_number}`, user.id);

  // Automatically create Housekeeping cleaning task on checkout!
  // TURNOVER when a new guest arrives into this room today (highest
  // priority, deadline = arrival time − SLA); otherwise CHECKOUT_CLEAN.
  // One open task per room: if the day board already made one, skip.
  const today = formatDateISO();
  const openTask = db
    .prepare(
      `SELECT id FROM housekeeping_tasks WHERE property_id = ? AND room_id = ?
       AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD') LIMIT 1`
    )
    .get(propertyId, stay.room_id);
  if (!openTask) {
    const arrival = db
      .prepare(
        `SELECT s.id FROM stays s WHERE s.property_id = ? AND s.room_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED' LIMIT 1`
      )
      .get(propertyId, stay.room_id, today);
    const isTurnover = Boolean(arrival);
    const checkInTime = (db.prepare('SELECT check_in_time FROM properties WHERE id = ?').get(propertyId) as { check_in_time: string } | undefined)?.check_in_time || '14:00';
    const slaMin = Number(getSetting(db, propertyId, 'hk_sla_minutes_turnover', '120')) || 120;
    const deadlineTime = getSetting(db, propertyId, 'hk_default_deadline_time', '14:00') || '14:00';
    let dueAt = `${today} ${deadlineTime}`;
    if (isTurnover) {
      const [h, m] = checkInTime.split(':').map(Number);
      const totalMin = h * 60 + m - slaMin;
      dueAt = `${today} ${String(Math.max(0, Math.floor(totalMin / 60))).padStart(2, '0')}:${String(Math.max(0, totalMin % 60)).padStart(2, '0')}`;
    }
    const checklist = JSON.stringify([
      { id: 'item-1', label_ar: 'تغيير الملاءات', label_en: 'Change bed linen', done: false, done_at: null, done_by: null, required: true },
      { id: 'item-2', label_ar: 'تعقيم الحمام', label_en: 'Sanitise bathroom', done: false, done_at: null, done_by: null, required: true },
      { id: 'item-3', label_ar: 'فحص المفقودات', label_en: 'Check for lost items', done: false, done_at: null, done_by: null, required: true }
    ]);
    db.prepare(
      `INSERT INTO housekeeping_tasks (property_id, room_id, stay_id, task_type, status, checklist_json, notes, work_date, priority, due_at)
       VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
    ).run(propertyId, stay.room_id, stay.id, isTurnover ? 'TURNOVER' : 'CHECKOUT_CLEAN', checklist, `مهمة تنظيف تلقائية بعد مغادرة ${stay.stay_number}`, today, isTurnover ? 'HIGH' : 'MEDIUM', dueAt);
  }

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CHECKED_OUT', ?, ?)`
  ).run(propertyId, stay.booking_id, stay.id, `Checked out Room ${stay.room_number}`, user.id);

  writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_CHECKED_OUT',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr: `تم تسجيل خروج النزيل من الحجز ${stay.booking_number} — غرفة ${stay.room_number} — الغرفة بحاجة للتنظيف`,
    after: { roomNumber: stay.room_number, status: 'CHECKED_OUT' }
  });

  emitNotification(db, {
    propertyId,
    type: 'ROOM_READY_CLEANING',
    audience: { roleCode: 'HOUSEKEEPING_STAFF' },
    titleAr: `غرفة ${stay.room_number} بحاجة للتنظيف`,
    titleEn: `Room ${stay.room_number} Needs Checkout Cleaning`,
    bodyAr: `تم تسجيل مغادرة ${stay.stay_number}`,
    bodyEn: `Checkout completed for ${stay.stay_number}`,
    linkRoute: '/housekeeping',
    entityType: 'ROOM',
    entityId: stay.room_id,
    data: { roomId: stay.room_id, roomNumber: stay.room_number, stayId: stay.id },
    dedupKey: `ROOM_READY:${stay.id}`
  });
}

export function checkOutStay(
  db: DatabaseSync,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  opts?: { forceWithBalance?: boolean; overrideReason?: string }
) {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, r.status AS room_status, b.booking_number, b.suite_id, b.suite_mode
       FROM stays s JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as CheckOutStayRow | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status !== 'CHECKED_IN') {
    throw new ReservationError('INVALID_CHECKOUT', `Cannot check out stay with status ${stay.status}`, 409);
  }

  // P0 (Track 1): a guest must never leave with a REAL balance due.
  // The block is on the GUEST due (guestDue): a payment the receptionist
  // already recorded counts as paid on the guest's account even while it
  // waits for approval, so a pending-covered booking checks out WITHOUT
  // a manager override — the pending warning + manager notification
  // below still fire, so the unconfirmed money stays visible. Only a
  // manager may override a real (uncovered) due, explicitly, with a
  // reason, and the override is audit-logged (same pattern as the
  // dirty-room check-in override). The manager alert below still fires
  // on an override, so the balance stays visible after the guest leaves.
  const checkoutFinPre = getBookingFinancialSummary(db, stay.booking_id);
  if (checkoutFinPre.guestDue > 0.01) {
    if (!opts?.forceWithBalance) {
      throw new ReservationError(
        'CHECKOUT_BALANCE_DUE',
        `Cannot check out ${stay.booking_number} (room ${stay.room_number}) with balance due ${roundMoney(checkoutFinPre.guestDue)} ${checkoutFinPre.currency} of total ${roundMoney(checkoutFinPre.totalAmount || 0)} ${checkoutFinPre.currency} — collect the payment first`,
        409
      );
    }
    const managerRoles = new Set(['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER']);
    if (!managerRoles.has(user.roleCode)) {
      throw new ReservationError(
        'CHECKOUT_OVERRIDE_DENIED',
        'Only a manager (Hotel Manager / Front Desk Manager) can check out a guest with a balance due',
        403
      );
    }
    const overrideReason = (opts.overrideReason || '').trim();
    if (!overrideReason) {
      throw new ReservationError('CHECKOUT_OVERRIDE_REASON_REQUIRED', 'A reason is required to check out with a balance due', 400);
    }
    writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'CHECKOUT_BALANCE_OVERRIDE',
      entityType: 'STAY',
      entityId: stay.id,
      entityLabel: stay.stay_number,
      messageAr: `تجاوز مدير: تم تسجيل مغادرة الحجز ${stay.booking_number} — غرفة ${stay.room_number} — رغم وجود رصيد مستحق ${roundMoney(checkoutFinPre.guestDue)} ${checkoutFinPre.currency} — السبب: ${overrideReason}`,
      reason: overrideReason,
      after: { roomNumber: stay.room_number, balanceDue: checkoutFinPre.guestDue, officialBalanceDue: checkoutFinPre.balanceDue, currency: checkoutFinPre.currency }
    });
  }

  // Whole-suite booking: checking out one room checks out every
  // CHECKED_IN room of the suite together, so the booking lands on
  // CHECKED_OUT (not PARTIAL_OUT). Siblings in another status (e.g. a
  // room checked out earlier, before this fix) are left alone — the
  // sync below still lands the booking on the right status.
  const suiteSiblings: CheckOutStayRow[] =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (db
          .prepare(
            `SELECT s.*, r.room_number, r.status AS room_status, b.booking_number, b.suite_id, b.suite_mode
             FROM stays s JOIN rooms r ON r.id = s.room_id
             JOIN bookings b ON b.id = s.booking_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CHECKED_IN'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as CheckOutStayRow[])
      : [];

  const staysToCheckOut = [stay, ...suiteSiblings];
  for (const s of staysToCheckOut) {
    checkOutOneStay(db, propertyId, s, user);
  }

  // Sync booking status once, after all stays moved.
  syncBookingStatus(db, stay.booking_id);

  // Checked out with a REAL balance due (error): the receipt-serial fraud
  // check from the shifts design — the booking still shows due, so the
  // manager/accountant must see it now, not at month-end. Amounts come
  // from getBookingFinancialSummary, the same source as the folio. This
  // fires ONLY on the guest due (guestDue): a booking whose official due
  // is covered by pending payments gets the pending warning below instead.
  const checkoutFin = getBookingFinancialSummary(db, stay.booking_id);
  let pendingWarning: { amount: number; currency: string; count: number } | undefined;
  if (checkoutFin.guestDue > 0.01) {
    const currency = checkoutFin.currency;
    emitNotification(db, {
      propertyId,
      type: 'CHECKED_OUT_WITH_BALANCE',
      severity: 'error',
      audience: { roleCodes: ['HOTEL_MANAGER', 'ACCOUNTANT', 'FRONT_DESK_MANAGER'] },
      titleAr: `مغادرة برصيد مستحق — ${stay.booking_number}`,
      titleEn: `Checked out with balance due — ${stay.booking_number}`,
      bodyAr: `تم تسجيل خروج الحجز ${stay.booking_number} (غرفة ${stay.room_number}) وما زال عليه رصيد مستحق ${roundMoney(checkoutFin.guestDue)} ${currency} من إجمالي ${roundMoney(checkoutFin.totalAmount || 0)} ${currency}`,
      bodyEn: `Booking ${stay.booking_number} (room ${stay.room_number}) checked out with balance due ${roundMoney(checkoutFin.guestDue)} ${currency} of total ${roundMoney(checkoutFin.totalAmount || 0)} ${currency}`,
      linkRoute: '/reservations',
      entityType: 'BOOKING',
      entityId: stay.booking_id,
      data: { bookingId: stay.booking_id, bookingNumber: stay.booking_number, roomNumber: stay.room_number, balanceDue: checkoutFin.guestDue, officialBalanceDue: checkoutFin.balanceDue, totalAmount: checkoutFin.totalAmount || 0, currency },
      dedupKey: `CHECKED_OUT_BALANCE:${stay.booking_id}`
    });
  } else if (checkoutFin.balanceDue > 0.01) {
    // Checked out with the official due covered ONLY by pending-approval
    // payments: the guest owed nothing on his account, so no override was
    // needed — but the money is still unconfirmed, so the manager is
    // warned (and the caller gets pendingWarning in the result).
    const currency = checkoutFin.currency;
    const pendingCount = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM payments WHERE booking_id = ? AND status = 'PENDING_APPROVAL' AND direction = 'INBOUND'`
          )
          .get(stay.booking_id) as { cnt: number }
      ).cnt || 0
    );
    pendingWarning = { amount: roundMoney(checkoutFin.pendingCoveredDue), currency, count: pendingCount };
    emitNotification(db, {
      propertyId,
      type: 'CHECKED_OUT_WITH_PENDING',
      severity: 'warning',
      audience: { roleCodes: ['HOTEL_MANAGER', 'ACCOUNTANT', 'FRONT_DESK_MANAGER'] },
      titleAr: `مغادرة بمبالغ معلّقة بانتظار التأكيد — ${stay.booking_number}`,
      titleEn: `Checked out with pending amounts awaiting confirmation — ${stay.booking_number}`,
      bodyAr: `تم تسجيل خروج الحجز ${stay.booking_number} (غرفة ${stay.room_number}) وعليه مبلغ معلّق بانتظار التأكيد ${roundMoney(checkoutFin.pendingCoveredDue)} ${currency} — راجع الاعتماد قبل اعتباره محصَّلًا`,
      bodyEn: `Booking ${stay.booking_number} (room ${stay.room_number}) checked out with ${roundMoney(checkoutFin.pendingCoveredDue)} ${currency} pending approval — review the approval before counting it as collected`,
      linkRoute: '/reservations',
      entityType: 'BOOKING',
      entityId: stay.booking_id,
      data: { bookingId: stay.booking_id, bookingNumber: stay.booking_number, roomNumber: stay.room_number, pendingAmount: checkoutFin.pendingCoveredDue, pendingCount, officialBalanceDue: checkoutFin.balanceDue, currency },
      dedupKey: `CHECKED_OUT_PENDING:${stay.booking_id}`
    });
  }

  broadcastEvent(propertyId, 'FRONTDESK_CHANGED', { stayId: stay.id, action: 'CHECK_OUT', stayIds: staysToCheckOut.map((s) => s.id) });
  return { stayId: stay.id, status: 'CHECKED_OUT', roomStatus: 'DIRTY', checkedOutStayIds: staysToCheckOut.map((s) => s.id), ...(pendingWarning ? { pendingWarning } : {}) };
}

/**
 * The policy cancellation fee for a stay, from the hotel's Settings
 * (bookingPolicy): free if check-in is more than `cancelFreeDays` away,
 * else `cancelFeeNights` nights' rate. Defaults (1 free day, 1 night)
 * reproduce the old hardcoded rule exactly. Shared by `cancelStay` and
 * by the cancel route's waiver check, so the policy fee the manager
 * approves is exactly the fee the stay would have paid.
 */
function policyCancellationFee(
  db: DatabaseSync,
  propertyId: number,
  stay: { check_in_date: string },
  suiteNightlyTotal: number
): number {
  const policy = getBookingPolicy(db, propertyId);
  const daysUntilCheckIn = diffDaysISO(formatDateISO(), stay.check_in_date);
  return daysUntilCheckIn > policy.cancelFreeDays ? 0 : roundMoney(suiteNightlyTotal * policy.cancelFeeNights);
}

export type PolicyCancellationFee = {
  policyFee: number;
  currency: string;
  bookingId: number;
  bookingNumber: string;
  stayNumber: string;
  roomNumber: string;
  channelId: number | null;
  collectionMode: string;
};

/**
 * The policy fee for a stay WITHOUT cancelling it — the cancel route
 * uses it to detect a waiver (explicit fee below the policy fee) before
 * anything is mutated. Status guards mirror `cancelStay` exactly, so a
 * waiver request for an un-cancellable stay fails the same way a direct
 * cancel would.
 */
export function getPolicyCancellationFee(db: DatabaseSync, propertyId: number, stayId: number): PolicyCancellationFee {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, b.booking_number, b.currency, b.suite_id, b.suite_mode,
              b.channel_id, b.collection_mode AS booking_collection_mode
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        currency: string;
        stay_number: string;
        room_number: string;
        check_in_date: string;
        nightly_rate: number;
        status: string;
        suite_id: number | null;
        suite_mode: string;
        channel_id: number | null;
        booking_collection_mode: string;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status === 'CHECKED_IN' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('CANNOT_CANCEL', `Cannot cancel stay in ${stay.status} status`, 409);
  }
  if (stay.status === 'CANCELLED') {
    throw new ReservationError('ALREADY_CANCELLED', 'Stay is already cancelled', 409);
  }

  const suiteSiblings =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (db
          .prepare(
            `SELECT s.nightly_rate FROM stays s
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CONFIRMED'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as Array<{ nightly_rate: number }>)
      : [];
  const suiteNightlyTotal = roundMoney(
    stay.nightly_rate + suiteSiblings.reduce((sum, s) => sum + (s.nightly_rate || 0), 0)
  );

  return {
    policyFee: policyCancellationFee(db, propertyId, stay, suiteNightlyTotal),
    currency: stay.currency,
    bookingId: stay.booking_id,
    bookingNumber: stay.booking_number,
    stayNumber: stay.stay_number,
    roomNumber: stay.room_number,
    channelId: stay.channel_id,
    collectionMode: stay.booking_collection_mode
  };
}

export function cancelStay(
  db: DatabaseSync,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  reason?: string,
  cancellationFeeOverride?: number,
  commissionTreatment?: 'WAIVED' | 'CHARGED' | 'CHARGED_PARTIAL',
  commissionAmount?: number
) {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode,
              b.channel_id, b.collection_mode AS booking_collection_mode
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        currency: string;
        stay_number: string;
        room_id: number;
        room_number: string;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        primary_guest_id: number;
        status: string;
        suite_id: number | null;
        suite_mode: string;
        channel_id: number | null;
        collection_mode: string;
        extension_of_stay_id: number | null;
        channel_commission_rate: number;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status === 'CHECKED_IN' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('CANNOT_CANCEL', `Cannot cancel stay in ${stay.status} status`, 409);
  }
  if (stay.status === 'CANCELLED') {
    throw new ReservationError('ALREADY_CANCELLED', 'Stay is already cancelled', 409);
  }

  // Channel cancellation commission (design §7.4 rule 4): the treatment is
  // explicit and mandatory for a CHANNEL_COLLECTED stay — never assumed.
  // (A stay can only be cancelled while CONFIRMED, i.e. before check-in,
  // so no channel receivable JE exists yet to reverse; the choice is
  // recorded on the stay and, for CHARGED, the commission on the fee.)
  const isChannelCollected = Boolean(stay.channel_id) && stay.collection_mode === 'CHANNEL_COLLECTED' && !stay.extension_of_stay_id;
  if (isChannelCollected) {
    if (!commissionTreatment || !['WAIVED', 'CHARGED', 'CHARGED_PARTIAL'].includes(commissionTreatment)) {
      throw new ReservationError(
        'COMMISSION_TREATMENT_REQUIRED',
        'Cancelling a channel-collected booking requires choosing the commission treatment: WAIVED (waived by the channel) or CHARGED (commission applies, e.g. no-show fee)',
        409
      );
    }
    if (commissionTreatment === 'CHARGED_PARTIAL' && !(Number(commissionAmount) > 0)) {
      throw new ReservationError('COMMISSION_AMOUNT_REQUIRED', 'CHARGED_PARTIAL requires an explicit commission amount', 400);
    }
  }

  // Whole-suite booking: cancelling one room cancels the whole suite
  // (the suite is one unit). The cancellation fee is one night of the
  // WHOLE suite rate — the split nightly rates summed — charged once.
  const suiteSiblings =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (db
          .prepare(
            `SELECT s.id, s.stay_number, s.room_id, s.nightly_rate, r.room_number
             FROM stays s JOIN rooms r ON r.id = s.room_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CONFIRMED'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as Array<{
          id: number;
          stay_number: string;
          room_id: number;
          nightly_rate: number;
          room_number: string;
        }>)
      : [];
  const suiteNightlyTotal = roundMoney(
    stay.nightly_rate + suiteSiblings.reduce((sum, s) => sum + (s.nightly_rate || 0), 0)
  );

  // Cancellation-fee policy, from the hotel's Settings (bookingPolicy):
  // - An explicit fee in the request always wins, if >= 0.
  // - Otherwise the policy fee (see `policyCancellationFee`).
  // - No-show handling is the same rule applied at check-in date.
  // NOTE: waiving/reducing the fee below the policy fee is NOT decided
  // here — the cancel route intercepts it first and routes it to a
  // manager approval (BOOKING_CANCEL_FEE); an approved waiver arrives
  // back here through the approval executor with the approved fee.
  let cancellationFee = 0;
  if (cancellationFeeOverride !== undefined && cancellationFeeOverride !== null) {
    cancellationFee = roundMoney(Number(cancellationFeeOverride));
    if (cancellationFee < 0) throw new ReservationError('INVALID_FEE', 'Cancellation fee cannot be negative');
  } else {
    cancellationFee = policyCancellationFee(db, propertyId, stay, suiteNightlyTotal);
  }

  db.prepare("UPDATE stays SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").run(stay.id);
  db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(stay.room_id);
  // A cancelled arrival frees its room and cancels its open cleaning
  // task (no points — a cancelled task awards nothing).
  db.prepare(
    `UPDATE housekeeping_tasks SET status = 'CANCELLED'
     WHERE property_id = ? AND stay_id = ? AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
  ).run(propertyId, stay.id);
  if (isChannelCollected && commissionTreatment) {
    const cancelCommission = commissionTreatment === 'CHARGED_PARTIAL'
      ? roundMoney(Number(commissionAmount))
      : commissionTreatment === 'CHARGED'
        ? roundMoney((cancellationFee * (stay.channel_commission_rate > 0 ? stay.channel_commission_rate : (getChannelById(db, propertyId, stay.channel_id!)?.commission_rate ?? 0))) / 100)
        : 0;
    db.prepare("UPDATE stays SET channel_cancel_treatment = ?, channel_cancel_amount = ? WHERE id = ?").run(
      commissionTreatment, cancelCommission, stay.id
    );
  }

  // Post the cancellation fee as a folio charge + balanced journal entry,
  // so it shows in the guest balance instead of disappearing.
  if (cancellationFee > 0) {
    const je = postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `رسوم إلغاء إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines: [
        {
          accountId: getAccountIdByRole(db, propertyId, 'GUEST_AR'),
          debit: cancellationFee,
          credit: 0,
          description: `رسوم إلغاء ${stay.stay_number}`,
          partyType: 'GUEST',
          partyId: stay.primary_guest_id
        },
        {
          accountId: getAccountIdByRole(db, propertyId, 'REV_OTHER'),
          debit: 0,
          credit: cancellationFee,
          description: 'رسوم إلغاء حجز',
          costCenterId: getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
        }
      ]
    });

    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'CANCELLATION_FEE', 'FRONT_DESK', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `رسوم إلغاء إقامة غرفة ${stay.room_number}`,
      cancellationFee,
      cancellationFee,
      formatDateISO(),
      je.id,
      user.id
    );
  }

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CANCELLED', ?, ?)`
  ).run(
    propertyId,
    stay.booking_id,
    stay.id,
    `${reason || 'Cancelled'}${cancellationFee > 0 ? ` — cancellation fee ${cancellationFee}` : ' — no cancellation fee'}`,
    user.id
  );

  writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_CANCELLED',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr:
      cancellationFee > 0
        ? `تم إلغاء الحجز ${stay.booking_number} مع رسوم إلغاء ${cancellationFee} ${stay.currency} — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`
        : `تم إلغاء الحجز ${stay.booking_number} بدون رسوم إلغاء — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`,
    reason: reason || 'Cancelled',
    after: { cancellationFee, roomNumber: stay.room_number }
  });

  // Whole-suite booking: the sibling rooms are cancelled together, with
  // no additional fee (the fee above already covers the whole suite).
  for (const sib of suiteSiblings) {
    db.prepare("UPDATE stays SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").run(sib.id);
    db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(sib.room_id);
    db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
       VALUES (?, ?, ?, 'CANCELLED', ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      sib.id,
      `تم إلغاء غرفة ${sib.room_number} مع إلغاء السويت الكامل — بدون رسوم إضافية`,
      user.id
    );
    writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'STAY_CANCELLED',
      entityType: 'STAY',
      entityId: sib.id,
      entityLabel: sib.stay_number,
      messageAr: `تم إلغاء غرفة ${sib.room_number} مع إلغاء السويت الكامل`,
      reason: reason || 'Cancelled',
      after: { cancellationFee: 0, roomNumber: sib.room_number }
    });
  }

  // Sync AFTER the siblings are cancelled: syncing before the loop saw
  // [CANCELLED, CONFIRMED, CONFIRMED] and left the booking CONFIRMED.
  syncBookingStatus(db, stay.booking_id);

  broadcastEvent(propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, status: 'CANCELLED', cancellationFee });
  return { stayId: stay.id, status: 'CANCELLED', cancellationFee };
}

/**
 * Mark a stay as no-show (migration 014 — the `no_show_fee_nights`
 * setting was dead until now: editable in Settings, never read by any
 * code, and no mark-no-show action existed at all).
 *
 * Only a CONFIRMED stay can be marked (the guest simply never arrived).
 * The fee is `no_show_fee_nights` × the nightly rate — default 1 night —
 * charged once as a folio charge with a balanced journal entry, exactly
 * like a cancellation fee (same charge type, so the financial summary
 * counts it as a fee, not as room revenue). The stay leaves the planned
 * room total (the summary excludes NO_SHOW stays), the room is freed,
 * and an Arabic audit row is written. A whole-suite booking marks all
 * siblings NO_SHOW together, fee charged once on the whole-suite rate.
 * An explicit fee in the call always wins, like the cancellation path.
 */
export function markStayNoShow(
  db: DatabaseSync,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  reason?: string,
  feeOverride?: number | null
) {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        currency: string;
        stay_number: string;
        room_id: number;
        room_number: string;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        primary_guest_id: number;
        status: string;
        suite_id: number | null;
        suite_mode: string;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status === 'NO_SHOW') {
    throw new ReservationError('ALREADY_NO_SHOW', 'Stay is already marked as no-show', 409);
  }
  if (stay.status !== 'CONFIRMED') {
    throw new ReservationError('CANNOT_NO_SHOW', `Cannot mark stay in ${stay.status} status as no-show`, 409);
  }

  const suiteSiblings =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (db
          .prepare(
            `SELECT s.id, s.stay_number, s.room_id, s.nightly_rate, r.room_number
             FROM stays s JOIN rooms r ON r.id = s.room_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CONFIRMED'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as Array<{
          id: number;
          stay_number: string;
          room_id: number;
          nightly_rate: number;
          room_number: string;
        }>)
      : [];
  const suiteNightlyTotal = roundMoney(
    stay.nightly_rate + suiteSiblings.reduce((sum, s) => sum + (s.nightly_rate || 0), 0)
  );

  let noShowFee = 0;
  if (feeOverride !== undefined && feeOverride !== null) {
    noShowFee = roundMoney(Number(feeOverride));
    if (noShowFee < 0) throw new ReservationError('INVALID_FEE', 'No-show fee cannot be negative');
  } else {
    const policy = getBookingPolicy(db, propertyId);
    noShowFee = roundMoney(suiteNightlyTotal * policy.noShowFeeNights);
  }

  db.prepare("UPDATE stays SET status = 'NO_SHOW', updated_at = datetime('now') WHERE id = ?").run(stay.id);
  db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(stay.room_id);

  if (noShowFee > 0) {
    const je = postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `رسوم عدم حضور إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines: [
        {
          accountId: getAccountIdByRole(db, propertyId, 'GUEST_AR'),
          debit: noShowFee,
          credit: 0,
          description: `رسوم عدم حضور ${stay.stay_number}`,
          partyType: 'GUEST',
          partyId: stay.primary_guest_id
        },
        {
          accountId: getAccountIdByRole(db, propertyId, 'REV_OTHER'),
          debit: 0,
          credit: noShowFee,
          description: 'رسوم عدم حضور حجز',
          costCenterId: getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
        }
      ]
    });

    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'CANCELLATION_FEE', 'FRONT_DESK', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `رسوم عدم حضور إقامة غرفة ${stay.room_number}`,
      noShowFee,
      noShowFee,
      formatDateISO(),
      je.id,
      user.id
    );
  }

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'NO_SHOW', ?, ?)`
  ).run(
    propertyId,
    stay.booking_id,
    stay.id,
    `${reason || 'No-show'}${noShowFee > 0 ? ` — no-show fee ${noShowFee}` : ' — no no-show fee'}`,
    user.id
  );

  writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_NO_SHOW',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr:
      noShowFee > 0
        ? `تم تسجيل عدم حضور النزيل في الحجز ${stay.booking_number} مع رسوم عدم حضور ${noShowFee} ${stay.currency} — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`
        : `تم تسجيل عدم حضور النزيل في الحجز ${stay.booking_number} بدون رسوم — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`,
    reason: reason || 'No-show',
    after: { noShowFee, roomNumber: stay.room_number }
  });

  for (const sib of suiteSiblings) {
    db.prepare("UPDATE stays SET status = 'NO_SHOW', updated_at = datetime('now') WHERE id = ?").run(sib.id);
    db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(sib.room_id);
    writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'STAY_NO_SHOW',
      entityType: 'STAY',
      entityId: sib.id,
      entityLabel: sib.stay_number,
      messageAr: `تم تسجيل عدم حضور غرفة ${sib.room_number} مع عدم حضور السويت الكامل`,
      reason: reason || 'No-show',
      after: { noShowFee: 0, roomNumber: sib.room_number }
    });
  }

  // Sync AFTER the siblings are marked: syncing before the loop saw
  // [NO_SHOW, CONFIRMED, CONFIRMED] and left the booking CONFIRMED.
  syncBookingStatus(db, stay.booking_id);

  broadcastEvent(propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, status: 'NO_SHOW', noShowFee });
  return { stayId: stay.id, status: 'NO_SHOW', noShowFee };
}

// NO_SHOW: a booking whose stays are all NO_SHOW (or NO_SHOW/CANCELLED
// mixed, nothing else) is itself NO_SHOW. It used to fall through to
// the CONFIRMED default — that is why all-no-show bookings such as
// BK-2026-0009 stayed CONFIRMED.
export function syncBookingStatus(db: DatabaseSync, bookingId: number): void {
  const stays = db.prepare('SELECT status FROM stays WHERE booking_id = ?').all(bookingId) as { status: string }[];
  if (stays.length === 0) return;

  const statuses = stays.map((s) => s.status);
  let nextStatus = 'CONFIRMED';
  if (statuses.every((s) => s === 'CANCELLED')) nextStatus = 'CANCELLED';
  else if (statuses.every((s) => s === 'NO_SHOW' || s === 'CANCELLED')) nextStatus = 'NO_SHOW';
  else if (statuses.every((s) => s === 'CHECKED_OUT' || s === 'CANCELLED')) nextStatus = 'CHECKED_OUT';
  else if (statuses.every((s) => s === 'CHECKED_IN')) nextStatus = 'CHECKED_IN';
  else if (statuses.some((s) => s === 'CHECKED_OUT') && statuses.some((s) => s === 'CHECKED_IN')) nextStatus = 'PARTIAL_OUT';
  else if (statuses.some((s) => s === 'CHECKED_IN')) nextStatus = 'PARTIAL_IN';

  db.prepare("UPDATE bookings SET status = ?, updated_at = datetime('now') WHERE id = ?").run(nextStatus, bookingId);
}

// ===== GROUP OPERATIONS (Track 1 P1) =====
// A group used to be six separate everythings. These functions treat the
// group as one unit: one folio (the sum of its bookings' financial
// summaries, converted to base at the STORED rate — never 1:1), one
// balance, one bulk check-in/out, one cancel. Money rules are inherited
// from getBookingFinancialSummary, so approved-only paid / pending-never-
// reduces-due / FX-safe conversion hold at group level exactly as they do
// per booking.

export interface GroupBookingLine {
  bookingId: number;
  bookingNumber: string;
  guestName: string;
  currency: string;
  status: string;
  checkInDate: string;
  checkOutDate: string;
  rooms: Array<{ stayId: number; roomNumber: string; status: string; checkInDate: string; checkOutDate: string }>;
  totalAmount: number;
  netCollected: number;
  balanceDue: number;
  /** Guest view: balanceDue minus pending-approval payments (see getBookingFinancialSummary). */
  guestDue: number;
  pendingApprovalAmount: number;
  overpayment: number;
}

export interface GroupFinancialSummary {
  groupId: number;
  groupCode: string;
  groupName: string;
  status: string;
  derivedStatus: string;
  baseCurrency: string;
  bookings: GroupBookingLine[];
  counts: { bookings: number; stays: number; guests: number; confirmedStays: number; checkedInStays: number; checkedOutStays: number };
  totalsBase: { total: number; paid: number; due: number; guestDue: number; pending: number; overpayment: number };
  fxUnconvertedCurrencies: string[];
}

/** Derive the group lifecycle status from its bookings — the
 * `booking_groups.status` enum existed for years but nothing ever wrote
 * it. Same shape as syncBookingStatus, at group level. */
export function deriveGroupStatus(bookingStatuses: string[]): string {
  if (bookingStatuses.length === 0) return 'ACTIVE';
  if (bookingStatuses.every((s) => s === 'CANCELLED')) return 'CANCELLED';
  if (bookingStatuses.every((s) => s === 'NO_SHOW' || s === 'CANCELLED')) return 'CANCELLED';
  if (bookingStatuses.every((s) => s === 'CHECKED_OUT' || s === 'CANCELLED')) return 'CHECKED_OUT';
  if (bookingStatuses.some((s) => s === 'CHECKED_IN' || s === 'PARTIAL_IN')) return 'CHECKED_IN';
  if (bookingStatuses.some((s) => s === 'CHECKED_OUT')) return 'CHECKED_IN';
  return 'CONFIRMED';
}

/** Write the derived status back to the master row (only when changed). */
export function syncGroupStatus(db: DatabaseSync, groupId: number): string {
  const rows = db
    .prepare('SELECT status FROM bookings WHERE booking_group_id = ?')
    .all(groupId) as Array<{ status: string }>;
  const derived = deriveGroupStatus(rows.map((r) => r.status));
  db.prepare("UPDATE booking_groups SET status = ? WHERE id = ? AND status != ?").run(derived, groupId, derived);
  return derived;
}

export function getGroupFinancialSummary(db: DatabaseSync, propertyId: number, groupId: number): GroupFinancialSummary {
  const group = db
    .prepare('SELECT id, group_code, group_name, status FROM booking_groups WHERE id = ? AND property_id = ?')
    .get(groupId, propertyId) as { id: number; group_code: string; group_name: string; status: string } | undefined;
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'Group not found', 404);
  const base = getBaseCurrency(db, propertyId);

  const bookingRows = db
    .prepare(
      `SELECT bk.id, bk.booking_number, bk.currency, bk.status, g.full_name_ar, g.full_name,
              MIN(s.check_in_date) AS min_in, MAX(s.check_out_date) AS max_out
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN stays s ON s.booking_id = bk.id AND s.status != 'CANCELLED'
       WHERE bk.property_id = ? AND bk.booking_group_id = ?
       GROUP BY bk.id ORDER BY min_in ASC, bk.id ASC`
    )
    .all(propertyId, groupId) as Array<Record<string, unknown>>;

  const bookings: GroupBookingLine[] = bookingRows.map((b) => {
    const fin = getBookingFinancialSummary(db, Number(b.id));
    const stays = db
      .prepare(
        `SELECT s.id AS stay_id, r.room_number, s.status, s.check_in_date, s.check_out_date
         FROM stays s JOIN rooms r ON r.id = s.room_id
         WHERE s.booking_id = ? AND s.status != 'CANCELLED' ORDER BY s.id ASC`
      )
      .all(Number(b.id)) as Array<{ stay_id: number; room_number: string; status: string; check_in_date: string; check_out_date: string }>;
    return {
      bookingId: Number(b.id),
      bookingNumber: String(b.booking_number),
      guestName: String(b.full_name_ar || b.full_name || ''),
      currency: String(b.currency || base),
      status: String(b.status),
      checkInDate: String(b.min_in || ''),
      checkOutDate: String(b.max_out || ''),
      rooms: stays.map((s) => ({ stayId: s.stay_id, roomNumber: s.room_number, status: s.status, checkInDate: s.check_in_date, checkOutDate: s.check_out_date })),
      totalAmount: fin.totalAmount,
      netCollected: fin.netCollected,
      balanceDue: fin.balanceDue,
      guestDue: fin.guestDue,
      pendingApprovalAmount: fin.pendingApprovalAmount,
      overpayment: fin.overpayment
    };
  });

  // Convert each booking's own-currency figures to base at the STORED
  // rate. A booking in a currency with no stored rate is EXCLUDED from
  // the totals (never 1:1) and its currency is flagged — the headline
  // due is then incomplete, and the UI says so next to the number.
  const toBase = (pick: (l: GroupBookingLine) => number) =>
    sumInBaseCurrency(db, propertyId, bookings.map((l) => ({ amount: pick(l), currency: l.currency })));
  const totalConv = toBase((l) => l.totalAmount);
  const paidConv = toBase((l) => l.netCollected);
  const dueConv = toBase((l) => l.balanceDue);
  const guestDueConv = toBase((l) => l.guestDue);
  const pendingConv = toBase((l) => l.pendingApprovalAmount);
  const overConv = toBase((l) => l.overpayment);
  const fxUnconvertedCurrencies = [...new Set([...totalConv.unconvertedCurrencies, ...paidConv.unconvertedCurrencies, ...dueConv.unconvertedCurrencies, ...pendingConv.unconvertedCurrencies, ...overConv.unconvertedCurrencies])].sort();

  const counts = {
    bookings: bookings.length,
    stays: bookings.reduce((s, l) => s + l.rooms.length, 0),
    guests: Number(
      (db
        .prepare(
          `SELECT COALESCE(SUM(s.adults + s.children), 0) AS g FROM stays s JOIN bookings b ON b.id = s.booking_id
           WHERE b.booking_group_id = ? AND s.status != 'CANCELLED'`
        )
        .get(groupId) as { g: number }).g || 0
    ),
    confirmedStays: bookings.reduce((s, l) => s + l.rooms.filter((r) => r.status === 'CONFIRMED').length, 0),
    checkedInStays: bookings.reduce((s, l) => s + l.rooms.filter((r) => r.status === 'CHECKED_IN').length, 0),
    checkedOutStays: bookings.reduce((s, l) => s + l.rooms.filter((r) => r.status === 'CHECKED_OUT').length, 0)
  };

  return {
    groupId: group.id,
    groupCode: group.group_code,
    groupName: group.group_name,
    status: group.status,
    derivedStatus: deriveGroupStatus(bookings.map((l) => l.status)),
    baseCurrency: base,
    bookings,
    counts,
    totalsBase: {
      total: roundMoney(totalConv.total),
      paid: roundMoney(paidConv.total),
      due: roundMoney(dueConv.total),
      guestDue: roundMoney(guestDueConv.total),
      pending: roundMoney(pendingConv.total),
      overpayment: roundMoney(overConv.total)
    },
    fxUnconvertedCurrencies
  };
}

export interface BulkStayResult {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  ok: boolean;
  error?: string;
  errorCode?: string;
}

/**
 * Bulk check-in for a whole group: every CONFIRMED stay, one action.
 * Each stay runs in its own transaction inside checkInStay (dirty-room
 * gate, whole-suite cascade all still apply per stay), so one blocked
 * room never cancels the rest — the result lists what moved and what
 * failed, with the reason, per room. Stays already moved by a
 * whole-suite cascade are skipped, not re-attempted. (Check-in is not
 * gated on the deposit — owner decision 2026-12-03.)
 */
export function bulkGroupCheckIn(db: DatabaseSync, propertyId: number, groupId: number, user: AuthUser): { results: BulkStayResult[]; checkedIn: number; failed: number } {
  const group = db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, propertyId);
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'Group not found', 404);
  const stays = db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, bk.booking_number, r.room_number
       FROM stays s JOIN bookings bk ON bk.id = s.booking_id JOIN rooms r ON r.id = s.room_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ? AND s.status = 'CONFIRMED'
       ORDER BY r.room_number`
    )
    .all(propertyId, groupId) as Array<{ stay_id: number; booking_id: number; booking_number: string; room_number: string }>;
  const results: BulkStayResult[] = [];
  for (const st of stays) {
    // A whole-suite cascade may already have checked this stay in.
    const current = db.prepare('SELECT status FROM stays WHERE id = ?').get(st.stay_id) as { status: string } | undefined;
    if (current?.status !== 'CONFIRMED') {
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: current?.status === 'CHECKED_IN', error: current?.status === 'CHECKED_IN' ? undefined : `Stay is now ${current?.status}` });
      continue;
    }
    try {
      withTransaction(db, () => checkInStay(db, propertyId, st.stay_id, user));
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: true });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: err.message || 'Check-in failed', errorCode: err.code });
    }
  }
  syncGroupStatus(db, groupId);
  return { results, checkedIn: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

/**
 * Bulk check-out for a whole group: every CHECKED_IN stay, one action.
 * The per-booking balance block still applies (checkOutStay refuses a
 * stay whose booking still owes money) — a guest who has not paid stays
 * listed as failed with the exact due, and the receptionist pays then
 * retries. No manager override in bulk: an override is a per-guest
 * decision with a reason, made on the single-stay flow.
 */
export function bulkGroupCheckOut(db: DatabaseSync, propertyId: number, groupId: number, user: AuthUser): { results: BulkStayResult[]; checkedOut: number; failed: number } {
  const group = db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, propertyId);
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'Group not found', 404);
  const stays = db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, bk.booking_number, r.room_number
       FROM stays s JOIN bookings bk ON bk.id = s.booking_id JOIN rooms r ON r.id = s.room_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ? AND s.status = 'CHECKED_IN'
       ORDER BY r.room_number`
    )
    .all(propertyId, groupId) as Array<{ stay_id: number; booking_id: number; booking_number: string; room_number: string }>;
  const results: BulkStayResult[] = [];
  for (const st of stays) {
    const current = db.prepare('SELECT status FROM stays WHERE id = ?').get(st.stay_id) as { status: string } | undefined;
    if (current?.status !== 'CHECKED_IN') {
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: current?.status === 'CHECKED_OUT', error: current?.status === 'CHECKED_OUT' ? undefined : `Stay is now ${current?.status}` });
      continue;
    }
    try {
      withTransaction(db, () => checkOutStay(db, propertyId, st.stay_id, user));
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: true });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: err.message || 'Check-out failed', errorCode: err.code });
    }
  }
  syncGroupStatus(db, groupId);
  return { results, checkedOut: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

/**
 * Cancel a whole group: every CONFIRMED stay of every member booking is
 * cancelled with the policy fee (cancelStay — folio charge + balanced
 * journal, same as the single-stay flow). CHECKED_IN stays are NOT
 * cancelled here — a guest who is already in the hotel cannot be
 * "cancelled" by a group action; they are reported as skipped. The
 * group status lands on CANCELLED once every booking is cancelled.
 */
export function cancelGroup(db: DatabaseSync, propertyId: number, groupId: number, user: AuthUser, reason?: string): { results: BulkStayResult[]; cancelled: number; skipped: number } {
  const group = db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, propertyId);
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'Group not found', 404);
  const stays = db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, bk.booking_number, r.room_number, s.status
       FROM stays s JOIN bookings bk ON bk.id = s.booking_id JOIN rooms r ON r.id = s.room_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN')
       ORDER BY r.room_number`
    )
    .all(propertyId, groupId) as Array<{ stay_id: number; booking_id: number; booking_number: string; room_number: string; status: string }>;
  const results: BulkStayResult[] = [];
  for (const st of stays) {
    if (st.status !== 'CONFIRMED') {
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: 'Guest is already checked in — check out instead of cancelling' });
      continue;
    }
    try {
      withTransaction(db, () => cancelStay(db, propertyId, st.stay_id, user, reason || 'Group cancelled'));
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: true });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: err.message || 'Cancel failed', errorCode: err.code });
    }
  }
  syncGroupStatus(db, groupId);
  writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'GROUP_CANCELLED',
    entityType: 'GROUP',
    entityId: groupId,
    entityLabel: `GRP-${groupId}`,
    messageAr: `تم إلغاء المجموعة — ${results.filter((r) => r.ok).length} غرفة أُلغيت، ${results.filter((r) => !r.ok).length} لم تُلغَ`,
    reason: reason || 'Group cancelled',
    after: { cancelled: results.filter((r) => r.ok).length, skipped: results.filter((r) => !r.ok).length }
  });
  return { results, cancelled: results.filter((r) => r.ok).length, skipped: results.filter((r) => !r.ok).length };
}

export function getBookingFinancialSummary(db: DatabaseSync, bookingId: number) {
  const bookingRow = db
    .prepare(
      'SELECT property_id, currency, discount_type, discount_value, deposit_expected, primary_guest_id FROM bookings WHERE id = ?'
    )
    .get(bookingId) as
    | {
        property_id: number;
        currency: string;
        discount_type: string;
        discount_value: number;
        deposit_expected: number;
        primary_guest_id: number;
      }
    | undefined;
  const depositExpected = roundMoney(bookingRow?.deposit_expected || 0);
  const currency = bookingRow?.currency || 'EGP';
  const baseCurrency = bookingRow ? getBaseCurrency(db, bookingRow.property_id) : 'EGP';

  // Posted folio charges, broken down by type. Half-day charges are EXTRA
  // rows whose description starts with 'نصف يوم' — they belong to the
  // half-day total, not to services. Room/half-day ADJUSTMENT rows (from
  // stay edits, descriptions 'تعديل إقامة …' / 'تعديل نصف يوم…') belong
  // to the same totals — counting only the original ROOM charge left
  // roomTotal stuck at the pre-edit value after a stay was edited.
  const chargesRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(total_amount), 0) AS total_charges,
         COALESCE(SUM(CASE WHEN charge_type = 'ROOM'
                            OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %')
                           THEN total_amount ELSE 0 END), 0) AS room_posted,
         COALESCE(SUM(CASE WHEN charge_type IN ('BUFFET','POS','LAUNDRY','TOUR','EXTRA')
                            AND NOT (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
                           THEN total_amount ELSE 0 END), 0) AS services_posted,
         COALESCE(SUM(CASE WHEN (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
                            OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل نصف يوم%')
                           THEN total_amount ELSE 0 END), 0) AS half_day_posted,
         COALESCE(SUM(CASE WHEN charge_type = 'CANCELLATION_FEE' THEN total_amount ELSE 0 END), 0) AS cancellation_fee
       FROM folio_charges WHERE booking_id = ? AND status = 'POSTED'`
    )
    .get(bookingId) as {
    total_charges: number;
    room_posted: number;
    services_posted: number;
    half_day_posted: number;
    cancellation_fee: number;
  };

  // Planned (not yet posted) room + half-day amounts of CONFIRMED stays.
  // This is the fix for the zero-due bug: before check-in no ROOM charge
  // is posted, so the due balance must count the planned stay totals.
  // CHANNEL_COLLECTED stays are excluded: the guest owes 0 for the room
  // rate on those (the channel is the payer, design §7.4 rule 1) — their
  // money lives on the channel receivable, never in the guest due.
  const stayPlannedRow = db
    .prepare(
      `SELECT COALESCE(SUM(total_room_amount), 0) AS planned_rooms,
              COALESCE(SUM(half_day_amount), 0) AS planned_half_day
       FROM stays WHERE booking_id = ? AND status = 'CONFIRMED' AND collection_mode != 'CHANNEL_COLLECTED'`
    )
    .get(bookingId) as { planned_rooms: number; planned_half_day: number };

  // Approved & settled (non-pending-gateway) inbound payments, expressed
  // in the BOOKING currency. payments.amount is the base-currency
  // accounting amount and must NEVER be summed against a total in another
  // currency (that was the screenshot bug: 6045 EGP subtracted 1:1 from
  // a 6048 USD due). New payments carry amount_booking_currency, frozen
  // at payment time; legacy rows (pre-migration-007, no frozen amount)
  // fall back to original_amount when the payment currency matches the
  // booking currency, else the base amount converted at the latest
  // stored base→booking rate. When NO stored rate exists for that leg
  // the legacy row contributes NOTHING to the paid total (a null rate
  // makes round(amount * NULL) NULL, which SUM ignores) — the due is
  // overstated rather than understated, and `legacyFxUnknown` flags it
  // so the UI can warn instead of showing a wrong paid figure. Rate 1
  // is used ONLY when the booking currency IS the base currency.
  const baseCurrencyForLegacy = bookingRow ? getBaseCurrency(db, bookingRow.property_id) : 'EGP';
  const legacyRate = storedRateOrNull(db, bookingRow?.property_id || 0, baseCurrencyForLegacy, currency);
  const legacyFxUnknown =
    legacyRate === null &&
    (db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM payments
         WHERE booking_id = ? AND amount_booking_currency IS NULL AND UPPER(currency) != ?`
      )
      .get(bookingId, currency.toUpperCase()) as { cnt: number }).cnt > 0;
  // Which currencies could not be converted (for the card warning):
  // the unconverted amounts are NOT in the paid totals above — the due
  // may be overstated, never understated, and never converted 1:1.
  const legacyFxCurrencies = legacyFxUnknown
    ? (
        db
          .prepare(
            `SELECT DISTINCT UPPER(currency) AS c FROM payments
             WHERE booking_id = ? AND amount_booking_currency IS NULL AND UPPER(currency) != ?`
          )
          .all(bookingId, currency.toUpperCase()) as Array<{ c: string }>
      ).map((r) => r.c)
    : [];
  const bookingAmtExpr = `COALESCE(amount_booking_currency, CASE WHEN currency = ? THEN COALESCE(original_amount, amount) ELSE round(amount * ?, 2) END)`;
  const paidRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_paid,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status = 'PENDING_GATEWAY' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_awaiting_gateway,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_refunded,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS pending_approval_paid,
         COALESCE(SUM(CASE WHEN status = 'REJECTED' AND direction = 'INBOUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS rejected_paid,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY' THEN amount ELSE 0 END), 0) AS approved_paid_base,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS approved_refunded_base,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS pending_approval_paid_base
       FROM payments WHERE booking_id = ?`
    )
    .get(
      currency,
      legacyRate,
      currency,
      legacyRate,
      currency,
      legacyRate,
      currency,
      legacyRate,
      currency,
      legacyRate,
      bookingId
    ) as {
    approved_paid: number;
    approved_awaiting_gateway: number;
    approved_refunded: number;
    pending_approval_paid: number;
    rejected_paid: number;
    approved_paid_base: number;
    approved_refunded_base: number;
    pending_approval_paid_base: number;
  };

  const totalCharges = roundMoney(chargesRow.total_charges);
  const plannedRoom = roundMoney(stayPlannedRow.planned_rooms);
  const plannedHalfDay = roundMoney(stayPlannedRow.planned_half_day);
  const plannedUnpostedRoomAmount = roundMoney(plannedRoom + plannedHalfDay);
  const roomTotal = roundMoney(chargesRow.room_posted + plannedRoom);
  const halfDayTotal = roundMoney(chargesRow.half_day_posted + plannedHalfDay);
  const servicesTotal = roundMoney(chargesRow.services_posted);

  // Room breakdown before tax/service, from the stays themselves (they keep
  // their priced amounts through check-in/check-out, so this stays correct
  // after posting — the folio ROOM charge equals the stay total). This is
  // what the wizard review, card and invoice show, so every view agrees:
  // roomsSubtotal + taxAmount + serviceChargeAmount (+ half-day, services)
  // = grossTotal before discount.
  const stayBreakdownRow = db
    .prepare(
      `SELECT COALESCE(SUM(subtotal_room), 0) AS rooms_subtotal,
              COALESCE(SUM(tax_amount), 0) AS tax_total,
              COALESCE(SUM(service_charge_amount), 0) AS service_total,
              COALESCE(SUM(city_tax_amount), 0) AS city_tax_total
       FROM stays WHERE booking_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')`
    )
    .get(bookingId) as { rooms_subtotal: number; tax_total: number; service_total: number; city_tax_total: number };
  const roomsSubtotal = roundMoney(stayBreakdownRow.rooms_subtotal);
  const taxAmount = roundMoney(stayBreakdownRow.tax_total);
  const serviceChargeAmount = roundMoney(stayBreakdownRow.service_total);
  const cityTaxAmount = roundMoney(stayBreakdownRow.city_tax_total);

  // grossTotal = everything posted + everything planned (rooms + half-day).
  const grossTotal = roundMoney(totalCharges + plannedUnpostedRoomAmount);
  // A cancellation fee is a penalty, not a sale: the booking discount
  // applies to everything EXCEPT the fee (a 10% discount used to cut a
  // 1,000 fee to 900). The fee itself is still fully due.
  const cancellationFeeTotal = roundMoney(chargesRow.cancellation_fee);
  const discountBase = roundMoney(Math.max(grossTotal - cancellationFeeTotal, 0));
  const discountType = bookingRow?.discount_type || 'NONE';
  const discountValue = Number(bookingRow?.discount_value || 0);
  const discountAmount =
    discountType === 'PERCENT'
      ? roundMoney((discountBase * Math.max(0, discountValue)) / 100)
      : discountType === 'FIXED'
        ? roundMoney(Math.min(Math.max(0, discountValue), discountBase))
        : 0;
  const totalAmount = roundMoney(Math.max(grossTotal - discountAmount, 0));

  const netCollected = roundMoney(paidRow.approved_paid - paidRow.approved_refunded);
  // Same approved total, but in the hotel base currency (accounting view).
  // Refunds reduce it, exactly like the booking-currency figure above —
  // the old code subtracted nothing here, so collections were overstated
  // after any refund.
  const netCollectedBase = roundMoney(paidRow.approved_paid_base - paidRow.approved_refunded_base);

  // Guest credit (migration 041): a FOLIO spend settles a charge that
  // is already in this folio (buffet / laundry / tour on the room card).
  // Its journal is Dr 2304 / Cr GUEST_AR, so the folio due must drop
  // by the same amount — otherwise the guest would be shown as owing
  // a charge he already paid from his credit. Amounts are stored in
  // base currency and converted to the booking currency at the stored
  // base→booking rate (the same direction the folio charge itself was
  // converted at creation); when no rate exists the spend is ignored
  // here (due overstated, never understated). Approved spends reduce
  // the official due; pending spends reduce only the guest view
  // (pending-as-paid, same as pending payments). DIRECT spends never
  // touch a folio — they are not in this query at all (service_kind).
  const creditSpendRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'SPEND' AND service_kind = 'FOLIO' THEN amount ELSE 0 END), 0) AS approved_spend_base,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'SPEND' AND service_kind = 'FOLIO' THEN amount ELSE 0 END), 0) AS pending_spend_base
       FROM guest_credit_transactions WHERE booking_id = ? AND property_id = ?`
    )
    .get(bookingId, bookingRow?.property_id || 0) as { approved_spend_base: number; pending_spend_base: number };
  const creditRate =
    currency.toUpperCase() === baseCurrency.toUpperCase()
      ? 1
      : storedRateOrNull(db, bookingRow?.property_id || 0, baseCurrency, currency);
  const creditSpendApproved = roundMoney(Number(creditSpendRow.approved_spend_base || 0) * (creditRate ?? 0));
  const creditSpendPending = roundMoney(Number(creditSpendRow.pending_spend_base || 0) * (creditRate ?? 0));
  const creditSpendApprovedBase = roundMoney(Number(creditSpendRow.approved_spend_base || 0));
  const creditSpendPendingBase = roundMoney(Number(creditSpendRow.pending_spend_base || 0));

  // Guest-credit balance of the booking's primary guest (migration
  // 041), in the booking currency — so the booking card can show it.
  // Same stored base→booking rate as the spends above; null when the
  // rate is missing (never guess a conversion). Computed inline here
  // (no import) because guestCreditService imports this module.
  const guestCreditRow = bookingRow?.primary_guest_id
    ? (db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'TOP_UP' THEN amount ELSE 0 END), 0) AS top_up_base,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'SPEND' THEN amount ELSE 0 END), 0) AS spend_base,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'REFUND' THEN amount ELSE 0 END), 0) AS refund_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'TOP_UP' THEN amount ELSE 0 END), 0) AS pending_top_up_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'SPEND' THEN amount ELSE 0 END), 0) AS pending_spend_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'REFUND' THEN amount ELSE 0 END), 0) AS pending_refund_base
           FROM guest_credit_transactions WHERE guest_id = ? AND property_id = ?`
        )
        .get(bookingRow.primary_guest_id, bookingRow.property_id) as { top_up_base: number; spend_base: number; refund_base: number; pending_top_up_base: number; pending_spend_base: number; pending_refund_base: number })
    : null;
  const guestCredit =
    guestCreditRow && creditRate !== null
      ? {
          currency,
          balance: roundMoney((Number(guestCreditRow.top_up_base || 0) - Number(guestCreditRow.spend_base || 0) - Number(guestCreditRow.refund_base || 0)) * creditRate),
          available: roundMoney((Number(guestCreditRow.top_up_base || 0) - Number(guestCreditRow.spend_base || 0) - Number(guestCreditRow.refund_base || 0) - Number(guestCreditRow.pending_spend_base || 0) - Number(guestCreditRow.pending_refund_base || 0)) * creditRate),
          pendingTopUp: roundMoney(Number(guestCreditRow.pending_top_up_base || 0) * creditRate)
        }
      : null;

  // Pending & rejected payments NEVER reduce the guest's OFFICIAL due balance!
  const balanceDue = roundMoney(Math.max(totalAmount - netCollected - creditSpendApproved, 0));
  // Guest view (pending-as-paid): a payment the receptionist already
  // recorded counts as paid ON THE GUEST'S ACCOUNT even while it waits
  // for internal approval — otherwise the guest is shown as owing money
  // he already handed over and may be charged twice. `balanceDue` above
  // stays the official, approved-only figure; `guestDue` is what the
  // guest still owes, and `pendingCoveredDue` is how much of the official
  // due is already covered by pending payments.
  const pendingApprovalAmount = roundMoney(paidRow.pending_approval_paid);
  const guestDue = roundMoney(Math.max(totalAmount - netCollected - pendingApprovalAmount - creditSpendApproved - creditSpendPending, 0));
  const pendingCoveredDue = roundMoney(Math.min(pendingApprovalAmount, balanceDue));
  const overpayment = roundMoney(Math.max(netCollected - totalAmount, 0));

  // Deposit: expected amount from the booking, paid from approved net collections.
  // Only approved, settled payments count toward the deposit — pending payments do not.
  const depositPaid = depositExpected > 0 ? roundMoney(Math.min(Math.max(netCollected, 0), depositExpected)) : 0;
  const depositRemaining = roundMoney(Math.max(depositExpected - netCollected, 0));
  const depositStatus =
    depositExpected <= 0 ? 'NONE' : depositRemaining <= 0.01 ? 'PAID' : depositPaid > 0 ? 'PARTIAL' : 'UNPAID';

  return {
    totalCharges,
    plannedUnpostedRoomAmount: roundMoney(plannedUnpostedRoomAmount),
    approvedCollected: roundMoney(paidRow.approved_paid),
    approvedAwaitingGateway: roundMoney(paidRow.approved_awaiting_gateway),
    approvedRefunded: roundMoney(paidRow.approved_refunded),
    pendingApprovalAmount: roundMoney(paidRow.pending_approval_paid),
    pendingApprovalAmountBase: roundMoney(paidRow.pending_approval_paid_base),
    rejectedAmount: roundMoney(paidRow.rejected_paid),
    netCollected,
    netCollectedBase,
    balanceDue,
    // Guest view: what the guest still owes after pending payments are
    // counted as paid on his account (see the note at `balanceDue`).
    guestDue,
    pendingCoveredDue,
    depositExpected,
    depositPaid,
    depositRemaining,
    depositStatus,
    // New fields (all existing field names above are unchanged).
    currency,
    baseCurrency,
    roomTotal,
    roomsSubtotal,
    taxAmount,
    serviceChargeAmount,
    cityTaxAmount,
    servicesTotal,
    halfDayTotal,
    grossTotal,
    cancellationFeeTotal,
    discountAmount,
    totalAmount,
    overpayment,
    // Guest credit settled against this folio (migration 041).
    creditSpendApproved,
    creditSpendPending,
    creditSpendApprovedBase,
    creditSpendPendingBase,
    // The primary guest's credit balance in the booking currency
    // (null when unconvertible) — shown on the booking card.
    guestCredit,
    // True when a legacy payment (no frozen booking-currency amount,
    // payment currency != booking currency) could not be valued because
    // no stored base→booking rate exists — its amount is NOT counted
    // in the paid totals above, so the due may be overstated. The UI
    // should warn "no exchange rate" instead of trusting the figure.
    // `legacyFxCurrencies` names the unconverted payment currencies.
    legacyFxUnknown,
    legacyFxCurrencies
  };
}

/**
 * Guest credit (migration 041): how much of a NEWLY approved inbound
 * payment (base currency) is overpayment — i.e. how much of it must
 * become the guest's credit (2304) instead of shrinking the guest
 * receivable. Computed BEFORE the payment is counted as collected:
 * over = max(approved net collected (base) + this payment − total
 * (base), 0), capped at the payment itself. When the total cannot be
 * converted to base (no stored rate) it returns 0 — the payment stays
 * a plain receivable credit, exactly as before (never a 1:1 guess).
 */
export function computeNewOverpaymentBase(db: DatabaseSync, bookingId: number, extraBaseAmount: number): number {
  const fin = getBookingFinancialSummary(db, bookingId);
  const pid = (
    db.prepare('SELECT property_id FROM bookings WHERE id = ?').get(bookingId) as { property_id: number } | undefined
  )?.property_id;
  if (!pid) return 0;
  const totalConv = sumInBaseCurrency(db, pid, [{ amount: fin.totalAmount, currency: fin.currency }]);
  if (totalConv.unconvertedCurrencies.length > 0) return 0;
  const over = roundMoney(Math.max(fin.netCollectedBase + roundMoney(extraBaseAmount) - roundMoney(totalConv.total), 0));
  return roundMoney(Math.min(over, roundMoney(extraBaseAmount)));
}

/**
 * Services attached to a booking, aggregated from POSTED folio charges.
 *
 * POS / laundry / tour orders with ROOM_CHARGE billing already post a
 * folio charge (BUFFET / LAUNDRY / TOUR) in operationsRoutes, so the folio
 * is the single source of truth here — aggregating the source tables as
 * well would double-count them. Direct-paid orders never post a folio
 * charge, so they are intentionally not part of the guest folio total.
 */
/**
 * Buffet summary for ONE booking (base currency, buffet only — never the
 * room or the whole folio). total = all non-voided ROOM_CHARGE buffet
 * orders; paid = APPROVED per-order payments linked to those orders
 * (pending-approval payments do NOT reduce it, same rule as the buffet
 * card); remaining = total − paid. Used by the bookings list so the
 * booking card can say "طلبات بوفيه: X — متبقي Y" and link to the
 * buffet card, while the buffet card itself stays buffet-only.
 */
export function getBookingBuffetSummary(db: DatabaseSync, bookingId: number) {
  const orders = db
    .prepare(
      `SELECT po.id, po.total_amount,
         COALESCE((SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.pos_order_id = po.id
           AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND') AND p.gateway_status != 'PENDING_GATEWAY'), 0) AS paid_amount
       FROM pos_orders po
       WHERE po.booking_id = ? AND po.order_type = 'ROOM_CHARGE' AND po.payment_status != 'VOIDED'`
    )
    .all(bookingId) as Array<{ id: number; total_amount: number; paid_amount: number }>;
  const total = roundMoney(orders.reduce((s, o) => s + Number(o.total_amount || 0), 0));
  const paid = roundMoney(orders.reduce((s, o) => s + Number(o.paid_amount || 0), 0));
  return {
    total,
    paid,
    remaining: roundMoney(Math.max(0, total - paid)),
    ordersCount: orders.length
  };
}

export function getBookingServicesSummary(db: DatabaseSync, bookingId: number) {
  const rows = db
    .prepare(
      `SELECT charge_type, description, quantity, unit_price, total_amount, charge_date, status
       FROM folio_charges
       WHERE booking_id = ? AND status = 'POSTED'
         AND charge_type IN ('BUFFET','POS','LAUNDRY','TOUR','EXTRA')
         AND NOT (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
       ORDER BY charge_date ASC, id ASC`
    )
    .all(bookingId) as Array<{
    charge_type: string;
    description: string;
    quantity: number;
    unit_price: number;
    total_amount: number;
    charge_date: string;
    status: string;
  }>;

  const defs: Array<{ key: string; labelAr: string; labelEn: string; unitAr: string; unitEn: string; types: string[] }> = [
    { key: 'buffet', labelAr: 'بوفيه ومطعم', labelEn: 'Buffet & Restaurant', unitAr: 'طلب', unitEn: 'order', types: ['BUFFET', 'POS'] },
    { key: 'laundry', labelAr: 'لاندري', labelEn: 'Laundry', unitAr: 'طلب', unitEn: 'order', types: ['LAUNDRY'] },
    { key: 'tours', labelAr: 'رحلات', labelEn: 'Tours', unitAr: 'حجز', unitEn: 'booking', types: ['TOUR'] },
    { key: 'transfers', labelAr: 'نقل', labelEn: 'Transfers', unitAr: 'رحلة', unitEn: 'trip', types: [] },
    { key: 'extras', labelAr: 'خدمات إضافية', labelEn: 'Extra Services', unitAr: 'خدمة', unitEn: 'service', types: ['EXTRA'] }
  ];

  const items = defs.map((d) => {
    const mine = rows.filter((r) => d.types.includes(r.charge_type));
    return {
      key: d.key,
      labelAr: d.labelAr,
      labelEn: d.labelEn,
      count: mine.length,
      unitAr: d.unitAr,
      unitEn: d.unitEn,
      total: roundMoney(mine.reduce((s, r) => s + r.total_amount, 0))
    };
  });

  const details = rows.map((r) => ({
    source:
      r.charge_type === 'LAUNDRY' ? 'laundry' : r.charge_type === 'TOUR' ? 'tours' : r.charge_type === 'EXTRA' ? 'extras' : 'buffet',
    nameAr: r.description,
    quantity: r.quantity,
    unitPrice: r.unit_price,
    total: r.total_amount,
    serviceDate: r.charge_date,
    billingStatusAr: r.status === 'POSTED' ? 'مضافة إلى الفاتورة' : 'بانتظار الموافقة',
    billingStatusEn: r.status === 'POSTED' ? 'Added to folio' : 'Pending approval'
  }));

  return {
    items,
    total: roundMoney(items.reduce((s, i) => s + i.total, 0)),
    details
  };
}

export type BookingGuestPatch = {
  fullName?: string;
  fullNameAr?: string;
  phone?: string;
  email?: string;
  idNumber?: string;
  nationality?: string;
  dateOfBirth?: string;
  address?: string;
  vipLevel?: string;
};

export type BookingStayPatch = Partial<StayInput> & { id?: number };

/**
 * Full booking edit. Never touches the payments table. Every material
 * change writes an Arabic audit entry (message_ar) plus an Arabic
 * stay_history row. A reason is required when dates, room or price change.
 * Callers must run this inside a transaction (the route does).
 */
export function updateBooking(
  db: DatabaseSync,
  params: {
    propertyId: number;
    bookingId: number;
    user: AuthUser;
    reason?: string;
    guest?: BookingGuestPatch;
    currency?: string;
    discountType?: 'NONE' | 'PERCENT' | 'FIXED';
    discountValue?: number;
    depositExpected?: number;
    taxExempt?: boolean;
    notes?: string;
    bookingSourceId?: number | null;
    corporateAccountId?: number | null;
    bookingGroupId?: number | null;
    ratePlanId?: number | null;
    halfDayMode?: HalfDayMode;
    /** Daily collection reminders (migration 034). */
    paymentSchedule?: PaymentSchedule;
    reminderIntervalDays?: number;
    payLater?: boolean;
    payLaterNote?: string;
    stays?: BookingStayPatch[];
    /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
    fxRate?: number;
    /** Channel cancellation commission treatment, forwarded when an edit removes a channel stay. */
    commissionTreatment?: 'WAIVED' | 'CHARGED' | 'CHARGED_PARTIAL';
    commissionAmount?: number;
  }
) {
  const pid = params.propertyId;
  const booking = db
    .prepare('SELECT * FROM bookings WHERE id = ? AND property_id = ?')
    .get(params.bookingId, pid) as
    | {
        id: number;
        booking_number: string;
        primary_guest_id: number;
        currency: string;
        discount_type: string;
        discount_value: number;
        deposit_expected: number;
        tax_exempt: number;
        notes: string;
        half_day_mode: string;
        booking_source_id: number | null;
        corporate_account_id: number | null;
        booking_group_id: number | null;
        rate_plan_id: number | null;
        suite_id: number | null;
        suite_mode: string;
        payment_schedule: string;
        reminder_interval_days: number;
        pay_later: number;
        pay_later_note: string;
      }
    | undefined;
  if (!booking) throw new ReservationError('BOOKING_NOT_FOUND', 'Booking not found', 404);

  const currency = params.currency ? params.currency.toUpperCase() : booking.currency;
  // A currency change re-prices every stay from base rates at the new
  // rate (forceReprice): stored nightly rates are in the OLD currency
  // and would otherwise be kept as-is under the new label. Note the
  // payments already recorded stay in the old booking currency — the
  // summary converts legacy payment amounts via the stored base rate —
  // so changing currency after payments exist is approximate by design.
  const currencyChanged = currency !== booking.currency;

  const existingStays = db
    .prepare(
      `SELECT s.*, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = ? ORDER BY s.id ASC`
    )
    .all(params.bookingId) as Array<StayRow & { room_number: string }>;
  const staysById = new Map(existingStays.map((s) => [s.id, s]));
  const modeFlags = params.halfDayMode ? halfDayFlagsFromMode(params.halfDayMode) : null;

  // --- Reason is mandatory for date / room / price changes. ---
  let needsReason = false;
  if (params.stays) {
    for (const entry of params.stays) {
      if (entry.id) {
        const old = staysById.get(entry.id);
        if (!old) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
        const hdBefore = entry.halfDayBefore ?? modeFlags?.before;
        const hdAfter = entry.halfDayAfter ?? modeFlags?.after;
        if (
          (entry.roomId && entry.roomId !== old.room_id) ||
          (entry.checkInDate && entry.checkInDate !== old.check_in_date) ||
          (entry.checkOutDate && entry.checkOutDate !== old.check_out_date) ||
          (entry.nightlyRateOverride !== undefined && entry.nightlyRateOverride !== old.nightly_rate) ||
          (entry.ratePlanId !== undefined && entry.ratePlanId !== old.rate_plan_id) ||
          (hdBefore !== undefined && hdBefore !== (old.half_day_before === 1)) ||
          (hdAfter !== undefined && hdAfter !== (old.half_day_after === 1))
        ) {
          needsReason = true;
        }
      } else {
        // A new stay adds a room and a price.
        needsReason = true;
      }
    }
    const listedIds = new Set(params.stays.filter((s) => s.id).map((s) => s.id as number));
    for (const old of existingStays) {
      if (old.status === 'CONFIRMED' && !listedIds.has(old.id)) needsReason = true;
    }
  }
  if (needsReason && !params.reason?.trim()) {
    throw new ReservationError(
      'REASON_REQUIRED',
      'سبب التعديل مطلوب عند تغيير التواريخ أو الغرفة أو السعر',
      400
    );
  }

  // --- Validation. ---
  if (params.currency) {
    const active = getActiveCurrencies(db, pid);
    if (!active.includes(currency)) {
      throw new ReservationError('INVALID_CURRENCY', `العملة ${currency} غير مدعومة`, 400);
    }
  }
  if (params.discountValue !== undefined && params.discountValue < 0) {
    throw new ReservationError('INVALID_DISCOUNT', 'قيمة الخصم لا يمكن أن تكون سالبة', 400);
  }
  if (params.depositExpected !== undefined && params.depositExpected < 0) {
    throw new ReservationError('INVALID_DEPOSIT', 'قيمة العربون لا يمكن أن تكون سالبة', 400);
  }

  const auditAr = (
    action: string,
    entityType: string,
    entityId: number,
    entityLabel: string,
    messageAr: string,
    before?: unknown,
    after?: unknown
  ) => {
    writeArabicAuditLog(db, {
      propertyId: pid,
      userId: params.user.id,
      username: params.user.username,
      action,
      entityType,
      entityId,
      entityLabel,
      messageAr,
      reason: params.reason || '',
      before,
      after
    });
  };
  const stayHistoryAr = (stayId: number, details: string, oldData?: unknown, newData?: unknown) => {
    db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, old_data_json, new_data_json, performed_by)
       VALUES (?, ?, ?, 'MODIFIED', ?, ?, ?, ?)`
    ).run(
      pid,
      params.bookingId,
      stayId,
      details,
      oldData !== undefined ? JSON.stringify(oldData) : null,
      newData !== undefined ? JSON.stringify(newData) : null,
      params.user.id
    );
  };

  // --- Primary guest. ---
  if (params.guest) {
    const g = params.guest;
    const guestCols: Array<[string, string | number]> = [];
    if (g.fullName !== undefined) guestCols.push(['full_name', g.fullName]);
    if (g.fullNameAr !== undefined) guestCols.push(['full_name_ar', g.fullNameAr]);
    if (g.phone !== undefined) guestCols.push(['phone', g.phone]);
    if (g.email !== undefined) guestCols.push(['email', g.email]);
    if (g.idNumber !== undefined) guestCols.push(['id_number', g.idNumber]);
    if (g.nationality !== undefined) guestCols.push(['nationality', g.nationality]);
    if (g.dateOfBirth !== undefined) guestCols.push(['date_of_birth', g.dateOfBirth]);
    if (g.address !== undefined) guestCols.push(['address', g.address]);
    if (g.vipLevel !== undefined) guestCols.push(['vip_level', g.vipLevel]);
    if (guestCols.length > 0) {
      db.prepare(
        `UPDATE guests SET ${guestCols.map(([c]) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`
      ).run(...guestCols.map(([, v]) => v), booking.primary_guest_id);
      auditAr(
        'GUEST_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        `تم تحديث بيانات النزيل الأساسي للحجز ${booking.booking_number}`
      );
    }
  }

  // --- Booking-level fields, with an Arabic audit line per change. ---
  const bookingSets: string[] = [];
  const bookingVals: Array<string | number | null> = [];
  const setField = (col: string, val: string | number | null) => {
    bookingSets.push(`${col} = ?`);
    bookingVals.push(val);
  };
  if (params.currency && params.currency.toUpperCase() !== booking.currency) {
    setField('currency', currency);
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير عملة الحجز من ${booking.currency} إلى ${currency}`,
      { currency: booking.currency },
      { currency }
    );
  }
  if (params.discountType !== undefined && params.discountType !== booking.discount_type) {
    setField('discount_type', params.discountType);
  }
  if (params.discountValue !== undefined && roundMoney(params.discountValue) !== roundMoney(booking.discount_value)) {
    setField('discount_value', roundMoney(params.discountValue));
  }
  if (
    (params.discountType !== undefined && params.discountType !== booking.discount_type) ||
    (params.discountValue !== undefined && roundMoney(params.discountValue) !== roundMoney(booking.discount_value))
  ) {
    const dt = params.discountType ?? booking.discount_type;
    const dv = params.discountValue ?? booking.discount_value;
    const desc = dt === 'PERCENT' ? `خصم ${dv}%` : dt === 'FIXED' ? `خصم ${dv} ${currency}` : 'بدون خصم';
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تعديل الخصم إلى: ${desc}`,
      { discountType: booking.discount_type, discountValue: booking.discount_value },
      { discountType: dt, discountValue: dv }
    );
  }
  if (params.depositExpected !== undefined && roundMoney(params.depositExpected) !== roundMoney(booking.deposit_expected)) {
    setField('deposit_expected', roundMoney(params.depositExpected));
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تعديل العربون المتوقع من ${booking.deposit_expected} إلى ${roundMoney(params.depositExpected)} ${currency}`,
      { depositExpected: booking.deposit_expected },
      { depositExpected: roundMoney(params.depositExpected) }
    );
  }
  if (params.taxExempt !== undefined && (params.taxExempt ? 1 : 0) !== booking.tax_exempt) {
    setField('tax_exempt', params.taxExempt ? 1 : 0);
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      params.taxExempt ? 'تم إيقاف الضريبة ورسوم الخدمة للحجز' : 'تمت إضافة الضريبة ورسوم الخدمة للحجز'
    );
  }
  if (params.notes !== undefined && params.notes !== booking.notes) {
    setField('notes', params.notes);
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تعديل ملاحظات الحجز ${booking.booking_number}`,
      { notes: booking.notes },
      { notes: params.notes }
    );
  }
  if (params.bookingSourceId !== undefined && params.bookingSourceId !== booking.booking_source_id) {
    setField('booking_source_id', params.bookingSourceId);
    const src = params.bookingSourceId
      ? (db.prepare('SELECT name_ar FROM booking_sources WHERE id = ?').get(params.bookingSourceId) as
          | { name_ar: string }
          | undefined)
      : undefined;
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير مصدر الحجز ${booking.booking_number} إلى ${src?.name_ar || '—'}`,
      { bookingSourceId: booking.booking_source_id },
      { bookingSourceId: params.bookingSourceId }
    );
  }
  if (params.corporateAccountId !== undefined && params.corporateAccountId !== booking.corporate_account_id) {
    setField('corporate_account_id', params.corporateAccountId);
    const corp = params.corporateAccountId
      ? (db.prepare('SELECT name FROM corporate_accounts WHERE id = ?').get(params.corporateAccountId) as
          | { name: string }
          | undefined)
      : undefined;
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير الحساب الشركي للحجز ${booking.booking_number} إلى ${corp?.name || '—'}`,
      { corporateAccountId: booking.corporate_account_id },
      { corporateAccountId: params.corporateAccountId }
    );
  }
  if (params.bookingGroupId !== undefined && params.bookingGroupId !== booking.booking_group_id) {
    setField('booking_group_id', params.bookingGroupId);
    const grp = params.bookingGroupId
      ? (db.prepare('SELECT group_name FROM booking_groups WHERE id = ?').get(params.bookingGroupId) as
          | { group_name: string }
          | undefined)
      : undefined;
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير مجموعة الحجز ${booking.booking_number} إلى ${grp?.group_name || '—'}`,
      { bookingGroupId: booking.booking_group_id },
      { bookingGroupId: params.bookingGroupId }
    );
  }
  if (params.ratePlanId !== undefined && params.ratePlanId !== booking.rate_plan_id) {
    setField('rate_plan_id', params.ratePlanId);
    const rp = params.ratePlanId
      ? (db.prepare('SELECT name_ar FROM rate_plans WHERE id = ?').get(params.ratePlanId) as
          | { name_ar: string }
          | undefined)
      : undefined;
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير خطة الأسعار للحجز ${booking.booking_number} إلى ${rp?.name_ar || '—'}`,
      { ratePlanId: booking.rate_plan_id },
      { ratePlanId: params.ratePlanId }
    );
  }
  if (params.halfDayMode && params.halfDayMode !== booking.half_day_mode) {
    setField('half_day_mode', params.halfDayMode);
    auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير نصف اليوم إلى: ${halfDayModeLabel(params.halfDayMode)}`,
      { halfDayMode: booking.half_day_mode },
      { halfDayMode: params.halfDayMode }
    );
  }
  // --- Payment schedule + reminder rhythm + trusted pay-later (migration 034). ---
  if (params.paymentSchedule !== undefined) {
    const schedule = normalizePaymentSchedule(params.paymentSchedule);
    if (schedule !== booking.payment_schedule) {
      setField('payment_schedule', schedule);
      auditAr(
        'BOOKING_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        `تم تغيير طريقة الدفع إلى: ${schedule === 'PER_DAY' ? 'دفع يومي' : schedule === 'DEPOSIT_BALANCE' ? 'عربون + باقي' : 'دفع كامل'}`,
        { paymentSchedule: booking.payment_schedule },
        { paymentSchedule: schedule }
      );
    }
  }
  if (params.reminderIntervalDays !== undefined) {
    const interval = clampReminderInterval(params.reminderIntervalDays);
    if (interval !== Number(booking.reminder_interval_days ?? 1)) {
      setField('reminder_interval_days', interval);
      auditAr(
        'BOOKING_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        `تم تغيير التذكير بالتحصيل إلى كل ${interval} يوم`,
        { reminderIntervalDays: booking.reminder_interval_days },
        { reminderIntervalDays: interval }
      );
    }
  }
  if (params.payLater !== undefined) {
    const payLater = params.payLater ? 1 : 0;
    const note = params.payLater && params.payLaterNote ? params.payLaterNote.trim() : '';
    if (payLater !== Number(booking.pay_later ?? 0) || note !== String(booking.pay_later_note ?? '')) {
      setField('pay_later', payLater);
      setField('pay_later_note', note);
      auditAr(
        'BOOKING_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        payLater ? `تم تمييز الحجز كدفع آجل: ${note || 'بدون ملاحظة'}` : 'تم إلغاء تمييز الحجز كدفع آجل',
        { payLater: booking.pay_later },
        { payLater }
      );
    }
  }
  if (bookingSets.length > 0) {
    db.prepare(`UPDATE bookings SET ${bookingSets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(
      ...bookingVals,
      params.bookingId
    );
  }

  // --- Stays: update existing, add new, cancel removed CONFIRMED stays. ---
  const addedStayIds = new Set<number>();
  if (params.stays) {
    for (const entry of params.stays) {
      if (entry.id) {
        const old = staysById.get(entry.id)!;
        // Whole-suite integrity: the suite's rooms are fixed as a unit.
        // A single room cannot be swapped out, and the dates of one stay
        // move the whole suite (propagated below, after this stay is saved).
        if (booking.suite_mode === 'WHOLE' && entry.roomId !== undefined && entry.roomId !== old.room_id) {
          throw new ReservationError(
            'SUITE_ROOM_CHANGE_NOT_ALLOWED',
            'لا يمكن تبديل غرفة من حجز سويت كامل — ألغِ الحجز وأنشئ حجزاً جديداً',
            409
          );
        }
        const hdBefore = entry.halfDayBefore ?? modeFlags?.before;
        const hdAfter = entry.halfDayAfter ?? modeFlags?.after;
        // Tax toggle: a tax-only edit must reprice the stay — the booking
        // tax_exempt flag was already written above, so updateStayCore
        // reprices with the new flag. Only stays updateStayCore can
        // handle (CONFIRMED / CHECKED_IN); CANCELLED / CHECKED_OUT stays
        // are never repriced here.
        const taxChanged =
          params.taxExempt !== undefined &&
          (params.taxExempt ? 1 : 0) !== booking.tax_exempt &&
          (old.status === 'CONFIRMED' || old.status === 'CHECKED_IN');
        const hasChange =
          (entry.roomId !== undefined && entry.roomId !== old.room_id) ||
          (entry.checkInDate !== undefined && entry.checkInDate !== old.check_in_date) ||
          (entry.checkOutDate !== undefined && entry.checkOutDate !== old.check_out_date) ||
          (entry.nightlyRateOverride !== undefined && entry.nightlyRateOverride !== old.nightly_rate) ||
          (entry.ratePlanId !== undefined && entry.ratePlanId !== old.rate_plan_id) ||
          (entry.adults !== undefined && entry.adults !== old.adults) ||
          (entry.children !== undefined && entry.children !== old.children) ||
          (hdBefore !== undefined && hdBefore !== (old.half_day_before === 1)) ||
          (hdAfter !== undefined && hdAfter !== (old.half_day_after === 1)) ||
          taxChanged ||
          // Currency change: every stay must be re-priced in the new
          // currency (see currencyChanged above).
          currencyChanged;
        if (!hasChange) continue;

        const res = updateStayCore(db, {
          propertyId: pid,
          stayId: entry.id,
          newRoomId: entry.roomId,
          newCheckInDate: entry.checkInDate,
          newCheckOutDate: entry.checkOutDate,
          newAdults: entry.adults,
          newChildren: entry.children,
          newNightlyRateOverride: entry.nightlyRateOverride,
          newRatePlanId: entry.ratePlanId,
          halfDayBefore: hdBefore,
          halfDayAfter: hdAfter,
          reason: params.reason,
          user: params.user,
          fxRate: params.fxRate ?? 1,
          forceReprice: currencyChanged
        });

        const messages: string[] = [];
        if (res.targetRoomId !== old.room_id) {
          messages.push(`تم تغيير الغرفة من ${old.room_number} إلى ${res.newRoom.room_number}`);
        }
        if (res.targetIn !== old.check_in_date) {
          messages.push(`تم تعديل تاريخ الوصول من ${old.check_in_date} إلى ${res.targetIn}`);
        }
        if (res.targetOut !== old.check_out_date) {
          messages.push(`تم تعديل تاريخ المغادرة من ${old.check_out_date} إلى ${res.targetOut}`);
        }
        if (res.pricing.nightlyRate !== old.nightly_rate) {
          messages.push(`تم تعديل سعر الليلة من ${old.nightly_rate} إلى ${res.pricing.nightlyRate} ${currency}`);
        }
        if (res.targetHdBefore !== (old.half_day_before === 1) || res.targetHdAfter !== (old.half_day_after === 1)) {
          const mode: HalfDayMode =
            res.targetHdBefore && res.targetHdAfter ? 'BOTH' : res.targetHdBefore ? 'BEFORE' : res.targetHdAfter ? 'AFTER' : 'NONE';
          messages.push(`تم تغيير نصف اليوم إلى: ${halfDayModeLabel(mode)}`);
        }
        if (res.targetAdults !== old.adults || res.targetChildren !== old.children) {
          messages.push(`تم تعديل عدد النزلاء إلى ${res.targetAdults} بالغ و ${res.targetChildren} طفل`);
        }
        for (const msg of messages) {
          auditAr('STAY_MODIFIED', 'STAY', entry.id, old.stay_number, msg, {
            room: old.room_number,
            in: old.check_in_date,
            out: old.check_out_date,
            nightlyRate: old.nightly_rate
          });
          stayHistoryAr(entry.id, msg, {
            roomId: old.room_id,
            checkInDate: old.check_in_date,
            checkOutDate: old.check_out_date,
            total: old.total_room_amount
          });
        }

        // Whole-suite booking: a date change moves the ENTIRE suite, so
        // every sibling suite stay is moved to the same dates (and
        // repriced with its frozen suite split rate). A suite is one unit.
        if (
          booking.suite_mode === 'WHOLE' &&
          booking.suite_id &&
          (res.targetIn !== old.check_in_date || res.targetOut !== old.check_out_date)
        ) {
          const siblings = db
            .prepare(
              `SELECT s.*, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id
               WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CONFIRMED'`
            )
            .all(params.bookingId, booking.suite_id, entry.id) as Array<StayRow & { room_number: string }>;
          for (const sib of siblings) {
            const sibRes = updateStayCore(db, {
              propertyId: pid,
              stayId: sib.id,
              newCheckInDate: res.targetIn,
              newCheckOutDate: res.targetOut,
              halfDayBefore: res.targetHdBefore,
              halfDayAfter: res.targetHdAfter,
              reason: params.reason,
              user: params.user,
              fxRate: params.fxRate ?? 1,
              forceReprice: currencyChanged
            });
            const sibMsg = `تم تعديل تواريخ إقامة السويت الكامل (غرفة ${sib.room_number}) من ${sib.check_in_date} → ${sib.check_out_date} إلى ${sibRes.targetIn} → ${sibRes.targetOut}`;
            auditAr('STAY_MODIFIED', 'STAY', sib.id, sib.stay_number, sibMsg, {
              room: sib.room_number,
              in: sib.check_in_date,
              out: sib.check_out_date
            });
            stayHistoryAr(sib.id, sibMsg, { checkInDate: sib.check_in_date, checkOutDate: sib.check_out_date });
          }
        }
      } else {
        // New stay, created like createBooking.
        if (booking.suite_mode === 'WHOLE') {
          throw new ReservationError(
            'SUITE_ADD_ROOM_NOT_ALLOWED',
            'لا يمكن إضافة غرفة إلى حجز سويت كامل — غرف السويت ثابتة',
            409
          );
        }
        if (!entry.roomId || !entry.checkInDate || !entry.checkOutDate) {
          throw new ReservationError('STAYS_REQUIRED', 'الغرفة وتاريخ الوصول والمغادرة مطلوبة للإقامة الجديدة', 400);
        }
        const hdBefore = entry.halfDayBefore ?? modeFlags?.before ?? false;
        const hdAfter = entry.halfDayAfter ?? modeFlags?.after ?? false;
        validateDateRange(entry.checkInDate, entry.checkOutDate);
        checkRoomOverlap(db, pid, entry.roomId, entry.checkInDate, entry.checkOutDate, undefined, hdBefore, hdAfter);
        const room = db
          .prepare('SELECT id, room_type_id, room_number, status FROM rooms WHERE id = ?')
          .get(entry.roomId) as { id: number; room_type_id: number; room_number: string; status: string };
        const pricing = calculateStayPricing(
          db,
          pid,
          entry.roomId,
          entry.ratePlanId ?? params.ratePlanId ?? booking.rate_plan_id,
          entry.checkInDate,
          entry.checkOutDate,
          entry.nightlyRateOverride,
          Boolean(params.taxExempt ?? booking.tax_exempt === 1),
          params.fxRate ?? 1
        );
        const hdCount = (hdBefore ? 1 : 0) + (hdAfter ? 1 : 0);
        const stayHalfDayAmount = halfDayAmount(pricing.nightlyRate, getHalfDayPercent(db, pid), hdCount);
        const stayNumber = `${booking.booking_number.replace('BK', 'ST')}-${existingStays.length + 1}`;
        // Extension nights (design §7.8): an added stay may be DIRECT
        // (channelId null, PROPERTY_COLLECTED, extension_of_stay_id set)
        // on a channel booking — its nights never enter the channel
        // statement and carry no commission.
        const newStayChannelId = entry.channelId !== undefined ? entry.channelId : (booking as { channel_id?: number | null }).channel_id ?? null;
        const newStayMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' = entry.collectionMode
          || (newStayChannelId ? ((booking as { collection_mode?: string }).collection_mode as 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' || 'CHANNEL_COLLECTED') : 'PROPERTY_COLLECTED');
        const newStayIsChannel = Boolean(newStayChannelId) && newStayMode === 'CHANNEL_COLLECTED' && !entry.extensionOfStayId;
        const newStayChannel = newStayChannelId ? getChannelById(db, pid, newStayChannelId) : undefined;
        const newStayMoney = newStayIsChannel && newStayChannel
          ? computeChannelMoney(pricing.subtotalRoom + stayHalfDayAmount, newStayChannel.commission_rate)
          : { gross: 0, commission: 0, net: 0 };
        const stayRes = db
          .prepare(
            `INSERT INTO stays (
              property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
              check_in_date, check_out_date, adults, children, nightly_rate, subtotal_room,
              tax_amount, service_charge_amount, city_tax_amount, total_room_amount, half_day_before, half_day_after,
              half_day_amount, status, notes, collection_mode, extension_of_stay_id,
              channel_gross, channel_commission, channel_commission_rate, channel_net_receivable
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            pid,
            params.bookingId,
            stayNumber,
            entry.roomId,
            room.room_type_id,
            entry.ratePlanId ?? params.ratePlanId ?? booking.rate_plan_id,
            pricing.mealPlan,
            entry.checkInDate,
            entry.checkOutDate,
            entry.adults || 1,
            entry.children || 0,
            pricing.nightlyRate,
            pricing.subtotalRoom,
            pricing.taxAmount,
            pricing.serviceCharge,
            pricing.cityTaxAmount ?? 0,
            pricing.totalRoomAmount,
            hdBefore ? 1 : 0,
            hdAfter ? 1 : 0,
            stayHalfDayAmount,
            entry.notes || '',
            newStayMode,
            entry.extensionOfStayId ? Number(entry.extensionOfStayId) : null,
            newStayMoney.gross,
            newStayMoney.commission,
            newStayIsChannel && newStayChannel ? newStayChannel.commission_rate : 0,
            newStayMoney.net
          );
        const newStayId = Number(stayRes.lastInsertRowid);
        const assignedGuests = entry.guestIds && entry.guestIds.length > 0 ? entry.guestIds : [booking.primary_guest_id];
        assignedGuests.forEach((gid, gIdx) => {
          db.prepare('INSERT OR IGNORE INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, ?)').run(
            newStayId,
            gid,
            gIdx === 0 ? 1 : 0
          );
        });
        if (room.status === 'AVAILABLE' && entry.checkInDate <= formatDateISO()) {
          db.prepare("UPDATE rooms SET status = 'RESERVED' WHERE id = ?").run(room.id);
        }
        const msg = `تم إضافة مرافق جديد إلى الحجز (غرفة ${room.room_number})`;
        db.prepare(
          `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, new_data_json, performed_by)
           VALUES (?, ?, ?, 'CREATED', ?, ?, ?)`
        ).run(
          pid,
          params.bookingId,
          newStayId,
          msg,
          JSON.stringify({ roomId: entry.roomId, checkInDate: entry.checkInDate, checkOutDate: entry.checkOutDate, total: pricing.totalRoomAmount }),
          params.user.id
        );
        auditAr('STAY_CREATED', 'STAY', newStayId, stayNumber, msg);
        addedStayIds.add(newStayId);
        existingStays.push({
          ...(db.prepare('SELECT * FROM stays WHERE id = ?').get(newStayId) as StayRow),
          room_number: room.room_number
        });
      }
    }

    // Stays present in the DB but absent from the list, still CONFIRMED:
    // cancel them (never delete).
    const listedIds = new Set(params.stays.filter((s) => s.id).map((s) => s.id as number));
    for (const old of existingStays) {
      if (addedStayIds.has(old.id)) continue;
      if (old.status === 'CONFIRMED' && !listedIds.has(old.id)) {
        // A whole-suite booking cannot lose a single room: the suite is
        // one unit — cancel the whole booking instead.
        if (booking.suite_mode === 'WHOLE' && (old as unknown as { suite_id?: number | null }).suite_id) {
          throw new ReservationError(
            'SUITE_REMOVE_ROOM_NOT_ALLOWED',
            'لا يمكن حذف غرفة واحدة من حجز سويت كامل — ألغِ الحجز كاملاً',
            409
          );
        }
        // cancelStay already writes the Arabic STAY_CANCELLED audit row
        // for this stay — a second row here would log the same action twice.
        // A channel-collected stay removed by edit needs the commission
        // treatment too (passed by the caller; cancelStay refuses without it).
        cancelStay(db, pid, old.id, params.user, params.reason || 'تم حذف الإقامة من الحجز', undefined, params.commissionTreatment, params.commissionAmount);
      }
    }
  }

  // Whole-suite save: re-apply the suite-level pricing to every CONFIRMED
  // suite stay, so the saved amounts match the preview exactly. Tax and
  // service are computed once on the whole-suite total and distributed
  // across the child stays — never priced per room. (updateStayCore prices
  // per stay; for a suite that would drift by cents from the suite total.)
  if (booking.suite_mode === 'WHOLE' && booking.suite_id) {
    const liveStays = db
      .prepare(
        `SELECT id, room_id, check_in_date, check_out_date FROM stays
         WHERE booking_id = ? AND suite_id = ? AND status = 'CONFIRMED' ORDER BY id ASC`
      )
      .all(params.bookingId, booking.suite_id) as Array<{ id: number; room_id: number; check_in_date: string; check_out_date: string }>;
    if (liveStays.length > 0) {
      const suitePricing = calculateWholeSuitePricing(
        db,
        pid,
        booking.suite_id,
        liveStays[0].check_in_date,
        liveStays[0].check_out_date,
        Boolean(params.taxExempt ?? booking.tax_exempt === 1),
        params.fxRate ?? 1
      );
      for (const ls of liveStays) {
        const per = suitePricing.perRoom.find((p) => p.roomId === ls.room_id);
        if (!per) continue;
        db.prepare(
          `UPDATE stays SET nightly_rate = ?, subtotal_room = ?, tax_amount = ?,
           service_charge_amount = ?, total_room_amount = ?, updated_at = datetime('now') WHERE id = ?`
        ).run(per.nightlyRate, per.subtotalRoom, per.taxAmount, per.serviceChargeAmount, per.totalRoomAmount, ls.id);
      }
    }
  }

  // Deposit must fit the recomputed total after all stay changes.
  const financials = getBookingFinancialSummary(db, params.bookingId);
  const depositExpected = params.depositExpected !== undefined ? roundMoney(params.depositExpected) : roundMoney(booking.deposit_expected);
  if (depositExpected > financials.totalAmount + 0.01) {
    throw new ReservationError(
      'DEPOSIT_EXCEEDS_TOTAL',
      `العربون المتوقع (${depositExpected}) يتجاوز إجمالي الحجز (${financials.totalAmount})`,
      400
    );
  }

  syncBookingStatus(db, params.bookingId);
  broadcastEvent(pid, 'RESERVATION_CHANGED', { bookingId: params.bookingId, bookingNumber: booking.booking_number });
  return {
    bookingId: params.bookingId,
    financials: getBookingFinancialSummary(db, params.bookingId),
    services: getBookingServicesSummary(db, params.bookingId)
  };
}

/**
 * Live edit preview: the exact same pricing math as updateBooking, but
 * read-only — nothing is written. The frontend calls this while the user
 * edits so it can show old total vs new total and the difference BEFORE
 * saving. Availability is checked the same way (effective ranges), so a
 * conflicting room/date shows up in the preview as an error.
 */
export function previewBookingEdit(
  db: DatabaseSync,
  params: {
    propertyId: number;
    bookingId: number;
    currency?: string;
    discountType?: 'NONE' | 'PERCENT' | 'FIXED';
    discountValue?: number;
    depositExpected?: number;
    taxExempt?: boolean;
    ratePlanId?: number | null;
    halfDayMode?: HalfDayMode;
    stays?: BookingStayPatch[];
    /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
    fxRate?: number;
  }
) {
  const pid = params.propertyId;
  const booking = db
    .prepare('SELECT * FROM bookings WHERE id = ? AND property_id = ?')
    .get(params.bookingId, pid) as
    | {
        id: number;
        booking_number: string;
        currency: string;
        discount_type: string;
        discount_value: number;
        deposit_expected: number;
        tax_exempt: number;
        rate_plan_id: number | null;
        half_day_mode: string;
      }
    | undefined;
  if (!booking) throw new ReservationError('BOOKING_NOT_FOUND', 'Booking not found', 404);

  const oldFinancials = getBookingFinancialSummary(db, params.bookingId);
  const currency = params.currency ? params.currency.toUpperCase() : booking.currency;
  // A currency change re-prices stays from base rates at the new rate;
  // the stored nightly rates are in the old currency (see forceReprice
  // in updateStayCore — the preview mirrors the save exactly).
  const currencyChanged = currency !== booking.currency;
  const discountType = params.discountType ?? (booking.discount_type as 'NONE' | 'PERCENT' | 'FIXED');
  const discountValue = params.discountValue ?? booking.discount_value;
  const taxExempt = params.taxExempt ?? booking.tax_exempt === 1;
  const modeFlags = params.halfDayMode ? halfDayFlagsFromMode(params.halfDayMode) : null;

  const existingStays = db
    .prepare('SELECT * FROM stays WHERE booking_id = ? ORDER BY id ASC')
    .all(params.bookingId) as StayRow[];
  const staysById = new Map(existingStays.map((s) => [s.id, s]));

  // Which stays survive the edit? Listed ones (updated) + new ones.
  // Unlisted CONFIRMED stays would be cancelled, so they drop out.
  const targetEntries: BookingStayPatch[] =
    params.stays ??
    existingStays.map((s) => ({
      id: s.id,
      roomId: s.room_id,
      checkInDate: s.check_in_date,
      checkOutDate: s.check_out_date,
      ratePlanId: s.rate_plan_id,
      adults: s.adults,
      children: s.children,
      nightlyRateOverride: s.nightly_rate,
      halfDayBefore: s.half_day_before === 1,
      halfDayAfter: s.half_day_after === 1
    }));

  // Whole-suite booking: a date change moves the ENTIRE suite, so the
  // preview applies the same dates to every sibling suite stay.
  const previewSuiteId = (booking as { suite_id?: number | null; suite_mode?: string }).suite_id;
  if (previewSuiteId && (booking as { suite_mode?: string }).suite_mode === 'WHOLE') {
    const changed = targetEntries.find((e) => {
      const o = e.id ? staysById.get(e.id) : undefined;
      return (
        o &&
        ((e.checkInDate !== undefined && e.checkInDate !== o.check_in_date) ||
          (e.checkOutDate !== undefined && e.checkOutDate !== o.check_out_date))
      );
    });
    if (changed) {
      for (const e of targetEntries) {
        const o = e.id ? staysById.get(e.id) : undefined;
        if (o && (o as unknown as { suite_id?: number | null }).suite_id === previewSuiteId && e.id !== changed.id) {
          if (changed.checkInDate !== undefined) e.checkInDate = changed.checkInDate;
          if (changed.checkOutDate !== undefined) e.checkOutDate = changed.checkOutDate;
        }
      }
    }
  }

  let roomsSubtotal = 0;
  let taxTotal = 0;
  let serviceTotal = 0;
  let cityTaxTotal = 0;
  let halfDayTotal = 0;
  let nightsTotal = 0;
  const stayPreviews: Array<{
    stayId?: number;
    roomId: number;
    roomNumber: string;
    nights: number;
    nightlyRate: number;
    subtotal: number;
    halfDayAmount: number;
    total: number;
  }> = [];
  const previewHdBefores: boolean[] = [];
  const previewHdAfters: boolean[] = [];

  // Whole-suite edit preview: price the suite ONCE on its whole rate
  // (same as createBooking) so the preview matches the save exactly.
  // All suite stays share dates after the propagation above.
  const previewSuitePricing =
    previewSuiteId && (booking as { suite_mode?: string }).suite_mode === 'WHOLE' && targetEntries.length > 0
      ? calculateWholeSuitePricing(
          db,
          pid,
          previewSuiteId,
          targetEntries[0].checkInDate ?? existingStays[0]?.check_in_date ?? '',
          targetEntries[0].checkOutDate ?? existingStays[0]?.check_out_date ?? '',
          taxExempt,
          params.fxRate ?? 1
        )
      : null;

  for (const entry of targetEntries) {
    const old = entry.id ? staysById.get(entry.id) : undefined;
    if (entry.id && !old) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
    const roomId = entry.roomId ?? old?.room_id;
    const checkIn = entry.checkInDate ?? old?.check_in_date;
    const checkOut = entry.checkOutDate ?? old?.check_out_date;
    if (!roomId || !checkIn || !checkOut) {
      throw new ReservationError('STAYS_REQUIRED', 'الغرفة وتاريخ الوصول والمغادرة مطلوبة لكل إقامة', 400);
    }
    const hdBefore = entry.halfDayBefore ?? modeFlags?.before ?? (old ? old.half_day_before === 1 : false);
    const hdAfter = entry.halfDayAfter ?? modeFlags?.after ?? (old ? old.half_day_after === 1 : false);
    validateDateRange(checkIn, checkOut);
    checkRoomOverlap(db, pid, roomId, checkIn, checkOut, entry.id, hdBefore, hdAfter);
    const room = db.prepare('SELECT room_number FROM rooms WHERE id = ?').get(roomId) as
      | { room_number: string }
      | undefined;
    if (!room) throw new ReservationError('ROOM_NOT_FOUND', 'Room not found', 404);
    // Whole-suite stays take their amounts from the suite-level pricing
    // (computed once above); every other stay is priced per room.
    const suitePerRoom = previewSuitePricing?.perRoom.find((p) => p.roomId === roomId);
    const pricing = suitePerRoom
      ? {
          nights: previewSuitePricing!.nights,
          nightlyRate: suitePerRoom.nightlyRate,
          subtotalRoom: suitePerRoom.subtotalRoom,
          taxAmount: suitePerRoom.taxAmount,
          serviceCharge: suitePerRoom.serviceChargeAmount,
          cityTaxAmount: suitePerRoom.cityTaxAmount,
          totalRoomAmount: suitePerRoom.totalRoomAmount
        }
      : // Same override rule as updateStayCore: unchanged room + no override
        // keeps the stored nightly rate; a changed room reprices from the
        // room type / rate plan. On a currency change the stored rate is
        // in the old currency, so it is NOT reused (see forceReprice).
        calculateStayPricing(
          db,
          pid,
          roomId,
          entry.ratePlanId !== undefined ? entry.ratePlanId : (params.ratePlanId ?? booking.rate_plan_id ?? old?.rate_plan_id ?? null),
          checkIn,
          checkOut,
          entry.nightlyRateOverride !== undefined
            ? entry.nightlyRateOverride
            : !currencyChanged && old && roomId === old.room_id
              ? old.nightly_rate
              : undefined,
          taxExempt,
          params.fxRate ?? 1
        );
    const hdCount = (hdBefore ? 1 : 0) + (hdAfter ? 1 : 0);
    const hdAmount = halfDayAmount(pricing.nightlyRate, getHalfDayPercent(db, pid), hdCount);
    previewHdBefores.push(hdBefore);
    previewHdAfters.push(hdAfter);
    roomsSubtotal = roundMoney(roomsSubtotal + pricing.subtotalRoom);
    taxTotal = roundMoney(taxTotal + pricing.taxAmount);
    serviceTotal = roundMoney(serviceTotal + pricing.serviceCharge);
    cityTaxTotal = roundMoney(cityTaxTotal + (pricing.cityTaxAmount ?? 0));
    halfDayTotal = roundMoney(halfDayTotal + hdAmount);
    nightsTotal += pricing.nights;
    stayPreviews.push({
      stayId: entry.id,
      roomId,
      roomNumber: room.room_number,
      nights: pricing.nights,
      nightlyRate: pricing.nightlyRate,
      subtotal: pricing.subtotalRoom,
      halfDayAmount: hdAmount,
      total: roundMoney(pricing.totalRoomAmount + hdAmount)
    });
  }

  // Whole-suite half-day: reconcile the per-child amounts so they sum
  // exactly to the suite-level half-day (see suiteHalfDayAmounts) — the
  // preview must match the save, which applies the same fix.
  if (previewSuitePricing && stayPreviews.length > 0) {
    const splitRates = stayPreviews.map((sp) => {
      const per = previewSuitePricing.perRoom.find((p) => p.roomId === sp.roomId);
      return per ? per.nightlyRate : 0;
    });
    const fixed = suiteHalfDayAmounts(
      previewSuitePricing.suiteRate,
      getHalfDayPercent(db, pid),
      previewHdBefores,
      previewHdAfters,
      splitRates
    );
    stayPreviews.forEach((sp, i) => {
      const fixedAmount = roundMoney(fixed[i] || 0);
      if (fixedAmount !== sp.halfDayAmount) {
        halfDayTotal = roundMoney(halfDayTotal - sp.halfDayAmount + fixedAmount);
        sp.total = roundMoney(sp.total - sp.halfDayAmount + fixedAmount);
        sp.halfDayAmount = fixedAmount;
      }
    });
  }

  const servicesTotal = oldFinancials.servicesTotal;
  // The cancellation fee is fully due and never discounted (same rule as
  // the financial summary) — but it IS part of the gross total.
  const cancellationFeeTotal = roundMoney(oldFinancials.cancellationFeeTotal || 0);
  const grossTotal = roundMoney(
    roomsSubtotal + taxTotal + serviceTotal + cityTaxTotal + halfDayTotal + servicesTotal + cancellationFeeTotal
  );
  const discountBase = roundMoney(Math.max(grossTotal - cancellationFeeTotal, 0));
  const discountAmount =
    discountType === 'PERCENT'
      ? roundMoney((discountBase * Math.max(0, discountValue)) / 100)
      : discountType === 'FIXED'
        ? roundMoney(Math.min(Math.max(0, discountValue), discountBase))
        : 0;
  const totalAmount = roundMoney(Math.max(grossTotal - discountAmount, 0));
  const netCollected = oldFinancials.netCollected;
  const balanceDue = roundMoney(Math.max(totalAmount - netCollected, 0));
  const pendingApprovalAmount = roundMoney(oldFinancials.pendingApprovalAmount || 0);
  const guestDue = roundMoney(Math.max(totalAmount - netCollected - pendingApprovalAmount, 0));
  const overpayment = roundMoney(Math.max(netCollected - totalAmount, 0));
  const depositExpected = params.depositExpected ?? booking.deposit_expected;
  const diff = roundMoney(totalAmount - oldFinancials.totalAmount);

  return {
    currency,
    old: {
      totalAmount: oldFinancials.totalAmount,
      balanceDue: oldFinancials.balanceDue,
      guestDue: oldFinancials.guestDue,
      grossTotal: oldFinancials.grossTotal,
      discountAmount: oldFinancials.discountAmount
    },
    new: {
      nights: nightsTotal,
      roomsSubtotal,
      taxAmount: taxTotal,
      serviceChargeAmount: serviceTotal,
      cityTaxAmount: cityTaxTotal,
      halfDayTotal,
      servicesTotal,
      grossTotal,
      cancellationFeeTotal,
      discountAmount,
      totalAmount,
      netCollected,
      balanceDue,
      guestDue,
      overpayment,
      depositExpected: roundMoney(depositExpected),
      depositExceedsTotal: depositExpected > totalAmount + 0.01
    },
    diff,
    stays: stayPreviews
  };
}
