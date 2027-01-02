import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog, writeAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getBaseCurrency, getSetting } from './fxService.ts';
import { broadcastEvent } from '../ws.ts';

export type HrError = AccountingError;
export function hrError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

/**
 * UTC 'YYYY-MM-DD HH:MM:SS' — the value SQLite datetime('now') used
 * to produce. Bound as a JS value instead of datetime('now') so the
 * stored format stays byte-identical on both backends.
 */
export function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

/** First day ('YYYY-MM-01') of the month after `periodMonth` ('YYYY-MM'). */
export function nextMonthStart(periodMonth: string): string {
  const [y, m] = periodMonth.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

/** Salaries are visible to HR/manager/accounting preparers — never to hr.view-only callers. */
export function canViewSalaries(user: AuthUser): boolean {
  return (
    user.permissions.includes('hr.employees.manage') ||
    user.permissions.includes('hr.payroll.prepare') ||
    user.permissions.includes('hr.manage')
  );
}

export function isHrManager(user: AuthUser): boolean {
  return user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN';
}

function maskTail(value: unknown): string {
  const s = String(value ?? '').trim();
  if (!s) return s;
  return `••••${s.slice(-4)}`;
}

/**
 * Employee national ID + phone are manager-only. An hr.view caller
 * (non-manager) sees only the last 4 digits — enough to recognise a
 * file, never enough to copy the number. Applied on every employee
 * read path (list, detail, legacy overview).
 */
export function maskEmployeePii<T extends Record<string, unknown>>(row: T, user: AuthUser): T {
  if (isHrManager(user)) return row;
  const copy: Record<string, unknown> = { ...row };
  if ('national_id' in copy) copy.national_id = maskTail(copy.national_id);
  if ('phone' in copy) copy.phone = maskTail(copy.phone);
  copy.pii_masked = true;
  return copy as T;
}

export function stripSalaryFields<T extends Record<string, unknown>>(row: T, user: AuthUser): T {
  const masked = maskEmployeePii(row, user);
  if (canViewSalaries(user)) return masked;
  const copy = { ...masked };
  delete copy.base_salary;
  delete copy.allowances_json;
  delete copy.gross_salary;
  delete copy.net_salary;
  delete copy.allowances;
  delete copy.gross_total;
  delete copy.net_total;
  return copy;
}

// ---------- HR settings (design §3.1; defaults = design defaults) ----------

export interface HrSettings {
  /** Hotel timezone (properties.timezone, Settings → Hotel). HR
   * attendance business day / shift wall times are read in this zone;
   * default Africa/Cairo = previous behaviour exactly. */
  timezone: string;
  payDay: number;
  workdaysPerMonth: number;
  lateGraceMinutes: number;
  /** Manager's choice: apply late deduction at all (default on). */
  lateDeductionEnabled: boolean;
  lateDeductionMode: 'per_minute' | 'per_hour' | 'flat';
  latePerMinute: number;
  latePerHour: number;
  lateFlat: number;
  lateMaxPerDay: number;
  /** null = computed: base / workdaysPerMonth */
  absencePerDay: number | null;
  overtimeEnabled: boolean;
  overtimeRatePerHour: number;
  advanceMaxMonths: number;
  advanceMaxInstallments: number;
  advanceAllowMultiple: boolean;
  /** Earned-days advance cap (Muhammad 2026-12-22), default on. */
  advanceEarnedCapEnabled: boolean;
  advanceEarnedDayDivisor: number;
  duplicateWindowMinutes: number;
  autoCheckoutTime: string;
  buffetSettleDefault: 'payroll' | 'cash';
  shiftStarts: Record<string, string>;
  shiftEnds: Record<string, string>;
  /** Editable shift templates (تطبيق الوردية) keyed by code. */
  shiftTemplates: Record<string, ShiftTemplate>;
  defaultLeavePolicy: LeavePolicy;
  defaultMonthlyLeaveDays: number;
  defaultWeeklyRestDays: number;
  /** Shift coverage pay (الوردية الإضافية): flat amount per covered
   *  shift, or a multiplier of the daily rate (base ÷ workdays).
   *  Default multiplier 1.0 — one extra shift = one extra day pay. */
  extraShiftPayMode: 'multiplier' | 'flat';
  extraShiftMultiplier: number;
  extraShiftFlatAmount: number;
  /** Night differential % on night/سهر hours. Default 0 = off,
   *  nothing changes until management sets it. */
  nightDifferentialPercent: number;
  /** Guardrail flag threshold: worked hours in one day above this
   *  raise a warning (never a block). Default 16. */
  maxDailyHoursFlag: number;
  /** Editable policies (2026-12-21): every attendance/payroll rule
   *  that used to be a hard-coded number. Defaults = old behaviour. */
  minRestHours: number;
  noRestStreakDays: number;
  standardShiftHours: number;
  deviceOpenSessionMaxHours: number;
  devicePushStaleHours: number;
  extraShiftDetectMinHours: number;
  extraShiftWindowBeforeMinutes: number;
  extraShiftWindowAfterMinutes: number;
  defaultRestWeekday: number;
  overtimeThresholdMinutes: number;
  overtimeRoundingMinutes: number;
  earlyDepartureEnabled: boolean;
  earlyDepartureGraceMinutes: number;
  earlyDeparturePerMinute: number;
  earlyDepartureMaxPerDay: number;
  salaryRounding: 'cent' | 'pound' | 'five';
  minWorkedHoursPresent: number;
  riskAbsentThreshold: number;
  riskLateThreshold: number;
  riskHighThreshold: number;
  autoCheckoutMode: 'shift_end' | 'fixed_time';
}

export type LeavePolicy = 'WEEKLY' | 'MONTHLY_DAYS' | 'NONE';

export interface ShiftTemplate {
  code: string;
  labelAr: string;
  start: string;
  end: string;
  /** Split shift (بيني): second period, '' when not split. */
  secondStart: string;
  secondEnd: string;
  graceMinutes: number;
  flexible: boolean;
}

export const SHIFT_CODES = ['MORNING', 'DAY', 'EVENING', 'NIGHT', 'SAHAR', 'SPLIT', 'FLEXIBLE'] as const;
export const SHIFT_LABELS_AR: Record<string, string> = {
  MORNING: 'صباحي', DAY: 'نهاري', EVENING: 'مسائي', NIGHT: 'ليلي',
  SAHAR: 'سهر', SPLIT: 'بيني (مقسوم)', FLEXIBLE: 'غير محدد'
};
export const LEAVE_POLICY_LABELS_AR: Record<string, string> = {
  WEEKLY: 'إجازة أسبوعية', MONTHLY_DAYS: 'عدد أيام في الشهر', NONE: 'بدون إجازة'
};
const SHIFT_DEFAULTS: Record<string, { start: string; end: string; secondStart: string; secondEnd: string }> = {
  MORNING: { start: '08:00', end: '16:00', secondStart: '', secondEnd: '' },
  DAY: { start: '09:00', end: '17:00', secondStart: '', secondEnd: '' },
  EVENING: { start: '16:00', end: '00:00', secondStart: '', secondEnd: '' },
  NIGHT: { start: '22:00', end: '06:00', secondStart: '', secondEnd: '' },
  SAHAR: { start: '00:00', end: '08:00', secondStart: '', secondEnd: '' },
  SPLIT: { start: '08:00', end: '12:00', secondStart: '16:00', secondEnd: '20:00' },
  FLEXIBLE: { start: '', end: '', secondStart: '', secondEnd: '' }
};

export async function getHrSettings(db: Db, propertyId: number): Promise<HrSettings> {
  // QA 2026-12-25 (perf): ONE query for every hr_* setting instead of
  // ~80 single-key getSetting round trips. getHrSettings is called
  // per employee (advance eligibility, payroll, manager summary), so
  // the old shape cost thousands of statements per screen (manager
  // summary: 6,769 statements / 281ms at 64 employees). Same keys,
  // same defaults, same values.
  const settingRows = await db
    .prepare('SELECT setting_key, setting_value FROM hotel_settings WHERE property_id = ?')
    .all(propertyId) as Array<{ setting_key: string; setting_value: string }>;
  const settingMap = new Map(settingRows.map((r) => [r.setting_key, r.setting_value]));
  const getSetting = (_db: Db, _pid: number, key: string, defaultValue: string): Promise<string> =>
    Promise.resolve(settingMap.has(key) ? String(settingMap.get(key)) : defaultValue);
  const num = async (key: string, def: number): Promise<number> => {
    const raw = Number(await getSetting(db, propertyId, key, String(def)));
    return Number.isFinite(raw) ? raw : def;
  };
  const mode = await getSetting(db, propertyId, 'hr_late_deduction_mode', 'per_minute');
  const absenceRaw = (await getSetting(db, propertyId, 'hr_absence_deduction_per_day', '')).trim();
  const absenceNum = absenceRaw === '' ? NaN : Number(absenceRaw);
  const shiftStarts: Record<string, string> = {};
  const shiftEnds: Record<string, string> = {};
  const shiftTemplates: Record<string, ShiftTemplate> = {};
  const globalGrace = await num('hr_late_grace_minutes', 15);
  for (const code of SHIFT_CODES) {
    const d = SHIFT_DEFAULTS[code];
    const start = await getSetting(db, propertyId, `hr_shift_start_${code}`, d.start);
    const end = await getSetting(db, propertyId, `hr_shift_end_${code}`, d.end);
    shiftStarts[code] = start || '08:00';
    shiftEnds[code] = end || '16:00';
    shiftTemplates[code] = {
      code,
      labelAr: SHIFT_LABELS_AR[code],
      start,
      end,
      secondStart: await getSetting(db, propertyId, `hr_shift_start2_${code}`, d.secondStart),
      secondEnd: await getSetting(db, propertyId, `hr_shift_end2_${code}`, d.secondEnd),
      graceMinutes: await num(`hr_shift_grace_${code}`, globalGrace),
      flexible: code === 'FLEXIBLE'
    };
  }
  const defaultPolicyRaw = await getSetting(db, propertyId, 'hr_default_leave_policy', 'WEEKLY');
  const tzRow = await db.prepare('SELECT timezone FROM properties WHERE id = ?').get(propertyId) as { timezone?: string } | undefined;
  return {
    timezone: validTimezone(tzRow?.timezone),
    payDay: Math.min(28, Math.max(1, await num('hr_pay_day', 28))),
    workdaysPerMonth: await num('hr_workdays_per_month', 30) || 30,
    lateGraceMinutes: await num('hr_late_grace_minutes', 15),
    lateDeductionEnabled: await getSetting(db, propertyId, 'hr_late_deduction_enabled', '1') === '1',
    lateDeductionMode: mode === 'per_hour' || mode === 'flat' ? mode : 'per_minute',
    latePerMinute: await num('hr_late_deduction_per_minute', 0.5),
    latePerHour: await num('hr_late_deduction_per_hour', 25),
    lateFlat: await num('hr_late_flat_amount', 50),
    lateMaxPerDay: await num('hr_late_max_per_day', 200),
    absencePerDay: Number.isFinite(absenceNum) && absenceNum > 0 ? absenceNum : null,
    overtimeEnabled: await getSetting(db, propertyId, 'hr_overtime_enabled', '0') === '1',
    overtimeRatePerHour: await num('hr_overtime_rate_per_hour', 30),
    advanceMaxMonths: await num('hr_advance_max_months', 1) || 1,
    advanceMaxInstallments: Math.max(1, await num('hr_advance_max_installments', 3)),
    advanceAllowMultiple: await getSetting(db, propertyId, 'hr_advance_allow_multiple', '0') === '1',
    advanceEarnedCapEnabled: await getSetting(db, propertyId, 'hr_advance_earned_cap_enabled', '1') === '1',
    advanceEarnedDayDivisor: Math.max(1, await num('hr_advance_earned_day_divisor', 30) || 30),
    duplicateWindowMinutes: await num('hr_scan_duplicate_window_minutes', 15),
    autoCheckoutTime: await getSetting(db, propertyId, 'hr_auto_checkout_time', '23:59'),
    buffetSettleDefault: await getSetting(db, propertyId, 'hr_buffet_settle_default', 'payroll') === 'cash' ? 'cash' : 'payroll',
    shiftStarts,
    shiftEnds,
    shiftTemplates,
    defaultLeavePolicy: (['WEEKLY', 'MONTHLY_DAYS', 'NONE'].includes(defaultPolicyRaw) ? defaultPolicyRaw : 'WEEKLY') as LeavePolicy,
    defaultMonthlyLeaveDays: Math.max(0, await num('hr_default_monthly_leave_days', 4)),
    defaultWeeklyRestDays: Math.max(0, Math.min(6, await num('hr_default_weekly_rest_days', 1))),
    extraShiftPayMode: await getSetting(db, propertyId, 'hr_extra_shift_pay_mode', 'multiplier') === 'flat' ? 'flat' : 'multiplier',
    extraShiftMultiplier: Math.max(0, await num('hr_extra_shift_multiplier', 1)),
    extraShiftFlatAmount: Math.max(0, await num('hr_extra_shift_flat_amount', 0)),
    nightDifferentialPercent: Math.max(0, await num('hr_night_differential_percent', 0)),
    maxDailyHoursFlag: Math.max(1, await num('hr_max_daily_hours_flag', 16)),
    minRestHours: Math.max(0, await num('hr_min_rest_hours', 8)),
    noRestStreakDays: Math.max(1, Math.round(await num('hr_no_rest_streak_days', 7))),
    standardShiftHours: Math.max(1, await num('hr_standard_shift_hours', 8)),
    deviceOpenSessionMaxHours: Math.max(1, await num('hr_device_open_session_max_hours', 18)),
    devicePushStaleHours: Math.min(168, Math.max(1, await num('hr_device_push_stale_hours', 26))),
    extraShiftDetectMinHours: Math.max(0, await num('hr_extra_shift_detect_min_hours', 2)),
    extraShiftWindowBeforeMinutes: Math.max(0, await num('hr_extra_shift_window_before_minutes', 45)),
    extraShiftWindowAfterMinutes: Math.max(0, await num('hr_extra_shift_window_after_minutes', 120)),
    defaultRestWeekday: Math.min(6, Math.max(0, Math.round(await num('hr_default_rest_weekday', 5)))),
    overtimeThresholdMinutes: Math.max(0, await num('hr_overtime_threshold_minutes', 0)),
    overtimeRoundingMinutes: Math.max(0, await num('hr_overtime_rounding_minutes', 0)),
    earlyDepartureEnabled: await getSetting(db, propertyId, 'hr_early_departure_enabled', '0') === '1',
    earlyDepartureGraceMinutes: Math.max(0, await num('hr_early_departure_grace_minutes', 15)),
    earlyDeparturePerMinute: Math.max(0, await num('hr_early_departure_per_minute', 0.5)),
    earlyDepartureMaxPerDay: Math.max(0, await num('hr_early_departure_max_per_day', 200)),
    salaryRounding: (['cent', 'pound', 'five'].includes(await getSetting(db, propertyId, 'hr_salary_rounding', 'cent'))
      ? await getSetting(db, propertyId, 'hr_salary_rounding', 'cent') : 'cent') as 'cent' | 'pound' | 'five',
    minWorkedHoursPresent: Math.max(0, await num('hr_min_worked_hours_present', 0)),
    riskAbsentThreshold: Math.max(1, Math.round(await num('hr_risk_absent_threshold', 3))),
    riskLateThreshold: Math.max(1, Math.round(await num('hr_risk_late_threshold', 3))),
    riskHighThreshold: Math.max(1, Math.round(await num('hr_risk_high_threshold', 5))),
    autoCheckoutMode: await getSetting(db, propertyId, 'hr_auto_checkout_mode', 'shift_end') === 'fixed_time' ? 'fixed_time' : 'shift_end'
  };
}

export async function hrSettingsSnapshot(db: Db, propertyId: number): Promise<string> {
  return JSON.stringify(await getHrSettings(db, propertyId));
}

// ---------- date / time helpers (business day = hotel timezone) ----------
// Names keep the historical `cairo*` prefix (many callers); every helper
// takes the hotel timezone from settings (HrSettings.timezone /
// properties.timezone) and defaults to Africa/Cairo, so a hotel that
// never changed it behaves byte-identically to before.

export const DEFAULT_TIMEZONE = 'Africa/Cairo';

/** Valid IANA zone or the Cairo default (a typo in settings must never
 * crash attendance — Intl throws RangeError on unknown zones). */
export function validTimezone(tz: unknown): string {
  const v = String(tz || '').trim();
  if (!v) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: v });
    return v;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export function cairoDateString(when: Date | string, timeZone: string = DEFAULT_TIMEZONE): string {
  const d = typeof when === 'string' ? new Date(when) : when;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: validTimezone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(d);
}

export function cairoTimeString(iso: string, timeZone: string = DEFAULT_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: validTimezone(timeZone), hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date(iso));
}

export function cairoToday(timeZone: string = DEFAULT_TIMEZONE): string {
  return cairoDateString(new Date(), timeZone);
}

export function daysInMonth(periodMonth: string): number {
  const [y, m] = periodMonth.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function monthStart(periodMonth: string): string {
  return `${periodMonth}-01`;
}

export function monthEnd(periodMonth: string): string {
  return `${periodMonth}-${String(daysInMonth(periodMonth)).padStart(2, '0')}`;
}

/** "HH:MM" -> minutes since midnight. */
export function timeToMinutes(hhmm: string): number {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/** Minutes since midnight in the hotel timezone for an ISO timestamp. */
export function cairoMinutesOfDay(iso: string, timeZone: string = DEFAULT_TIMEZONE): number {
  // Naive timestamp = legacy hotel wall time; zoned = UTC instant.
  const naive = String(iso).match(/^\d{4}-\d{2}-\d{2}[T ](\d{2}):(\d{2})/);
  if (naive && !/(Z|[+-]\d{2}:?\d{2})$/.test(String(iso).trim())) {
    return Number(naive[1]) * 60 + Number(naive[2]);
  }
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: validTimezone(timeZone),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(d);
  const [h, m] = parts.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Cairo wall-clock time on a given date -> the UTC instant it means.
 * Egypt observes DST (UTC+3 in summer, UTC+2 in winter), so a fixed
 * +02:00 offset is wrong half the year: derive the offset for that
 * exact date from Intl instead. Used for auto-checkout at shift end
 * and for interpreting naive manual-correction timestamps.
 */
export function cairoWallTimeToUtc(dateStr: string, hhmm: string, timeZone: string = DEFAULT_TIMEZONE): Date {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const mins = timeToMinutes(hhmm);
  const guess = Date.UTC(y, mo - 1, d, Math.floor(mins / 60), mins % 60, 0);
  const tz = validTimezone(timeZone);
  // Offset (wall - UTC) in force at an instant, derived from Intl.
  const offsetAt = (ms: number): number => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(new Date(ms));
    const get = (k: string) => Number(parts.find((x) => x.type === k)?.value || 0);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), 0) - ms;
  };
  // Two passes (QA 2026-12-26): one pass used the offset in force at
  // the UTC guess, which on Egypt's spring-forward day (last Friday
  // of April, 00:00 -> 01:00) sent 00:30 back to 23:30 the PREVIOUS
  // day. The second pass re-derives the offset at the candidate.
  // A wall time inside the skipped hour never occurs: it snaps
  // forward by the gap (00:30 -> 01:30), never into yesterday. An
  // ambiguous fall-back wall time resolves to its second occurrence.
  const first = guess - offsetAt(guess);
  const second = guess - offsetAt(first);
  if (second + offsetAt(second) === guess) return new Date(second);
  return new Date(Math.max(first, second));
}

/**
 * Parse a timestamp; a naive 'YYYY-MM-DDTHH:MM' means Cairo wall time.
 * Strict (QA 2026-12-26): JS Date rolls impossible dates over
 * (2027-02-29T08:00Z -> Mar 1, 2026-04-31 -> May 1), so a punch or
 * correction stamped with a non-existent day silently became
 * attendance on a different day. Impossible date/time -> Invalid Date.
 */
export function parseCairoTimestamp(value: string, timeZone: string = DEFAULT_TIMEZONE): Date {
  const s = String(value || '').trim();
  const naive = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (naive) {
    if (!isValidDateString(naive[1]) || Number(naive[2]) > 23 || Number(naive[3]) > 59 || Number(naive[4] || 0) > 59) {
      return new Date(NaN);
    }
    const d = cairoWallTimeToUtc(naive[1], `${naive[2]}:${naive[3]}`, timeZone);
    if (naive[4]) d.setUTCSeconds(Number(naive[4]));
    return d;
  }
  const zoned = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/i);
  if (zoned) {
    if (!isValidDateString(zoned[1]) || Number(zoned[2]) > 23 || Number(zoned[3]) > 59 || Number(zoned[4] || 0) > 59) {
      return new Date(NaN);
    }
    return new Date(s);
  }
  // Anything else (date-only, free text) is not a punch/correction time.
  return new Date(NaN);
}

export function isValidPeriodMonth(v: string): boolean {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) return false;
  // QA 2027-01-01: 0001-01 passed and a payroll run / month close for
  // year 1 was creatable (9999-12 was caught only by future checks).
  // Same 2000-2100 window as every other date guard (QA31).
  const y = Number(v.slice(0, 4));
  return y >= 2000 && y <= 2100;
}

/** Real calendar date 'YYYY-MM-DD' (2026-02-31 is not a date). */
export function isValidDateString(v: unknown): boolean {
  const s = String(v ?? '');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

/**
 * Half-open UTC window [startSql, endSql) covering one Cairo calendar
 * day (or a span of days), in the house 'YYYY-MM-DD HH:MM:SS' UTC
 * text format that compares correctly on SQLite (stored text) and
 * Postgres (timestamptz under a UTC session). QA 2026-12-26: night
 * audit / reports filtered `date(created_at) = ?`, i.e. the UTC day —
 * a payment at 00:30 Cairo on Jan 1 landed in the Dec 31 close and
 * Dec 31 00:30 Cairo vanished into Dec 30. Business days are Cairo.
 */
export function cairoDayWindowUtc(
  startDate: string,
  endDate: string,
  timeZone: string = DEFAULT_TIMEZONE
): { startSql: string; endSql: string } {
  const sql = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
  const end = new Date(`${endDate}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 1);
  return {
    startSql: sql(cairoWallTimeToUtc(startDate, '00:00', timeZone)),
    endSql: sql(cairoWallTimeToUtc(end.toISOString().slice(0, 10), '00:00', timeZone))
  };
}

// ---------- vouchers ----------

/** Sequential per property per year, MAX+1 (same pattern as expenses EXP-). */
export async function nextHrVoucher(db: Db, propertyId: number, table: string, column: string, prefix: string): Promise<string> {
  // Voucher year is the Cairo year: Jan 1 00:30 Cairo is still Dec 31
  // in UTC, and the sequence must roll with the hotel's calendar.
  const year = Number(cairoToday().slice(0, 4));
  const like = `${prefix}-${year}-%`;
  // Was MAX(CAST(substr(col, length(col)-3) AS INTEGER)): the last 4
  // chars hold the sequence, so read the values and take the max in JS.
  const rows = await db
    .prepare(`SELECT ${column} AS v FROM ${table} WHERE property_id = ? AND lower(${column}) LIKE lower(?)`)
    .all(propertyId, like) as Array<{ v: string }>;
  let mx = 0;
  for (const r of rows) {
    const n = parseInt(String(r.v ?? '').slice(-4), 10);
    if (Number.isFinite(n)) mx = Math.max(mx, n);
  }
  return `${prefix}-${year}-${String(mx + 1).padStart(4, '0')}`;
}

// ---------- employees ----------

export interface EmployeeRow {
  id: number;
  property_id: number;
  employee_code: string;
  user_id: number | null;
  full_name: string;
  department: string;
  job_title: string;
  phone: string;
  hire_date: string;
  base_salary: number;
  shift_name: string;
  is_active: number;
  national_id: string;
  allowances_json: string;
  salary_effective_from: string | null;
  employment_status: string;
  terminated_at: string | null;
  qr_token_version: number;
  default_container_id: number | null;
  device_person_id?: string;
  leave_policy?: string;
  leave_weekly_rest_days?: number;
  leave_rest_weekday?: number;
  leave_rest_rotating?: number;
  leave_monthly_days?: number;
}

export interface ScheduleInput {
  shiftName?: string;
  leavePolicy?: string;
  leaveWeeklyRestDays?: number;
  leaveRestWeekday?: number;
  leaveRestRotating?: boolean;
  leaveMonthlyDays?: number;
  scheduleEffectiveFrom?: string;
}

export function normalizeSchedule(input: ScheduleInput, base?: Partial<EmployeeRow>, settings?: HrSettings) {
  const policyRaw = String(input.leavePolicy ?? base?.leave_policy ?? settings?.defaultLeavePolicy ?? 'WEEKLY').toUpperCase();
  const leavePolicy: LeavePolicy = (['WEEKLY', 'MONTHLY_DAYS', 'NONE'].includes(policyRaw) ? policyRaw : 'WEEKLY') as LeavePolicy;
  const shiftRaw = String(input.shiftName ?? base?.shift_name ?? 'MORNING').toUpperCase();
  return {
    shiftName: (SHIFT_CODES as readonly string[]).includes(shiftRaw) ? shiftRaw : 'MORNING',
    leavePolicy,
    leaveWeeklyRestDays: Math.max(0, Math.min(6, Math.round(Number(input.leaveWeeklyRestDays ?? base?.leave_weekly_rest_days ?? settings?.defaultWeeklyRestDays ?? 1)) || 0)),
    leaveRestWeekday: ((Math.round(Number(input.leaveRestWeekday ?? base?.leave_rest_weekday ?? settings?.defaultRestWeekday ?? 5)) % 7) + 7) % 7,
    leaveRestRotating: input.leaveRestRotating !== undefined ? (input.leaveRestRotating ? 1 : 0) : Number(base?.leave_rest_rotating || 0),
    leaveMonthlyDays: Math.max(0, Math.min(31, Math.round(Number(input.leaveMonthlyDays ?? base?.leave_monthly_days ?? settings?.defaultMonthlyLeaveDays ?? 4)) || 0))
  };
}

export async function recordScheduleHistory(
  db: Db, propertyId: number, employeeId: number,
  sched: ReturnType<typeof normalizeSchedule>, effectiveFrom: string, actorId: number
): Promise<void> {
  await db.prepare(
    `INSERT INTO employee_schedule_history
       (property_id, employee_id, shift_name, leave_policy, leave_weekly_rest_days, leave_rest_weekday, leave_rest_rotating, leave_monthly_days, effective_from, changed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(propertyId, employeeId, sched.shiftName, sched.leavePolicy, sched.leaveWeeklyRestDays,
    sched.leaveRestWeekday, sched.leaveRestRotating, sched.leaveMonthlyDays, effectiveFrom, actorId);
}

export async function getEmployeeOrThrow(db: Db, propertyId: number, employeeId: number): Promise<EmployeeRow> {
  const row = await db.prepare('SELECT * FROM employees WHERE id = ? AND property_id = ?').get(employeeId, propertyId) as EmployeeRow | undefined;
  if (!row) throw hrError('NOT_FOUND', 'الموظف غير موجود', 404);
  return row;
}

export function parseAllowances(json: string | null | undefined): Array<{ key: string; label_ar: string; amount: number }> {
  try {
    const arr = JSON.parse(json || '[]') as Array<{ key?: string; label_ar?: string; amount?: number }>;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((a) => ({ a, amount: a ? parseStrictMoney(a.amount) : null }))
      .filter((x) => x.amount !== null)
      .map((x) => ({ key: String(x.a.key || ''), label_ar: String(x.a.label_ar || ''), amount: x.amount as number }));
  } catch {
    return [];
  }
}

export function allowancesTotal(json: string | null | undefined): number {
  return roundMoney(parseAllowances(json).reduce((s, a) => s + a.amount, 0));
}

async function assertUserLinkFree(db: Db, propertyId: number, userId: number | null, excludeEmployeeId?: number): Promise<void> {
  if (userId === null || userId === undefined) return;
  const user = await db.prepare('SELECT id, full_name FROM users WHERE id = ? AND property_id = ?').get(userId, propertyId) as
    | { id: number; full_name: string }
    | undefined;
  if (!user) throw hrError('USER_NOT_FOUND', 'حساب الدخول غير موجود', 404);
  const other = await db
    .prepare('SELECT id, full_name, employee_code FROM employees WHERE property_id = ? AND user_id = ? AND id != ?')
    .get(propertyId, userId, excludeEmployeeId ?? -1) as { id: number; full_name: string; employee_code: string } | undefined;
  if (other) {
    throw hrError(
      'USER_ALREADY_LINKED',
      `حساب الدخول هذا مرتبط بالفعل بالموظف ${other.full_name} (${other.employee_code}) — لا يمكن ربط حساب واحد بموظفين`,
      409
    );
  }
}

/**
 * Device person number (Hikvision employeeNoString, migration 056):
 * optional, but unique per property when set — two employees sharing
 * one device number would merge their punches into one person.
 */
async function assertDevicePersonFree(
  db: Db, propertyId: number, devicePersonId: string, excludeEmployeeId?: number
): Promise<void> {
  if (!devicePersonId) return;
  // Same 64-char ceiling ingest enforces — a longer number can
  // never match a punch and only bloats the row (QA 2026-12-28).
  if (devicePersonId.length > 64) {
    throw hrError('VALIDATION_ERROR', 'رقم الشخص على جهاز البصمة طويل جدًا — بحد أقصى 64 حرفًا');
  }
  const other = await db
    .prepare('SELECT id, full_name, employee_code FROM employees WHERE property_id = ? AND device_person_id = ? AND id != ?')
    .get(propertyId, devicePersonId, excludeEmployeeId ?? -1) as
    | { id: number; full_name: string; employee_code: string }
    | undefined;
  if (other) {
    throw hrError(
      'DEVICE_PERSON_DUPLICATE',
      `رقم الشخص ${devicePersonId} على جهاز البصمة مرتبط بالفعل بالموظف ${other.full_name} (${other.employee_code}) — لا يمكن ربطه بموظفين`,
      409
    );
  }
}

export async function createEmployee(
  db: Db,
  propertyId: number,
  input: {
    employeeCode: string;
    fullName: string;
    department: string;
    jobTitle: string;
    phone?: string;
    hireDate?: string;
    baseSalary: unknown;
    shiftName?: string;
    nationalId?: string;
    allowances?: Array<{ key: string; label_ar: string; amount: number }>;
    salaryEffectiveFrom?: string | null;
    userId?: number | null;
    defaultContainerId?: number | null;
    devicePersonId?: string;
  } & ScheduleInput,
  actor: AuthUser
): Promise<EmployeeRow> {
  const code = String(input.employeeCode || '').trim();
  const name = String(input.fullName || '').trim();
  if (!code || !name) throw hrError('VALIDATION_ERROR', 'كود الموظف والاسم الكامل مطلوبان');
  const baseSalary = parseStrictMoney(input.baseSalary, { allowZero: true });
  if (baseSalary === null) {
    throw hrError('VALIDATION_ERROR', 'الراتب الأساسي يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط');
  }
  const dup = await db
    .prepare('SELECT id FROM employees WHERE property_id = ? AND employee_code = ?')
    .get(propertyId, code) as { id: number } | undefined;
  if (dup) throw hrError('EMPLOYEE_CODE_DUPLICATE', `كود الموظف ${code} مستخدم بالفعل`, 409);
  const userId = input.userId === undefined || input.userId === null ? null : Number(input.userId);
  await assertUserLinkFree(db, propertyId, userId);
  const devicePersonId = String(input.devicePersonId || '').trim();
  await assertDevicePersonFree(db, propertyId, devicePersonId);
  const allowances = parseAllowances(JSON.stringify(input.allowances || []));
  // QA 2026-12-25: garbage/empty hire dates were stored as-is; an
  // empty hire_date then disabled the device before-hire quarantine
  // (a 1970 punch became attendance). A supplied date must be real.
  if (input.hireDate !== undefined && input.hireDate !== null && input.hireDate !== '' && !isValidDateString(input.hireDate)) {
    throw hrError('VALIDATION_ERROR', 'تاريخ التعيين غير صحيح — اختر تاريخًا حقيقيًا بصيغة سنة-شهر-يوم');
  }
  // Effective-from dates drive salary/schedule history lookups by
  // string comparison: an impossible date (2027-02-29) stored there
  // silently shifts which salary a payroll month picks (QA 2026-12-26).
  for (const eff of [input.salaryEffectiveFrom, input.scheduleEffectiveFrom]) {
    if (eff !== undefined && eff !== null && eff !== '' && !isValidDateString(eff)) {
      throw hrError('VALIDATION_ERROR', 'تاريخ سريان الراتب/الوردية غير صحيح — اختر تاريخًا حقيقيًا بصيغة سنة-شهر-يوم');
    }
  }
  const hireDate = input.hireDate || cairoToday();
  const sched = normalizeSchedule(input, undefined, await getHrSettings(db, propertyId));
  const res = await db
    .prepare(
      `INSERT INTO employees (property_id, employee_code, user_id, full_name, department, job_title, phone, hire_date, base_salary, shift_name, national_id, allowances_json, salary_effective_from, default_container_id, device_person_id, leave_policy, leave_weekly_rest_days, leave_rest_weekday, leave_rest_rotating, leave_monthly_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      propertyId, code, userId, name, String(input.department || ''), String(input.jobTitle || ''),
      String(input.phone || ''), hireDate, baseSalary, sched.shiftName,
      String(input.nationalId || ''), JSON.stringify(allowances),
      input.salaryEffectiveFrom || hireDate,
      input.defaultContainerId ? Number(input.defaultContainerId) : null,
      devicePersonId, sched.leavePolicy, sched.leaveWeeklyRestDays, sched.leaveRestWeekday,
      sched.leaveRestRotating, sched.leaveMonthlyDays
    );
  const id = Number(res.lastInsertRowid);
  await recordScheduleHistory(db, propertyId, id, sched, input.scheduleEffectiveFrom || hireDate, actor.id);
  await db.prepare(
    `INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(propertyId, id, baseSalary, JSON.stringify(allowances), input.salaryEffectiveFrom || hireDate, actor.id, 'تعيين — الراتب الابتدائي');
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_CREATED',
    entityType: 'EMPLOYEE', entityId: id, after: { employeeCode: code, fullName: name, baseSalary }
  });
  broadcastEvent(propertyId, 'EMPLOYEE_CREATED', { employeeId: id });
  return await getEmployeeOrThrow(db, propertyId, id);
}

export async function updateEmployee(
  db: Db,
  propertyId: number,
  employeeId: number,
  input: {
    fullName?: string;
    department?: string;
    jobTitle?: string;
    phone?: string;
    hireDate?: string;
    baseSalary?: unknown;
    shiftName?: string;
    nationalId?: string;
    allowances?: Array<{ key: string; label_ar: string; amount: number }>;
    salaryEffectiveFrom?: string | null;
    userId?: number | null;
    defaultContainerId?: number | null;
    devicePersonId?: string;
    salaryChangeReason?: string;
  } & ScheduleInput,
  actor: AuthUser
): Promise<EmployeeRow> {
  const before = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (input.hireDate !== undefined && !isValidDateString(input.hireDate)) {
    throw hrError('VALIDATION_ERROR', 'تاريخ التعيين غير صحيح — لا يمكن مسحه أو كتابة تاريخ غير حقيقي');
  }
  for (const eff of [input.salaryEffectiveFrom, input.scheduleEffectiveFrom]) {
    if (eff !== undefined && eff !== null && eff !== '' && !isValidDateString(eff)) {
      throw hrError('VALIDATION_ERROR', 'تاريخ سريان الراتب/الوردية غير صحيح — اختر تاريخًا حقيقيًا بصيغة سنة-شهر-يوم');
    }
  }
  if (input.userId !== undefined) {
    const userId = input.userId === null ? null : Number(input.userId);
    await assertUserLinkFree(db, propertyId, userId, employeeId);
  }
  if (input.devicePersonId !== undefined) {
    await assertDevicePersonFree(db, propertyId, String(input.devicePersonId || '').trim(), employeeId);
  }
  const nextBase = input.baseSalary !== undefined ? parseStrictMoney(input.baseSalary, { allowZero: true }) : before.base_salary;
  if (nextBase === null || !Number.isFinite(nextBase) || nextBase < 0) throw hrError('VALIDATION_ERROR', 'الراتب الأساسي يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط');
  const nextAllowancesJson =
    input.allowances !== undefined ? JSON.stringify(parseAllowances(JSON.stringify(input.allowances))) : before.allowances_json;
  const salaryChanged = nextBase !== before.base_salary || nextAllowancesJson !== before.allowances_json;
  const effectiveFrom = input.salaryEffectiveFrom || input.hireDate || cairoToday();
  const sched = normalizeSchedule(input, before);
  const scheduleChanged =
    sched.shiftName !== before.shift_name || sched.leavePolicy !== (before.leave_policy || 'WEEKLY') ||
    sched.leaveWeeklyRestDays !== Number(before.leave_weekly_rest_days ?? 1) ||
    sched.leaveRestWeekday !== Number(before.leave_rest_weekday ?? 5) ||
    sched.leaveRestRotating !== Number(before.leave_rest_rotating || 0) ||
    sched.leaveMonthlyDays !== Number(before.leave_monthly_days ?? 4);
  await db.prepare(
    `UPDATE employees SET
       full_name = ?, department = ?, job_title = ?, phone = ?, hire_date = ?,
       base_salary = ?, shift_name = ?, national_id = ?, allowances_json = ?,
       salary_effective_from = ?, user_id = ?, default_container_id = ?, device_person_id = ?,
       leave_policy = ?, leave_weekly_rest_days = ?, leave_rest_weekday = ?,
       leave_rest_rotating = ?, leave_monthly_days = ?
     WHERE id = ? AND property_id = ?`
  ).run(
    input.fullName !== undefined ? String(input.fullName) : before.full_name,
    input.department !== undefined ? String(input.department) : before.department,
    input.jobTitle !== undefined ? String(input.jobTitle) : before.job_title,
    input.phone !== undefined && !String(input.phone).includes('•') ? String(input.phone) : before.phone,
    input.hireDate !== undefined ? String(input.hireDate) : before.hire_date,
    nextBase,
    sched.shiftName,
    input.nationalId !== undefined && !String(input.nationalId).includes('•') ? String(input.nationalId) : before.national_id,
    nextAllowancesJson,
    salaryChanged ? effectiveFrom : before.salary_effective_from,
    input.userId !== undefined ? (input.userId === null ? null : Number(input.userId)) : before.user_id,
    input.defaultContainerId !== undefined ? (input.defaultContainerId ? Number(input.defaultContainerId) : null) : before.default_container_id,
    input.devicePersonId !== undefined ? String(input.devicePersonId || '').trim() : (before.device_person_id || ''),
    sched.leavePolicy, sched.leaveWeeklyRestDays, sched.leaveRestWeekday,
    sched.leaveRestRotating, sched.leaveMonthlyDays,
    employeeId, propertyId
  );
  if (scheduleChanged) {
    await recordScheduleHistory(db, propertyId, employeeId, sched, input.scheduleEffectiveFrom || cairoToday(), actor.id);
  }
  if (salaryChanged) {
    // A mid-month raise never rewrites past runs: the run uses the
    // salary row effective on the 1st of the month (§1.5).
    await db.prepare(
      `INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(propertyId, employeeId, nextBase, nextAllowancesJson, effectiveFrom, actor.id, input.salaryChangeReason || 'تعديل الراتب/البدلات');
  }
  const after = await getEmployeeOrThrow(db, propertyId, employeeId);
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_UPDATED',
    entityType: 'EMPLOYEE', entityId: employeeId,
    before: { baseSalary: before.base_salary, allowances: before.allowances_json, userId: before.user_id },
    after: { baseSalary: after.base_salary, allowances: after.allowances_json, userId: after.user_id }
  });
  return after;
}

/**
 * Terminate — employment ends, history stays readable, the LOGIN is
 * NOT deactivated (that is a separate explicit admin action on the
 * Users page).
 * Caller owns the transaction.
 */
export async function terminateEmployee(
  db: Db,
  propertyId: number,
  employeeId: number,
  actor: AuthUser,
  reason?: string
): Promise<EmployeeRow> {
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status === 'TERMINATED') {
    throw hrError('INVALID_EMPLOYEE_STATE', `الموظف ${emp.full_name} منتهٍ بالفعل`, 409);
  }
  await db.prepare(
    `UPDATE employees SET employment_status = 'TERMINATED', terminated_at = ?, is_active = false WHERE id = ? AND property_id = ?`
  ).run(nowSql(), employeeId, propertyId);
  const after = await getEmployeeOrThrow(db, propertyId, employeeId);
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_TERMINATED',
    entityType: 'EMPLOYEE', entityId: employeeId, reason: reason || '',
    before: { employmentStatus: emp.employment_status, isActive: emp.is_active },
    after: { employmentStatus: 'TERMINATED', isActive: 0 }
  });
  broadcastEvent(propertyId, 'EMPLOYEE_TERMINATED', { employeeId });
  return after;
}

export async function reactivateEmployee(
  db: Db,
  propertyId: number,
  employeeId: number,
  actor: AuthUser
): Promise<EmployeeRow> {
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status !== 'TERMINATED') {
    throw hrError('INVALID_EMPLOYEE_STATE', `الموظف ${emp.full_name} ليس منتهيًا (${emp.employment_status})`, 409);
  }
  await db.prepare(
    `UPDATE employees SET employment_status = 'ACTIVE', terminated_at = NULL, is_active = true WHERE id = ? AND property_id = ?`
  ).run(employeeId, propertyId);
  const after = await getEmployeeOrThrow(db, propertyId, employeeId);
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_REACTIVATED',
    entityType: 'EMPLOYEE', entityId: employeeId,
    before: { employmentStatus: 'TERMINATED' },
    after: { employmentStatus: 'ACTIVE' }
  });
  return after;
}

/** Salary snapshot effective on a date (the row effective on the 1st of the run month wins). */
export async function salaryOnDate(
  db: Db,
  propertyId: number,
  employeeId: number,
  onDate: string
): Promise<{ baseSalary: number; allowancesJson: string }> {
  const row = await db
    .prepare(
      `SELECT base_salary, allowances_json FROM employee_salary_history
       WHERE property_id = ? AND employee_id = ? AND effective_from <= ?
       ORDER BY effective_from DESC, id DESC LIMIT 1`
    )
    .get(propertyId, employeeId, onDate) as { base_salary: number; allowances_json: string } | undefined;
  if (row) return { baseSalary: roundMoney(Number(row.base_salary)), allowancesJson: row.allowances_json };
  // No row effective yet on that date: the employee was hired after
  // it (mid-month hire, payroll asks for the 1st). The earliest
  // history row is his hire salary — falling back to the CURRENT
  // salary paid a December run at a January raise (QA 2026-12-26:
  // hired Dec 28 at 3000, raised Jan 15 to 4000, Dec run read 4000).
  const earliest = await db
    .prepare(
      `SELECT base_salary, allowances_json FROM employee_salary_history
       WHERE property_id = ? AND employee_id = ?
       ORDER BY effective_from ASC, id ASC LIMIT 1`
    )
    .get(propertyId, employeeId) as { base_salary: number; allowances_json: string } | undefined;
  if (earliest) return { baseSalary: roundMoney(Number(earliest.base_salary)), allowancesJson: earliest.allowances_json };
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  return { baseSalary: roundMoney(Number(emp.base_salary)), allowancesJson: emp.allowances_json || '[]' };
}

/**
 * Batched twin of salaryOnDate (QA 2026-12-26 perf): one grouped
 * history query for the whole team instead of 1-2 per employee
 * inside payroll. `employees` supplies the fallback base salary /
 * allowances exactly as salaryOnDate's employee lookup does.
 */
export async function salaryOnDateBatch(
  db: Db,
  propertyId: number,
  employees: Array<{ id: number; base_salary?: number; allowances_json?: string }>,
  onDate: string
): Promise<Map<number, { baseSalary: number; allowancesJson: string }>> {
  const out = new Map<number, { baseSalary: number; allowancesJson: string }>();
  if (employees.length === 0) return out;
  const ids = employees.map((e) => Number(e.id));
  const rows = await db
    .prepare(
      `SELECT employee_id, base_salary, allowances_json, effective_from, id
       FROM employee_salary_history
       WHERE property_id = ? AND employee_id IN (${ids.map(() => '?').join(',')})
       ORDER BY employee_id ASC, effective_from DESC, id DESC`
    )
    .all(propertyId, ...ids) as Array<{ employee_id: number; base_salary: number; allowances_json: string; effective_from: string }>;
  const firstByEmp = new Map<number, { base_salary: number; allowances_json: string }>();
  const earliestByEmp = new Map<number, { base_salary: number; allowances_json: string }>();
  for (const r of rows) {
    // Rows are newest-first: the last one seen per employee is the
    // earliest history row — the hire salary salaryOnDate falls back
    // to when none is effective yet (mid-month hire; QA 2026-12-26
    // time fix — the current salary would pay December at a January
    // raise).
    earliestByEmp.set(Number(r.employee_id), r);
    if (String(r.effective_from) <= onDate && !firstByEmp.has(Number(r.employee_id))) {
      firstByEmp.set(Number(r.employee_id), r);
    }
  }
  for (const emp of employees) {
    const row = firstByEmp.get(Number(emp.id)) || earliestByEmp.get(Number(emp.id));
    out.set(Number(emp.id), row
      ? { baseSalary: roundMoney(Number(row.base_salary)), allowancesJson: row.allowances_json }
      : { baseSalary: roundMoney(Number(emp.base_salary)), allowancesJson: emp.allowances_json || '[]' });
  }
  return out;
}

// ---------- staff buffet balance (COMPUTED, never stored — §1.6) ----------

/**
 * Same computation as the existing staffBalance() in operationsRoutes:
 * on-account order totals minus recorded staff payments. The payroll
 * run freezes this value into the run line; the live balance stays
 * computed here.
 */
export async function staffBuffetBalance(db: Db, propertyId: number, employeeId: number): Promise<{ total: number; paid: number; remaining: number }> {
  const tot = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
       WHERE property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id = ? AND payment_status = 'CHARGED_TO_ROOM'`
    )
    .get(propertyId, employeeId) as { t: number };
  const paid = await db
    .prepare(`SELECT COALESCE(SUM(amount), 0) AS p FROM staff_buffet_payments WHERE property_id = ? AND employee_id = ?`)
    .get(propertyId, employeeId) as { p: number };
  const total = roundMoney(Number(tot.t || 0));
  const paidAmt = roundMoney(Number(paid.p || 0));
  return { total, paid: paidAmt, remaining: roundMoney(total - paidAmt) };
}

/** Batched twin of staffBuffetBalance (QA 2026-12-26 perf): two
 *  grouped queries for the whole team. Identical figures. */
export async function staffBuffetBalances(
  db: Db,
  propertyId: number,
  employeeIds: number[]
): Promise<Map<number, { total: number; paid: number; remaining: number }>> {
  const out = new Map<number, { total: number; paid: number; remaining: number }>();
  const ids = [...new Set(employeeIds.map(Number).filter((n) => n > 0))];
  for (const id of ids) out.set(id, { total: 0, paid: 0, remaining: 0 });
  if (ids.length === 0) return out;
  const ph = ids.map(() => '?').join(',');
  const totRows = await db
    .prepare(
      `SELECT staff_employee_id AS employee_id, COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
       WHERE property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id IN (${ph}) AND payment_status = 'CHARGED_TO_ROOM'
       GROUP BY staff_employee_id`
    )
    .all(propertyId, ...ids) as Array<{ employee_id: number; t: number }>;
  const paidRows = await db
    .prepare(
      `SELECT employee_id, COALESCE(SUM(amount), 0) AS p FROM staff_buffet_payments
       WHERE property_id = ? AND employee_id IN (${ph}) GROUP BY employee_id`
    )
    .all(propertyId, ...ids) as Array<{ employee_id: number; p: number }>;
  for (const r of totRows) out.get(Number(r.employee_id))!.total = roundMoney(Number(r.t || 0));
  for (const r of paidRows) out.get(Number(r.employee_id))!.paid = roundMoney(Number(r.p || 0));
  for (const v of out.values()) v.remaining = roundMoney(v.total - v.paid);
  return out;
}

export async function pointsTotal(db: Db, propertyId: number, employeeId: number, periodMonth?: string): Promise<number> {
  const row = periodMonth
    ? (await db.prepare(
        `SELECT COALESCE(SUM(points), 0) AS t FROM housekeeping_points_ledger WHERE property_id = ? AND employee_id = ? AND period_day >= ? AND period_day < ?`
      ).get(propertyId, employeeId, monthStart(periodMonth), nextMonthStart(periodMonth)) as { t: number })
    : (await db.prepare(
        `SELECT COALESCE(SUM(points), 0) AS t FROM housekeeping_points_ledger WHERE property_id = ? AND employee_id = ?`
      ).get(propertyId, employeeId) as { t: number });
  return Number(row?.t || 0);
}

// ---------- salary formula (design §3.2 — exact) ----------

export interface SalaryLineInput {
  baseSalary: number;
  allowances: number;
  overtimeHours: number;
  /** Chargeable late minutes per day (already beyond shift start + grace). */
  lateDays: Array<{ minutes: number }>;
  absentDays: number;
  /** Installment due this run (already capped to the advance remaining). */
  advanceInstallment: number;
  /** Open staff buffet balance. */
  buffetBalance: number;
  /** Sum of APPROVED extra shifts (الورديات الإضافية) this month.
   *  Pending/rejected never reach payroll. */
  extraShiftsAmount?: number;
  /** Chargeable early-departure minutes per day (beyond grace). */
  earlyDays?: Array<{ minutes: number }>;
  /** Night differential amount (0 unless the % setting is on). */
  nightDifferentialAmount?: number;
  settings: HrSettings;
}

export interface SalaryLineResult {
  dailyRate: number;
  absenceDeduction: number;
  lateMinutes: number;
  lateDeduction: number;
  earlyDepartureMinutes: number;
  earlyDepartureDeduction: number;
  overtimeAmount: number;
  extraShiftsAmount: number;
  nightDifferentialAmount: number;
  allowances: number;
  gross: number;
  advanceInstallment: number;
  buffetDeduction: number;
  buffetRemaining: number;
  net: number;
}

export function computeSalaryLine(input: SalaryLineInput): SalaryLineResult {
  const s = input.settings;
  const base = roundMoney(input.baseSalary);
  const allowances = roundMoney(input.allowances);
  const dailyRate = roundMoney(base / s.workdaysPerMonth);
  // Absence uses the UNROUNDED daily rate: a rounded daily × absent
  // days can overshoot the base (9500/30 → 316.67 × 30 = 9500.1, so a
  // fully-absent month came out gross −0.1) or leave a phantom 0.1
  // (8500/30 → 283.33 × 30 = 8499.9). Rounding happens once, on the
  // deduction itself, so a fully-absent month deducts exactly the base.
  // An explicit per-day setting (already a money amount) is used as-is.
  const absencePerDay = s.absencePerDay ?? base / s.workdaysPerMonth;
  const absenceDeduction = roundMoney(input.absentDays * absencePerDay);
  const lateMinutes = input.lateDays.reduce((sum, d) => sum + Math.max(0, d.minutes), 0);
  let lateDeduction = 0;
  for (const d of s.lateDeductionEnabled === false ? [] : input.lateDays) {
    const mins = Math.max(0, d.minutes);
    if (mins <= 0) continue;
    let dayAmount = 0;
    if (s.lateDeductionMode === 'per_minute') dayAmount = roundMoney(mins * s.latePerMinute);
    else if (s.lateDeductionMode === 'per_hour') dayAmount = roundMoney(Math.ceil(mins / 60) * s.latePerHour);
    else dayAmount = roundMoney(s.lateFlat);
    lateDeduction = roundMoney(lateDeduction + Math.min(dayAmount, s.lateMaxPerDay));
  }
  let earlyDepartureDeduction = 0;
  const earlyDepartureMinutes = (input.earlyDays ?? []).reduce((sum, d) => sum + Math.max(0, d.minutes), 0);
  if (s.earlyDepartureEnabled) {
    for (const d of input.earlyDays ?? []) {
      const mins = Math.max(0, d.minutes);
      if (mins > 0) earlyDepartureDeduction = roundMoney(earlyDepartureDeduction + Math.min(roundMoney(mins * s.earlyDeparturePerMinute), s.earlyDepartureMaxPerDay));
    }
  }
  const overtimeAmount = s.overtimeEnabled ? roundMoney(input.overtimeHours * s.overtimeRatePerHour) : 0;
  const extraShiftsAmount = roundMoney(Math.max(0, input.extraShiftsAmount ?? 0));
  const nightDifferentialAmount = roundMoney(Math.max(0, input.nightDifferentialAmount ?? 0));
  // Gross never goes below 0: deductions (absence + late) cannot exceed
  // earnings — otherwise the gross = net + advance + buffet identity
  // breaks and the approve guard rightly refuses the run.
  const gross = roundMoney(Math.max(0, base + allowances + overtimeAmount + extraShiftsAmount + nightDifferentialAmount - absenceDeduction - lateDeduction - earlyDepartureDeduction));
  // Deduction order is fixed: advance first, then buffet; net never < 0.
  const advanceInstallment = roundMoney(Math.min(Math.max(0, input.advanceInstallment), Math.max(0, gross)));
  const afterAdvance = roundMoney(gross - advanceInstallment);
  const buffetDeduction = roundMoney(Math.min(Math.max(0, input.buffetBalance), Math.max(0, afterAdvance)));
  let net = roundMoney(Math.max(0, afterAdvance - buffetDeduction));
  // Salary rounding policy: cent (default, old behaviour), whole
  // pound, or nearest 5 — applied once to the final net.
  // QA 2026-12-25: rounding net alone broke the accrual identity
  // gross = net + advance + buffet (1003 -> net 1005), so approval
  // refused the whole run as unbalanced. The rounding difference is
  // employer cost/benefit: gross absorbs it, identity holds exactly.
  const unroundedNet = net;
  if (s.salaryRounding === 'pound') net = Math.round(net);
  else if (s.salaryRounding === 'five') net = Math.round(net / 5) * 5;
  const grossRounded = roundMoney(gross + (net - unroundedNet));
  return {
    dailyRate,
    absenceDeduction,
    lateMinutes,
    lateDeduction,
    earlyDepartureMinutes,
    earlyDepartureDeduction,
    overtimeAmount,
    extraShiftsAmount,
    nightDifferentialAmount,
    allowances,
    gross: grossRounded,
    advanceInstallment,
    buffetDeduction,
    buffetRemaining: roundMoney(Math.max(0, input.buffetBalance - buffetDeduction)),
    net
  };
}

// ---------- employee detail ----------

export async function getEmployeeDetail(db: Db, propertyId: number, employeeId: number, viewer: AuthUser) {
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  const canSee = canViewSalaries(viewer);
  const rawAdvances = await db
    .prepare(`SELECT * FROM employee_advances WHERE property_id = ? AND employee_id = ? ORDER BY id DESC`)
    .all(propertyId, employeeId) as Array<Record<string, unknown>>;
  // Advance amounts are salary money: hr.view-only callers (e.g.
  // reception) see that an advance exists, never how much.
  const advances = canSee ? rawAdvances : rawAdvances.map((a) => ({
    ...a, amount: null, installment_amount: null, remaining: null,
    earned_cap_amount: null, taken_before_amount: null, reason: '', cap_override_reason: ''
  }));
  const salaryHistory = canSee
    ? await db.prepare(`SELECT * FROM employee_salary_history WHERE property_id = ? AND employee_id = ? ORDER BY effective_from DESC, id DESC LIMIT 20`).all(propertyId, employeeId)
    : [];
  const user = emp.user_id
    ? (await db.prepare('SELECT id, username, full_name, is_active FROM users WHERE id = ?').get(emp.user_id) as
        | { id: number; username: string; full_name: string; is_active: number }
        | undefined)
    : null;
  const out: Record<string, unknown> = {
    ...maskEmployeePii(emp as unknown as Record<string, unknown>, viewer),
    user,
    buffetBalance: await staffBuffetBalance(db, propertyId, employeeId),
    pointsTotal: await pointsTotal(db, propertyId, employeeId),
    openAdvances: advances.filter((a) => ['PENDING_APPROVAL', 'APPROVED', 'DISBURSED', 'RECOVERING'].includes((a as { status: string }).status)),
    advances,
    salaryHistory
  };
  if (!canSee) {
    delete out.base_salary;
    delete out.allowances_json;
    delete out.salaryHistory;
  }
  return out;
}

export async function baseCurrencyOf(db: Db, propertyId: number): Promise<string> {
  return await getBaseCurrency(db, propertyId);
}

export async function assertBaseCurrencyContainer(
  db: Db,
  propertyId: number,
  container: { currency: string; name_ar: string }
): Promise<void> {
  const base = await getBaseCurrency(db, propertyId);
  if (String(container.currency || '').toUpperCase() !== base.toUpperCase()) {
    throw hrError(
      'CURRENCY_MISMATCH',
      `لا يمكن صرف مبلغ بالعملة الأساسية (${base}) من حاوية ${container.name_ar} (${container.currency}) — اختر حاوية بالعملة الأساسية`,
      409
    );
  }
}

export async function logHrArabic(
  db: Db,
  params: {
    propertyId: number;
    user: AuthUser;
    action: string;
    entityType: string;
    entityId: number;
    entityLabel?: string;
    messageAr: string;
    reason?: string;
    before?: unknown;
    after?: unknown;
  }
): Promise<void> {
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    entityLabel: params.entityLabel || '',
    messageAr: params.messageAr,
    reason: params.reason || '',
    before: params.before,
    after: params.after
  });
}
