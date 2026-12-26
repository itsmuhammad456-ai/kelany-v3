import type { Db } from '../db/database.ts';
import { addDaysISO, diffDaysISO, roundMoney } from '../utils/crypto.ts';

/**
 * Seasonal rates & offers (الأسعار الموسمية والعروض, migration 073).
 *
 * A rule adjusts the STANDARD nightly rate (room/room-type base after
 * any rate plan) for every NIGHT whose date falls inside
 * [start_date, end_date] — both ends inclusive, a night is dated by
 * its check-in day, so a stay crossing a season boundary prices each
 * night at its own rate. Adjustment is signed: PERCENT (+20 = peak
 * +20%, -15 = offer -15%) or FIXED (+300 / -200 in the hotel base
 * currency, converted with the booking FX like every other rate).
 * Scope is one room type, or NULL = every room type.
 *
 * Conflict rule (deterministic, shown to the manager in Settings):
 * for a given night the winner is
 *   1. a room-type-specific rule over an all-types rule,
 *   2. then the higher priority,
 *   3. then the narrower date range,
 *   4. then the most recently created rule (higher id).
 * Overlapping rules are allowed — saving returns overlap WARNINGS
 * naming the rules it collides with, never a silent surprise.
 *
 * Guards: a 0 adjustment is refused (it would do nothing and only
 * confuse), a percent discount of 100% or more is refused (a night
 * never becomes free or negative by rule), percent increases are
 * capped at +500%, and a fixed discount must stay below the current
 * base rate of every room type it covers. If base rates later drop
 * under a fixed discount, pricing floors the night at 0 and flags
 * `clamped` in the breakdown instead of inventing a negative price.
 *
 * Existing bookings are never repriced by rule edits: amounts are
 * frozen on the stay at creation (nightly_rate = per-night average,
 * subtotal_room = exact per-night sum, seasonal_breakdown_json =
 * the per-night audit trail). An explicit nightly-rate override, a
 * channel rate and a whole-suite price are deliberate prices and are
 * NOT seasonally adjusted.
 */

export class SeasonalError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type SeasonalAdjustmentType = 'PERCENT' | 'FIXED';

export interface SeasonalRule {
  id: number;
  property_id: number;
  name_ar: string;
  name_en: string;
  start_date: string;
  end_date: string;
  adjustment_type: SeasonalAdjustmentType;
  adjustment_value: number;
  room_type_id: number | null;
  room_type_name_ar?: string | null;
  priority: number;
  is_active: boolean | number;
  notes?: string;
  created_by?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface SeasonalRuleInput {
  nameAr?: unknown;
  nameEn?: unknown;
  startDate?: unknown;
  endDate?: unknown;
  adjustmentType?: unknown;
  adjustmentValue?: unknown;
  roomTypeId?: unknown;
  priority?: unknown;
  isActive?: unknown;
  notes?: unknown;
}

export interface SeasonalNight {
  date: string;
  /** Standard rate for the night, booking currency, before seasonal. */
  baseRate: number;
  /** Final rate for the night, booking currency. */
  rate: number;
  /** rate - baseRate (signed), booking currency. */
  adjustmentAmount: number;
  ruleId: number | null;
  ruleNameAr: string | null;
  adjustmentType: SeasonalAdjustmentType | null;
  adjustmentValue: number | null;
  /** True when a fixed discount met a base rate that had since
   * dropped below it and the night floored at 0. */
  clamped: boolean;
}

export interface SeasonalPricing {
  applied: boolean;
  /** Why nothing applied, when applied=false: OVERRIDE (explicit /
   * channel / suite price) or NO_RULE (no rule covers any night). */
  reason: 'APPLIED' | 'OVERRIDE' | 'NO_RULE';
  nights: SeasonalNight[];
  /** Sum of final per-night rates, booking currency. */
  subtotal: number;
  /** Sum of standard per-night rates, booking currency. */
  baseSubtotal: number;
  /** subtotal - baseSubtotal (signed). */
  adjustmentTotal: number;
  /** Distinct winning rules across the stay, in first-use order. */
  appliedRules: Array<{ id: number; nameAr: string; nights: number }>;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isRealDateISO(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export interface ValidatedSeasonalInput {
  nameAr: string;
  nameEn: string;
  startDate: string;
  endDate: string;
  adjustmentType: SeasonalAdjustmentType;
  adjustmentValue: number;
  roomTypeId: number | null;
  priority: number;
  isActive: boolean;
  notes: string;
}

/** isActive is strict: the string "false" means OFF (Boolean("false")
 *  is true — a deactivated offer would silently stay live). */
function parseSeasonalActive(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === 'boolean') return raw;
  if (raw === 1 || raw === '1' || raw === 'true') return true;
  if (raw === 0 || raw === '0' || raw === 'false') return false;
  throw new SeasonalError('SEASONAL_ACTIVE_INVALID', 'حالة تفعيل الموسم غير صحيحة');
}

/** Pure validation shared by create/update (update merges first). */
function strictNumber(raw: unknown): number {
  // Plain decimal only: "0x10"/"1e2"/true/[50] must not become a price
  // adjustment (QA 2026-12-26, same contract as parseStrictMoney).
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string' && /^[+-]?\d+(\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  return Number.NaN;
}

export function validateSeasonalInput(input: SeasonalRuleInput): ValidatedSeasonalInput {
  if (typeof input.nameAr !== 'string' && input.nameAr !== undefined && input.nameAr !== null) {
    throw new SeasonalError('SEASONAL_NAME_REQUIRED', 'اسم الموسم أو العرض مطلوب بالعربية');
  }
  const nameAr = String(input.nameAr ?? '').trim();
  if (!nameAr) throw new SeasonalError('SEASONAL_NAME_REQUIRED', 'اسم الموسم أو العرض مطلوب بالعربية');
  if (nameAr.length > 200) throw new SeasonalError('SEASONAL_NAME_TOO_LONG', 'اسم الموسم طويل — الحد الأقصى 200 حرف');
  const nameEn = String(input.nameEn ?? '').trim() || nameAr;
  if (nameEn.length > 200) throw new SeasonalError('SEASONAL_NAME_TOO_LONG', 'اسم الموسم بالإنجليزية طويل — الحد الأقصى 200 حرف');
  if (String(input.notes ?? '').length > 1000) {
    throw new SeasonalError('SEASONAL_NOTES_TOO_LONG', 'ملاحظات الموسم طويلة — الحد الأقصى 1000 حرف');
  }
  const startDate = String(input.startDate ?? '');
  const endDate = String(input.endDate ?? '');
  if (!isRealDateISO(startDate) || !isRealDateISO(endDate)) {
    throw new SeasonalError('SEASONAL_DATES_INVALID', 'تواريخ الموسم يجب أن تكون تواريخ صحيحة (يوم البداية ويوم النهاية)');
  }
  if (endDate < startDate) {
    throw new SeasonalError('SEASONAL_DATES_INVALID', 'تاريخ نهاية الموسم قبل تاريخ بدايته — راجع التواريخ');
  }
  if (diffDaysISO(startDate, endDate) > 1095) {
    throw new SeasonalError('SEASONAL_RANGE_TOO_LONG', 'فترة الموسم أطول من ٣ سنوات — قسّمها إلى مواسم أقصر');
  }
  const adjustmentType = String(input.adjustmentType ?? '').toUpperCase();
  if (adjustmentType !== 'PERCENT' && adjustmentType !== 'FIXED') {
    throw new SeasonalError('SEASONAL_TYPE_INVALID', 'نوع التعديل يجب أن يكون نسبة مئوية أو مبلغًا ثابتًا');
  }
  // Validate the ROUNDED value that will actually be stored: -99.999
  // rounds to -100.00 (a smuggled 100% discount) and 0.001 rounds to a
  // stored 0.00 no-op. Booleans/arrays/objects are not numbers here.
  const adjustmentValue = roundMoney(strictNumber(input.adjustmentValue));
  if (!Number.isFinite(adjustmentValue) || adjustmentValue === 0) {
    throw new SeasonalError(
      'SEASONAL_VALUE_ZERO',
      'قيمة التعديل صفر لا تغيّر أي سعر — اكتب نسبة أو مبلغًا غير الصفر (الموجب زيادة والسالب خصم)'
    );
  }
  if (adjustmentType === 'PERCENT') {
    if (adjustmentValue <= -100) {
      throw new SeasonalError(
        'SEASONAL_DISCOUNT_100',
        'خصم ١٠٠٪ أو أكثر ممنوع — الليلة لا تصبح مجانية بقاعدة موسمية. أقصى خصم أقل من ١٠٠٪'
      );
    }
    if (adjustmentValue > 500) {
      throw new SeasonalError('SEASONAL_PERCENT_TOO_HIGH', 'زيادة أكثر من ٥٠٠٪ تبدو خطأً في الرقم — راجع النسبة');
    }
  } else if (Math.abs(adjustmentValue) > 1000000) {
    throw new SeasonalError('SEASONAL_FIXED_TOO_HIGH', 'المبلغ الثابت كبير جدًا ويبدو خطأً في الرقم — راجعه');
  }
  let roomTypeId: number | null = null;
  if (input.roomTypeId !== undefined && input.roomTypeId !== null && input.roomTypeId !== '') {
    roomTypeId = strictNumber(input.roomTypeId);
    if (!Number.isInteger(roomTypeId) || roomTypeId <= 0) {
      throw new SeasonalError('SEASONAL_ROOM_TYPE_INVALID', 'نوع الغرفة غير صحيح');
    }
  }
  const priorityRaw = input.priority === undefined || input.priority === null || input.priority === '' ? 0 : strictNumber(input.priority);
  if (!Number.isInteger(priorityRaw) || priorityRaw < -100 || priorityRaw > 100) {
    throw new SeasonalError('SEASONAL_PRIORITY_INVALID', 'الأولوية رقم صحيح بين -١٠٠ و١٠٠ (الأعلى يكسب عند التعارض)');
  }
  return {
    nameAr,
    nameEn,
    startDate,
    endDate,
    adjustmentType: adjustmentType as SeasonalAdjustmentType,
    adjustmentValue,
    roomTypeId,
    priority: priorityRaw,
    isActive: parseSeasonalActive(input.isActive),
    notes: String(input.notes ?? '').trim()
  };
}

function ruleActive(rule: SeasonalRule): boolean {
  return rule.is_active === true || Number(rule.is_active) === 1;
}

function ruleCovers(rule: SeasonalRule, nightDate: string, roomTypeId: number | null): boolean {
  if (!ruleActive(rule)) return false;
  if (nightDate < rule.start_date || nightDate > rule.end_date) return false;
  if (rule.room_type_id !== null && roomTypeId !== null && Number(rule.room_type_id) !== roomTypeId) return false;
  if (rule.room_type_id !== null && roomTypeId === null) return false;
  return true;
}

/** Winner for one night — see the conflict rule in the file header. */
export function pickSeasonalWinner(
  rules: SeasonalRule[],
  nightDate: string,
  roomTypeId: number | null
): SeasonalRule | null {
  const candidates = rules.filter((r) => ruleCovers(r, nightDate, roomTypeId));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const specA = a.room_type_id !== null ? 1 : 0;
    const specB = b.room_type_id !== null ? 1 : 0;
    if (specA !== specB) return specB - specA;
    if (Number(a.priority) !== Number(b.priority)) return Number(b.priority) - Number(a.priority);
    const rangeA = diffDaysISO(a.start_date, a.end_date);
    const rangeB = diffDaysISO(b.start_date, b.end_date);
    if (rangeA !== rangeB) return rangeA - rangeB;
    return Number(b.id) - Number(a.id);
  });
  return candidates[0];
}

/** Apply one rule to a base-currency standard rate. */
export function applySeasonalAdjustment(
  baseRate: number,
  rule: SeasonalRule
): { rate: number; clamped: boolean } {
  const value = Number(rule.adjustment_value);
  const raw =
    rule.adjustment_type === 'PERCENT' ? baseRate * (1 + value / 100) : baseRate + value;
  if (raw < 0) return { rate: 0, clamped: true };
  // A positive raw rate must not round to a free night (-99.99% on a
  // 10.00 base is 0.001): floor at one piastre, flagged clamped.
  const rounded = roundMoney(raw);
  if (rounded === 0 && raw > 0) return { rate: 0.01, clamped: true };
  return { rate: rounded, clamped: false };
}

/**
 * Price every night of a stay. `baseNightlyBaseCurrency` is the
 * standard rate in the hotel base currency (after rate plan);
 * `currencyRate` converts base → booking currency. Seasonal math runs
 * in base currency (a FIXED adjustment is a base-currency amount),
 * then each night converts and rounds — the breakdown the wizard
 * shows is exactly what createBooking freezes.
 */
export function priceSeasonalNights(args: {
  baseNightlyBaseCurrency: number;
  checkInDate: string;
  checkOutDate: string;
  roomTypeId: number | null;
  rules: SeasonalRule[];
  currencyRate?: number;
}): SeasonalPricing {
  const fx = args.currencyRate ?? 1;
  const nightCount = diffDaysISO(args.checkInDate, args.checkOutDate);
  const baseRateBooking = roundMoney(args.baseNightlyBaseCurrency * fx);
  const nights: SeasonalNight[] = [];
  const applied = new Map<number, { id: number; nameAr: string; nights: number }>();
  let subtotal = 0;
  for (let i = 0; i < nightCount; i++) {
    const date = addDaysISO(args.checkInDate, i);
    const winner = pickSeasonalWinner(args.rules, date, args.roomTypeId);
    if (!winner) {
      nights.push({
        date,
        baseRate: baseRateBooking,
        rate: baseRateBooking,
        adjustmentAmount: 0,
        ruleId: null,
        ruleNameAr: null,
        adjustmentType: null,
        adjustmentValue: null,
        clamped: false
      });
      subtotal = roundMoney(subtotal + baseRateBooking);
      continue;
    }
    const { rate: rateBase, clamped } = applySeasonalAdjustment(args.baseNightlyBaseCurrency, winner);
    // Same never-free floor after FX conversion into booking currency.
    const converted = roundMoney(rateBase * fx);
    const rate = converted === 0 && rateBase > 0 ? 0.01 : converted;
    nights.push({
      date,
      baseRate: baseRateBooking,
      rate,
      adjustmentAmount: roundMoney(rate - baseRateBooking),
      ruleId: Number(winner.id),
      ruleNameAr: winner.name_ar,
      adjustmentType: winner.adjustment_type,
      adjustmentValue: Number(winner.adjustment_value),
      clamped
    });
    subtotal = roundMoney(subtotal + rate);
    const seen = applied.get(Number(winner.id));
    if (seen) seen.nights += 1;
    else applied.set(Number(winner.id), { id: Number(winner.id), nameAr: winner.name_ar, nights: 1 });
  }
  const baseSubtotal = roundMoney(baseRateBooking * nightCount);
  return {
    applied: applied.size > 0,
    reason: applied.size > 0 ? 'APPLIED' : 'NO_RULE',
    nights,
    subtotal,
    baseSubtotal,
    adjustmentTotal: roundMoney(subtotal - baseSubtotal),
    appliedRules: [...applied.values()]
  };
}

export interface SeasonalOverlapWarning {
  ruleId: number;
  ruleNameAr: string;
  overlapStart: string;
  overlapEnd: string;
  messageAr: string;
}

/**
 * Active rules whose dates intersect the candidate AND whose scope
 * can collide with it (same room type, or either side is all-types).
 * A warning, never a block — the conflict rule decides the winner.
 */
export function seasonalOverlapWarnings(
  existing: SeasonalRule[],
  candidate: { startDate: string; endDate: string; roomTypeId: number | null; isActive: boolean },
  excludeId?: number
): SeasonalOverlapWarning[] {
  if (!candidate.isActive) return [];
  const warnings: SeasonalOverlapWarning[] = [];
  for (const rule of existing) {
    if (excludeId !== undefined && Number(rule.id) === excludeId) continue;
    if (!ruleActive(rule)) continue;
    const scopeCollides =
      candidate.roomTypeId === null || rule.room_type_id === null || Number(rule.room_type_id) === candidate.roomTypeId;
    if (!scopeCollides) continue;
    const overlapStart = candidate.startDate > rule.start_date ? candidate.startDate : rule.start_date;
    const overlapEnd = candidate.endDate < rule.end_date ? candidate.endDate : rule.end_date;
    if (overlapStart > overlapEnd) continue;
    warnings.push({
      ruleId: Number(rule.id),
      ruleNameAr: rule.name_ar,
      overlapStart,
      overlapEnd,
      messageAr: `يتداخل مع «${rule.name_ar}» من ${overlapStart} إلى ${overlapEnd} — عند التعارض يكسب الأخصّ بنوع الغرفة ثم الأعلى أولوية`
    });
  }
  return warnings;
}

// ===== DB layer =====

const RULE_COLUMNS = `sr.id, sr.property_id, sr.name_ar, sr.name_en, sr.start_date, sr.end_date,
  sr.adjustment_type, sr.adjustment_value, sr.room_type_id, rt.name_ar AS room_type_name_ar,
  sr.priority, sr.is_active, sr.notes, sr.created_by, sr.created_at, sr.updated_at`;

function normalizeRule(row: Record<string, unknown>): SeasonalRule {
  return {
    ...(row as unknown as SeasonalRule),
    id: Number(row.id),
    property_id: Number(row.property_id),
    adjustment_value: Number(row.adjustment_value),
    room_type_id: row.room_type_id === null || row.room_type_id === undefined ? null : Number(row.room_type_id),
    priority: Number(row.priority ?? 0),
    is_active: row.is_active === true || Number(row.is_active) === 1
  };
}

export async function listSeasonalRules(
  db: Db,
  propertyId: number,
  opts: { activeOnly?: boolean; overlapping?: { from: string; to: string } } = {}
): Promise<SeasonalRule[]> {
  const where: string[] = ['sr.property_id = ?'];
  const params: unknown[] = [propertyId];
  if (opts.activeOnly) where.push('sr.is_active = ?'), params.push(true);
  if (opts.overlapping) {
    where.push('sr.start_date <= ? AND sr.end_date >= ?');
    params.push(opts.overlapping.to, opts.overlapping.from);
  }
  const rows = (await db
    .prepare(
      `SELECT ${RULE_COLUMNS} FROM seasonal_rates sr
       LEFT JOIN room_types rt ON rt.id = sr.room_type_id
       WHERE ${where.join(' AND ')}
       ORDER BY sr.start_date ASC, sr.priority DESC, sr.id ASC`
    )
    .all(...params)) as Array<Record<string, unknown>>;
  return rows.map(normalizeRule);
}

async function assertRoomTypeAndFixedGuard(
  db: Db,
  propertyId: number,
  v: ValidatedSeasonalInput
): Promise<void> {
  const types = (await db
    .prepare('SELECT id, name_ar, base_rate FROM room_types WHERE property_id = ?')
    .all(propertyId)) as Array<{ id: number; name_ar: string; base_rate: number }>;
  if (v.roomTypeId !== null && !types.some((t) => Number(t.id) === v.roomTypeId)) {
    throw new SeasonalError('SEASONAL_ROOM_TYPE_NOT_FOUND', 'نوع الغرفة المختار غير موجود في هذا الفندق', 404);
  }
  // Fixed-discount guard: the discount must stay below the CURRENT
  // base rate of every covered type, so no covered night can reach
  // zero by rule at save time.
  if (v.adjustmentType === 'FIXED' && v.adjustmentValue < 0) {
    const covered = v.roomTypeId !== null ? types.filter((t) => Number(t.id) === v.roomTypeId) : types;
    // The guard must see the cheapest STANDARD rate a covered night can
    // actually price at: a room's base_rate_override (room 401 @1000
    // under an 1800 type) and rate-plan fixed/multiplier rates all sit
    // below the type rate — judging by the type rate alone let a fixed
    // discount clamp such a room to a free night.
    const rooms = (await db
      .prepare(
        `SELECT r.room_type_id, COALESCE(r.base_rate_override, rt.base_rate) AS effective_rate
         FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
         WHERE r.property_id = ? AND r.is_active = true`
      )
      .all(propertyId)) as Array<{ room_type_id: number; effective_rate: number }>;
    const plans = (await db
      .prepare('SELECT multiplier, fixed_rate FROM rate_plans WHERE property_id = ?')
      .all(propertyId)) as Array<{ multiplier: number; fixed_rate: number | null }>;
    for (const t of covered) {
      let cheapest = Number(t.base_rate);
      for (const r of rooms) {
        if (Number(r.room_type_id) === Number(t.id)) cheapest = Math.min(cheapest, Number(r.effective_rate));
      }
      for (const plan of plans) {
        const planRate = plan.fixed_rate !== null && plan.fixed_rate !== undefined
          ? Number(plan.fixed_rate)
          : cheapest * Number(plan.multiplier);
        if (Number.isFinite(planRate) && planRate > 0) cheapest = Math.min(cheapest, planRate);
      }
      if (Math.abs(v.adjustmentValue) >= cheapest) {
        throw new SeasonalError(
          'SEASONAL_FIXED_DISCOUNT_TOO_BIG',
          `خصم ثابت ${Math.abs(v.adjustmentValue)} يساوي أو يتجاوز أرخص سعر قياسي مغطى في «${t.name_ar}» (${roundMoney(cheapest)}) — الليلة لا تصبح مجانية. قلّل الخصم أو خصّصه لنوع غرفة أغلى`
        );
      }
    }
  }
}

export async function createSeasonalRule(
  db: Db,
  propertyId: number,
  input: SeasonalRuleInput,
  createdBy: number | null
): Promise<{ rule: SeasonalRule; warnings: SeasonalOverlapWarning[] }> {
  const v = validateSeasonalInput(input);
  await assertRoomTypeAndFixedGuard(db, propertyId, v);
  const existing = await listSeasonalRules(db, propertyId);
  const warnings = seasonalOverlapWarnings(existing, v);
  const res = await db
    .prepare(
      `INSERT INTO seasonal_rates
        (property_id, name_ar, name_en, start_date, end_date, adjustment_type, adjustment_value,
         room_type_id, priority, is_active, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      propertyId, v.nameAr, v.nameEn, v.startDate, v.endDate, v.adjustmentType, v.adjustmentValue,
      v.roomTypeId, v.priority, v.isActive, v.notes, createdBy
    );
  const id = Number(res.lastInsertRowid);
  const rule = (await listSeasonalRules(db, propertyId)).find((r) => r.id === id)!;
  return { rule, warnings };
}

export async function updateSeasonalRule(
  db: Db,
  propertyId: number,
  id: number,
  input: SeasonalRuleInput
): Promise<{ rule: SeasonalRule; warnings: SeasonalOverlapWarning[] }> {
  const existing = await listSeasonalRules(db, propertyId);
  const old = existing.find((r) => r.id === id);
  if (!old) throw new SeasonalError('SEASONAL_NOT_FOUND', 'القاعدة الموسمية غير موجودة', 404);
  const merged: SeasonalRuleInput = {
    nameAr: input.nameAr !== undefined ? input.nameAr : old.name_ar,
    nameEn: input.nameEn !== undefined ? input.nameEn : old.name_en,
    startDate: input.startDate !== undefined ? input.startDate : old.start_date,
    endDate: input.endDate !== undefined ? input.endDate : old.end_date,
    adjustmentType: input.adjustmentType !== undefined ? input.adjustmentType : old.adjustment_type,
    adjustmentValue: input.adjustmentValue !== undefined ? input.adjustmentValue : old.adjustment_value,
    roomTypeId: input.roomTypeId !== undefined ? input.roomTypeId : old.room_type_id,
    priority: input.priority !== undefined ? input.priority : old.priority,
    isActive: input.isActive !== undefined ? input.isActive : old.is_active,
    notes: input.notes !== undefined ? input.notes : old.notes
  };
  const v = validateSeasonalInput(merged);
  await assertRoomTypeAndFixedGuard(db, propertyId, v);
  const warnings = seasonalOverlapWarnings(existing, v, id);
  await db
    .prepare(
      `UPDATE seasonal_rates SET name_ar = ?, name_en = ?, start_date = ?, end_date = ?,
         adjustment_type = ?, adjustment_value = ?, room_type_id = ?, priority = ?,
         is_active = ?, notes = ?, updated_at = ?
       WHERE id = ? AND property_id = ?`
    )
    .run(
      v.nameAr, v.nameEn, v.startDate, v.endDate, v.adjustmentType, v.adjustmentValue,
      v.roomTypeId, v.priority, v.isActive, v.notes, new Date().toISOString(), id, propertyId
    );
  const rule = (await listSeasonalRules(db, propertyId)).find((r) => r.id === id)!;
  return { rule, warnings };
}

export async function deleteSeasonalRule(db: Db, propertyId: number, id: number): Promise<SeasonalRule> {
  const old = (await listSeasonalRules(db, propertyId)).find((r) => r.id === id);
  if (!old) throw new SeasonalError('SEASONAL_NOT_FOUND', 'القاعدة الموسمية غير موجودة', 404);
  await db.prepare('DELETE FROM seasonal_rates WHERE id = ? AND property_id = ?').run(id, propertyId);
  return old;
}

/** Arabic one-liner for audit rows / UI chips: «موسم الذروة +٢٠٪». */
export function seasonalRuleLabelAr(rule: {
  name_ar: string;
  adjustment_type: string;
  adjustment_value: number;
}): string {
  const v = Number(rule.adjustment_value);
  const sign = v > 0 ? '+' : '';
  return rule.adjustment_type === 'PERCENT'
    ? `${rule.name_ar} (${sign}${v}٪)`
    : `${rule.name_ar} (${sign}${v})`;
}
