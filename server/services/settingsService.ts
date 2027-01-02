import { isPostgres, type Db } from '../db/database.ts';
import { writeAuditLog } from '../middleware/auth.ts';
import { getActiveCurrencies, getBaseCurrency, getFxStaleHours, getHalfDayPercent, getSetting, setSetting } from './fxService.ts';

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, same as datetime('now')). */
function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}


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

export const ALL_PAYMENT_METHODS = ['CASH', 'CARD', 'WALLET', 'BANK_TRANSFER', 'CORPORATE_AR'] as const;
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
  /** KV `tax_default_on` (default OFF): new booking wizard/edit start
   * with the tax/service box ticked. Only a starting default — the
   * receptionist can untick per booking, and master tax/service
   * switches above still gate whether anything is charged. */
  taxDefaultOn: boolean;
};

export type BookingPolicy = {
  depositPercent: number;
  depositBlockCheckin: boolean;
  cancelFreeDays: number;
  cancelFeeNights: number;
  noShowFeeNights: number;
  halfDayPercent: number;
  /** Extra-bed nightly price in the BASE currency (migration 053).
   * 0 = feature off/hidden until management sets a price. */
  extraBedPrice: number;
  /** Tentative («قيد الانتظار») confirmation deadline (batch C):
   *  hours a tentative booking holds its room before auto-release
   *  (default 24, capped at arrival-day 18:00 Cairo), and how many
   *  hours before the deadline the warning notification fires
   *  (default 4). Snapshotted onto the booking at creation — changing
   *  these never moves an existing deadline. */
  tentativeHoldHours: number;
  tentativeWarningHoursBefore: number;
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

export async function getPropertyRow(db: Db, propertyId: number): Promise<PropertyRow> {
  const row = await db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId) as PropertyRow | undefined;
  if (!row) throw new Error('PROPERTY_NOT_FOUND');
  return row;
}

export async function getTaxPolicy(db: Db, propertyId: number): Promise<TaxPolicy> {
  const p = await getPropertyRow(db, propertyId);
  const taxDefaultOn = await getSetting(db, propertyId, 'tax_default_on', '0') === '1';
  return {
    taxEnabled: bool(p.tax_enabled, false),
    taxRate: num(p.tax_rate, 0),
    serviceEnabled: bool(p.service_charge_enabled, false),
    serviceRate: num(p.service_charge_rate, 0),
    cityTaxEnabled: bool(p.city_tax_enabled, false),
    cityTaxRate: num(p.city_tax_rate, 0),
    posTaxEnabled: bool(p.pos_tax_enabled, false),
    taxDefaultOn
  };
}

export async function getBookingPolicy(db: Db, propertyId: number): Promise<BookingPolicy> {
  const p = await getPropertyRow(db, propertyId);
  const tentative = await getTentativeHoldSettings(db, propertyId);
  return {
    depositPercent: num(p.deposit_percent, 0),
    depositBlockCheckin: bool(p.deposit_block_checkin, true),
    cancelFreeDays: num(p.cancel_free_days, 1),
    cancelFeeNights: num(p.cancel_fee_nights, 1),
    noShowFeeNights: num(p.no_show_fee_nights, 1),
    halfDayPercent: await getHalfDayPercent(db, propertyId),
    extraBedPrice: await getExtraBedPrice(db, propertyId),
    tentativeHoldHours: tentative.holdHours,
    tentativeWarningHoursBefore: tentative.warningHoursBefore,
    halfDayCheckinTime: String(p.half_day_checkin_time || '08:00'),
    halfDayCheckoutTime: String(p.half_day_checkout_time || '18:00'),
    defaultAdults: num(p.default_adults, 2),
    defaultChildren: num(p.default_children, 0),
    checkInTime: String(p.check_in_time || '14:00'),
    checkOutTime: String(p.check_out_time || '12:00')
  };
}

export async function getFxPolicy(db: Db, propertyId: number): Promise<FxPolicy> {
  const p = await getPropertyRow(db, propertyId);
  return {
    primary: String(p.fx_source_primary || 'open.er-api.com'),
    fallback: String(p.fx_source_fallback || 'frankfurter'),
    staleHours: await getFxStaleHours(db, propertyId),
    activeCurrencies: await getActiveCurrencies(db, propertyId),
    baseCurrency: await getBaseCurrency(db, propertyId)
  };
}

/**
 * Sensitive-button policy (GAP §8, program item 8 — Kelany 1's
 * hide-sensitive-buttons-by-default policies, adapted). Four display-
 * only switches, ALL OFF BY DEFAULT: a switch that is off hides its
 * button even from a user who holds the permission; a switch that is
 * on shows the button only to a user who holds the permission.
 * Permissions and audit are untouched — these switches add a display
 * layer on top, they never grant anything. Stored as KV keys in
 * hotel_settings (no migration): '0'/'1'.
 *
 * Button bindings (the only sensitive buttons that exist in v3 today):
 * - show_void_button: the «عكس المعاملة» (Reverse transaction) button
 *   in the approval detail modal — v3's void for a confirmed
 *   transaction (manager-only, audited, SoD intact).
 * - show_hard_delete_button: the «حذف نهائي» button that deletes a
 *   chart-of-accounts account (the only button literally labelled
 *   hard-delete in v3).
 * - show_correct_payment_method_button: the «تصحيح طريقة الدفع»
 *   button in the approval detail modal (manager-only correction).
 * - show_laundry_delete_button: the «حذف» button on a laundry
 *   price-list service. NOTE: v3 has no laundry-ORDER delete button
 *   at all — orders are never deleted by design (they move to the
 *   archive); the price-list service delete is the laundry delete
 *   surface that exists, so the switch gates it.
 */
export const SENSITIVE_BUTTON_KEYS = [
  'show_void_button',
  'show_hard_delete_button',
  'show_correct_payment_method_button',
  'show_laundry_delete_button'
] as const;

export type SensitiveButtonPolicy = {
  showVoid: boolean;
  showHardDelete: boolean;
  showCorrectPaymentMethod: boolean;
  showLaundryDelete: boolean;
};

export const SENSITIVE_BUTTONS_OFF: SensitiveButtonPolicy = {
  showVoid: false,
  showHardDelete: false,
  showCorrectPaymentMethod: false,
  showLaundryDelete: false
};

export async function getSensitiveButtonPolicy(db: Db, propertyId: number): Promise<SensitiveButtonPolicy> {
  return {
    showVoid: await getSetting(db, propertyId, 'show_void_button', '0') === '1',
    showHardDelete: await getSetting(db, propertyId, 'show_hard_delete_button', '0') === '1',
    showCorrectPaymentMethod: await getSetting(db, propertyId, 'show_correct_payment_method_button', '0') === '1',
    showLaundryDelete: await getSetting(db, propertyId, 'show_laundry_delete_button', '0') === '1'
  };
}

export async function getEnabledPaymentMethods(db: Db, propertyId: number): Promise<string[]> {
  const raw = await getSetting(db, propertyId, 'payment_methods_enabled', '');
  if (!raw) return [...ALL_PAYMENT_METHODS];
  try {
    const list = JSON.parse(raw) as string[];
    const kept = list.filter((m) => (ALL_PAYMENT_METHODS as readonly string[]).includes(m));
    return kept.length > 0 ? kept : [...ALL_PAYMENT_METHODS];
  } catch {
    return [...ALL_PAYMENT_METHODS];
  }
}

export async function getOnboardingCompleted(db: Db, propertyId: number): Promise<boolean> {
  return await getSetting(db, propertyId, 'onboarding_completed', '1') === '1';
}

/**
 * Expenses policy (migration: expenses page) — both in the hotel's base
 * currency, never FX-converted. Receipt photo becomes mandatory at or
 * above the threshold; the receptionist cap is the largest single expense
 * a receptionist may record (above it needs a manager).
 */
export async function getExpenseReceiptThreshold(db: Db, propertyId: number): Promise<number | null> {
  // 0 or absent = «بدون حد» (no limit) — see expenseService.
  const raw = Number(await getSetting(db, propertyId, 'expense_receipt_threshold', '0'));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

export async function getExpenseReceptionistCap(db: Db, propertyId: number): Promise<number | null> {
  // 0 or absent = «بدون حد» (no limit) — see expenseService.
  const raw = Number(await getSetting(db, propertyId, 'expense_receptionist_cap', '0'));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * Collection reminder frequency (migration 034) — how many times the
 * reminder window appears, per day or per shift. Management-owned,
 * never hard-coded. Values: 'day1' | 'day2' | 'day3' | 'shift1' |
 * 'shift2'. Default 'day2' (twice per day).
 */
export async function getCollectionReminderFrequencySetting(db: Db, propertyId: number): Promise<string> {
  const raw = (await getSetting(db, propertyId, 'collection_reminder_frequency', 'day2')).trim();
  return /^(day|shift)[123]$/.test(raw) ? raw : 'day2';
}

/**
 * Shifts policy (migration 033) — the drawer float that stays in the
 * front-desk drawer at receive time, in the base currency. Default 0:
 * «استلام الدرج» moves everything to the main treasury. A manager may
 * set e.g. 2,000 later in Settings; the float applies to the base-
 * currency cash container only, never to wallets/bank.
 */
export async function getShiftDrawerFloat(db: Db, propertyId: number): Promise<number> {
  const raw = Number(await getSetting(db, propertyId, 'shift_drawer_float', '0'));
  return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

/**
 * Extra-bed nightly price (migration 053) — base currency, KV setting
 * `extra_bed_price`. Default 0: the feature stays off/hidden until
 * management sets a price in Settings → Booking. The price is
 * snapshotted onto each stay at booking time, so changing it here
 * never rewrites an existing booking.
 */
export async function getExtraBedPrice(db: Db, propertyId: number): Promise<number> {
  const raw = Number(await getSetting(db, propertyId, 'extra_bed_price', '0'));
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/**
 * Tentative confirmation deadline (batch C, Muhammad 2026-12-19) —
 * KV settings `tentative_hold_hours` (default 24) and
 * `tentative_warning_hours_before` (default 4). Whole hours, each
 * >= 1 (no 0/disabled: a tentative booking always has a deadline —
 * that is the point of the feature). The deadline itself is
 * snapshotted onto the booking at creation (capped at arrival-day
 * 18:00 Africa/Cairo); these settings only steer NEW tentative
 * bookings and the warning lead time read by the deadline processor.
 * A stored value outside the sane range falls back to the default
 * rather than breaking booking creation.
 */
export async function getTentativeHoldSettings(
  db: Db,
  propertyId: number
): Promise<{ holdHours: number; warningHoursBefore: number }> {
  const hold = Number(await getSetting(db, propertyId, 'tentative_hold_hours', '24'));
  const warn = Number(await getSetting(db, propertyId, 'tentative_warning_hours_before', '4'));
  return {
    holdHours: Number.isFinite(hold) && hold >= 1 && hold <= 720 ? Math.round(hold) : 24,
    warningHoursBefore: Number.isFinite(warn) && warn >= 1 && warn <= 168 ? Math.round(warn) : 4
  };
}

/** Everything the Settings page needs, in one call. */
export async function getEffectiveSettings(db: Db, propertyId: number) {
  // Four independent reads in parallel (was sequential round-trips).
  const [property, settingRows, approvalRules, cashBoxes] = await Promise.all([
    getPropertyRow(db, propertyId),
    db.prepare('SELECT setting_key, setting_value FROM hotel_settings WHERE property_id = ?')
      .all(propertyId) as Promise<Array<{ setting_key: string; setting_value: string }>>,
    db.prepare('SELECT * FROM approval_rules WHERE property_id = ? ORDER BY operation_type ASC')
      .all(propertyId),
    db.prepare('SELECT id, code, name_ar, name_en, box_type, currency, current_balance, is_active FROM cash_boxes WHERE property_id = ? ORDER BY id ASC')
      .all(propertyId),
  ]);
  const settings: Record<string, string> = {};
  for (const row of settingRows) {
    settings[row.setting_key] = row.setting_value;
  }
  return {
    property,
    settings: {
      half_day_percent: settings.half_day_percent ?? '50',
      extra_bed_price: settings.extra_bed_price ?? '0',
      tentative_hold_hours: settings.tentative_hold_hours ?? '24',
      tentative_warning_hours_before: settings.tentative_warning_hours_before ?? '4',
      fx_stale_hours: settings.fx_stale_hours ?? '24',
      active_currencies: settings.active_currencies ?? '',
      payment_methods_enabled: settings.payment_methods_enabled ?? '',
      fx_auto_refresh_hours: settings.fx_auto_refresh_hours ?? '24',
      onboarding_completed: settings.onboarding_completed ?? '1',
      expense_receipt_threshold: settings.expense_receipt_threshold ?? '0',
      expense_receptionist_cap: settings.expense_receptionist_cap ?? '0',
      tax_default_on: settings.tax_default_on ?? '0',
      collection_reminder_frequency: settings.collection_reminder_frequency ?? 'day2',
      // Pending-aging escalation (program item 17, GAP §17) — two
      // tiers on undecided approvals: tier 1 (default 2 days) reminds
      // the recorder, tier 2 (default 5 days) escalates to the
      // manager. Master switch + per-tier days (0 = that tier off).
      pending_aging_enabled: settings.pending_aging_enabled ?? '1',
      pending_aging_tier1_days: settings.pending_aging_tier1_days ?? '2',
      pending_aging_tier2_days: settings.pending_aging_tier2_days ?? '5',
      hk_points_enabled: settings.hk_points_enabled ?? '1',
      hk_points_checkout_clean: settings.hk_points_checkout_clean ?? '10',
      hk_points_stayover: settings.hk_points_stayover ?? '4',
      hk_points_deep_clean: settings.hk_points_deep_clean ?? '20',
      hk_points_turnover: settings.hk_points_turnover ?? '15',
      hk_points_touch_up: settings.hk_points_touch_up ?? '3',
      hk_points_blocking_bonus: settings.hk_points_blocking_bonus ?? '5',
      hk_points_early_bonus: settings.hk_points_early_bonus ?? '2',
      hk_points_early_minutes: settings.hk_points_early_minutes ?? '30',
      hk_points_score_bonus: settings.hk_points_score_bonus ?? '3',
      hk_points_score_threshold: settings.hk_points_score_threshold ?? '90',
      hk_points_fail_penalty: settings.hk_points_fail_penalty ?? '5',
      hk_points_late_penalty: settings.hk_points_late_penalty ?? '2',
      hk_points_cover_bonus: settings.hk_points_cover_bonus ?? '3',
      hk_inspection_required: settings.hk_inspection_required ?? '1',
      hk_inspection_pass_score: settings.hk_inspection_pass_score ?? '70',
      hk_max_rooms_per_housekeeper_per_shift: settings.hk_max_rooms_per_housekeeper_per_shift ?? '12',
      hk_default_deadline_time: settings.hk_default_deadline_time ?? '14:00',
      hk_sla_minutes_turnover: settings.hk_sla_minutes_turnover ?? '120',
      hk_zones: settings.hk_zones ?? '[]',
      hk_require_clean_for_checkin: settings.hk_require_clean_for_checkin ?? '1',
      // HR rules (migration 037, design §3.1) — read from hotel_settings,
      // never hard-coded. The Settings → HR section reads/writes these.
      hr_pay_day: settings.hr_pay_day ?? '28',
      hr_workdays_per_month: settings.hr_workdays_per_month ?? '30',
      hr_late_grace_minutes: settings.hr_late_grace_minutes ?? '15',
      hr_late_deduction_enabled: settings.hr_late_deduction_enabled ?? '1',
      hr_late_deduction_mode: settings.hr_late_deduction_mode ?? 'per_minute',
      hr_late_deduction_per_minute: settings.hr_late_deduction_per_minute ?? '0.5',
      hr_late_deduction_per_hour: settings.hr_late_deduction_per_hour ?? '25',
      hr_late_flat_amount: settings.hr_late_flat_amount ?? '50',
      hr_late_max_per_day: settings.hr_late_max_per_day ?? '200',
      hr_absence_deduction_per_day: settings.hr_absence_deduction_per_day ?? '',
      hr_overtime_enabled: settings.hr_overtime_enabled ?? '0',
      hr_overtime_rate_per_hour: settings.hr_overtime_rate_per_hour ?? '30',
      hr_advance_max_months: settings.hr_advance_max_months ?? '1',
      hr_advance_max_installments: settings.hr_advance_max_installments ?? '3',
      hr_advance_allow_multiple: settings.hr_advance_allow_multiple ?? '0',
      hr_advance_earned_cap_enabled: settings.hr_advance_earned_cap_enabled ?? '1',
      hr_advance_earned_day_divisor: settings.hr_advance_earned_day_divisor ?? '30',
      hr_scan_duplicate_window_minutes: settings.hr_scan_duplicate_window_minutes ?? '15',
      hr_device_push_stale_hours: settings.hr_device_push_stale_hours ?? '26',
      hr_auto_checkout_time: settings.hr_auto_checkout_time ?? '23:59',
      hr_buffet_settle_default: settings.hr_buffet_settle_default ?? 'payroll',
      hr_shift_start_MORNING: settings.hr_shift_start_MORNING ?? '08:00',
      hr_shift_start_DAY: settings.hr_shift_start_DAY ?? '09:00',
      hr_shift_start_EVENING: settings.hr_shift_start_EVENING ?? '16:00',
      hr_shift_start_NIGHT: settings.hr_shift_start_NIGHT ?? '22:00',
      hr_shift_end_MORNING: settings.hr_shift_end_MORNING ?? '16:00',
      hr_shift_end_DAY: settings.hr_shift_end_DAY ?? '17:00',
      hr_shift_end_EVENING: settings.hr_shift_end_EVENING ?? '00:00',
      hr_shift_end_NIGHT: settings.hr_shift_end_NIGHT ?? '06:00',
      // Shift templates (migration 057) + leave defaults + coverage
      // (migration 058). Without these rows the Settings page reads
      // undefined and its controls look broken.
      hr_shift_start_SAHAR: settings.hr_shift_start_SAHAR ?? '00:00',
      hr_shift_end_SAHAR: settings.hr_shift_end_SAHAR ?? '08:00',
      hr_shift_start_SPLIT: settings.hr_shift_start_SPLIT ?? '08:00',
      hr_shift_end_SPLIT: settings.hr_shift_end_SPLIT ?? '12:00',
      hr_shift_start2_SPLIT: settings.hr_shift_start2_SPLIT ?? '16:00',
      hr_shift_end2_SPLIT: settings.hr_shift_end2_SPLIT ?? '20:00',
      hr_shift_grace_MORNING: settings.hr_shift_grace_MORNING ?? '',
      hr_shift_grace_DAY: settings.hr_shift_grace_DAY ?? '',
      hr_shift_grace_EVENING: settings.hr_shift_grace_EVENING ?? '',
      hr_shift_grace_NIGHT: settings.hr_shift_grace_NIGHT ?? '',
      hr_shift_grace_SAHAR: settings.hr_shift_grace_SAHAR ?? '',
      hr_shift_grace_SPLIT: settings.hr_shift_grace_SPLIT ?? '',
      hr_default_leave_policy: settings.hr_default_leave_policy ?? 'WEEKLY',
      hr_default_monthly_leave_days: settings.hr_default_monthly_leave_days ?? '4',
      hr_default_weekly_rest_days: settings.hr_default_weekly_rest_days ?? '1',
      // الوردية الإضافية: default multiplier 1.0 × daily rate; night
      // differential OFF (0) until management sets it.
      hr_extra_shift_pay_mode: settings.hr_extra_shift_pay_mode ?? 'multiplier',
      hr_extra_shift_multiplier: settings.hr_extra_shift_multiplier ?? '1',
      hr_extra_shift_flat_amount: settings.hr_extra_shift_flat_amount ?? '0',
      hr_night_differential_percent: settings.hr_night_differential_percent ?? '0',
      hr_max_daily_hours_flag: settings.hr_max_daily_hours_flag ?? '16',
      // Editable attendance/payroll policies (2026-12-21).
      hr_min_rest_hours: settings.hr_min_rest_hours ?? '8',
      hr_no_rest_streak_days: settings.hr_no_rest_streak_days ?? '7',
      hr_standard_shift_hours: settings.hr_standard_shift_hours ?? '8',
      hr_device_open_session_max_hours: settings.hr_device_open_session_max_hours ?? '18',
      hr_extra_shift_detect_min_hours: settings.hr_extra_shift_detect_min_hours ?? '2',
      hr_extra_shift_window_before_minutes: settings.hr_extra_shift_window_before_minutes ?? '45',
      hr_extra_shift_window_after_minutes: settings.hr_extra_shift_window_after_minutes ?? '120',
      hr_default_rest_weekday: settings.hr_default_rest_weekday ?? '5',
      hr_overtime_threshold_minutes: settings.hr_overtime_threshold_minutes ?? '0',
      hr_overtime_rounding_minutes: settings.hr_overtime_rounding_minutes ?? '0',
      hr_early_departure_enabled: settings.hr_early_departure_enabled ?? '0',
      hr_early_departure_grace_minutes: settings.hr_early_departure_grace_minutes ?? '15',
      hr_early_departure_per_minute: settings.hr_early_departure_per_minute ?? '0.5',
      hr_early_departure_max_per_day: settings.hr_early_departure_max_per_day ?? '200',
      hr_salary_rounding: settings.hr_salary_rounding ?? 'cent',
      hr_min_worked_hours_present: settings.hr_min_worked_hours_present ?? '0',
      hr_risk_absent_threshold: settings.hr_risk_absent_threshold ?? '3',
      hr_risk_late_threshold: settings.hr_risk_late_threshold ?? '3',
      hr_risk_high_threshold: settings.hr_risk_high_threshold ?? '5',
      hr_auto_checkout_mode: settings.hr_auto_checkout_mode ?? 'shift_end',
      hr_employee_sees_own_salary: settings.hr_employee_sees_own_salary ?? '1',
      // Sensitive-button policy (GAP §8, item 8) — display-only
      // switches, ALL OFF by default. See getSensitiveButtonPolicy.
      show_void_button: settings.show_void_button ?? '0',
      show_hard_delete_button: settings.show_hard_delete_button ?? '0',
      show_correct_payment_method_button: settings.show_correct_payment_method_button ?? '0',
      show_laundry_delete_button: settings.show_laundry_delete_button ?? '0',
      // Automatic backup (migration 068): daily snapshot switch,
      // retention (keep newest N auto backups), Cairo hour.
      backup_auto_enabled: settings.backup_auto_enabled ?? '1',
      backup_retention_count: settings.backup_retention_count ?? '14',
      backup_daily_hour: settings.backup_daily_hour ?? '3'
    },
    taxPolicy: await getTaxPolicy(db, propertyId),
    bookingPolicy: await getBookingPolicy(db, propertyId),
    fxPolicy: await getFxPolicy(db, propertyId),
    paymentMethods: await getEnabledPaymentMethods(db, propertyId),
    approvalRules,
    cashBoxes
  };
}

// Exported for QA allowlist tests (2026-12-28): only these keys may ever be written.
export const PROPERTY_FIELDS = [
  'name_ar', 'name_en', 'currency', 'tax_rate', 'service_charge_rate', 'city_tax_rate',
  'timezone', 'date_format', 'check_in_time', 'check_out_time', 'address', 'phone', 'email', 'tax_number',
  'taxpayer_activity_code', 'branch_id', 'governate', 'region_city', 'street', 'building_number', 'postal_code',
  'require_gateway_settlement_for_card', 'enable_separation_of_duties', 'allow_negative_stock',
  'tax_enabled', 'service_charge_enabled', 'city_tax_enabled', 'pos_tax_enabled',
  'deposit_percent', 'deposit_block_checkin', 'cancel_free_days', 'cancel_fee_nights', 'no_show_fee_nights',
  'half_day_checkin_time', 'half_day_checkout_time', 'default_language', 'default_adults', 'default_children',
  'fx_source_primary', 'fx_source_fallback'
] as const;

export const KV_FIELDS = ['tax_default_on', 'half_day_percent', 'extra_bed_price', 'tentative_hold_hours', 'tentative_warning_hours_before', 'fx_stale_hours', 'active_currencies', 'payment_methods_enabled', 'fx_auto_refresh_hours', 'onboarding_completed', 'expense_receipt_threshold', 'expense_receptionist_cap', 'collection_reminder_frequency',
  // Pending-aging escalation (program item 17, GAP §17) — without
  // these, PUT /api/settings silently drops the keys and the Settings
  // page controls are no-ops.
  'pending_aging_enabled', 'pending_aging_tier1_days', 'pending_aging_tier2_days',
  // Housekeeping points & flow (migration 029) — all values live in
  // hotel_settings, never hard-coded; the Points settings popup saves here.
  'hk_points_enabled', 'hk_points_checkout_clean', 'hk_points_stayover', 'hk_points_deep_clean', 'hk_points_turnover', 'hk_points_touch_up',
  'hk_points_blocking_bonus', 'hk_points_early_bonus', 'hk_points_early_minutes', 'hk_points_score_bonus', 'hk_points_score_threshold',
  'hk_points_fail_penalty', 'hk_points_late_penalty', 'hk_points_cover_bonus', 'hk_inspection_required', 'hk_inspection_pass_score',
  'hk_max_rooms_per_housekeeper_per_shift', 'hk_default_deadline_time', 'hk_sla_minutes_turnover', 'hk_zones', 'hk_require_clean_for_checkin',
  // HR rules (migration 037, design §3.1) — without these, PUT /api/settings
  // silently drops every hr_* key and the Settings → HR section is a no-op.
  'hr_pay_day', 'hr_workdays_per_month', 'hr_late_grace_minutes', 'hr_late_deduction_enabled', 'hr_late_deduction_mode',
  'hr_late_deduction_per_minute', 'hr_late_deduction_per_hour', 'hr_late_flat_amount', 'hr_late_max_per_day',
  'hr_absence_deduction_per_day', 'hr_overtime_enabled', 'hr_overtime_rate_per_hour',
  'hr_advance_max_months', 'hr_advance_max_installments', 'hr_advance_allow_multiple',
  'hr_scan_duplicate_window_minutes', 'hr_device_push_stale_hours', 'hr_auto_checkout_time', 'hr_buffet_settle_default',
  'hr_advance_max_months', 'hr_advance_max_installments', 'hr_advance_allow_multiple', 'hr_advance_earned_cap_enabled', 'hr_advance_earned_day_divisor',
  'hr_buffet_settle_default',
  'hr_shift_start_MORNING', 'hr_shift_start_DAY', 'hr_shift_start_EVENING', 'hr_shift_start_NIGHT',
  'hr_shift_end_MORNING', 'hr_shift_end_DAY', 'hr_shift_end_EVENING', 'hr_shift_end_NIGHT',
  // Shift templates + leave defaults (057) and coverage pay (058) —
  // the Settings page already sent these; without listing them here
  // PUT silently dropped every one.
  'hr_shift_start_SAHAR', 'hr_shift_end_SAHAR', 'hr_shift_start_SPLIT', 'hr_shift_end_SPLIT',
  'hr_shift_start2_SPLIT', 'hr_shift_end2_SPLIT',
  'hr_shift_grace_MORNING', 'hr_shift_grace_DAY', 'hr_shift_grace_EVENING',
  'hr_shift_grace_NIGHT', 'hr_shift_grace_SAHAR', 'hr_shift_grace_SPLIT',
  'hr_default_leave_policy', 'hr_default_monthly_leave_days', 'hr_default_weekly_rest_days',
  'hr_extra_shift_pay_mode', 'hr_extra_shift_multiplier', 'hr_extra_shift_flat_amount',
  'hr_night_differential_percent', 'hr_max_daily_hours_flag',
  'hr_min_rest_hours', 'hr_no_rest_streak_days', 'hr_standard_shift_hours', 'hr_device_open_session_max_hours', 'hr_extra_shift_detect_min_hours', 'hr_extra_shift_window_before_minutes', 'hr_extra_shift_window_after_minutes', 'hr_default_rest_weekday', 'hr_overtime_threshold_minutes', 'hr_overtime_rounding_minutes', 'hr_early_departure_enabled', 'hr_early_departure_grace_minutes', 'hr_early_departure_per_minute', 'hr_early_departure_max_per_day', 'hr_salary_rounding', 'hr_min_worked_hours_present', 'hr_risk_absent_threshold', 'hr_risk_late_threshold', 'hr_risk_high_threshold', 'hr_auto_checkout_mode',
  'hr_employee_sees_own_salary',
  // Sensitive-button policy (GAP §8, item 8) — display-only switches,
  // all off by default; without these, PUT drops them the same way.
  'show_void_button', 'show_hard_delete_button', 'show_correct_payment_method_button', 'show_laundry_delete_button',
  // Automatic backup (migration 068).
  'backup_auto_enabled', 'backup_retention_count', 'backup_daily_hour'] as const;

function clamp(n: number, min: number, max: number, field: string): number {
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`INVALID_SETTING_${field}`);
  return n;
}

/**
 * Strict numeric setting (QA 2026-12-25): tax_rate=true used to store
 * 1% and [14] stored 14% through Number(...). Money/percent settings
 * accept only a plain decimal number/string.
 */
function strictSettingNumber(raw: unknown, min: number, max: number, field: string): number {
  const text = typeof raw === 'string' ? raw.trim() : raw;
  if (typeof text !== 'number' && !(typeof text === 'string' && /^[+-]?\d+(\.\d+)?$/.test(text))) {
    throw new Error(`INVALID_SETTING_${field}`);
  }
  return clamp(Number(text), min, max, field);
}

function validateTime(v: string, field: string): string {
  if (!/^\d{2}:\d{2}$/.test(v)) throw new Error(`INVALID_SETTING_${field}`);
  const [h, m] = v.split(':').map(Number);
  if (h > 23 || m > 59) throw new Error(`INVALID_SETTING_${field}`);
  return v;
}

/**
 * Strict boolean setting (QA27 2026-12-27): `updates[f] ? true : false`
 * turned the string "false" (and [], {}) into ON — a manager/API client
 * sending tax_enabled:"false" silently enabled tax, and
 * enable_separation_of_duties:"false" silently enabled SoD. Only a real
 * boolean, 1/0, or '1'/'0'/'true'/'false' is a switch value.
 */
export function strictSettingBool(raw: unknown, field: string): boolean {
  if (raw === true || raw === 1 || raw === '1' || raw === 'true') return true;
  if (raw === false || raw === 0 || raw === '0' || raw === 'false') return false;
  throw new Error(`INVALID_SETTING_${field}`);
}

/** Bounded plain-text setting: objects/arrays/numbers never become text. */
function strictSettingText(raw: unknown, field: string, max: number, required = false): string {
  if (typeof raw !== 'string') throw new Error(`INVALID_SETTING_${field}`);
  const v = raw.trim();
  if (required && !v) throw new Error(`INVALID_SETTING_${field}`);
  if (v.length > max) throw new Error(`INVALID_SETTING_${field}`);
  return v;
}

/**
 * Apply a settings update (property columns + KV keys + approval rules).
 * Validates every value; old bookings are untouched — these values only
 * steer future pricing, because stays store their own amounts.
 */
export async function updateEffectiveSettings(
  db: Db,
  propertyId: number,
  body: Record<string, unknown>,
  user: { id: number; username: string }
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('INVALID_SETTING_body');
  if (body.settings !== undefined && (typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings))) {
    throw new Error('INVALID_SETTING_settings');
  }
  // QA27: two managers saving paired settings concurrently on Postgres
  // (tentative hold/warning, aging tiers) could each validate against
  // the other's pre-image and land an invalid pair. Lock the property
  // row for the caller's transaction so settings writes serialize.
  if (isPostgres()) {
    await db.prepare('SELECT id FROM properties WHERE id = ? FOR UPDATE').get(propertyId);
  }
  const before = await getPropertyRow(db, propertyId);
  const updates: Record<string, unknown> = {};
  for (const f of PROPERTY_FIELDS) {
    if (body[f] === undefined || body[f] === null) continue;
    updates[f] = body[f];
  }
  // --- validation ---
  if (updates.tax_rate !== undefined) updates.tax_rate = strictSettingNumber(updates.tax_rate, 0, 100, 'tax_rate');
  if (updates.service_charge_rate !== undefined) updates.service_charge_rate = strictSettingNumber(updates.service_charge_rate, 0, 100, 'service_charge_rate');
  if (updates.city_tax_rate !== undefined) updates.city_tax_rate = strictSettingNumber(updates.city_tax_rate, 0, 100, 'city_tax_rate');
  if (updates.deposit_percent !== undefined) updates.deposit_percent = strictSettingNumber(updates.deposit_percent, 0, 100, 'deposit_percent');
  if (updates.cancel_free_days !== undefined) updates.cancel_free_days = Math.round(strictSettingNumber(updates.cancel_free_days, 0, 365, 'cancel_free_days'));
  if (updates.cancel_fee_nights !== undefined) updates.cancel_fee_nights = strictSettingNumber(updates.cancel_fee_nights, 0, 30, 'cancel_fee_nights');
  if (updates.no_show_fee_nights !== undefined) updates.no_show_fee_nights = strictSettingNumber(updates.no_show_fee_nights, 0, 30, 'no_show_fee_nights');
  if (updates.check_in_time !== undefined) updates.check_in_time = validateTime(String(updates.check_in_time), 'check_in_time');
  if (updates.check_out_time !== undefined) updates.check_out_time = validateTime(String(updates.check_out_time), 'check_out_time');
  if (updates.half_day_checkin_time !== undefined) updates.half_day_checkin_time = validateTime(String(updates.half_day_checkin_time), 'half_day_checkin_time');
  if (updates.half_day_checkout_time !== undefined) updates.half_day_checkout_time = validateTime(String(updates.half_day_checkout_time), 'half_day_checkout_time');
  if (updates.default_adults !== undefined) updates.default_adults = Math.round(strictSettingNumber(updates.default_adults, 0, 20, 'default_adults'));
  if (updates.default_children !== undefined) updates.default_children = Math.round(strictSettingNumber(updates.default_children, 0, 20, 'default_children'));
  if (updates.currency !== undefined) {
    if (typeof updates.currency !== 'string') throw new Error('INVALID_SETTING_currency');
    const c = updates.currency.trim().toUpperCase();
    if (!(ALL_CURRENCIES as readonly string[]).includes(c)) throw new Error('INVALID_SETTING_currency');
    updates.currency = c;
    // QA27: the base currency is the unit of every stored amount
    // (bookings, payments, journal, cash boxes). Changing it once any
    // money/activity exists silently re-labels history (EGP 1800
    // becomes USD 1800). Only a property with no activity may change.
    if (c !== String(before.currency || '').toUpperCase()) {
      const activity = await db.prepare(
        `SELECT
           (SELECT COUNT(*) FROM bookings WHERE property_id = ?) +
           (SELECT COUNT(*) FROM payments WHERE property_id = ?) +
           (SELECT COUNT(*) FROM journal_entries WHERE property_id = ?) +
           (SELECT COUNT(*) FROM folio_charges WHERE property_id = ?) +
           (SELECT COUNT(*) FROM pos_orders WHERE property_id = ?) +
           (SELECT COUNT(*) FROM payroll_runs WHERE property_id = ?) AS c`
      ).get(propertyId, propertyId, propertyId, propertyId, propertyId, propertyId) as { c: number };
      if (Number(activity.c || 0) > 0) throw new Error('SETTINGS_CURRENCY_LOCKED');
    }
  }
  if (updates.fx_source_primary !== undefined && !FX_SOURCES.includes(updates.fx_source_primary as never)) {
    throw new Error('INVALID_SETTING_fx_source_primary');
  }
  if (updates.fx_source_fallback !== undefined && !FX_SOURCES.includes(updates.fx_source_fallback as never)) {
    throw new Error('INVALID_SETTING_fx_source_fallback');
  }
  for (const f of ['tax_enabled', 'service_charge_enabled', 'city_tax_enabled', 'pos_tax_enabled', 'deposit_block_checkin', 'require_gateway_settlement_for_card', 'enable_separation_of_duties', 'allow_negative_stock'] as const) {
    if (updates[f] !== undefined) updates[f] = strictSettingBool(updates[f], f);
  }
  // Text identity fields (QA27): bounded strings only — an object used
  // to store "[object Object]", a 500-char name / bogus timezone /
  // script tag landed verbatim and broke screens downstream.
  if (updates.name_ar !== undefined) updates.name_ar = strictSettingText(updates.name_ar, 'name_ar', 200, true);
  if (updates.name_en !== undefined) updates.name_en = strictSettingText(updates.name_en, 'name_en', 200, true);
  for (const f of ['address', 'governate', 'region_city', 'street'] as const) {
    if (updates[f] !== undefined) updates[f] = strictSettingText(updates[f], f, 500);
  }
  for (const f of ['phone', 'tax_number', 'taxpayer_activity_code', 'branch_id', 'building_number', 'postal_code'] as const) {
    if (updates[f] !== undefined) updates[f] = strictSettingText(updates[f], f, 100);
  }
  if (updates.email !== undefined) {
    updates.email = strictSettingText(updates.email, 'email', 200);
    if (updates.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email as string)) {
      throw new Error('INVALID_SETTING_email');
    }
  }
  if (updates.timezone !== undefined) {
    updates.timezone = strictSettingText(updates.timezone, 'timezone', 100, true);
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: updates.timezone as string });
    } catch {
      throw new Error('INVALID_SETTING_timezone');
    }
  }
  if (updates.default_language !== undefined) {
    updates.default_language = strictSettingText(updates.default_language, 'default_language', 10, true);
    if (!['ar', 'en'].includes(updates.default_language as string)) throw new Error('INVALID_SETTING_default_language');
  }
  if (updates.date_format !== undefined) {
    updates.date_format = strictSettingText(updates.date_format, 'date_format', 20, true);
    if (!['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'DD-MM-YYYY'].includes(updates.date_format as string)) {
      throw new Error('INVALID_SETTING_date_format');
    }
  }
  // Turning tax off must also zero nothing — the rate stays stored so the
  // hotel can turn it back on without re-typing it. The toggle is the
  // master switch; the rate is only used while the toggle is on.

  const kv: Record<string, string> = {};
  const kvBody = (body.settings ?? {}) as Record<string, unknown>;
  // QA27: an unknown/misplaced key inside settings (e.g. tax_rate
  // nested there) used to be silently dropped with a 200 — the sender
  // believed it saved. Refuse it by name instead.
  for (const k of Object.keys(kvBody)) {
    if (!(KV_FIELDS as readonly string[]).includes(k)) throw new Error(`INVALID_SETTING_${k}`);
  }
  for (const k of KV_FIELDS) {
    const v = kvBody[k] !== undefined ? kvBody[k] : body[k];
    if (v === undefined || v === null) continue;
    // QA 2026-12-26: String([100]) === '100' and String(true) ===
    // 'true' smuggled deceptive types into money settings. KV values
    // are scalars only (string/number); anything else is refused.
    if (typeof v !== 'string' && typeof v !== 'number') throw new Error(`INVALID_SETTING_${k}`);
    kv[k] = String(v);
  }
  if (kv.tax_default_on !== undefined) {
    const v = String(kv.tax_default_on).trim().toLowerCase();
    if (['1', 'true'].includes(v)) kv.tax_default_on = '1';
    else if (['0', 'false'].includes(v)) kv.tax_default_on = '0';
    else throw new Error('INVALID_SETTING_tax_default_on');
  }
  // QA27: these switches were stored verbatim — hr_late_deduction_enabled
  // "yes" read back as OFF (reader compares === '1'), silently killing
  // late deductions; hk_zones garbage landed as-is. Strict '0'/'1' only.
  for (const k of ['hr_late_deduction_enabled', 'hr_advance_earned_cap_enabled',
    'hk_points_enabled', 'hk_inspection_required', 'hk_require_clean_for_checkin',
    'onboarding_completed']) {
    if (kv[k] !== undefined) {
      const v = String(kv[k]).trim().toLowerCase();
      if (['1', 'true'].includes(v)) kv[k] = '1';
      else if (['0', 'false'].includes(v)) kv[k] = '0';
      else throw new Error(`INVALID_SETTING_${k}`);
    }
  }
  if (kv.hk_zones !== undefined) {
    let zones: unknown;
    try { zones = JSON.parse(kv.hk_zones); } catch { throw new Error('INVALID_SETTING_hk_zones'); }
    if (!Array.isArray(zones) || zones.length > 50 ||
        zones.some((z) => typeof z !== 'string' || z.trim().length === 0 || z.length > 100)) {
      throw new Error('INVALID_SETTING_hk_zones');
    }
    kv.hk_zones = JSON.stringify(zones.map((z) => (z as string).trim()));
  }
  if (kv.half_day_percent !== undefined) kv.half_day_percent = String(strictSettingNumber(kv.half_day_percent, 0, 100, 'half_day_percent'));
  if (kv.extra_bed_price !== undefined) kv.extra_bed_price = String(strictSettingNumber(kv.extra_bed_price, 0, 1000000, 'extra_bed_price'));
  // Tentative deadline (batch C): whole hours, each >= 1 — there is
  // deliberately no 0/disabled value (a tentative booking always
  // expires). The warning must be strictly before the hold ends, or
  // it could never fire in time; judged on the EFFECTIVE pair
  // (stored + incoming), like the pending-aging tiers.
  if (kv.tentative_hold_hours !== undefined) kv.tentative_hold_hours = String(Math.round(strictSettingNumber(kv.tentative_hold_hours, 1, 720, 'tentative_hold_hours')));
  if (kv.tentative_warning_hours_before !== undefined) kv.tentative_warning_hours_before = String(Math.round(strictSettingNumber(kv.tentative_warning_hours_before, 1, 168, 'tentative_warning_hours_before')));
  if (kv.tentative_hold_hours !== undefined || kv.tentative_warning_hours_before !== undefined) {
    const hold = Number(kv.tentative_hold_hours ?? await getSetting(db, propertyId, 'tentative_hold_hours', '24'));
    const warn = Number(kv.tentative_warning_hours_before ?? await getSetting(db, propertyId, 'tentative_warning_hours_before', '4'));
    if (!(warn < hold)) throw new Error('INVALID_SETTING_tentative_warning_hours_before');
  }
  if (kv.fx_stale_hours !== undefined) kv.fx_stale_hours = String(strictSettingNumber(kv.fx_stale_hours, 1, 720, 'fx_stale_hours'));
  if (kv.fx_auto_refresh_hours !== undefined) kv.fx_auto_refresh_hours = String(strictSettingNumber(kv.fx_auto_refresh_hours, 1, 720, 'fx_auto_refresh_hours'));
  // Collection reminder frequency (migration 034): management sets how
  // many times the reminder window appears, per day or per shift.
  if (kv.collection_reminder_frequency !== undefined && !/^(day|shift)[123]$/.test(kv.collection_reminder_frequency)) {
    throw new Error('INVALID_SETTING_collection_reminder_frequency');
  }
  // Pending-aging escalation (program item 17, GAP §17): master
  // switch strictly '0'/'1'; tier days 0..30 whole days (0 = that tier
  // off); when both tiers are on, tier 2 must be strictly later than
  // tier 1 — otherwise the "escalation" would fire before the reminder.
  if (kv.pending_aging_enabled !== undefined) {
    const v = String(kv.pending_aging_enabled).trim().toLowerCase();
    if (['1', 'true'].includes(v)) kv.pending_aging_enabled = '1';
    else if (['0', 'false'].includes(v)) kv.pending_aging_enabled = '0';
    else throw new Error('INVALID_SETTING_pending_aging_enabled');
  }
  if (kv.pending_aging_tier1_days !== undefined) kv.pending_aging_tier1_days = String(Math.round(strictSettingNumber(kv.pending_aging_tier1_days, 0, 30, 'pending_aging_tier1_days')));
  if (kv.pending_aging_tier2_days !== undefined) kv.pending_aging_tier2_days = String(Math.round(strictSettingNumber(kv.pending_aging_tier2_days, 0, 30, 'pending_aging_tier2_days')));
  // Tier order is judged on the EFFECTIVE pair (stored + incoming),
  // not only when both arrive in the same PUT — otherwise setting
  // tier 2 to 1 day while tier 1 is stored as 2 would slip through.
  if (kv.pending_aging_tier1_days !== undefined || kv.pending_aging_tier2_days !== undefined) {
    const t1 = Number(kv.pending_aging_tier1_days ?? await getSetting(db, propertyId, 'pending_aging_tier1_days', '2'));
    const t2 = Number(kv.pending_aging_tier2_days ?? await getSetting(db, propertyId, 'pending_aging_tier2_days', '5'));
    if (t1 > 0 && t2 > 0 && t2 <= t1) throw new Error('INVALID_SETTING_pending_aging_tier2_days');
  }
  // Automatic backup (migration 068): switch strictly '0'/'1',
  // retention 1..365 whole backups, Cairo hour 0..23.
  if (kv.backup_auto_enabled !== undefined) {
    const v = String(kv.backup_auto_enabled).trim().toLowerCase();
    if (['1', 'true'].includes(v)) kv.backup_auto_enabled = '1';
    else if (['0', 'false'].includes(v)) kv.backup_auto_enabled = '0';
    else throw new Error('INVALID_SETTING_backup_auto_enabled');
  }
  if (kv.backup_retention_count !== undefined) kv.backup_retention_count = String(Math.round(strictSettingNumber(kv.backup_retention_count, 1, 365, 'backup_retention_count')));
  if (kv.backup_daily_hour !== undefined) kv.backup_daily_hour = String(Math.round(strictSettingNumber(kv.backup_daily_hour, 0, 23, 'backup_daily_hour')));
  if (kv.expense_receipt_threshold !== undefined) kv.expense_receipt_threshold = String(strictSettingNumber(kv.expense_receipt_threshold, 0, 1000000000, 'expense_receipt_threshold'));
  if (kv.expense_receptionist_cap !== undefined) kv.expense_receptionist_cap = String(strictSettingNumber(kv.expense_receptionist_cap, 0, 1000000000, 'expense_receptionist_cap'));
  // Housekeeping points & flow (migration 029): points are settings, not
  // code — clamp them so a typo cannot award 10,000 points a room.
  for (const k of ['hk_points_checkout_clean', 'hk_points_stayover', 'hk_points_deep_clean', 'hk_points_turnover', 'hk_points_touch_up', 'hk_points_blocking_bonus', 'hk_points_early_bonus', 'hk_points_score_bonus', 'hk_points_fail_penalty', 'hk_points_late_penalty', 'hk_points_cover_bonus']) {
    if (kv[k] !== undefined) kv[k] = String(Math.round(strictSettingNumber(kv[k], 0, 1000, k)));
  }
  if (kv.hk_points_early_minutes !== undefined) kv.hk_points_early_minutes = String(Math.round(strictSettingNumber(kv.hk_points_early_minutes, 0, 1440, 'hk_points_early_minutes')));
  if (kv.hk_points_score_threshold !== undefined) kv.hk_points_score_threshold = String(Math.round(strictSettingNumber(kv.hk_points_score_threshold, 0, 100, 'hk_points_score_threshold')));
  if (kv.hk_inspection_pass_score !== undefined) kv.hk_inspection_pass_score = String(Math.round(strictSettingNumber(kv.hk_inspection_pass_score, 0, 100, 'hk_inspection_pass_score')));
  // HR rules (migration 037, design §3.1) — clamp so a typo cannot break payroll.
  if (kv.hr_pay_day !== undefined) kv.hr_pay_day = String(Math.round(strictSettingNumber(kv.hr_pay_day, 1, 28, 'hr_pay_day')));
  if (kv.hr_workdays_per_month !== undefined) kv.hr_workdays_per_month = String(Math.round(strictSettingNumber(kv.hr_workdays_per_month, 1, 31, 'hr_workdays_per_month')));
  if (kv.hr_late_grace_minutes !== undefined) kv.hr_late_grace_minutes = String(Math.round(strictSettingNumber(kv.hr_late_grace_minutes, 0, 240, 'hr_late_grace_minutes')));
  if (kv.hr_late_deduction_mode !== undefined && !['per_minute', 'per_hour', 'flat'].includes(kv.hr_late_deduction_mode)) throw new Error('INVALID_SETTING_hr_late_deduction_mode');
  if (kv.hr_late_deduction_per_minute !== undefined) kv.hr_late_deduction_per_minute = String(strictSettingNumber(kv.hr_late_deduction_per_minute, 0, 100, 'hr_late_deduction_per_minute'));
  if (kv.hr_late_deduction_per_hour !== undefined) kv.hr_late_deduction_per_hour = String(strictSettingNumber(kv.hr_late_deduction_per_hour, 0, 1000, 'hr_late_deduction_per_hour'));
  if (kv.hr_late_flat_amount !== undefined) kv.hr_late_flat_amount = String(strictSettingNumber(kv.hr_late_flat_amount, 0, 10000, 'hr_late_flat_amount'));
  if (kv.hr_late_max_per_day !== undefined) kv.hr_late_max_per_day = String(strictSettingNumber(kv.hr_late_max_per_day, 0, 10000, 'hr_late_max_per_day'));
  if (kv.hr_absence_deduction_per_day !== undefined && kv.hr_absence_deduction_per_day !== '') kv.hr_absence_deduction_per_day = String(strictSettingNumber(kv.hr_absence_deduction_per_day, 0, 100000, 'hr_absence_deduction_per_day'));
  if (kv.hr_overtime_rate_per_hour !== undefined) kv.hr_overtime_rate_per_hour = String(strictSettingNumber(kv.hr_overtime_rate_per_hour, 0, 1000, 'hr_overtime_rate_per_hour'));
  if (kv.hr_advance_max_months !== undefined) kv.hr_advance_max_months = String(strictSettingNumber(kv.hr_advance_max_months, 0, 12, 'hr_advance_max_months'));
  if (kv.hr_advance_max_installments !== undefined) kv.hr_advance_max_installments = String(Math.round(strictSettingNumber(kv.hr_advance_max_installments, 1, 12, 'hr_advance_max_installments')));
  if (kv.hr_advance_earned_day_divisor !== undefined) kv.hr_advance_earned_day_divisor = String(Math.round(strictSettingNumber(kv.hr_advance_earned_day_divisor, 1, 31, 'hr_advance_earned_day_divisor')));
  if (kv.hr_scan_duplicate_window_minutes !== undefined) kv.hr_scan_duplicate_window_minutes = String(Math.round(strictSettingNumber(kv.hr_scan_duplicate_window_minutes, 0, 60, 'hr_scan_duplicate_window_minutes')));
  if (kv.hr_device_push_stale_hours !== undefined) kv.hr_device_push_stale_hours = String(Math.round(strictSettingNumber(kv.hr_device_push_stale_hours, 1, 168, 'hr_device_push_stale_hours')));
  if (kv.hr_buffet_settle_default !== undefined && !['payroll', 'cash'].includes(kv.hr_buffet_settle_default)) throw new Error('INVALID_SETTING_hr_buffet_settle_default');
  if (kv.hr_auto_checkout_time !== undefined) kv.hr_auto_checkout_time = validateTime(kv.hr_auto_checkout_time, 'hr_auto_checkout_time');
  for (const k of ['hr_shift_start_MORNING', 'hr_shift_start_DAY', 'hr_shift_start_EVENING', 'hr_shift_start_NIGHT', 'hr_shift_end_MORNING', 'hr_shift_end_DAY', 'hr_shift_end_EVENING', 'hr_shift_end_NIGHT', 'hr_shift_start_SAHAR', 'hr_shift_end_SAHAR', 'hr_shift_start_SPLIT', 'hr_shift_end_SPLIT', 'hr_shift_start2_SPLIT', 'hr_shift_end2_SPLIT']) {
    if (kv[k] !== undefined && kv[k] !== '') kv[k] = validateTime(kv[k], k);
  }
  for (const k of ['hr_shift_grace_MORNING', 'hr_shift_grace_DAY', 'hr_shift_grace_EVENING', 'hr_shift_grace_NIGHT', 'hr_shift_grace_SAHAR', 'hr_shift_grace_SPLIT']) {
    if (kv[k] !== undefined && kv[k] !== '') kv[k] = String(Math.round(strictSettingNumber(kv[k], 0, 240, k)));
  }
  if (kv.hr_default_leave_policy !== undefined && !['WEEKLY', 'MONTHLY_DAYS', 'NONE'].includes(kv.hr_default_leave_policy)) throw new Error('INVALID_SETTING_hr_default_leave_policy');
  if (kv.hr_default_monthly_leave_days !== undefined) kv.hr_default_monthly_leave_days = String(Math.round(strictSettingNumber(kv.hr_default_monthly_leave_days, 0, 31, 'hr_default_monthly_leave_days')));
  if (kv.hr_default_weekly_rest_days !== undefined) kv.hr_default_weekly_rest_days = String(Math.round(strictSettingNumber(kv.hr_default_weekly_rest_days, 0, 6, 'hr_default_weekly_rest_days')));
  // Coverage pay (058): multiplier 0..5 (Egypt overtime caps at 200%
  // on rest days — 5 leaves headroom without typo disasters).
  if (kv.hr_extra_shift_pay_mode !== undefined && !['multiplier', 'flat'].includes(kv.hr_extra_shift_pay_mode)) throw new Error('INVALID_SETTING_hr_extra_shift_pay_mode');
  if (kv.hr_extra_shift_multiplier !== undefined) kv.hr_extra_shift_multiplier = String(strictSettingNumber(kv.hr_extra_shift_multiplier, 0, 5, 'hr_extra_shift_multiplier'));
  if (kv.hr_extra_shift_flat_amount !== undefined) kv.hr_extra_shift_flat_amount = String(strictSettingNumber(kv.hr_extra_shift_flat_amount, 0, 100000, 'hr_extra_shift_flat_amount'));
  if (kv.hr_night_differential_percent !== undefined) kv.hr_night_differential_percent = String(strictSettingNumber(kv.hr_night_differential_percent, 0, 100, 'hr_night_differential_percent'));
  if (kv.hr_max_daily_hours_flag !== undefined) kv.hr_max_daily_hours_flag = String(strictSettingNumber(kv.hr_max_daily_hours_flag, 1, 24, 'hr_max_daily_hours_flag'));
  // Editable policies (2026-12-21): clamp every rule so a typo in
  // «سياسات الحضور والمرتبات» cannot break payroll.
  const hrNum = (k: string, min: number, max: number, round = false) => {
    if (kv[k] === undefined) return;
    // QA27: Number('0x10')=16, Number('1e1')=10, Number('')=0 smuggled
    // deceptive text into payroll policy. Plain decimal only.
    const parsed = strictSettingNumber(kv[k], -1000000, 1000000, k);
    kv[k] = String(clamp(round ? Math.round(parsed) : parsed, min, max, k));
  };
  hrNum('hr_min_rest_hours', 0, 24); hrNum('hr_no_rest_streak_days', 1, 31, true);
  hrNum('hr_standard_shift_hours', 1, 24); hrNum('hr_device_open_session_max_hours', 1, 48);
  hrNum('hr_extra_shift_detect_min_hours', 0, 24); hrNum('hr_extra_shift_window_before_minutes', 0, 720, true);
  hrNum('hr_extra_shift_window_after_minutes', 0, 720, true); hrNum('hr_default_rest_weekday', 0, 6, true);
  hrNum('hr_overtime_threshold_minutes', 0, 1440, true); hrNum('hr_overtime_rounding_minutes', 0, 240, true);
  hrNum('hr_early_departure_grace_minutes', 0, 240, true); hrNum('hr_early_departure_per_minute', 0, 100);
  hrNum('hr_early_departure_max_per_day', 0, 10000); hrNum('hr_min_worked_hours_present', 0, 24);
  hrNum('hr_risk_absent_threshold', 1, 31, true); hrNum('hr_risk_late_threshold', 1, 31, true);
  hrNum('hr_risk_high_threshold', 1, 31, true);
  if (kv.hr_salary_rounding !== undefined && !['cent', 'pound', 'five'].includes(kv.hr_salary_rounding)) throw new Error('INVALID_SETTING_hr_salary_rounding');
  if (kv.hr_auto_checkout_mode !== undefined && !['shift_end', 'fixed_time'].includes(kv.hr_auto_checkout_mode)) throw new Error('INVALID_SETTING_hr_auto_checkout_mode');
  for (const k of ['hr_overtime_enabled', 'hr_advance_allow_multiple', 'hr_early_departure_enabled']) {
    if (kv[k] !== undefined) {
      const v = String(kv[k]).trim().toLowerCase();
      if (['1', 'true'].includes(v)) kv[k] = '1';
      else if (['0', 'false'].includes(v)) kv[k] = '0';
      else throw new Error(`INVALID_SETTING_${k}`);
    }
  }
  if (kv.hr_employee_sees_own_salary !== undefined) {
    const v = String(kv.hr_employee_sees_own_salary).trim().toLowerCase();
    if (['1', 'true'].includes(v)) kv.hr_employee_sees_own_salary = '1';
    else if (['0', 'false'].includes(v)) kv.hr_employee_sees_own_salary = '0';
    else throw new Error('INVALID_SETTING_hr_employee_sees_own_salary');
  }
  // Sensitive-button policy (GAP §8, item 8) — strictly '0'/'1'
  // (booleans from the Settings checkboxes are normalised the same
  // way as hr_employee_sees_own_salary above).
  for (const k of SENSITIVE_BUTTON_KEYS) {
    if (kv[k] !== undefined) {
      const v = String(kv[k]).trim().toLowerCase();
      if (['1', 'true'].includes(v)) kv[k] = '1';
      else if (['0', 'false'].includes(v)) kv[k] = '0';
      else throw new Error(`INVALID_SETTING_${k}`);
    }
  }
  if (kv.hk_max_rooms_per_housekeeper_per_shift !== undefined) kv.hk_max_rooms_per_housekeeper_per_shift = String(Math.round(strictSettingNumber(kv.hk_max_rooms_per_housekeeper_per_shift, 1, 100, 'hk_max_rooms')));
  if (kv.hk_sla_minutes_turnover !== undefined) kv.hk_sla_minutes_turnover = String(Math.round(strictSettingNumber(kv.hk_sla_minutes_turnover, 0, 1440, 'hk_sla_minutes_turnover')));
  if (kv.hk_default_deadline_time !== undefined) kv.hk_default_deadline_time = validateTime(kv.hk_default_deadline_time, 'hk_default_deadline_time');
  if (kv.active_currencies !== undefined) {
    // QA27: garbage used to be silently filtered and fake currencies
    // (XXX) accepted; '' stored empty and defaults reappeared. Every
    // entry must be a supported currency and the base must be present.
    const list = String(kv.active_currencies).split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
    const baseCurrency = String(updates.currency ?? before.currency ?? 'EGP').toUpperCase();
    if (list.length === 0 || list.some((c) => !(ALL_CURRENCIES as readonly string[]).includes(c)) ||
        !list.includes(baseCurrency)) {
      throw new Error('INVALID_SETTING_active_currencies');
    }
    kv.active_currencies = [...new Set(list)].join(',');
  }
  if (kv.payment_methods_enabled !== undefined) {
    // QA27: '[]' stored empty and getEnabledPaymentMethods fell back to
    // ALL methods — disabling everything re-enabled everything. At
    // least one real method, nothing else.
    let list: unknown;
    try { list = JSON.parse(kv.payment_methods_enabled); } catch {
      throw new Error('INVALID_SETTING_payment_methods_enabled');
    }
    if (!Array.isArray(list) || list.length === 0 ||
        list.some((m) => typeof m !== 'string' || !(ALL_PAYMENT_METHODS as readonly string[]).includes(m))) {
      throw new Error('INVALID_SETTING_payment_methods_enabled');
    }
    kv.payment_methods_enabled = JSON.stringify([...new Set(list as string[])]);
  }

  // Approval rules are validated BEFORE any write (QA27): a bogus role
  // used to land after property/KV writes and rely on the caller's
  // transaction to roll back; an omitted second_approver_role_code was
  // written as NULL, silently downgrading two-level approvals to one
  // pair of eyes. Omitted = keep; explicit null/'' = clear.
  type ValidatedRule = {
    id: number; minAmount: number | null; requiredLevels: number | null;
    approverRole: string | null; secondRole: string | null | undefined; isActive: boolean | null;
  };
  const validatedRules: ValidatedRule[] = [];
  const rulesRaw = body.approvalRules ?? body.approval_rules;
  if (rulesRaw !== undefined) {
    if (!Array.isArray(rulesRaw)) throw new Error('INVALID_SETTING_approvalRules');
    const seenIds = new Set<number>();
    for (const r of rulesRaw as Array<Record<string, unknown>>) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('INVALID_SETTING_approvalRules');
      const id = strictSettingNumber(r.id, 1, Number.MAX_SAFE_INTEGER, 'approval_rule_id');
      if (!Number.isInteger(id) || seenIds.has(id)) throw new Error('INVALID_SETTING_approval_rule_id');
      seenIds.add(id);
      const existing = await db.prepare('SELECT id FROM approval_rules WHERE id = ? AND property_id = ?')
        .get(id, propertyId) as { id: number } | undefined;
      if (!existing) throw new Error('INVALID_SETTING_approval_rule_id');
      const roleOf = async (raw: unknown, field: string): Promise<string> => {
        if (typeof raw !== 'string' || !raw.trim()) throw new Error(`INVALID_SETTING_${field}`);
        const code = raw.trim();
        const role = await db.prepare('SELECT id FROM roles WHERE code = ?').get(code) as { id: number } | undefined;
        if (!role) throw new Error(`INVALID_SETTING_${field}`);
        return code;
      };
      validatedRules.push({
        id,
        minAmount: r.min_amount !== undefined ? strictSettingNumber(r.min_amount, 0, 1000000000, 'approval_min_amount') : null,
        requiredLevels: r.required_levels !== undefined
          ? Math.round(strictSettingNumber(r.required_levels, 1, 2, 'approval_levels')) : null,
        approverRole: r.approver_role_code !== undefined ? await roleOf(r.approver_role_code, 'approver_role_code') : null,
        secondRole: r.second_approver_role_code === undefined
          ? undefined
          : (r.second_approver_role_code === null || r.second_approver_role_code === ''
              ? null
              : await roleOf(r.second_approver_role_code, 'second_approver_role_code')),
        isActive: r.is_active !== undefined ? strictSettingBool(r.is_active, 'approval_is_active') : null
      });
    }
  }

  if (Object.keys(updates).length > 0) {
    const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    await db.prepare(`UPDATE properties SET ${sets}, updated_at = ? WHERE id = ?`).run(
      ...(Object.values(updates) as Array<string | number | null>),
      nowSql(),
      propertyId
    );
  }
  const kvBefore: Record<string, string> = {};
  for (const k of Object.keys(kv)) kvBefore[k] = await getSetting(db, propertyId, k, '');
  for (const [k, v] of Object.entries(kv)) {
    await setSetting(db, propertyId, k, v, user.id);
  }
  for (const r of validatedRules) {
    if (r.secondRole === undefined) {
      await db.prepare(
        `UPDATE approval_rules SET min_amount = COALESCE(?, min_amount), required_levels = COALESCE(?, required_levels),
           approver_role_code = COALESCE(?, approver_role_code),
           is_active = COALESCE(?, is_active) WHERE id = ? AND property_id = ?`
      ).run(r.minAmount, r.requiredLevels, r.approverRole, r.isActive, r.id, propertyId);
    } else {
      await db.prepare(
        `UPDATE approval_rules SET min_amount = COALESCE(?, min_amount), required_levels = COALESCE(?, required_levels),
           approver_role_code = COALESCE(?, approver_role_code), second_approver_role_code = ?,
           is_active = COALESCE(?, is_active) WHERE id = ? AND property_id = ?`
      ).run(r.minAmount, r.requiredLevels, r.approverRole, r.secondRole, r.isActive, r.id, propertyId);
    }
  }
  const after = await getPropertyRow(db, propertyId);
  await writeAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'SETTINGS_UPDATED',
    entityType: 'PROPERTY',
    entityId: propertyId,
    before: { ...before, settings: kvBefore },
    after: { ...after, settings: kv }
  });
  return await getEffectiveSettings(db, propertyId);
}
