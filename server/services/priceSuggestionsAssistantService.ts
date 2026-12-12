import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency, storedRateOrNull } from './fxService.ts';
import {
  formatDateAr,
  getDayAvailability,
  parseArabicDate,
  toWesternDigits,
  weekdayOfISO
} from './availabilityAssistantService.ts';
import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';

/** Local money formatter — same shape as assistantService.fmtMoney (kept local to avoid a circular import). */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

/**
 * Price suggestions for the Kelany assistant (wave-1 item 10, LAST
 * wave-1 item) — SUGGESTION ONLY. The assistant NEVER changes any
 * price, never posts / approves / moves money. It suggests nightly
 * rates with reasons, from live data only:
 * - (a) the effective base rate (room override ?? type base),
 * - (b) the REALIZED median nightly rate for the type (CHECKED_OUT
 *   stays, check-out in the last 30 days; fallback CONFIRMED /
 *   CHECKED_IN stays, labelled as such; null when there is no data),
 * - (c) the channel nightly rate for the type/date
 *   (`channel_room_rates`, valid window, latest valid_from wins —
 *   the same window logic as `getChannelNightlyRate`, re-queried
 *   here because that helper drops the currency).
 * Occupancy comes from `getDayAvailability` for that night:
 * >= 75% → suggested = max(anchors); < 40% → suggested =
 * min(anchors); otherwise → base. The suggested value is EXACTLY
 * one of the real anchors — no rounding, no invented markup.
 * FX: amounts in another currency convert to the base currency at
 * the latest STORED rate only — never 1:1. A rate with no stored
 * conversion is skipped and reported in `unconvertedCurrencies`.
 *
 * Odd prices reuse the alerts service's own definition
 * (alertsAssistantService: deviation > 25%, high >= 40%,
 * rate-plan-adjusted base — a fixed plan rate replaces the base, a
 * multiplier scales it — FX via the latest stored rate only,
 * `suite_id IS NULL`, pending RATE_OVERRIDE requests from
 * `approval_requests` payload `requestedNightlyRate` /
 * `baseNightlyRate`). Room overrides add a third source: rooms whose
 * `base_rate_override` deviates > 25% from the type base, EXCLUDING
 * suite component rooms — the Family Suite rooms 401/402/403 carry
 * component prices (1000/1200/1500 vs type bases 1800/2600/2600)
 * that are NOT odd prices.
 *
 * Permissions mirror the Rooms page: gate `rooms.view`. Anomalies
 * are scoped like alerts — see-all via `approvals.view`, otherwise
 * the user's own bookings only (stays `created_by = me`, overrides
 * `requested_by = me`). Room-override anomalies carry no guest data
 * (Rooms-page facts) and are unscoped. Salaries never appear.
 */

export function canSeePrices(user: AuthUser): boolean {
  return user.permissions.includes('rooms.view');
}

/** Manager / accountant sees all anomalies; reception sees her own bookings only. */
export function priceSeeAll(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

/** Local Arabic normaliser — same rules as assistantService.normalizeArabic (kept local to avoid a circular import). */
function normAr(s: string): string {
  return toWesternDigits(String(s || ''))
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[ؐ-ٰؕـ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Room-type aliases the user actually says — pure function, no DB (detection has none). */
const TYPE_ALIASES: Array<{ code: string; words: string[] }> = [
  { code: 'DLX', words: ['ديلوكس', 'الديلوكس', 'دبل', 'الدبل'] },
  { code: 'STD', words: ['قياسي', 'القياسي', 'قياسيه', 'ستاندرد', 'الستاندرد'] },
  { code: 'SUITE', words: ['جناح', 'الجناح', 'سويت', 'السويت', 'ملكي', 'الملكي'] }
];

/** Resolve a room-type code from the question («الدبل» → DLX, «الجناح» → SUITE). Null when no type is named. */
export function resolvePriceTypeCode(rawQuestion: string): string | null {
  const q = normAr(rawQuestion);
  for (const t of TYPE_ALIASES) {
    if (t.words.some((w) => q.includes(normAr(w)))) return t.code;
  }
  return null;
}

/**
 * Resolve the date a price question means. «الليلة» = tonight,
 * «رأس السنة» = next Jan 1 (Jan 1 of this year when still ahead,
 * else next year); anything else goes through `parseArabicDate`.
 * Returns null when no date is named; `past: true` when the named
 * date already passed (the caller answers that plainly).
 */
export function resolvePriceDate(
  rawQuestion: string,
  todayISO: string
): { iso: string; past: boolean } | null {
  const q = normAr(rawQuestion);
  if (/راس السنه/.test(q)) {
    const y = Number(todayISO.slice(0, 4));
    let jan1 = `${y}-01-01`;
    if (jan1 < todayISO) jan1 = `${y + 1}-01-01`;
    return { iso: jan1, past: false };
  }
  if (/الليله/.test(q)) return { iso: todayISO, past: false };
  const parsed = parseArabicDate(rawQuestion, todayISO);
  if (!parsed) return null;
  return { iso: parsed.iso, past: parsed.note === 'past' };
}

export interface PriceSuggestionRow {
  roomTypeId: number;
  typeCode: string;
  typeNameAr: string;
  /** The night this suggestion is for (YYYY-MM-DD). */
  date: string;
  baseRate: number;
  realizedMedian: number | null;
  realizedLabel: string | null; // 'مكتملة' | 'جارية'
  realizedCount: number;
  channelRate: number | null;
  channelNameAr: string | null;
  channelCode: string | null;
  occupancyPct: number;
  suggested: number;
  rule: 'high' | 'low' | 'base';
  ruleAr: string;
}

export interface PriceCompareRow {
  roomTypeId: number;
  typeCode: string;
  typeNameAr: string;
  directBase: number;
  bookingRate: number | null;
  bookingNet: number | null;
  bookingUnconverted: { rate: number; currency: string } | null;
  airbnbRate: number | null;
  airbnbNet: number | null;
  airbnbUnconverted: { rate: number; currency: string } | null;
  bookingCommissionRate: number;
  airbnbCommissionRate: number;
  cheapestNet: 'direct' | 'booking' | 'airbnb' | null;
}

export interface PriceAnomalyRow {
  kind: 'stay' | 'override' | 'pending';
  roomNumber: string;
  bookingNumber: string | null;
  requestNumber: string | null;
  nightlyRate: number;
  baseRate: number;
  deviationPct: number;
  severity: 'high' | 'medium';
  note: string;
}

export interface PriceRich {
  kind: 'price';
  section: 'suggest' | 'weekend' | 'channel_compare' | 'anomalies';
  date: string;
  dateLabel: string;
  baseCurrency: string;
  roomNumber: string | null;
  roomTypeNameAr: string | null;
  suggestions: PriceSuggestionRow[];
  weekendDates: Array<{ date: string; label: string; weekdayAr: string }>;
  compare: PriceCompareRow[];
  anomalies: PriceAnomalyRow[];
  notes: string[];
  unconvertedCurrencies: string[];
}

export interface PriceAnswer {
  answer: string;
  sources: string[];
  rich: PriceRich;
}

const ODD_PRICE_DEVIATION = 0.25;
const ODD_PRICE_HIGH = 0.4;
const HIGH_OCCUPANCY = 75;
const LOW_OCCUPANCY = 40;

const APPLY_NOTE =
  'ده اقتراح بس — أنا ما بغيرش أي سعر. التطبيق من صفحة الغرف (تبويب «أنواع الغرف والأسعار»): تخفيض الاستقبال بيروح موافقة RATE_OVERRIDE والسعر القديم بيفضل لحد ما المدير يقرر، وتغيير مدير النظام فوري وموثّق بالكامل. تغيير سعر الغرفة بيأثر على الحجوزات الجديدة بس، وتعديل السعر في معالج الحجز بيخص الحجز ده بس وما بيمسش السعر الأساسي للغرفة أبدًا. والضريبة والخدمة اختيارية — مش بتتضاف تلقائيًا.';

function medianOf(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : roundMoney((s[mid - 1] + s[mid]) / 2);
}

/** Convert an amount in `currency` to the base currency at the latest STORED rate. Null when no rate is known (never 1:1). */
async function toBase(
  db: Db,
  pid: number,
  base: string,
  amount: number,
  currency: string,
  unconverted: Set<string>
): Promise<number | null> {
  const cur = String(currency || base).toUpperCase();
  if (cur === base.toUpperCase()) return roundMoney(amount);
  // storedRateOrNull(from, to) = units of `to` per 1 `from`, so
  // amount-in-cur → base = amount / rate(base → cur).
  const rate = await storedRateOrNull(db, pid, base, cur);
  if (rate === null || !(rate > 0)) {
    unconverted.add(cur);
    return null;
  }
  return roundMoney(amount / rate);
}

interface ChannelRate {
  rate: number;
  currency: string;
  channelNameAr: string;
  commissionRate: number;
}

/** Channel nightly rate for a type/date, with its currency — same window logic as getChannelNightlyRate (which drops currency). */
async function channelRateFor(
  db: Db,
  pid: number,
  channelCode: string,
  roomTypeId: number,
  date: string
): Promise<ChannelRate | null> {
  const ch = await db
    .prepare('SELECT id, name_ar, commission_rate FROM channels WHERE property_id = ? AND code = ? AND is_active = ?')
    .get(pid, channelCode, true) as { id: number; name_ar: string; commission_rate: number } | undefined;
  if (!ch) return null;
  const row = await db
    .prepare(
      `SELECT nightly_rate, currency FROM channel_room_rates
        WHERE property_id = ? AND channel_id = ? AND room_type_id = ? AND is_active = ?
          AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?)
        ORDER BY valid_from DESC LIMIT 1`
    )
    .get(pid, ch.id, roomTypeId, true, date, date) as { nightly_rate: number; currency: string } | undefined;
  if (!row) return null;
  return {
    rate: Number(row.nightly_rate || 0),
    currency: String(row.currency || 'EGP'),
    channelNameAr: String(ch.name_ar || channelCode),
    commissionRate: Number(ch.commission_rate || 0)
  };
}

interface RoomTypeRow {
  id: number;
  code: string;
  name_ar: string;
  base_rate: number;
}

async function allRoomTypes(db: Db, pid: number): Promise<RoomTypeRow[]> {
  return await db
    .prepare('SELECT id, code, name_ar, base_rate FROM room_types WHERE property_id = ? ORDER BY base_rate ASC')
    .all(pid) as unknown as RoomTypeRow[];
}

/** Realized median nightly rate for a type: CHECKED_OUT stays first (check-out in the last 30 days), then current stays. */
async function realizedMedian(
  db: Db,
  pid: number,
  roomTypeId: number,
  today: string,
  base: string,
  unconverted: Set<string>
): Promise<{ median: number | null; label: string | null; count: number }> {
  const collect = async (statusSql: string, from: string, to: string): Promise<number[]> => {
    const rows = await db
      .prepare(
        `SELECT s.nightly_rate, b.currency FROM stays s
         JOIN bookings b ON b.id = s.booking_id
         WHERE s.property_id = ? AND s.room_type_id = ? AND ${statusSql}
           AND s.check_out_date >= ? AND s.check_out_date <= ?
           AND s.suite_id IS NULL AND b.status NOT IN ('CANCELLED','NO_SHOW')`
      )
      .all(pid, roomTypeId, from, to) as Array<{ nightly_rate: number; currency: string }>;
    const out: number[] = [];
    for (const r of rows) {
      const v = await toBase(db, pid, base, Number(r.nightly_rate || 0), String(r.currency || base), unconverted);
      if (v !== null) out.push(v);
    }
    return out;
  };
  const done = await collect(
    "s.status = 'CHECKED_OUT'",
    addDaysISO(today, -30),
    today
  );
  if (done.length > 0) {
    return { median: medianOf(done), label: 'مكتملة', count: done.length };
  }
  const current = await collect(
    "s.status IN ('CONFIRMED','CHECKED_IN')",
    today,
    addDaysISO(today, 365)
  );
  if (current.length > 0) {
    return { median: medianOf(current), label: 'جارية', count: current.length };
  }
  return { median: null, label: null, count: 0 };
}

async function suggestForType(
  db: Db,
  pid: number,
  typeRow: RoomTypeRow,
  dateISO: string,
  base: string,
  unconverted: Set<string>
): Promise<PriceSuggestionRow> {
  const baseRate = roundMoney(Number(typeRow.base_rate || 0));
  const occupancyPct = (await getDayAvailability(db, pid, dateISO, addDaysISO(dateISO, 1))).occupancyPct;
  const realized = await realizedMedian(db, pid, typeRow.id, dateISO, base, unconverted);
  const ch = await channelRateFor(db, pid, 'BOOKING_COM', typeRow.id, dateISO)
    ?? await channelRateFor(db, pid, 'AIRBNB', typeRow.id, dateISO);
  let channelRate: number | null = null;
  if (ch) {
    channelRate = await toBase(db, pid, base, ch.rate, ch.currency, unconverted);
  }
  const anchors = [baseRate, realized.median, channelRate].filter((n): n is number => n !== null);
  let suggested: number;
  let rule: 'high' | 'low' | 'base';
  let ruleAr: string;
  if (occupancyPct >= HIGH_OCCUPANCY) {
    suggested = Math.max(...anchors);
    rule = 'high';
    ruleAr = `إشغال عالٍ (${occupancyPct}%) — الاقتراح أعلى مرساة`;
  } else if (occupancyPct < LOW_OCCUPANCY) {
    suggested = Math.min(...anchors);
    rule = 'low';
    ruleAr = `إشغال منخفض (${occupancyPct}%) — الاقتراح أقل مرساة`;
  } else {
    suggested = baseRate;
    rule = 'base';
    ruleAr = `إشغال متوسط (${occupancyPct}%) — الاقتراح السعر الأساسي`;
  }
  return {
    roomTypeId: typeRow.id,
    typeCode: typeRow.code,
    typeNameAr: typeRow.name_ar,
    date: dateISO,
    baseRate,
    realizedMedian: realized.median,
    realizedLabel: realized.label,
    realizedCount: realized.count,
    channelRate,
    channelNameAr: ch ? ch.channelNameAr : null,
    channelCode: ch ? (await channelRateFor(db, pid, 'BOOKING_COM', typeRow.id, dateISO) ? 'BOOKING_COM' : 'AIRBNB') : null,
    occupancyPct,
    suggested: roundMoney(suggested),
    rule,
    ruleAr
  };
}

function emptyRich(
  section: PriceRich['section'],
  dateISO: string,
  base: string,
  roomNumber: string | null,
  roomTypeNameAr: string | null
): PriceRich {
  return {
    kind: 'price',
    section,
    date: dateISO,
    dateLabel: formatDateAr(dateISO),
    baseCurrency: base,
    roomNumber,
    roomTypeNameAr,
    suggestions: [],
    weekendDates: [],
    compare: [],
    anomalies: [],
    notes: [],
    unconvertedCurrencies: []
  };
}

/** «إيه السعر المناسب لغرفة 101 الليلة؟» — one room/type, or a per-type table for tonight when no target is named. */
export async function getPriceSuggestAnswer(
  db: Db,
  pid: number,
  _user: AuthUser,
  opts: { roomNumber?: string; typeCode?: string | null; dateISO?: string }
): Promise<PriceAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const dateISO = opts.dateISO || today;
  const unconverted = new Set<string>();
  const sources = [`اقتراحات الأسعار • ${formatDateAr(dateISO)}`];
  const notes: string[] = [];

  let targetType: RoomTypeRow | null = null;
  let roomNumber: string | null = null;
  let roomTypeNameAr: string | null = null;
  if (opts.roomNumber) {
    const room = await db
      .prepare(
        `SELECT r.id, r.room_number, r.base_rate_override, rt.id AS type_id, rt.code AS type_code, rt.name_ar AS type_name, rt.base_rate AS type_base
         FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
         WHERE r.property_id = ? AND r.room_number = ? AND r.is_active = ?`
      )
      .get(pid, String(opts.roomNumber), true) as
      | { id: number; room_number: string; base_rate_override: number | null; type_id: number; type_code: string; type_name: string; type_base: number }
      | undefined;
    if (!room) {
      const rich = emptyRich('suggest', dateISO, base, String(opts.roomNumber), null);
      return {
        answer: `مش لاقي غرفة رقم ${opts.roomNumber} في النظام — اتأكد من الرقم وقولي تاني.`,
        sources,
        rich
      };
    }
    roomNumber = String(room.room_number);
    roomTypeNameAr = String(room.type_name);
    const override = room.base_rate_override !== null && room.base_rate_override !== undefined
      ? roundMoney(Number(room.base_rate_override))
      : null;
    // A room-level suggestion uses the room's own effective base
    // (override ?? type base) as anchor (a); the type row carries
    // the type base, so the override replaces it here.
    targetType = {
      id: room.type_id,
      code: room.type_code,
      name_ar: room.type_name,
      base_rate: override ?? Number(room.type_base || 0)
    };
    const suite = await db
      .prepare('SELECT s.name_ar FROM suite_rooms sr JOIN suites s ON s.id = sr.suite_id WHERE sr.room_id = ?')
      .get(room.id) as { name_ar: string } | undefined;
    if (suite) {
      notes.push(`غرفة ${roomNumber} دي جزء من «${suite.name_ar}» — سعرها مكون من سعر السويت، والاقتراح هنا لسعر الغرفة نفسها.`);
    }
    if (override !== null) {
      notes.push(`سعر الغرفة الأساسي الحالي ${fmtMoney(override, base)} (تجاوز مخصص عن سعر النوع ${fmtMoney(Number(room.type_base || 0), base)}).`);
    }
  } else if (opts.typeCode) {
    const t = (await allRoomTypes(db, pid)).find((x) => x.code === opts.typeCode);
    if (t) {
      targetType = t;
      roomTypeNameAr = t.name_ar;
    }
  }

  const types = targetType ? [targetType] : await allRoomTypes(db, pid);
  const suggestions = await Promise.all(types.map(async (t) => await suggestForType(db, pid, t, dateISO, base, unconverted)));
  const rich = emptyRich('suggest', dateISO, base, roomNumber, roomTypeNameAr);
  rich.suggestions = suggestions;
  rich.notes = notes;
  rich.unconvertedCurrencies = [...unconverted];

  const lines: string[] = [];
  if (roomNumber) {
    const s = suggestions[0];
    lines.push(
      `غرفة ${roomNumber} (${s.typeNameAr}) — ليلة ${formatDateAr(dateISO)}: اقترح ${fmtMoney(s.suggested, base)} لليلة.`
    );
  } else if (targetType) {
    const s = suggestions[0];
    lines.push(
      `${s.typeNameAr} — ليلة ${formatDateAr(dateISO)}: اقترح ${fmtMoney(s.suggested, base)} لليلة.`
    );
  } else {
    lines.push(`اقتراحات الليلة ${formatDateAr(dateISO)} لكل نوع:`);
  }
  for (const s of suggestions) {
    const anchors: string[] = [`الأساسي ${fmtMoney(s.baseRate, base)}`];
    anchors.push(
      s.realizedMedian !== null
        ? `المتحقق (وسيط ${s.realizedCount} ${s.realizedLabel === 'مكتملة' ? 'حجوزات مكتملة' : 'حجوزات جارية'}) ${fmtMoney(s.realizedMedian, base)}`
        : 'لا توجد حجوزات سابقة لهذا النوع في آخر 30 يومًا'
    );
    anchors.push(
      s.channelRate !== null
        ? `سعر ${s.channelNameAr} ${fmtMoney(s.channelRate, base)}`
        : 'لا يوجد سعر قناة لهذا النوع في التاريخ ده'
    );
    lines.push(
      `${roomNumber ? '' : `${s.typeNameAr}: `}الاقتراح ${fmtMoney(s.suggested, base)} — ${s.ruleAr}. المرساة: ${anchors.join('، ')}.`
    );
  }
  if (unconverted.size > 0) {
    lines.push(`ملحوظة: فيه أسعار بعملة ${[...unconverted].join('، ')} بلا سعر تحويل محفوظ — ما دخلتش في الاقتراح، وما حوّلتش 1:1.`);
  }
  for (const n of notes) lines.push(n);
  lines.push(APPLY_NOTE);
  return { answer: lines.join('\n'), sources, rich };
}

/** «نرفع الأسعار في عطلة نهاية الأسبوع؟» — the upcoming Friday + Saturday nights, per type. */
export async function getPriceWeekendAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<PriceAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const unconverted = new Set<string>();
  const sources = [`اقتراحات الأسعار • عطلة نهاية الأسبوع • ${formatDateAr(today)}`];
  // Next Friday (5) and Saturday (6) — weekdayOfISO is JS getDay().
  const weekendDates: Array<{ date: string; label: string; weekdayAr: string }> = [];
  for (let i = 0; i < 7; i++) {
    const d = addDaysISO(today, i);
    const wd = weekdayOfISO(d);
    if (wd === 5 || wd === 6) {
      weekendDates.push({
        date: d,
        label: formatDateAr(d),
        weekdayAr: wd === 5 ? 'الجمعة' : 'السبت'
      });
    }
  }
  const types = await allRoomTypes(db, pid);
  const suggestions: PriceSuggestionRow[] = [];
  for (const wd of weekendDates) {
    for (const t of types) {
      const s = await suggestForType(db, pid, t, wd.date, base, unconverted);
      suggestions.push(s);
    }
  }
  const rich = emptyRich('weekend', weekendDates[0]?.date || today, base, null, null);
  rich.suggestions = suggestions;
  rich.weekendDates = weekendDates;
  rich.unconvertedCurrencies = [...unconverted];

  const lines: string[] = [];
  lines.push(`عطلة نهاية الأسبوع الجاية — ${weekendDates.map((w) => `${w.weekdayAr} ${w.label}`).join(' و ')}:`);
  for (const wd of weekendDates) {
    const occ = (await getDayAvailability(db, pid, wd.date, addDaysISO(wd.date, 1))).occupancyPct;
    lines.push(`${wd.weekdayAr} ${wd.label} — الإشغال المتوقع ${occ}%:`);
    // Per-type rows for this night.
    const nightRows = suggestions.filter((s) => s.date === wd.date);
    for (const s of nightRows) {
      lines.push(
        `  ${s.typeNameAr}: اقترح ${fmtMoney(s.suggested, base)} (الأساسي ${fmtMoney(s.baseRate, base)}${s.realizedMedian !== null ? `، المتحقق ${fmtMoney(s.realizedMedian, base)}` : ''}${s.channelRate !== null ? `، ${s.channelNameAr} ${fmtMoney(s.channelRate, base)}` : ''}) — ${s.ruleAr}.`
      );
    }
  }
  if (unconverted.size > 0) {
    lines.push(`ملحوظة: فيه أسعار بعملة ${[...unconverted].join('، ')} بلا سعر تحويل محفوظ — ما دخلتش في الاقتراح.`);
  }
  lines.push(APPLY_NOTE);
  return { answer: lines.join('\n'), sources, rich };
}

/** «أسعارنا أرخص من بوكينج؟» — direct base vs Booking.com vs Airbnb, gross + net after commission, per type. */
export async function getPriceChannelCompareAnswer(
  db: Db,
  pid: number,
  _user: AuthUser,
  opts: { typeCode?: string | null; dateISO?: string }
): Promise<PriceAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const dateISO = opts.dateISO || today;
  const unconverted = new Set<string>();
  const sources = [`مقارنة أسعار القنوات • ${formatDateAr(dateISO)}`];
  const types = opts.typeCode
    ? (await allRoomTypes(db, pid)).filter((t) => t.code === opts.typeCode)
    : await allRoomTypes(db, pid);
  const compare: PriceCompareRow[] = [];
  for (const t of types) {
    const bk = await channelRateFor(db, pid, 'BOOKING_COM', t.id, dateISO);
    const ab = await channelRateFor(db, pid, 'AIRBNB', t.id, dateISO);
    const bkBase = bk ? await toBase(db, pid, base, bk.rate, bk.currency, unconverted) : null;
    const abBase = ab ? await toBase(db, pid, base, ab.rate, ab.currency, unconverted) : null;
    const directBase = roundMoney(Number(t.base_rate || 0));
    const bkNet = bkBase !== null && bk ? roundMoney(bkBase * (1 - bk.commissionRate / 100)) : null;
    const abNet = abBase !== null && ab ? roundMoney(abBase * (1 - ab.commissionRate / 100)) : null;
    const nets: Array<{ key: 'direct' | 'booking' | 'airbnb'; net: number }> = [{ key: 'direct', net: directBase }];
    if (bkNet !== null) nets.push({ key: 'booking', net: bkNet });
    if (abNet !== null) nets.push({ key: 'airbnb', net: abNet });
    nets.sort((a, b) => b.net - a.net);
    compare.push({
      roomTypeId: t.id,
      typeCode: t.code,
      typeNameAr: t.name_ar,
      directBase,
      bookingRate: bkBase,
      bookingNet: bkNet,
      bookingUnconverted: bk && bkBase === null ? { rate: bk.rate, currency: bk.currency } : null,
      airbnbRate: abBase,
      airbnbNet: abNet,
      airbnbUnconverted: ab && abBase === null ? { rate: ab.rate, currency: ab.currency } : null,
      bookingCommissionRate: bk ? bk.commissionRate : 0,
      airbnbCommissionRate: ab ? ab.commissionRate : 0,
      cheapestNet: nets.length > 0 ? nets[0].key : null
    });
  }
  const rich = emptyRich('channel_compare', dateISO, base, null, types.length === 1 ? types[0].name_ar : null);
  rich.compare = compare;
  rich.unconvertedCurrencies = [...unconverted];

  const netName = (k: 'direct' | 'booking' | 'airbnb' | null): string =>
    k === 'direct' ? 'المباشر' : k === 'booking' ? 'بوكينج دوت كوم' : k === 'airbnb' ? 'إير بي إن بي' : '—';
  const lines: string[] = [];
  lines.push(`مقارنة أسعار الليلة ${formatDateAr(dateISO)} — المباشر مقابل القنوات (الصافي بعد العمولة):`);
  for (const c of compare) {
    const bkPart = c.bookingRate !== null
      ? `بوكينج ${fmtMoney(c.bookingRate, base)} (عمولة ${c.bookingCommissionRate}% — الصافي ${fmtMoney(c.bookingNet ?? 0, base)})`
      : c.bookingUnconverted
        ? `بوكينج ${fmtMoney(c.bookingUnconverted.rate, c.bookingUnconverted.currency)} — بلا سعر تحويل محفوظ فلا مقارنة`
        : 'بوكينج: مش متسعر على القناة في التاريخ ده';
    const abPart = c.airbnbRate !== null
      ? `إير بي إن بي ${fmtMoney(c.airbnbRate, base)} (عمولة ${c.airbnbCommissionRate}% — الصافي ${fmtMoney(c.airbnbNet ?? 0, base)})`
      : c.airbnbUnconverted
        ? `إير بي إن بي ${fmtMoney(c.airbnbUnconverted.rate, c.airbnbUnconverted.currency)} — بلا سعر تحويل محفوظ فلا مقارنة`
        : 'إير بي إن بي: مش متسعر على القناة في التاريخ ده';
    lines.push(
      `${c.typeNameAr}: المباشر ${fmtMoney(c.directBase, base)} (بلا عمولة) — ${bkPart} — ${abPart}. الأعلى صافيًا: ${netName(c.cheapestNet)}.`
    );
  }
  lines.push('العمولة مصروف (حساب 5205) — بتتسجل على القناة، مش بتتخصم خفيةً من المستحق. وده اقتراح مقارنة بس — أنا ما بغيرش أي سعر.');
  if (unconverted.size > 0) {
    lines.push(`ملحوظة: أسعار بعملة ${[...unconverted].join('، ')} بلا سعر تحويل محفوظ — ظهرت بسعرها الأصلي وما دخلتش في المقارنة.`);
  }
  return { answer: lines.join('\n'), sources, rich };
}

interface StayPriceRow {
  stay_id: number;
  nightly_rate: number;
  check_in_date: string;
  check_out_date: string;
  rate_plan_id: number | null;
  booking_number: string;
  currency: string;
  created_by: number;
  room_number: string;
  base_rate: number;
  fixed_rate: number | null;
  multiplier: number | null;
  guest_name: string;
}

/** «فيه غرف سعرها غلط؟» — odd stays + odd room overrides + pending RATE_OVERRIDE, same thresholds as alerts. */
export async function getPriceAnomaliesAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<PriceAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const seeAll = priceSeeAll(user);
  const sources = [`الأسعار الشاذة • ${formatDateAr(today)}`];
  const anomalies: PriceAnomalyRow[] = [];

  // 1. Odd stays — the alerts odd-price query, verbatim in meaning.
  const stayRows = await db
    .prepare(
      `SELECT s.id AS stay_id, s.nightly_rate, s.check_in_date, s.check_out_date, s.rate_plan_id,
              b.booking_number, b.currency, b.created_by,
              r.room_number, COALESCE(r.base_rate_override, rt.base_rate) AS base_rate,
              rp.fixed_rate, rp.multiplier,
              COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       JOIN room_types rt ON rt.id = s.room_type_id
       JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN rate_plans rp ON rp.id = s.rate_plan_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN')
         AND s.check_out_date >= ? AND s.suite_id IS NULL
         AND b.status NOT IN ('CANCELLED','NO_SHOW')
       ORDER BY s.check_in_date ASC`
    )
    .all(pid, today) as unknown as StayPriceRow[];
  for (const r of stayRows) {
    if (!seeAll && Number(r.created_by) !== user.id) continue;
    let effBase = Number(r.base_rate || 0);
    if (r.fixed_rate !== null && r.fixed_rate !== undefined) effBase = Number(r.fixed_rate);
    else if (r.multiplier !== null && r.multiplier !== undefined) effBase = roundMoney(effBase * Number(r.multiplier));
    if (!(effBase > 0)) continue;
    const cur = String(r.currency || base).toUpperCase();
    let effInBooking = effBase;
    if (cur !== base.toUpperCase()) {
      const rate = await storedRateOrNull(db, pid, base, cur);
      if (rate === null) continue; // no stored rate — never convert 1:1
      effInBooking = roundMoney(effBase * rate);
    }
    const nightly = Number(r.nightly_rate || 0);
    const deviation = Math.abs(nightly - effInBooking) / effInBooking;
    if (!(deviation > ODD_PRICE_DEVIATION)) continue;
    const pct = Math.round(deviation * 100);
    anomalies.push({
      kind: 'stay',
      roomNumber: String(r.room_number),
      bookingNumber: String(r.booking_number),
      requestNumber: null,
      nightlyRate: nightly,
      baseRate: effInBooking,
      deviationPct: pct,
      severity: deviation >= ODD_PRICE_HIGH ? 'high' : 'medium',
      note: `الحجز ${r.booking_number} (${r.guest_name}) — ${nightly < effInBooking ? 'أقل من السعر الأساسي' : 'أعلى من السعر الأساسي'} بنسبة ${pct}%`
    });
  }

  // 2. Odd room overrides — suite component rooms excluded (their
  // override is a suite component price, not an odd price).
  const overrideRows = await db
    .prepare(
      `SELECT r.room_number, r.base_rate_override, rt.base_rate, rt.name_ar
       FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
       WHERE r.property_id = ? AND r.base_rate_override IS NOT NULL AND r.is_active = ?
         AND NOT EXISTS (SELECT 1 FROM suite_rooms sr WHERE sr.room_id = r.id)`
    )
    .all(pid, true) as Array<{ room_number: string; base_rate_override: number; base_rate: number; name_ar: string }>;
  for (const r of overrideRows) {
    const baseRate = Number(r.base_rate || 0);
    const over = Number(r.base_rate_override || 0);
    if (!(baseRate > 0) || !(over > 0)) continue;
    const deviation = Math.abs(over - baseRate) / baseRate;
    if (!(deviation > ODD_PRICE_DEVIATION)) continue;
    const pct = Math.round(deviation * 100);
    anomalies.push({
      kind: 'override',
      roomNumber: String(r.room_number),
      bookingNumber: null,
      requestNumber: null,
      nightlyRate: over,
      baseRate,
      deviationPct: pct,
      severity: deviation >= ODD_PRICE_HIGH ? 'high' : 'medium',
      note: `تجاوز مخصص على سعر الغرفة (${r.name_ar}) — ${over < baseRate ? 'أقل من سعر النوع' : 'أعلى من سعر النوع'} بنسبة ${pct}%`
    });
  }

  // 3. Pending RATE_OVERRIDE requests — same payload reading as alerts.
  const pendingRows = await db
    .prepare(
      `SELECT ar.request_number, ar.amount, ar.currency, ar.payload_json, ar.requested_by,
              b.booking_number, COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM approval_requests ar
       LEFT JOIN bookings b ON b.id = ar.booking_id
       LEFT JOIN guests g ON g.id = ar.guest_id
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL' AND ar.operation_type = 'RATE_OVERRIDE'
       ORDER BY ar.requested_at ASC`
    )
    .all(pid) as Array<{
    request_number: string;
    amount: number;
    currency: string;
    payload_json: string | null;
    requested_by: number;
    booking_number: string | null;
    guest_name: string;
  }>;
  for (const r of pendingRows) {
    if (!seeAll && Number(r.requested_by) !== user.id) continue;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const req = Number(payload.requestedNightlyRate ?? 0);
    const baseRate = Number(payload.baseNightlyRate ?? 0);
    if (!(req > 0) || !(baseRate > 0)) continue;
    const deviation = Math.abs(req - baseRate) / baseRate;
    if (!(deviation > ODD_PRICE_DEVIATION)) continue;
    const pct = Math.round(deviation * 100);
    const cur = String(r.currency || base);
    anomalies.push({
      kind: 'pending',
      roomNumber: '',
      bookingNumber: r.booking_number ? String(r.booking_number) : null,
      requestNumber: String(r.request_number),
      nightlyRate: req,
      baseRate,
      deviationPct: pct,
      severity: 'medium',
      note: `تجاوز سعر بانتظار القرار: الحجز ${r.booking_number || ''} (${r.guest_name}) — الليلة المطلوبة ${fmtMoney(req, cur)} مقابل الأساسي ${fmtMoney(baseRate, cur)} — الطلب ${r.request_number}`
    });
  }

  const rich = emptyRich('anomalies', today, base, null, null);
  rich.anomalies = anomalies;
  const high = anomalies.filter((a) => a.severity === 'high').length;
  const lines: string[] = [];
  if (anomalies.length === 0) {
    lines.push('مفيش أسعار شاذة دلوقتي — كل أسعار الحجوزات الجارية قريبة من الأساسي (الفرق أقل من 25%)، ولا يوجد تجاوز معلّق ولا تجاوز مخصص على غرفة.');
  } else {
    lines.push(
      `لقيت ${anomalies.length} سعر شاذ (فرق أكتر من 25% عن الأساسي)${high > 0 ? `، منهم ${high} فرق كبير (40% أو أكتر)` : ''} — دي اقتراحات مراجعة بس، وأنا ما بغيرش أي سعر:`
    );
    for (const a of anomalies) {
      const tag = a.severity === 'high' ? '⚠ فرق كبير' : 'فرق متوسط';
      if (a.kind === 'stay') {
        lines.push(`• غرفة ${a.roomNumber} — الليلة ${fmtMoney(a.nightlyRate, base)} مقابل الأساسي ${fmtMoney(a.baseRate, base)} (فرق ${a.deviationPct}%) — ${tag}. ${a.note}.`);
      } else if (a.kind === 'override') {
        lines.push(`• غرفة ${a.roomNumber} — سعرها المخصص ${fmtMoney(a.nightlyRate, base)} مقابل سعر النوع ${fmtMoney(a.baseRate, base)} (فرق ${a.deviationPct}%) — ${tag}. ${a.note}.`);
      } else {
        lines.push(`• ${a.note} (فرق ${a.deviationPct}%) — ${tag}. القرار من مركز الموافقات.`);
      }
    }
    lines.push('راجعهم من صفحة الحجوزات أو الغرف أو مركز الموافقات — وأنا ما بغيرش أي سعر بنفسي.');
  }
  return { answer: lines.join('\n'), sources, rich };
}
