import type { Db } from '../db/database.ts';
import {
  calculateStayPricing,
  calculateWholeSuitePricing,
  checkRoomOverlap,
  getAvailableRooms,
  getAvailableRoomsForRanges,
  getPricingContext,
  getSuitesAvailabilityBatch,
  getSuitesAvailabilityForRanges,
  type SuiteChild,
  type SuiteRow
} from './reservationService.ts';
import { getBaseCurrency } from './fxService.ts';
import { roomPhotoUrls } from './roomPhotosAssistantService.ts';
import { addDaysISO, roundMoney } from '../utils/crypto.ts';


/**
 * Availability tools for the Kelany assistant (read-only, Phase 1).
 *
 * Same sources as the booking wizard / calendar / GET
 * /api/reservations/availability — await getAvailableRooms (half-day aware
 * effective ranges + channel blocks) and (await getSuiteAvailability (a suite
 * is bookable as a whole ONLY when every child room is free)). No
 * parallel availability logic is ever implemented here: every number
 * the assistant quotes comes from those two functions or from the
 * pricing functions the wizard itself uses (calculateStayPricing /
 * calculateWholeSuitePricing, tax-exempt by default — tax is opt-in).
 */

export class AvailabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AvailabilityError';
  }
}

/* ------------------------- Arabic date parsing ------------------------- */

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
export function toWesternDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)));
}

const MONTHS_AR: Record<string, number> = {
  'يناير': 1, 'فبراير': 2, 'فبراير ': 2, 'مارس': 3, 'أبريل': 4, 'ابريل': 4, 'إبريل': 4,
  'مايو': 5, 'يونيو': 6, 'يوليو': 7, 'يوليه': 7, 'أغسطس': 8, 'اغسطس': 8,
  'سبتمبر': 9, 'أكتوبر': 10, 'اكتوبر': 10, 'نوفمبر': 11, 'ديسمبر': 12
};

const WEEKDAYS_AR: Record<string, number> = {
  'الأحد': 0, 'الاحد': 0, 'الاثنين': 1, 'الإثنين': 1, 'الاثنين ': 1,
  'الثلاثاء': 2, 'الأربعاء': 3, 'الاربعاء': 3, 'الخميس': 4, 'الجمعة': 5, 'الجمعه': 5,
  'السبت': 6
};

export const MONTH_NAMES_AR = [
  '', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
];

const WEEKDAY_NAMES_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

export function weekdayOfISO(iso: string): number {
  return new Date(`${iso}T12:00:00`).getDay();
}

/** «السبت 20 ديسمبر 2026» — the resolved date, always shown in answers. */
export function formatDateAr(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return `${WEEKDAY_NAMES_AR[weekdayOfISO(iso)]} ${d} ${MONTH_NAMES_AR[m]} ${y}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

function isoOf(y: number, m: number, d: number): string {
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');
  return `${y}-${mm}-${dd}`;
}

export interface ParsedDate {
  iso: string;
  /** e.g. 'next-month' when «يوم 20» already passed this month. */
  note?: string;
}

/**
 * Parse an Arabic date mention. «يوم 20» = day 20 of the current month
 * (next month when it already passed — stated in the answer, never
 * silent). Returns null when no date can be found.
 */
export function parseArabicDate(raw: string, todayISO: string): ParsedDate | null {
  const q = toWesternDigits(raw);
  const [ty, tm, td] = todayISO.split('-').map(Number);

  if (/النهارد[ةه]|اليوم/.test(q)) return { iso: todayISO };
  if (/بعد\s*بكر[ةه]|بعد\s*بكره/.test(q)) return { iso: addDaysISO(todayISO, 2) };
  if (/بكر[ةه]|بكره|غد[اأ]/.test(q)) return { iso: addDaysISO(todayISO, 1) };

  // ISO date, e.g. 2026-12-20.
  const isoMatch = q.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const iso = isoOf(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (iso >= todayISO) return { iso };
    return { iso, note: 'past' };
  }

  // Day/month, e.g. 20/12 or 20-12.
  const dmMatch = q.match(/(?:يوم\s*)?(\d{1,2})\s*[/\-]\s*(\d{1,2})(?:\s*[/\-]\s*(\d{4}))?/);
  if (dmMatch) {
    const d = Number(dmMatch[1]);
    const m = Number(dmMatch[2]);
    const y = dmMatch[3] ? Number(dmMatch[3]) : ty;
    if (m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)) {
      const iso = isoOf(y, m, d);
      if (iso >= todayISO) return { iso };
      // Explicit year in the past = a past date, never rolled.
      if (dmMatch[3]) return { iso, note: 'past' };
      const next = isoOf(y + 1, m, d);
      return { iso: next, note: 'next-year' };
    }
  }

  // Day + month name, e.g. «20 ديسمبر» / «20 ديسمبر 2026».
  const monthNames = Object.keys(MONTHS_AR).join('|');
  const mnMatch = q.match(new RegExp(`(?:يوم\\s*)?(\\d{1,2})\\s*(${monthNames})(?:\\s*(\\d{4}))?`));
  if (mnMatch) {
    const d = Number(mnMatch[1]);
    const m = MONTHS_AR[mnMatch[2]];
    const y = mnMatch[3] ? Number(mnMatch[3]) : ty;
    if (d >= 1 && d <= daysInMonth(y, m)) {
      const iso = isoOf(y, m, d);
      if (iso >= todayISO) return { iso };
      // Explicit year in the past = a past date, never rolled.
      if (mnMatch[3]) return { iso, note: 'past' };
      const next = isoOf(y + 1, m, d);
      return { iso: next, note: 'next-year' };
    }
  }

  // Bare «يوم 20» — day of the current month (next month if passed).
  const dayMatch = q.match(/يوم\s*(\d{1,2})\b/);
  if (dayMatch) {
    const d = Number(dayMatch[1]);
    if (d >= 1 && d <= 31) {
      if (d >= td && d <= daysInMonth(ty, tm)) return { iso: isoOf(ty, tm, d) };
      const nm = tm === 12 ? 1 : tm + 1;
      const ny = tm === 12 ? ty + 1 : ty;
      if (d <= daysInMonth(ny, nm)) {
        return { iso: isoOf(ny, nm, d), note: 'next-month' };
      }
    }
  }

  // Weekday name — next occurrence strictly after today.
  const wdNames = Object.keys(WEEKDAYS_AR).join('|');
  const wdMatch = q.match(new RegExp(`(${wdNames})`));
  if (wdMatch) {
    const target = WEEKDAYS_AR[wdMatch[1]];
    const todayWd = weekdayOfISO(todayISO);
    let delta = (target - todayWd + 7) % 7;
    if (delta === 0) delta = 7;
    return { iso: addDaysISO(todayISO, delta) };
  }

  return null;
}

/**
 * A date RANGE: «من يوم 20 ليوم 22» / «من 20 لـ 22» / «20 لـ 22 ديسمبر».
 * The month/year usually live only in the second half («من 20 لـ 22
 * يونيو 2027»), so when the first half carries no month/year it borrows
 * them from the second half. Returns [checkIn, checkOut] or null.
 */
export function parseArabicRange(raw: string, todayISO: string): [string, string] | null {
  const q = toWesternDigits(raw);
  const rangeMatch = q.match(/من\s*(.+?)\s*(?:ل|إلى|الي|حتى|حتّى)\s*(.+)/);
  if (!rangeMatch) return null;
  const fromText = rangeMatch[1].trim();
  const toText = rangeMatch[2].trim();
  const to = parseArabicDate(toText, todayISO);
  if (!to) return null;
  const monthNames = Object.keys(MONTHS_AR).join('|');
  const toMonth = toText.match(new RegExp(`(${monthNames})(?:\\s*(\\d{4}))?`));
  const carriesMonth = new RegExp(`${monthNames}|\\d{4}|/`).test(fromText);
  let from: ParsedDate | null = null;
  if (carriesMonth) {
    from = parseArabicDate(fromText, todayISO);
  }
  if (!from && toMonth) {
    const [ty, tm] = to.iso.split('-').map(Number);
    const yearPart = toMonth[2] ? ` ${toMonth[2]}` : '';
    from = parseArabicDate(`${fromText} ${toMonth[1]}${yearPart}`, todayISO);
    // Borrowed parse must land in the same month as `to` (a day
    // rollover would otherwise silently move it).
    if (from && from.iso.slice(0, 7) !== to.iso.slice(0, 7)) {
      const dMatch = fromText.match(/(\d{1,2})/);
      if (dMatch) {
        const d = Number(dMatch[1]);
        if (d >= 1 && d <= daysInMonth(ty, tm)) from = { iso: isoOf(ty, tm, d) };
      }
    }
  }
  if (!from) from = parseArabicDate(fromText, todayISO);
  if (!from || to.iso <= from.iso) return null;
  return [from.iso, to.iso];
}

/** Group size: the number next to فرد/شخص/نفر/ضيف/جروب/مجموعة. */
export function extractGroupSize(raw: string): number | null {
  const q = toWesternDigits(raw);
  const patterns = [
    /(\d+)\s*(?:فرد|شخص|نفر|ضيف|سائح|نزيل|واحد)/,
    /(?:جروب|مجموعة|مجموعه|جروبات)\s*(?:عدد\w*\s*)?(\d+)/,
    /(\d+)\s*(?:جروب|مجموعة|مجموعه)/,
    /(?:عدد\w*|معاي|معايا|عندي)\s*(\d+)\s*(?:فرد|شخص|نفر|ضيف)?/
  ];
  for (const re of patterns) {
    const m = q.match(re);
    if (m) {
      const n = Number(m[1]);
      if (n > 0 && n <= 500) return n;
    }
  }
  return null;
}

/** Nights: «ليلتين» / «3 ليالي» / «أسبوع» (7). Default 1. */
export function extractNights(raw: string): number {
  const q = toWesternDigits(raw);
  if (/أسبوع|اسبوع/.test(q)) return 7;
  if (/ليلتين|ليلتان/.test(q)) return 2;
  const m = q.match(/(\d+)\s*(?:ليال|ليلة|ليل)/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 30) return n;
  }
  if (/ليلة\s*واحدة|ليلة\s*واحده/.test(q)) return 1;
  return 1;
}

/* ------------------------- availability core ------------------------- */

export interface PlacedUnit {
  kind: 'room' | 'suite';
  roomId?: number;
  suiteId?: number;
  /** Rooms this unit consumes (1 for a room, all children for a suite). */
  roomIds: number[];
  label: string;
  typeName: string;
  floorName: string;
  floorId: number;
  guests: number;
  capacity: number;
  nightlyRate: number;
  total: number;
}

export interface Distribution {
  placed: PlacedUnit[];
  unplaced: number;
  totalPrice: number;
  currency: string;
  fits: boolean;
}

export interface DayAvailability {
  checkIn: string;
  checkOut: string;
  nights: number;
  totalRooms: number;
  freeCount: number;
  occupancyPct: number;
  freeByType: Array<{ typeName: string; count: number; nightlyFrom: number }>;
  suitesWhole: Array<{ suiteId: number; name: string; available: boolean; blockedRooms: string[] }>;
  currency: string;
}

interface Unit {
  kind: 'room' | 'suite';
  roomId?: number;
  suiteId?: number;
  roomIds: number[];
  label: string;
  typeName: string;
  floorName: string;
  floorId: number;
  roomNumber: string;
  capacity: number;
  nightlyRate: number;
  total: number;
  /** Raw rooms.images_json for this unit (rooms only) — the room's
   * stored photos, turned into URLs by toFreeRoom. */
  imagesJson?: unknown;
}

type PriceMode = 'authoritative' | 'rateMap';

function unitSortKey(u: Unit): string {
  const n = Number.parseInt(u.roomNumber, 10);
  return `${Number.isNaN(n) ? 9999 : n}-${u.roomNumber}`;
}

/**
 * Candidate units for a range: every free room + every whole suite whose
 * children are ALL free. Prices come from the wizard's own pricing
 * functions (authoritative) or from the plain rate map (estimate mode,
 * used only while scanning alternative dates — finalists are always
 * re-priced authoritatively).
 */
interface SuiteListRow {
  id: number;
  name_ar: string;
  whole_rate: number;
  max_adults: number;
  max_children: number;
  floor_id: number | null;
}

async function listSuites(db: Db, propertyId: number): Promise<SuiteListRow[]> {
  return await db
    .prepare('SELECT id, name_ar, whole_rate, max_adults, max_children, floor_id FROM suites WHERE property_id = ? AND is_active')
    .all(propertyId) as SuiteListRow[];
}

async function floorNameMap(db: Db, propertyId: number): Promise<Map<number, string>> {
  const rows = await db
    .prepare('SELECT id, name_ar FROM floors WHERE property_id = ?')
    .all(propertyId) as Array<{ id: number; name_ar: string }>;
  return new Map(rows.map((r) => [Number(r.id), String(r.name_ar)]));
}

/**
 * Units from already-fetched availability (QA 2026-12-26 perf): the
 * room/suite unit construction collectUnits always did, shared by
 * the single-range path and the alternative-date scan so both build
 * identical units from identical availability inputs.
 */
async function buildUnits(args: {
  free: Array<Record<string, unknown>>;
  suites: SuiteListRow[];
  availBySuite: Map<number, { available: boolean; children: Array<SuiteChild & { available: boolean }> }>;
  floorNames: Map<number, string>;
  roomPrice: (r: Record<string, unknown>) => Promise<{ nightly: number; total: number }>;
  suitePrice: (s: SuiteListRow, children: SuiteChild[]) => Promise<{ nightly: number; total: number }>;
}): Promise<Unit[]> {
  const units: Unit[] = [];
  // QA 2026-12-27 (poisoned data): a room listed twice (duplicate
  // suite_rooms rows) must not double-count capacity, and a planted
  // capacity (negative, fractional, 999999) must never let the
  // assistant promise more beds than a room can hold.
  const saneCapacity = (adults: unknown, children: unknown): number => {
    const a = Number(adults ?? 0);
    const c = Number(children ?? 0);
    if (!Number.isFinite(a) || !Number.isFinite(c)) return 0;
    return Math.min(100, Math.max(0, Math.floor(a)) + Math.max(0, Math.floor(c)));
  };
  const seenRooms = new Set<number>();
  for (const r of args.free) {
    if (seenRooms.has(Number(r.id))) continue;
    seenRooms.add(Number(r.id));
    const capacity = saneCapacity(r.max_adults, r.max_children);
    if (capacity <= 0) continue;
    const { nightly, total } = await args.roomPrice(r);
    units.push({
      kind: 'room',
      roomId: Number(r.id),
      roomIds: [Number(r.id)],
      label: `غرفة ${String(r.room_number)}`,
      typeName: String(r.room_type_name_ar ?? ''),
      floorName: String(r.floor_name_ar ?? ''),
      floorId: Number(r.floor_id ?? 0),
      roomNumber: String(r.room_number),
      capacity,
      nightlyRate: nightly,
      total,
      imagesJson: r.images_json
    });
  }
  for (const s of args.suites) {
    const avail = args.availBySuite.get(s.id);
    if (!avail?.available) continue;
    const children = avail.children;
    // A suite cannot sleep more than its physical rooms: declared
    // capacity above the children sum is poisoned data and is capped
    // to the sum (declared below the sum is respected — living room).
    const childrenCapacity = [...new Map(children.map((c) => [c.room_id, c])).values()]
      .reduce((sum, c) => sum + saneCapacity(c.max_adults, c.max_children), 0);
    const declared = saneCapacity(s.max_adults, s.max_children);
    const capacity = declared > 0 ? Math.min(declared, childrenCapacity) : childrenCapacity;
    if (capacity <= 0) continue;
    const { nightly, total } = await args.suitePrice(s, children);
    const floorName =
      children.length > 0
        ? String(args.floorNames.get(Number(s.floor_id ?? children[0].floor_id)) ?? '')
        : '';
    units.push({
      kind: 'suite',
      suiteId: s.id,
      roomIds: children.map((c) => c.room_id),
      label: `${String(s.name_ar)} (كامل)`,
      typeName: 'جناح كامل',
      floorName,
      floorId: Number(s.floor_id ?? children[0]?.floor_id ?? 0),
      roomNumber: String(children[0]?.room_number ?? ''),
      capacity,
      nightlyRate: nightly,
      total
    });
  }
  return units;
}

async function collectUnits(
  db: Db,
  propertyId: number,
  checkIn: string,
  checkOut: string,
  priceMode: PriceMode
): Promise<{ units: Unit[]; totalRooms: number; freeCount: number }> {
  const nights = Math.max(1, Math.round((new Date(`${checkOut}T12:00:00`).getTime() - new Date(`${checkIn}T12:00:00`).getTime()) / 86400000));
  const free = await getAvailableRooms(db, propertyId, checkIn, checkOut) as Array<Record<string, unknown>>;
  const totalRooms = Number(
    (await db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active').get(propertyId) as { cnt: number }).cnt
  );
  const suites = await listSuites(db, propertyId);
  // QA 2026-12-26 (perf): suite availability for all suites in 3
  // grouped queries (was 3 per child room), pricing context (tax
  // policy + seasonal rules) loaded once (was re-read per room),
  // floor names in one query (was one per available suite).
  const availBySuite = await getSuitesAvailabilityBatch(db, propertyId, suites.map((s) => s.id), checkIn, checkOut);
  const floorNames = await floorNameMap(db, propertyId);
  const ctx = priceMode === 'authoritative'
    ? await getPricingContext(db, propertyId, checkIn, checkOut)
    : null;
  const units = await buildUnits({
    free,
    suites,
    availBySuite,
    floorNames,
    roomPrice: async (r) => {
      if (priceMode === 'authoritative') {
        const p = await calculateStayPricing(db, propertyId, Number(r.id), null, checkIn, checkOut, undefined, true, 1, {
          ...ctx!,
          roomRow: {
            base_rate_override: (r.base_rate_override as number | null) ?? null,
            room_type_id: Number(r.room_type_id),
            base_rate: Number(r.base_rate)
          }
        });
        return { nightly: p.nightlyRate, total: p.totalRoomAmount };
      }
      const nightly = Number((r.base_rate_override as number | null) ?? r.base_rate ?? 0);
      return { nightly, total: roundMoney(nightly * nights) };
    },
    suitePrice: async (s, children) => {
      if (priceMode === 'authoritative') {
        const p = await calculateWholeSuitePricing(db, propertyId, s.id, checkIn, checkOut, true, 1, {
          ...ctx!,
          suite: { ...s, is_active: 1, children } as unknown as SuiteRow
        });
        return { nightly: p.suiteRate, total: p.totalRoomAmount };
      }
      const nightly = Number(s.whole_rate ?? 0);
      return { nightly, total: roundMoney(nightly * nights) };
    }
  });
  return { units, totalRooms, freeCount: free.length };
}

/**
 * Greedy, deterministic distribution. Each step takes the unit that
 * fills the largest part of what is left (a unit that fits entirely
 * wins over one that overshoots); ties prefer the same floor as the
 * rooms already picked (group stays together), then the cheapest per
 * person, then the lowest room number. Taking a room removes its
 * whole-suite unit; taking a suite removes its children — the suite
 * blocking rule, applied to the proposal itself.
 */
function distributeGreedy(units: Unit[], guests: number): { placed: PlacedUnit[]; unplaced: number } {
  const pool = [...units];
  const placed: PlacedUnit[] = [];
  const pickedFloors = new Set<number>();
  let remaining = guests;
  while (remaining > 0 && pool.length > 0) {
    const fitting = pool.filter((u) => u.capacity <= remaining);
    const candidates = fitting.length > 0 ? fitting : pool;
    candidates.sort((a, b) => {
      const aFloor = pickedFloors.size > 0 && pickedFloors.has(a.floorId) ? 0 : 1;
      const bFloor = pickedFloors.size > 0 && pickedFloors.has(b.floorId) ? 0 : 1;
      if (aFloor !== bFloor) return aFloor - bFloor;
      if (fitting.length > 0) {
        if (b.capacity !== a.capacity) return b.capacity - a.capacity;
      } else if (a.capacity !== b.capacity) {
        return a.capacity - b.capacity;
      }
      const aPpp = a.nightlyRate / Math.max(1, a.capacity);
      const bPpp = b.nightlyRate / Math.max(1, b.capacity);
      if (Math.abs(aPpp - bPpp) > 0.005) return aPpp - bPpp;
      return unitSortKey(a) < unitSortKey(b) ? -1 : 1;
    });
    const unit = candidates[0];
    const take = Math.min(remaining, unit.capacity);
    placed.push({
      kind: unit.kind,
      roomId: unit.roomId,
      suiteId: unit.suiteId,
      roomIds: unit.roomIds,
      label: unit.label,
      typeName: unit.typeName,
      floorName: unit.floorName,
      floorId: unit.floorId,
      guests: take,
      capacity: unit.capacity,
      nightlyRate: unit.nightlyRate,
      total: unit.total
    });
    pickedFloors.add(unit.floorId);
    remaining -= take;
    const idx = pool.indexOf(unit);
    if (idx >= 0) pool.splice(idx, 1);
    // Suite rule inside the proposal: a taken room blocks its suite as
    // a whole, and a taken suite blocks its rooms.
    for (let i = pool.length - 1; i >= 0; i--) {
      const other = pool[i];
      if (unit.kind === 'suite' && other.kind === 'room' && unit.roomIds.includes(other.roomId!)) {
        pool.splice(i, 1);
      } else if (unit.kind === 'room' && other.kind === 'suite' && other.roomIds.includes(unit.roomId!)) {
        pool.splice(i, 1);
      }
    }
  }
  return { placed, unplaced: remaining };
}

function placedPrice(placed: PlacedUnit[]): number {
  return roundMoney(placed.reduce((s, p) => s + p.total, 0));
}

/**
 * Distribution with a suite-vs-children repair.
 *
 * The greedy takes the largest unit first — a whole suite (capacity 10)
 * beats its children (3+4+4 = 11). Taking the suite therefore LOSES one
 * seat of total capacity: a group exactly equal to the hotel's total free
 * capacity (58 in the seed) would come out one person short. So for every
 * suite whose free children sum exceeds the suite capacity, the greedy is
 * retried WITHOUT that suite (children individually) and the better run
 * wins: more placed first, cheaper total on a tie. That keeps the v1
 * behaviour for the common cases (group 10 → suite alone 3,000; group 50
 * → suite + rooms, cheaper than children individually) while the
 * distribution never places fewer people than the hotel can actually hold.
 */
function distribute(units: Unit[], guests: number): { placed: PlacedUnit[]; unplaced: number } {
  let best = distributeGreedy(units, guests);
  for (const suite of units.filter((u) => u.kind === 'suite')) {
    const childrenSum = units
      .filter((u) => u.kind === 'room' && suite.roomIds.includes(u.roomId!))
      .reduce((s, u) => s + u.capacity, 0);
    if (childrenSum <= suite.capacity) continue;
    const alt = distributeGreedy(
      units.filter((u) => u !== suite),
      guests
    );
    if (alt.unplaced < best.unplaced || (alt.unplaced === best.unplaced && placedPrice(alt.placed) < placedPrice(best.placed))) {
      best = alt;
    }
  }
  return best;
}

export interface FreeRoomItem {
  roomId: number;
  roomNumber: string;
  typeName: string;
  floorName: string;
  capacity: number;
  nightlyRate: number;
  /** Stored photos of this room, as /api/rooms/{id}/image/{i} URLs
   * (wave-3 item 22) — [] when the room has none registered. */
  photos: string[];
}

function toFreeRoom(u: Unit): FreeRoomItem {
  return {
    roomId: u.roomId!,
    roomNumber: u.roomNumber,
    typeName: u.typeName,
    floorName: u.floorName,
    capacity: u.capacity,
    nightlyRate: u.nightlyRate,
    photos: roomPhotoUrls(u.roomId!, u.imagesJson)
  };
}

function byRoomNumber(a: FreeRoomItem, b: FreeRoomItem): number {
  const na = Number.parseInt(a.roomNumber, 10);
  const nb = Number.parseInt(b.roomNumber, 10);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
  return a.roomNumber < b.roomNumber ? -1 : 1;
}

/**
 * The free rooms for a range, as individual rooms (suite children stay
 * individual rooms here — the suite whole lives in suitesWhole). Same
 * source as the wizard endpoint (getAvailableRooms) and the distribution
 * (collectUnits, authoritative pricing), so the list the assistant quotes
 * matches the endpoint's room set exactly, with the same nightly rates
 * the distribution charges.
 */
export async function getFreeRooms(
  db: Db,
  propertyId: number,
  checkIn: string,
  checkOut: string
): Promise<FreeRoomItem[]> {
  const { units } = await collectUnits(db, propertyId, checkIn, checkOut, 'authoritative');
  return units
    .filter((u) => u.kind === 'room')
    .map(toFreeRoom)
    .sort(byRoomNumber);
}

export async function getDayAvailability(
  db: Db,
  propertyId: number,
  checkIn: string,
  checkOut: string
): Promise<DayAvailability> {
  const free = await getAvailableRooms(db, propertyId, checkIn, checkOut) as Array<Record<string, unknown>>;
  const totalRooms = Number(
    (await db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active').get(propertyId) as { cnt: number }).cnt
  );
  const nights = Math.max(1, Math.round((new Date(`${checkOut}T12:00:00`).getTime() - new Date(`${checkIn}T12:00:00`).getTime()) / 86400000));
  const byType = new Map<string, { count: number; nightlyFrom: number }>();
  for (const r of free) {
    const name = String(r.room_type_name_ar ?? '');
    const nightly = Number((r.base_rate_override as number | null) ?? r.base_rate ?? 0);
    const cur = byType.get(name) ?? { count: 0, nightlyFrom: nightly };
    cur.count += 1;
    cur.nightlyFrom = Math.min(cur.nightlyFrom, nightly);
    byType.set(name, cur);
  }
  const suites = await db
    .prepare('SELECT id, name_ar FROM suites WHERE property_id = ? AND is_active')
    .all(propertyId) as Array<{ id: number; name_ar: string }>;
  const availBySuite = await getSuitesAvailabilityBatch(db, propertyId, suites.map((s) => s.id), checkIn, checkOut);
  const suitesWhole = suites.map((s) => {
    const avail = availBySuite.get(s.id)!;
    return { suiteId: s.id, name: String(s.name_ar), available: avail.available, blockedRooms: avail.blockedRooms };
  });
  const occupancyPct = totalRooms > 0 ? roundMoney(((totalRooms - free.length) / totalRooms) * 100) : 0;
  return {
    checkIn,
    checkOut,
    nights,
    totalRooms,
    freeCount: free.length,
    occupancyPct,
    freeByType: [...byType.entries()].map(([typeName, v]) => ({ typeName, count: v.count, nightlyFrom: v.nightlyFrom })),
    suitesWhole,
    currency: await getBaseCurrency(db, propertyId)
  };
}

export async function fitGroup(
  db: Db,
  propertyId: number,
  guests: number,
  checkIn: string,
  checkOut: string
): Promise<Distribution & { day: DayAvailability; freeRooms: FreeRoomItem[] }> {
  if (guests <= 0) throw new AvailabilityError('عدد الأفراد غير صحيح.');
  if (checkOut <= checkIn) throw new AvailabilityError('تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول.');
  const { units, totalRooms, freeCount } = await collectUnits(db, propertyId, checkIn, checkOut, 'authoritative');
  const { placed, unplaced } = distribute(units, guests);
  const totalPrice = roundMoney(placed.reduce((s, p) => s + p.total, 0));
  const day = await getDayAvailability(db, propertyId, checkIn, checkOut);
  const freeRooms = units
    .filter((u) => u.kind === 'room')
    .map(toFreeRoom)
    .sort(byRoomNumber);
  return {
    placed,
    unplaced,
    totalPrice,
    currency: await getBaseCurrency(db, propertyId),
    fits: unplaced === 0,
    day: { ...day, totalRooms, freeCount },
    freeRooms
  };
}

export interface AlternativeDate {
  checkIn: string;
  checkOut: string;
  dateLabel: string;
  totalPrice: number;
  roomsCount: number;
  fits: boolean;
  question: string;
}

/**
 * Nearest dates (±14 days, same nights) where the group fits, cheapest
 * first, then nearest. Finalists are always re-priced with the
 * authoritative pricing functions — the scan itself only uses the rate
 * map to order candidates.
 */
export async function findAlternativeDates(
  db: Db,
  propertyId: number,
  guests: number,
  checkIn: string,
  checkOut: string,
  windowDays = 14,
  limit = 5
): Promise<AlternativeDate[]> {
  const scored: Array<{ offset: number; in: string; out: string; estimate: number; rooms: number }> = [];
  // QA 2026-12-26 (perf): the whole ±window scan in grouped queries
  // (rooms/candidates/blocks + suite children/candidates/blocks
  // fetched once for the window) instead of a full collectUnits per
  // offset. Units are built by the same buildUnits from the same
  // availability inputs, rate-map priced exactly as before;
  // finalists below still re-price authoritatively via fitGroup.
  const offsets: number[] = [];
  for (let offset = -windowDays; offset <= windowDays; offset++) {
    if (offset !== 0) offsets.push(offset);
  }
  const ranges = offsets.map((offset) => ({
    checkInDate: addDaysISO(checkIn, offset),
    checkOutDate: addDaysISO(checkOut, offset)
  }));
  const nights = Math.max(1, Math.round((new Date(`${checkOut}T12:00:00`).getTime() - new Date(`${checkIn}T12:00:00`).getTime()) / 86400000));
  const freeByRange = await getAvailableRoomsForRanges(db, propertyId, ranges);
  const suites = await listSuites(db, propertyId);
  const availByRange = await getSuitesAvailabilityForRanges(db, propertyId, suites.map((s) => s.id), ranges);
  const floorNames = await floorNameMap(db, propertyId);
  for (let i = 0; i < offsets.length; i++) {
    const offset = offsets[i];
    const inDate = ranges[i].checkInDate;
    const outDate = ranges[i].checkOutDate;
    const units = await buildUnits({
      free: freeByRange[i] as Array<Record<string, unknown>>,
      suites,
      availBySuite: availByRange[i],
      floorNames,
      roomPrice: async (r) => {
        const nightly = Number((r.base_rate_override as number | null) ?? r.base_rate ?? 0);
        return { nightly, total: roundMoney(nightly * nights) };
      },
      suitePrice: async (s) => {
        const nightly = Number(s.whole_rate ?? 0);
        return { nightly, total: roundMoney(nightly * nights) };
      }
    });
    const { placed, unplaced } = distribute(units, guests);
    if (unplaced !== 0) continue;
    scored.push({
      offset,
      in: inDate,
      out: outDate,
      estimate: roundMoney(placed.reduce((s, p) => s + p.total, 0)),
      rooms: placed.length
    });
  }
  scored.sort((a, b) => (a.estimate !== b.estimate ? a.estimate - b.estimate : Math.abs(a.offset) - Math.abs(b.offset)));
  const finalists = scored.slice(0, limit);
  const results: AlternativeDate[] = [];
  for (const f of finalists) {
    const fit = await fitGroup(db, propertyId, guests, f.in, f.out);
    if (!fit.fits) continue;
    results.push({
      checkIn: f.in,
      checkOut: f.out,
      dateLabel: formatDateAr(f.in),
      totalPrice: fit.totalPrice,
      roomsCount: fit.placed.length,
      fits: true,
      question: `جروب ${guests} فرد يوم ${formatDateAr(f.in).replace(/^[^ ]+ /, '')} متاح؟`
    });
  }
  return results;
}

export interface RoomCheck {
  roomNumber: string;
  free: boolean;
  reason: 'free' | 'booked' | 'maintenance' | 'channel';
}

export async function checkRoomAvailability(
  db: Db,
  propertyId: number,
  roomNumber: string,
  checkIn: string,
  checkOut: string
): Promise<RoomCheck> {
  const room = await db
    .prepare('SELECT id, room_number, status FROM rooms WHERE property_id = ? AND room_number = ? AND is_active')
    .get(propertyId, roomNumber) as { id: number; room_number: string; status: string } | undefined;
  if (!room) throw new AvailabilityError(`لم أجد غرفة برقم ${roomNumber}.`);
  if (room.status === 'MAINTENANCE' || room.status === 'OUT_OF_SERVICE') {
    return { roomNumber, free: false, reason: 'maintenance' };
  }
  try {
    await checkRoomOverlap(db, propertyId, room.id, checkIn, checkOut);
    return { roomNumber, free: true, reason: 'free' };
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'CHANNEL_BLOCKED') return { roomNumber, free: false, reason: 'channel' };
    return { roomNumber, free: false, reason: 'booked' };
  }
}

/** Draft WhatsApp-style message for the group — text only, never sent. */
export function groupMessageDraft(
  guests: number,
  checkIn: string,
  checkOut: string,
  nights: number,
  placed: PlacedUnit[],
  unplaced: number,
  totalPrice: number,
  currency: string,
  hotelNameAr?: string
): string {
  const lines: string[] = [];
  lines.push(`أهلاً بيكم في ${hotelNameAr || 'فندقنا'}!`);
  lines.push(`يسعدنا استقبال مجموعتكم (${guests} فردًا) من ${formatDateAr(checkIn)} إلى ${formatDateAr(checkOut)} (${nights === 1 ? 'ليلة واحدة' : `${nights} ليالٍ`}).`);
  lines.push('التوزيع المقترح:');
  for (const p of placed) {
    lines.push(`- ${p.label} (${p.typeName}) — ${p.guests} ${p.guests === 1 ? 'فرد' : 'أفراد'} — ${p.total.toLocaleString('en-US')} ${currency}`);
  }
  if (unplaced > 0) {
    lines.push(`ملاحظة: ${unplaced} ${unplaced === 1 ? 'فرد' : 'أفراد'} بلا غرفة في هذا التاريخ — يمكن توزيعهم على تاريخ بديل قريب.`);
  }
  lines.push(`الإجمالي التقديري: ${totalPrice.toLocaleString('en-US')} ${currency} (بدون ضريبة — تُضاف فقط عند الطلب).`);
  lines.push('للتأكيد أو أي تعديل، يسعدنا تواصلكم مع الاستقبال.');
  return lines.join('\n');
}

/* ------------------------- rich payload (server → panel) ------------------------- */

export interface AvailabilityRich {
  kind: 'availability' | 'group';
  checkIn: string;
  checkOut: string;
  nights: number;
  dateLabel: string;
  totalRooms: number;
  freeCount: number;
  occupancyPct: number;
  freeByType: Array<{ typeName: string; count: number; nightlyFrom: number }>;
  suitesWhole: Array<{ name: string; available: boolean }>;
  /** Individual free rooms (number, type, floor, capacity, nightly rate) — the rooms list, first in every answer. */
  freeRooms: FreeRoomItem[];
  /** The single room a one-room check named (wave-3 item 22) — with
   * its stored photos — so the panel can show the room even when it
   * is NOT free (freeRooms only ever lists free rooms). */
  checkedRoom?: {
    roomId: number;
    roomNumber: string;
    typeName: string;
    floorName: string;
    capacity: number;
    nightlyRate: number;
    status: string;
    photos: string[];
  };
  guests?: number;
  distribution?: PlacedUnit[];
  unplaced?: number;
  totalPrice?: number;
  currency: string;
  alternatives?: AlternativeDate[];
  cheapestShift?: { checkIn: string; dateLabel: string; totalPrice: number; saves: number } | null;
  draftText?: string | null;
  hints: string[];
}
