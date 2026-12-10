import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency } from './fxService.ts';
import {
  formatDateAr,
  getDayAvailability,
  weekdayOfISO
} from './availabilityAssistantService.ts';
import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';


/** Local money formatter — same shape as assistantService.fmtMoney (kept local to avoid a circular import). */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

const WEEKDAY_NAMES_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/**
 * Forecasting & offers for the Kelany assistant (wave-2 item 3) —
 * READ-ONLY + SUGGESTION ONLY. The assistant never changes a price,
 * never applies an offer, never posts / approves / moves money.
 * It forecasts occupancy and suggests offers from live data only:
 *
 * - Booked occupancy per night comes from `getDayAvailability` — the
 *   SAME source as the availability page (confirmed + checked-in stays
 *   block rooms; MAINTENANCE / OUT_OF_SERVICE rooms are never free, so
 *   they count as occupied here, exactly like the availability page).
 * - Historical occupancy per weekday comes from stays that ACTUALLY
 *   happened (CHECKED_IN / CHECKED_OUT stays overlapping the night,
 *   rooms with a real stay) — CONFIRMED no-shows and CANCELLED stays
 *   never count. Only the past 8 same-weekday nights are sampled, and
 *   only from the first recorded stay date onward (historyStart) —
 *   dates before the hotel's first recorded stay are NOT counted as
 *   0% nights, they are not samples at all. A date with no stay while
 *   the hotel was operating IS a real 0% sample.
 * - Forecast = max(booked, historical average) — the higher of what is
 *   already booked and what the same weekday usually runs at. Both
 *   anchors are shown for every night, so the rule is visible, not a
 *   black box. The forecast is always labelled an ESTIMATE, never a
 *   promise.
 * - Levels reuse the price track's thresholds: >= 75% «طلب عالي»,
 *   < 40% «فاضية».
 * - An offer is a single fixed suggestion: 15% off the base rate of
 *   the room type with the most free rooms on the emptiest night of
 *   the next 7 nights. The expected impact is stated as honest math:
 *   if the offer sells ONE extra room, revenue rises by the discounted
 *   nightly rate instead of 0 for an empty room. Applying it happens
 *   only from the Rooms page — the assistant never applies anything.
 *
 * FX: the offer is priced in the base currency from the type base
 * rate (already base currency) — no conversion is ever needed here.
 * Salaries never appear (no salary source is read at all).
 *
 * Permissions: occupancy / empty-nights / peak forecasts mirror the
 * Rooms page — gate `rooms.view` (reception and housekeeping may ask;
 * the accountant has no rooms.view and is refused). Offer suggestions
 * are MANAGER ONLY (HOTEL_MANAGER / SYSTEM_ADMIN).
 */

export function canSeeForecast(user: AuthUser): boolean {
  return user.permissions.includes('rooms.view');
}

/** Offer suggestions are a pricing decision — hotel manager / system admin only. */
export function canSeeForecastOffer(user: AuthUser): boolean {
  return user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN';
}

export const FORECAST_DAYS = 7;
export const FORECAST_PEAK_DAYS = 14;
export const FORECAST_HISTORY_WEEKS = 8;
export const FORECAST_EMPTY_BELOW = 40;
export const FORECAST_PEAK_AT = 75;
export const OFFER_DISCOUNT_PCT = 15;

export type ForecastLevel = 'empty' | 'normal' | 'peak';

export interface ForecastNight {
  date: string;
  dateLabel: string;
  weekdayAr: string;
  totalRooms: number;
  bookedRooms: number;
  bookedPct: number;
  histAvgPct: number | null;
  histSamples: number;
  forecastPct: number;
  freeRooms: number;
  level: ForecastLevel;
}

export interface ForecastOffer {
  date: string;
  dateLabel: string;
  weekdayAr: string;
  typeCode: string;
  typeNameAr: string;
  baseRate: number;
  discountPct: number;
  offerRate: number;
  freeRooms: number;
  forecastPct: number;
  /** Revenue if the offer sells ONE extra room (the discounted nightly rate, vs 0 if the room stays empty). */
  extraRoomRevenue: number;
}

export interface ForecastRich {
  kind: 'forecast';
  section: 'occupancy' | 'empty_nights' | 'peak' | 'offer';
  startDate: string;
  endDate: string;
  baseCurrency: string;
  totalRooms: number;
  nights: ForecastNight[];
  avgForecastPct: number | null;
  /** False when no night has any historical sample (fresh hotel). */
  histAvailable: boolean;
  offer: ForecastOffer | null;
  notes: string[];
}

export interface ForecastAnswer {
  answer: string;
  sources: string[];
  rich: ForecastRich;
}

function weekdayArOf(iso: string): string {
  return WEEKDAY_NAMES_AR[weekdayOfISO(iso)];
}

function levelOf(forecastPct: number): ForecastLevel {
  if (forecastPct >= FORECAST_PEAK_AT) return 'peak';
  if (forecastPct < FORECAST_EMPTY_BELOW) return 'empty';
  return 'normal';
}

const LEVEL_AR: Record<ForecastLevel, string> = {
  empty: 'فاضية',
  normal: 'عادي',
  peak: 'طلب عالي'
};

async function totalRoomsOf(db: Db, pid: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active')
    .get(pid) as { cnt: number };
  return Number(row?.cnt || 0);
}

/** First recorded stay date (CHECKED_IN / CHECKED_OUT only) — history starts here, never before. */
async function historyStartOf(db: Db, pid: number): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT MIN(check_in_date) AS d FROM stays
       WHERE property_id = ? AND status IN ('CHECKED_IN', 'CHECKED_OUT')`
    )
    .get(pid) as { d: string | null };
  return row?.d || null;
}

/** Rooms with a real stay overlapping one night (CHECKED_IN / CHECKED_OUT only). */
async function occupiedRoomsOn(db: Db, pid: number, date: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT room_id) AS cnt FROM stays
       WHERE property_id = ? AND status IN ('CHECKED_IN', 'CHECKED_OUT')
         AND check_in_date <= ? AND check_out_date > ?`
    )
    .get(pid, date, date) as { cnt: number };
  return Number(row?.cnt || 0);
}

/**
 * Forecast for `count` nights starting at `startISO` (usually tomorrow).
 * Booked occupancy from getDayAvailability; historical average from the
 * same weekday over the past 8 weeks (samples only from historyStart
 * onward and strictly before today). Forecast = max(booked, historical).
 */
export async function getForecastNights(
  db: Db,
  pid: number,
  startISO: string,
  count: number
): Promise<ForecastNight[]> {
  const total = await totalRoomsOf(db, pid);
  const histStart = await historyStartOf(db, pid);
  const today = formatDateISO();
  const nights: ForecastNight[] = [];
  for (let i = 0; i < count; i++) {
    const d = addDaysISO(startISO, i);
    const day = await getDayAvailability(db, pid, d, addDaysISO(d, 1));
    const bookedRooms = Math.max(0, day.totalRooms - day.freeCount);
    const bookedPct = day.occupancyPct;
    let histAvgPct: number | null = null;
    let histSamples = 0;
    if (histStart && total > 0) {
      const samples: number[] = [];
      for (let k = 1; k <= FORECAST_HISTORY_WEEKS; k++) {
        const sd = addDaysISO(d, -7 * k);
        if (sd < histStart || sd >= today) continue;
        samples.push((await occupiedRoomsOn(db, pid, sd) / total) * 100);
      }
      if (samples.length > 0) {
        histSamples = samples.length;
        histAvgPct = roundMoney(samples.reduce((a, b) => a + b, 0) / samples.length);
      }
    }
    const forecastPct = roundMoney(Math.max(bookedPct, histAvgPct ?? bookedPct));
    nights.push({
      date: d,
      dateLabel: formatDateAr(d),
      weekdayAr: weekdayArOf(d),
      totalRooms: total,
      bookedRooms,
      bookedPct,
      histAvgPct,
      histSamples,
      forecastPct,
      freeRooms: day.freeCount,
      level: levelOf(forecastPct)
    });
  }
  return nights;
}

function emptyRich(
  section: ForecastRich['section'],
  startDate: string,
  endDate: string,
  baseCurrency: string,
  totalRooms: number
): ForecastRich {
  return {
    kind: 'forecast',
    section,
    startDate,
    endDate,
    baseCurrency,
    totalRooms,
    nights: [],
    avgForecastPct: null,
    histAvailable: false,
    offer: null,
    notes: []
  };
}

const FORECAST_RULE_NOTE =
  'التوقع تقدير مش وعد — القاعدة: الأعلى بين المحجوز فعلًا (من صفحة الإتاحة — يشمل غرف الصيانة) ومتوسط الإشغال الفعلي من الإقامات لنفس اليوم في آخر 8 أسابيع.';

/** «إيه الإشغال المتوقع الأسبوع الجاي؟» — next 7 nights, starting tomorrow. */
export async function getForecastOccupancyAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<ForecastAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const start = addDaysISO(today, 1);
  const nights = await getForecastNights(db, pid, start, FORECAST_DAYS);
  const end = nights[nights.length - 1]?.date || start;
  const total = nights[0]?.totalRooms ?? await totalRoomsOf(db, pid);
  const avg =
    nights.length > 0
      ? roundMoney(nights.reduce((a, n) => a + n.forecastPct, 0) / nights.length)
      : null;
  const histAvailable = nights.some((n) => n.histAvgPct !== null);
  const emptiest = nights.reduce<ForecastNight | null>(
    (best, n) => (!best || n.forecastPct < best.forecastPct ? n : best),
    null
  );
  const fullest = nights.reduce<ForecastNight | null>(
    (best, n) => (!best || n.forecastPct > best.forecastPct ? n : best),
    null
  );
  const rich = emptyRich('occupancy', start, end, base, total);
  rich.nights = nights;
  rich.avgForecastPct = avg;
  rich.histAvailable = histAvailable;
  if (!histAvailable) {
    rich.notes.push('لا يوجد تاريخ إقامات سابق كافٍ — التوقع من الحجوزات المؤكدة بس.');
  }
  rich.notes.push(FORECAST_RULE_NOTE);

  const lines: string[] = [];
  lines.push(
    `الإشغال المتوقع من ${formatDateAr(start)} إلى ${formatDateAr(end)} (تقدير — مش وعد):`
  );
  for (const n of nights) {
    lines.push(
      `  ${n.dateLabel}: محجوز ${n.bookedPct}% (${n.bookedRooms}/${n.totalRooms})${
        n.histAvgPct !== null
          ? `، متوسط نفس اليوم ${n.histAvgPct}% (${n.histSamples} ${n.histSamples === 1 ? 'عينة' : 'عينات'})`
          : '، بلا تاريخ سابق'
      } — التوقع ${n.forecastPct}% (${LEVEL_AR[n.level]}).`
    );
  }
  if (avg !== null && emptiest && fullest) {
    lines.push(
      `متوسط التوقع ${avg}% — أقل ليلة ${emptiest.dateLabel} (${emptiest.forecastPct}%) وأعلى ليلة ${fullest.dateLabel} (${fullest.forecastPct}%).`
    );
  }
  if (!histAvailable) lines.push('لا يوجد تاريخ إقامات سابق كافٍ — التوقع من الحجوزات المؤكدة بس.');
  return {
    answer: lines.join('\n'),
    sources: [`التنبؤ بالإشغال • ${formatDateAr(start)} – ${formatDateAr(end)}`],
    rich
  };
}

/** «فيه ليالي فاضية الأسبوع الجاي؟» — nights under 40% forecast in the next 7 nights. */
export async function getForecastEmptyNightsAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<ForecastAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const start = addDaysISO(today, 1);
  const nights = await getForecastNights(db, pid, start, FORECAST_DAYS);
  const end = nights[nights.length - 1]?.date || start;
  const total = nights[0]?.totalRooms ?? await totalRoomsOf(db, pid);
  const avg =
    nights.length > 0
      ? roundMoney(nights.reduce((a, n) => a + n.forecastPct, 0) / nights.length)
      : null;
  const histAvailable = nights.some((n) => n.histAvgPct !== null);
  const empty = nights.filter((n) => n.level === 'empty');
  const emptiest = nights.reduce<ForecastNight | null>(
    (best, n) => (!best || n.forecastPct < best.forecastPct ? n : best),
    null
  );
  const rich = emptyRich('empty_nights', start, end, base, total);
  rich.nights = nights;
  rich.avgForecastPct = avg;
  rich.histAvailable = histAvailable;
  if (!histAvailable) {
    rich.notes.push('لا يوجد تاريخ إقامات سابق كافٍ — التوقع من الحجوزات المؤكدة بس.');
  }
  rich.notes.push(FORECAST_RULE_NOTE);

  const lines: string[] = [];
  if (empty.length === 0) {
    lines.push(
      `مفيش ليالي فاضية الأسبوع الجاي — أقل إشغال متوقع ${emptiest ? `${emptiest.forecastPct}% يوم ${emptiest.dateLabel}` : 'غير معروف'}.`
    );
  } else {
    lines.push(`الليالي الفاضية الأسبوع الجاي (إشغال متوقع أقل من ${FORECAST_EMPTY_BELOW}%):`);
    for (const n of empty) {
      lines.push(`  ${n.dateLabel}: التوقع ${n.forecastPct}% — ${n.freeRooms} غرفة فاضية.`);
    }
    if (emptiest) {
      lines.push(`أفضّ ليلة للعرض: ${emptiest.dateLabel} (${emptiest.forecastPct}%). قولي «اقترح عرض لليالي الفاضية» وأنا أقترحلك عرض.`);
    }
  }
  if (!histAvailable) lines.push('لا يوجد تاريخ إقامات سابق كافٍ — التوقع من الحجوزات المؤكدة بس.');
  return {
    answer: lines.join('\n'),
    sources: [`التنبؤ بالإشغال • ${formatDateAr(start)} – ${formatDateAr(end)}`],
    rich
  };
}

/** «إمتى الطلب هيكون عالي؟» — nights at 75%+ forecast in the next 14 nights. */
export async function getForecastPeakAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<ForecastAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const start = addDaysISO(today, 1);
  const nights = await getForecastNights(db, pid, start, FORECAST_PEAK_DAYS);
  const end = nights[nights.length - 1]?.date || start;
  const total = nights[0]?.totalRooms ?? await totalRoomsOf(db, pid);
  const avg =
    nights.length > 0
      ? roundMoney(nights.reduce((a, n) => a + n.forecastPct, 0) / nights.length)
      : null;
  const histAvailable = nights.some((n) => n.histAvgPct !== null);
  const peak = nights.filter((n) => n.level === 'peak');
  const fullest = nights.reduce<ForecastNight | null>(
    (best, n) => (!best || n.forecastPct > best.forecastPct ? n : best),
    null
  );
  const rich = emptyRich('peak', start, end, base, total);
  rich.nights = nights;
  rich.avgForecastPct = avg;
  rich.histAvailable = histAvailable;
  if (!histAvailable) {
    rich.notes.push('لا يوجد تاريخ إقامات سابق كافٍ — التوقع من الحجوزات المؤكدة بس.');
  }
  rich.notes.push(FORECAST_RULE_NOTE);

  const lines: string[] = [];
  if (peak.length === 0) {
    lines.push(
      `مفيش طلب عالي متوقع في الأسبوعين الجايين — أعلى إشغال متوقع ${fullest ? `${fullest.forecastPct}% يوم ${fullest.dateLabel}` : 'غير معروف'}.`
    );
  } else {
    lines.push(`الطلب العالي المتوقع (إشغال ${FORECAST_PEAK_AT}% أو أكثر) في الأسبوعين الجايين:`);
    for (const n of peak) {
      lines.push(
        `  ${n.dateLabel}: التوقع ${n.forecastPct}% — محجوز ${n.bookedRooms}/${n.totalRooms} غرفة، فاضل ${n.freeRooms}.`
      );
    }
    lines.push('دي ليالي تستاهل سعر أعلى — اسألني «إيه السعر المناسب لليلة كذا؟».');
  }
  if (!histAvailable) lines.push('لا يوجد تاريخ إقامات سابق كافٍ — التوقع من الحجوزات المؤكدة بس.');
  return {
    answer: lines.join('\n'),
    sources: [`التنبؤ بالإشغال • ${formatDateAr(start)} – ${formatDateAr(end)}`],
    rich
  };
}

const OFFER_APPLY_NOTE =
  'ده اقتراح بس — المساعد ما بيطبّقش عروض. التطبيق من صفحة الغرف (تبويب «أنواع الغرف والأسعار»)، والخصم المقترح 15% يخص النوع والليلة دول بس.';

/**
 * «اقترح عرض لليالي الفاضية» — MANAGER ONLY. One fixed suggestion:
 * 15% off the base rate of the room type with the most free rooms on
 * the emptiest night of the next 7 nights. The expected impact is
 * stated as the revenue from ONE extra room sold at the discounted
 * rate (vs 0 if the room stays empty).
 */
export async function getForecastOfferAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<ForecastAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const start = addDaysISO(today, 1);
  const nights = await getForecastNights(db, pid, start, FORECAST_DAYS);
  const end = nights[nights.length - 1]?.date || start;
  const total = nights[0]?.totalRooms ?? await totalRoomsOf(db, pid);
  const avg =
    nights.length > 0
      ? roundMoney(nights.reduce((a, n) => a + n.forecastPct, 0) / nights.length)
      : null;
  const histAvailable = nights.some((n) => n.histAvgPct !== null);
  const emptiest = nights.reduce<ForecastNight | null>(
    (best, n) => (!best || n.forecastPct < best.forecastPct ? n : best),
    null
  );
  const rich = emptyRich('offer', start, end, base, total);
  rich.nights = nights;
  rich.avgForecastPct = avg;
  rich.histAvailable = histAvailable;
  if (!histAvailable) {
    rich.notes.push('لا يوجد تاريخ إقامات سابق كافٍ — التوقع من الحجوزات المؤكدة بس.');
  }
  rich.notes.push(FORECAST_RULE_NOTE);
  rich.notes.push(OFFER_APPLY_NOTE);

  // No empty night → honest non-answer, never a 0% offer.
  if (!emptiest || emptiest.forecastPct >= FORECAST_EMPTY_BELOW) {
    return {
      answer: emptiest
        ? `مفيش ليالي فاضية تستاهل عرض الأسبوع الجاي — أقل إشغال متوقع ${emptiest.forecastPct}% يوم ${emptiest.dateLabel}.`
        : 'مفيش ليالي فاضية تستاهل عرض الأسبوع الجاي.',
      sources: [`التنبؤ بالإشغال • ${formatDateAr(start)} – ${formatDateAr(end)}`],
      rich
    };
  }

  // The type with the most free rooms that night (tie → lowest base rate).
  const day = await getDayAvailability(db, pid, emptiest.date, addDaysISO(emptiest.date, 1));
  const typeBases = await db
    .prepare(
      `SELECT code, name_ar, base_rate FROM room_types WHERE property_id = ?`
    )
    .all(pid) as Array<{ code: string; name_ar: string; base_rate: number }>;
  let best: { typeCode: string; typeNameAr: string; baseRate: number; freeRooms: number } | null = null;
  for (const t of typeBases) {
    const freeRow = day.freeByType.find((f) => f.typeName === t.name_ar);
    const freeRooms = freeRow?.count ?? 0;
    if (freeRooms <= 0) continue;
    const baseRate = Number(t.base_rate || 0);
    if (
      !best ||
      freeRooms > best.freeRooms ||
      (freeRooms === best.freeRooms && baseRate < best.baseRate)
    ) {
      best = { typeCode: t.code, typeNameAr: t.name_ar, baseRate, freeRooms };
    }
  }
  if (!best) {
    return {
      answer: `مفيش ليالي فاضية تستاهل عرض الأسبوع الجاي — أقل إشغال متوقع ${emptiest.forecastPct}% يوم ${emptiest.dateLabel}.`,
      sources: [`التنبؤ بالإشغال • ${formatDateAr(start)} – ${formatDateAr(end)}`],
      rich
    };
  }
  const offerRate = roundMoney((best.baseRate * (100 - OFFER_DISCOUNT_PCT)) / 100);
  const offer: ForecastOffer = {
    date: emptiest.date,
    dateLabel: emptiest.dateLabel,
    weekdayAr: emptiest.weekdayAr,
    typeCode: best.typeCode,
    typeNameAr: best.typeNameAr,
    baseRate: best.baseRate,
    discountPct: OFFER_DISCOUNT_PCT,
    offerRate,
    freeRooms: best.freeRooms,
    forecastPct: emptiest.forecastPct,
    extraRoomRevenue: offerRate
  };
  rich.offer = offer;

  const lines: string[] = [];
  lines.push(
    `اقتراح عرض لليلة ${emptiest.dateLabel} (الإشغال المتوقع ${emptiest.forecastPct}% — ${best.freeRooms} غرفة ${best.typeNameAr} فاضية):`
  );
  lines.push(
    `خصم ${OFFER_DISCOUNT_PCT}% على ${best.typeNameAr}: الليلة ${fmtMoney(best.baseRate, base)} ← ${fmtMoney(offerRate, base)}.`
  );
  lines.push(
    `لو العرض باع غرفة إضافية واحدة بس، الإيراد من الليلة يزيد ${fmtMoney(offerRate, base)} بدل صفر لو فضلت فاضية.`
  );
  lines.push(OFFER_APPLY_NOTE);
  return {
    answer: lines.join('\n'),
    sources: [`التنبؤ بالإشغال • ${formatDateAr(start)} – ${formatDateAr(end)}`],
    rich
  };
}
