/**
 * Shared helpers for the employee personal board ("لوحتي") and the
 * public QR check-in page (/check-in?token=...).
 *
 * REAL backend contract (migration 039 — server/services/myBoardService.ts
 * + server/routes/myBoardRoutes.ts, verified by the integrator):
 *   GET  /api/board/me
 *     → { employee: { id, employeeCode, fullName, department, jobTitle, shiftName },
 *         date, arrivals: BoardStayRow[], departures: BoardStayRow[],
 *         counts: { arrivals, departures, collectionsDueToday, collectionsOverdue },
 *         collections: { rows: CollectionRow[], overdueRows, monitor, baseCurrency, date },
 *         attendance: { date, status, checkInAt, checkOutAt, lateMinutes,
 *                       missingCheckout, lastEvent },
 *         absence: { periodMonth, absentDays, absentDates, presentDays,
 *                    paidLeaveDays, unpaidLeaveDays, lateDays, lateMinutesTotal } }
 *     (NO `ok` wrapper, NO `shift`, NO `attendanceToday`, NO `week`.)
 *   GET  /api/board/me/payslip
 *     → { payslip: { run: { id, periodMonth, voucherNumber, status },
 *                    employee: { id, employeeCode, fullName, department, jobTitle },
 *                    line: <payroll_entries row, snake_case>,
 *                    advance: { voucher_number, amount, remaining } | null,
 *                    baseCurrency, deductions: { advance, buffet, absence, late, total },
 *                    salaryVisible: true } }
 *     or 403 { error: 'SALARY_HIDDEN' } / 404 { error: 'NO_PAYSLIP' }.
 *   POST /api/board/me/check-in | /api/board/me/check-out
 *     { latitude, longitude, deviceLabel?, token? }
 *     → 200 { event: <attendance_events row>, employee: { id, fullName, employeeCode },
 *             eventType: 'IN'|'OUT', isDuplicate, distanceM,
 *             geofence: { allowed: true, distanceM, radiusM } }
 *     (NO `ok` wrapper; rejections are HTTP errors with
 *     { error, message, distanceM?, reason? }.)
 *   GET  /api/board/check-in/verify?token=...
 *     → { employee: { name, code } } or 401 { error: 'INVALID_QR' }.
 *   GET  /api/hr/attendance/geofence-attempts?result=DENIED
 *     → { attempts: <geofence_attempts rows, snake_case>, total }.
 *
 * Error codes the backend actually returns (ApiError.code = json.error):
 *   GEOFENCE_DENIED (409, reason NOT_CONFIGURED | OUT_OF_RANGE, distanceM),
 *   INVALID_QR (401 — expired / revoked / wrong version),
 *   ALREADY_CHECKED_IN / NO_OPEN_SESSION (409),
 *   TOKEN_USER_MISMATCH (403), EMPLOYEE_INACTIVE (409),
 *   EMPLOYEE_NOT_LINKED (404), SALARY_HIDDEN (403), NO_PAYSLIP (404).
 *
 * Privacy: the device location is requested ONLY at the moment the
 * employee taps check-in/out, is sent only in that one request, and is
 * never stored anywhere on the client.
 */
import { fmtTime } from './hr';
import { apiFetch, ApiError } from './api';

export type BoardCheckType = 'IN' | 'OUT';

/** One stay row of GET /api/board/me arrivals/departures. */
export interface BoardStayRow {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  phone: string;
  checkInDate: string;
  checkOutDate: string;
  status: string;
  balanceDue: number;
  balanceCurrency: string;
}

/** One collections row (computeCollections) inside GET /api/board/me. */
export interface BoardCollectionRow {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  currency: string;
  dueToday: number;
  overdue: number;
  totalDue: number;
  daysLate: number;
  balanceDue: number;
  checkInDate: string;
  checkOutDate: string;
  payLaterNote: string;
}

export interface BoardMeResponse {
  employee?: { id?: number; employeeCode?: string; fullName?: string; department?: string; jobTitle?: string; shiftName?: string };
  date?: string;
  arrivals?: BoardStayRow[];
  departures?: BoardStayRow[];
  counts?: { arrivals?: number; departures?: number; collectionsDueToday?: number; collectionsOverdue?: number };
  collections?: {
    rows?: BoardCollectionRow[];
    overdueRows?: BoardCollectionRow[];
    monitor?: { expectedToday?: number; collectedToday?: number; remaining?: number; overdueTotal?: number; overdueCount?: number; dueTodayCount?: number };
    baseCurrency?: string;
    date?: string;
  };
  attendance?: {
    date?: string;
    status?: string;
    checkInAt?: string | null;
    checkOutAt?: string | null;
    lateMinutes?: number;
    missingCheckout?: boolean;
    lastEvent?: { id?: number; eventType?: string; eventAt?: string; method?: string } | null;
  };
  absence?: {
    periodMonth?: string;
    absentDays?: number;
    absentDates?: string[];
    presentDays?: number;
    paidLeaveDays?: number;
    unpaidLeaveDays?: number;
    /** NOTE: lateDays is a LIST [{date, minutes}], not a count — rendering it raw crashes React (#31). */
    lateDays?: Array<{ date: string; minutes: number }>;
    lateMinutesTotal?: number;
  };
}

/** payroll_entries row (snake_case) inside GET /api/board/me/payslip. */
export interface BoardPayslipLine {
  period_month?: string;
  payslip_number?: string;
  status?: string;
  base_salary?: number;
  bonuses?: number;
  allowances?: number;
  overtime_amount?: number;
  overtime_hours?: number;
  gross_salary?: number;
  net_salary?: number;
  deductions?: number;
  advance_installment?: number;
  buffet_deduction?: number;
  absence_deduction?: number;
  late_deduction?: number;
  late_minutes?: number;
  absent_days?: number;
  present_days?: number;
  [key: string]: unknown;
}

export interface BoardPayslip {
  run?: { id?: number; periodMonth?: string; voucherNumber?: string; status?: string };
  employee?: { id?: number; employeeCode?: string; fullName?: string; department?: string; jobTitle?: string };
  line?: BoardPayslipLine;
  advance?: { voucher_number?: string; amount?: number; remaining?: number } | null;
  baseCurrency?: string;
  deductions?: { advance?: number; buffet?: number; absence?: number; late?: number; total?: number };
  salaryVisible?: boolean;
}

export interface BoardPayslipResponse {
  payslip?: BoardPayslip;
}

/** One geofence_attempts row (snake_case) from the manager log. */
export interface GeofenceAttempt {
  id?: number;
  employee_id?: number;
  full_name?: string;
  employee_code?: string;
  attempted_at?: string;
  latitude?: number;
  longitude?: number;
  distance_m?: number | null;
  result?: string;
  reason?: string;
  device_label?: string;
  user_agent?: string;
}

// ---- Tolerant field readers ----
export const pick = <T,>(...vals: Array<T | undefined | null>): T | undefined => {
  for (const v of vals) if (v !== undefined && v !== null && v !== '') return v;
  return undefined;
};

export const itemBooking = (i: BoardStayRow | BoardCollectionRow): string => i.bookingNumber || '—';
export const itemGuest = (i: BoardStayRow | BoardCollectionRow): string => i.guestName || '—';
export const itemRoom = (i: BoardStayRow | BoardCollectionRow): string => String(i.roomNumber ?? '—');
/** Amount to collect for a collections row: total due (today + overdue). */
export const itemAmount = (i: BoardCollectionRow): number => Number(i.totalDue ?? 0);

// Cairo wall time (server timestamps are UTC ISO; slicing them raw
// showed punches two hours behind). Same helper as the HR board.
export const fmtClock = (v?: string | null): string => fmtTime(v);

// ---- Geolocation: requested ONLY at the check-in/out moment ----
export function getCurrentPosition(timeoutMs = 15000): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('GEOLOCATION_UNSUPPORTED'));
      return;
    }
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: timeoutMs,
      maximumAge: 0
    });
  });
}

export function geoErrorMessage(e: unknown): string {
  if (e instanceof Error && e.message === 'GEOLOCATION_UNSUPPORTED') {
    return 'متصفحك لا يدعم تحديد الموقع — جرّب متصفحًا آخر.';
  }
  const err = e as GeolocationPositionError | undefined;
  if (err && typeof err.code === 'number') {
    if (err.code === 1) return 'تم رفض إذن الموقع — فعّل الموقع من المتصفح وحاول مجددًا.';
    if (err.code === 2) return 'تعذّر تحديد موقعك — تأكد أن خدمة الموقع مفعّلة وحاول مجددًا.';
    if (err.code === 3) return 'انتهت مهلة تحديد الموقع — حاول مجددًا.';
  }
  return 'تعذّر تحديد موقعك — حاول مجددًا.';
}

export function deviceLabel(): string {
  try {
    return `WEB/${navigator.platform || 'browser'}`;
  } catch {
    return 'WEB';
  }
}

export interface BoardCheckResult {
  event?: { id?: number; event_type?: string; event_at?: string; method?: string };
  employee?: { id?: number; fullName?: string; employeeCode?: string };
  eventType?: 'IN' | 'OUT';
  isDuplicate?: boolean;
  distanceM?: number;
  geofence?: { allowed?: boolean; distanceM?: number; radiusM?: number };
}

/** Read a server rejection out of an ApiError (code = json.error). */
export function readBoardRejection(err: unknown): { code?: string; message?: string; distanceM?: number; reason?: string } {
  if (err instanceof ApiError) {
    const d = (err.data || {}) as Record<string, unknown>;
    return {
      code: err.code || (d.error as string) || undefined,
      message: (d.message as string) || err.message,
      distanceM: (d.distanceM as number) ?? (d.distance_m as number) ?? undefined,
      reason: (d.reason as string) || undefined
    };
  }
  if (err instanceof Error) return { message: err.message };
  return {};
}

/**
 * Never show a raw server error page to the user: Express 404s come
 * back as an HTML document ("<!DOCTYPE html>…Cannot GET /api/…"),
 * which ApiError surfaces verbatim as the message. Anything that
 * looks like HTML (or is absurdly long) becomes a short Arabic
 * "not available yet" line instead.
 */
export function friendlyErrorMessage(err: unknown, fallbackAr: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (!raw || raw.includes('<') || raw.includes('Cannot GET') || raw.length > 200) return fallbackAr;
  // Arabic mode never shows a raw English server/network message:
  // a message with no Arabic letters becomes the Arabic fallback.
  const fallbackIsArabic = /[\u0600-\u06FF]/.test(fallbackAr);
  if (fallbackIsArabic && !/[\u0600-\u06FF]/.test(raw)) return fallbackAr;
  return raw;
}

export function boardRejectionMessage(code: string | undefined, fallback: string, distanceM?: number, reason?: string): string {
  if (code === 'GEOFENCE_DENIED') {
    if (reason === 'NOT_CONFIGURED') return 'موقع الفندق غير مضبوط بعد — راجع الإدارة لتحديد موقع الفندق ونطاق الحضور.';
    return distanceM !== undefined && distanceM !== null
      ? `أنت خارج نطاق الفندق (${Math.round(distanceM)} م) — سجّل حضورك وأنت داخل الفندق.`
      : 'أنت خارج نطاق الفندق — سجّل حضورك وأنت داخل الفندق.';
  }
  if (code === 'INVALID_QR') {
    return 'رابط التسجيل منتهي أو ملغى — اطلب رابطًا جديدًا من الاستقبال.';
  }
  if (code === 'ALREADY_CHECKED_IN') return 'تم تسجيل حضورك بالفعل — سجّل خروجك أولًا قبل تسجيل حضور جديد.';
  if (code === 'NO_OPEN_SESSION') return 'لا يوجد حضور مفتوح لإغلاقه — سجّل حضورك أولًا.';
  if (code === 'TOKEN_USER_MISMATCH') return 'رابط الحضور يخص موظفًا آخر غير حساب الدخول الحالي.';
  if (code === 'EMPLOYEE_INACTIVE') return 'حساب الموظف غير نشط — راجع الإدارة.';
  if (code === 'EMPLOYEE_NOT_LINKED') return 'حساب الدخول غير مرتبط بملف موظف — اطلب من المدير ربط حسابك بملف موظف.';
  return fallback;
}

/** Authenticated check-in/out from "لوحتي" — POST /api/board/me/check-in|check-out. */
export async function postBoardCheck(
  type: BoardCheckType,
  latitude: number,
  longitude: number
): Promise<BoardCheckResult> {
  const path = type === 'IN' ? '/api/board/me/check-in' : '/api/board/me/check-out';
  return apiFetch<BoardCheckResult>(path, {
    method: 'POST',
    idempotent: true,
    body: JSON.stringify({ latitude, longitude, deviceLabel: deviceLabel() })
  });
}

export async function fetchBoardMe(): Promise<BoardMeResponse> {
  return apiFetch<BoardMeResponse>('/api/board/me');
}

export async function fetchBoardPayslip(): Promise<BoardPayslipResponse> {
  return apiFetch<BoardPayslipResponse>('/api/board/me/payslip');
}

/** Manager log: DENIED attempts only (the tab is "out-of-range attempts"). */
export async function fetchGeofenceAttempts(): Promise<GeofenceAttempt[]> {
  const res = await apiFetch<{ attempts?: GeofenceAttempt[]; total?: number }>(
    '/api/hr/attendance/geofence-attempts?result=DENIED'
  );
  return res.attempts || [];
}
