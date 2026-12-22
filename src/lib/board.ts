/**
 * Shared helpers for the employee personal board («لوحتي») — read-only.
 * Attendance comes from the fingerprint device (or manager manual entry);
 * there is no self check-in. Contract: GET /api/board/me +
 * GET /api/board/me/payslip (403 SALARY_HIDDEN / 404 NO_PAYSLIP).
 */
import { fmtTime } from './hr';
import { apiFetch, ApiError } from './api';
import { translateServerMessage } from './errors';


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
    /** Paid days (worked + rest + paid leave), whole month. */
    presentDays?: number;
    workedDays?: number;
    restDays?: number;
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
  if (fallbackIsArabic && !/[\u0600-\u06FF]/.test(raw)) return translateServerMessage(raw) || fallbackAr;
  return raw;
}


export async function fetchBoardMe(): Promise<BoardMeResponse> {
  return apiFetch<BoardMeResponse>('/api/board/me');
}

export async function fetchBoardPayslip(): Promise<BoardPayslipResponse> {
  return apiFetch<BoardPayslipResponse>('/api/board/me/payslip');
}

