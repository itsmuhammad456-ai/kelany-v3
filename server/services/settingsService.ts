import type { DatabaseSync } from 'node:sqlite';
import { writeAuditLog } from '../middleware/auth.ts';
import { getActiveCurrencies, getBaseCurrency, getFxStaleHours, getHalfDayPercent, getSetting, setSetting } from './fxService.ts';

/**
 * Settings Center engine — one place that reads and writes every hotel
 * policy. The booking engine, payments and the F&B module read their
 * policy through here (or through the thin getters below), so no pricing
 * path ever hardcodes a currency, a tax rate, a half-day percent, a
 * deposit rule or a cancellation rule again.
 *
 * Storage (never duplicated):
 * - `properties` columns for the hotel's own policy (rates, times, flags).
 * - `hotel_settings` KV for the remaining knobs (half_day_percent,
 *   fx_stale_hours, active_currencies, payment_methods_enabled,
 *   fx_auto_refresh_hours, onboarding_completed, expense_receipt_threshold,
 *   expense_receptionist_cap).
 * - `approval_rules` rows for who approves what, at which amount.
 */

export const ALL_PAYMENT_METHODS = ['CASH', 'CARD', 'WALLET', 'BANK_TRANSFER', 'CHEQUE', 'CORPORATE_AR'] as const;
export const ALL_CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP', 'KWD', 'QAR', 'BHD', 'OMR', 'JOD', 'TRY'] as const;
export const FX_SOURCES = ['open.er-api.com', 'frankfurter'] as const;

export type TaxPolicy = {
  taxEnabled: boolean;
  taxRate: number;
  serviceEnabled: boolean;
  serviceRate: number;
  cityTaxEnabled: boolean;
  cityTaxRate: number;
  posTaxEnabled: boolean;
};

export type BookingPolicy = {
  depositPercent: number;
  depositBlockCheckin: boolean;
  cancelFreeDays: number;
  cancelFeeNights: number;
  noShowFeeNights: number;
  halfDayPercent: number;
  halfDayCheckinTime: string;
  halfDayCheckoutTime: string;
  defaultAdults: number;
  defaultChildren: number;
  checkInTime: string;
  checkOutTime: string;
};

export type FxPolicy = {
  primary: string;
  fallback: string;
  staleHours: number;
  activeCurrencies: string[];
  baseCurrency: string;
};

type PropertyRow = Record<string, unknown>;

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(v: unknown, fallback = false): boolean {
  if (v === undefined || v === null || v === '') return fallback;
  return v === 1 || v === true || v === '1' || v === 'true';
}

export function getPropertyRow(db: DatabaseSync, propertyId: number): PropertyRow {
  const row = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId) as PropertyRow | undefined;
  if (!row) throw new Error('PROPERTY_NOT_FOUND');
  return row;
}

export function getTaxPolicy(db: DatabaseSync, propertyId: number): TaxPolicy {
  const p = getPropertyRow(db, propertyId);
  return {
    taxEnabled: bool(p.tax_enabled, false),
    taxRate: num(p.tax_rate, 0),
    serviceEnabled: bool(p.service_charge_enabled, false),
    serviceRate: num(p.service_charge_rate, 0),
    cityTaxEnabled: bool(p.city_tax_enabled, false),
    cityTaxRate: num(p.city_tax_rate, 0),
    posTaxEnabled: bool(p.pos_tax_enabled, false)
  };
}

export function getBookingPolicy(db: DatabaseSync, propertyId: number): BookingPolicy {
  const p = getPropertyRow(db, propertyId);
  return {
    depositPercent: num(p.deposit_percent, 0),
    depositBlockCheckin: bool(p.deposit_block_checkin, true),
    cancelFreeDays: num(p.cancel_free_days, 1),
    cancelFeeNights: num(p.cancel_fee_nights, 1),
    noShowFeeNights: num(p.no_show_fee_nights, 1),
    halfDayPercent: getHalfDayPercent(db, propertyId),
    halfDayCheckinTime: String(p.half_day_checkin_time || '08:00'),
    halfDayCheckoutTime: String(p.half_day_checkout_time || '18:00'),
    defaultAdults: num(p.default_adults, 2),
    defaultChildren: num(p.default_children, 0),
    checkInTime: String(p.check_in_time || '14:00'),
    checkOutTime: String(p.check_out_time || '12:00')
  };
}

export function getFxPolicy(db: DatabaseSync, propertyId: number): FxPolicy {
  const p = getPropertyRow(db, propertyId);
  return {
    primary: String(p.fx_source_primary || 'open.er-api.com'),
    fallback: String(p.fx_source_fallback || 'frankfurter'),
    staleHours: getFxStaleHours(db, propertyId),
    activeCurrencies: getActiveCurrencies(db, propertyId),
    baseCurrency: getBaseCurrency(db, propertyId)
  };
}

export function getEnabledPaymentMethods(db: DatabaseSync, propertyId: number): string[] {
  const raw = getSetting(db, propertyId, 'payment_methods_enabled', '');
  if (!raw) return [...ALL_PAYMENT_METHODS];
  try {
    const list = JSON.parse(raw) as string[];
    const kept = list.filter((m) => (ALL_PAYMENT_METHODS as readonly string[]).includes(m));
    return kept.length > 0 ? kept : [...ALL_PAYMENT_METHODS];
  } catch {
    return [...ALL_PAYMENT_METHODS];
  }
}

export function getOnboardingCompleted(db: DatabaseSync, propertyId: number): boolean {
  return getSetting(db, propertyId, 'onboarding_completed', '1') === '1';
}

/**
 * Expenses policy (migration: expenses page) — both in the hotel's base
 * currency, never FX-converted. Both limits are OPTIONAL and default to
 * OFF (no limit): a stored value of '' or 0 means "بدون حد". When a
 * receipt threshold IS set, a receipt photo becomes mandatory at or
 * above it; when a receptionist cap IS set, it is the largest single
 * expense a receptionist may record (above it needs a manager). The
 * written no-receipt reason is ALWAYS required when no receipt is
 * attached, limit or no limit.
 */
export function getExpenseReceiptThreshold(db: DatabaseSync, propertyId: number): number | null {
  const raw = Number(getSetting(db, propertyId, 'expense_receipt_threshold', ''));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

export function getExpenseReceptionistCap(db: DatabaseSync, propertyId: number): number | null {
  const raw = Number(getSetting(db, propertyId, 'expense_receptionist_cap', ''));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** Everything the Settings page needs, in one call. */
export function getEffectiveSettings(db: DatabaseSync, propertyId: number) {
  const property = getPropertyRow(db, propertyId);
  const settings: Record<string, string> = {};
  for (const row of db
    .prepare('SELECT setting_key, setting_value FROM hotel_settings WHERE property_id = ?')
    .all(propertyId) as Array<{ setting_key: string; setting_value: string }>) {
    settings[row.setting_key] = row.setting_value;
  }
  const approvalRules = db
    .prepare('SELECT * FROM approval_rules WHERE property_id = ? ORDER BY operation_type ASC')
    .all(propertyId);
  const cashBoxes = db
    .prepare('SELECT id, code, name_ar, name_en, box_type, currency, current_balance, is_active FROM cash_boxes WHERE property_id = ? ORDER BY id ASC')
    .all(propertyId);
  return {
    property,
    settings: {
      half_day_percent: settings.half_day_percent ?? '50',
      fx_stale_hours: settings.fx_stale_hours ?? '24',
      active_currencies: settings.active_currencies ?? '',
      payment_methods_enabled: settings.payment_methods_enabled ?? '',
      fx_auto_refresh_hours: settings.fx_auto_refresh_hours ?? '24',
      onboarding_completed: settings.onboarding_completed ?? '1',
      expense_receipt_threshold: settings.expense_receipt_threshold ?? '',
      expense_receptionist_cap: settings.expense_receptionist_cap ?? ''
    },
    taxPolicy: getTaxPolicy(db, propertyId),
    bookingPolicy: getBookingPolicy(db, propertyId),
    fxPolicy: getFxPolicy(db, propertyId),
    paymentMethods: getEnabledPaymentMethods(db, propertyId),
    approvalRules,
    cashBoxes
  };
}

const PROPERTY_FIELDS = [
  'name_ar', 'name_en', 'currency', 'tax_rate', 'service_charge_rate', 'city_tax_rate',
  'timezone', 'date_format', 'check_in_time', 'check_out_time', 'address', 'phone', 'email', 'tax_number',
  'require_gateway_settlement_for_card', 'enable_separation_of_duties', 'allow_negative_stock',
  'tax_enabled', 'service_charge_enabled', 'city_tax_enabled', 'pos_tax_enabled',
  'deposit_percent', 'deposit_block_checkin', 'cancel_free_days', 'cancel_fee_nights', 'no_show_fee_nights',
  'half_day_checkin_time', 'half_day_checkout_time', 'default_language', 'default_adults', 'default_children',
  'fx_source_primary', 'fx_source_fallback'
] as const;

const KV_FIELDS = ['half_day_percent', 'fx_stale_hours', 'active_currencies', 'payment_methods_enabled', 'fx_auto_refresh_hours', 'onboarding_completed', 'expense_receipt_threshold', 'expense_receptionist_cap'] as const;

function clamp(n: number, min: number, max: number, field: string): number {
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`INVALID_SETTING_${field}`);
  return n;
}

function validateTime(v: string, field: string): string {
  if (!/^\d{2}:\d{2}$/.test(v)) throw new Error(`INVALID_SETTING_${field}`);
  const [h, m] = v.split(':').map(Number);
  if (h > 23 || m > 59) throw new Error(`INVALID_SETTING_${field}`);
  return v;
}

/**
 * Apply a settings update (property columns + KV keys + approval rules).
 * Validates every value; old bookings are untouched — these values only
 * steer future pricing, because stays store their own amounts.
 */
export function updateEffectiveSettings(
  db: DatabaseSync,
  propertyId: number,
  body: Record<string, unknown>,
  user: { id: number; username: string }
) {
  const before = getPropertyRow(db, propertyId);
  const updates: Record<string, unknown> = {};
  for (const f of PROPERTY_FIELDS) {
    if (body[f] === undefined || body[f] === null) continue;
    updates[f] = body[f];
  }
  // --- validation ---
  if (updates.tax_rate !== undefined) updates.tax_rate = clamp(Number(updates.tax_rate), 0, 100, 'tax_rate');
  if (updates.service_charge_rate !== undefined) updates.service_charge_rate = clamp(Number(updates.service_charge_rate), 0, 100, 'service_charge_rate');
  if (updates.city_tax_rate !== undefined) updates.city_tax_rate = clamp(Number(updates.city_tax_rate), 0, 100, 'city_tax_rate');
  if (updates.deposit_percent !== undefined) updates.deposit_percent = clamp(Number(updates.deposit_percent), 0, 100, 'deposit_percent');
  if (updates.cancel_free_days !== undefined) updates.cancel_free_days = clamp(Math.round(Number(updates.cancel_free_days)), 0, 365, 'cancel_free_days');
  if (updates.cancel_fee_nights !== undefined) updates.cancel_fee_nights = clamp(Number(updates.cancel_fee_nights), 0, 30, 'cancel_fee_nights');
  if (updates.no_show_fee_nights !== undefined) updates.no_show_fee_nights = clamp(Number(updates.no_show_fee_nights), 0, 30, 'no_show_fee_nights');
  if (updates.check_in_time !== undefined) updates.check_in_time = validateTime(String(updates.check_in_time), 'check_in_time');
  if (updates.check_out_time !== undefined) updates.check_out_time = validateTime(String(updates.check_out_time), 'check_out_time');
  if (updates.half_day_checkin_time !== undefined) updates.half_day_checkin_time = validateTime(String(updates.half_day_checkin_time), 'half_day_checkin_time');
  if (updates.half_day_checkout_time !== undefined) updates.half_day_checkout_time = validateTime(String(updates.half_day_checkout_time), 'half_day_checkout_time');
  if (updates.default_adults !== undefined) updates.default_adults = clamp(Math.round(Number(updates.default_adults)), 0, 20, 'default_adults');
  if (updates.default_children !== undefined) updates.default_children = clamp(Math.round(Number(updates.default_children)), 0, 20, 'default_children');
  if (updates.currency !== undefined) {
    const c = String(updates.currency).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) throw new Error('INVALID_SETTING_currency');
    updates.currency = c;
  }
  if (updates.fx_source_primary !== undefined && !FX_SOURCES.includes(updates.fx_source_primary as never)) {
    throw new Error('INVALID_SETTING_fx_source_primary');
  }
  if (updates.fx_source_fallback !== undefined && !FX_SOURCES.includes(updates.fx_source_fallback as never)) {
    throw new Error('INVALID_SETTING_fx_source_fallback');
  }
  for (const f of ['tax_enabled', 'service_charge_enabled', 'city_tax_enabled', 'pos_tax_enabled', 'deposit_block_checkin', 'require_gateway_settlement_for_card', 'enable_separation_of_duties', 'allow_negative_stock'] as const) {
    if (updates[f] !== undefined) updates[f] = updates[f] ? 1 : 0;
  }
  // Turning tax off must also zero nothing — the rate stays stored so the
  // hotel can turn it back on without re-typing it. The toggle is the
  // master switch; the rate is only used while the toggle is on.

  const kv: Record<string, string> = {};
  const kvBody = (body.settings ?? {}) as Record<string, unknown>;
  for (const k of KV_FIELDS) {
    const v = kvBody[k] !== undefined ? kvBody[k] : body[k];
    if (v === undefined || v === null) continue;
    kv[k] = String(v);
  }
  if (kv.half_day_percent !== undefined) kv.half_day_percent = String(clamp(Number(kv.half_day_percent), 0, 100, 'half_day_percent'));
  if (kv.fx_stale_hours !== undefined) kv.fx_stale_hours = String(clamp(Number(kv.fx_stale_hours), 1, 720, 'fx_stale_hours'));
  if (kv.fx_auto_refresh_hours !== undefined) kv.fx_auto_refresh_hours = String(clamp(Number(kv.fx_auto_refresh_hours), 1, 720, 'fx_auto_refresh_hours'));
  if (kv.expense_receipt_threshold !== undefined) kv.expense_receipt_threshold = String(clamp(Number(kv.expense_receipt_threshold), 0, 1000000000, 'expense_receipt_threshold'));
  if (kv.expense_receptionist_cap !== undefined) kv.expense_receptionist_cap = String(clamp(Number(kv.expense_receptionist_cap), 0, 1000000000, 'expense_receptionist_cap'));
  if (kv.active_currencies !== undefined) {
    const list = String(kv.active_currencies).split(',').map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c));
    kv.active_currencies = [...new Set(list)].join(',');
  }
  if (kv.payment_methods_enabled !== undefined) {
    const list = JSON.parse(kv.payment_methods_enabled) as string[];
    if (!Array.isArray(list)) throw new Error('INVALID_SETTING_payment_methods_enabled');
    kv.payment_methods_enabled = JSON.stringify(list.filter((m) => (ALL_PAYMENT_METHODS as readonly string[]).includes(m)));
  }

  if (Object.keys(updates).length > 0) {
    const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE properties SET ${sets}, updated_at = datetime('now') WHERE id = ?`).run(
      ...(Object.values(updates) as Array<string | number | null>),
      propertyId
    );
  }
  for (const [k, v] of Object.entries(kv)) {
    setSetting(db, propertyId, k, v, user.id);
  }
  // Approval rules: [{id, min_amount, required_levels, approver_role_code, second_approver_role_code, is_active}]
  const rules = (body.approvalRules ?? body.approval_rules) as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(rules)) {
    for (const r of rules) {
      if (r.id === undefined) continue;
      db.prepare(
        `UPDATE approval_rules SET min_amount = COALESCE(?, min_amount), required_levels = COALESCE(?, required_levels),
           approver_role_code = COALESCE(?, approver_role_code), second_approver_role_code = ?,
           is_active = COALESCE(?, is_active) WHERE id = ? AND property_id = ?`
      ).run(
        r.min_amount !== undefined ? clamp(Number(r.min_amount), 0, 1000000000, 'approval_min_amount') : null,
        r.required_levels !== undefined ? clamp(Math.round(Number(r.required_levels)), 1, 2, 'approval_levels') : null,
        r.approver_role_code !== undefined ? String(r.approver_role_code) : null,
        r.second_approver_role_code !== undefined ? String(r.second_approver_role_code) : null,
        r.is_active !== undefined ? (r.is_active ? 1 : 0) : null,
        Number(r.id),
        propertyId
      );
    }
  }
  const after = getPropertyRow(db, propertyId);
  writeAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'SETTINGS_UPDATED',
    entityType: 'PROPERTY',
    entityId: propertyId,
    before,
    after
  });
  return getEffectiveSettings(db, propertyId);
}
