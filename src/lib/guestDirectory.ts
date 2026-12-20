/**
 * Guest directory pagination / filters / money aggregation (Batch C,
 * approved 2026-12-20).
 *
 * The directory used to cap silently at 100 guests: guest #101 simply
 * did not exist for reception. Now the server paginates and filters,
 * returns the honest filtered `total`, and the weak reception device
 * only ever receives one page. Arabic search normalization stays in
 * guestSearch.ts (identical on SQLite and Postgres because matching
 * runs in JS); this module is the pure filter/page/money arithmetic
 * shared by the server route and the unit tests.
 */

import type { GuestDocStatus, GuestDocStatusFilter } from './guestDocStatus.ts';

export interface GuestDirectoryFilters {
  docStatus: GuestDocStatusFilter;
  vipOnly: boolean;
  blacklistOnly: boolean;
  residentOnly: boolean;
}

export interface GuestDirectoryRowLike {
  vip_level?: string | null;
  is_blacklisted?: number | boolean | null;
  doc_status?: GuestDocStatus | string | null;
  is_resident?: number | boolean | null;
}

export function isVipGuest(row: GuestDirectoryRowLike): boolean {
  const v = String(row.vip_level || 'STANDARD').toUpperCase();
  return v !== '' && v !== 'STANDARD';
}

export function isBlacklistedGuest(row: GuestDirectoryRowLike): boolean {
  return row.is_blacklisted === true || Number(row.is_blacklisted || 0) === 1;
}

export function isResidentGuest(row: GuestDirectoryRowLike): boolean {
  return row.is_resident === true || Number(row.is_resident || 0) === 1;
}

/** All active filters must hold at once (combinable with search). */
export function matchesGuestDirectoryFilters(
  row: GuestDirectoryRowLike,
  filters: GuestDirectoryFilters
): boolean {
  if (filters.docStatus !== 'ALL' && (row.doc_status ?? 'NO_DOC') !== filters.docStatus) return false;
  if (filters.vipOnly && !isVipGuest(row)) return false;
  if (filters.blacklistOnly && !isBlacklistedGuest(row)) return false;
  if (filters.residentOnly && !isResidentGuest(row)) return false;
  return true;
}

export interface GuestDirectoryCounts {
  all: number;
  vip: number;
  blacklist: number;
  resident: number;
  hasDoc: number;
  noDoc: number;
  needsReview: number;
}

/**
 * Honest counts over the search-matched set BEFORE the doc/VIP/
 * blacklist/resident filters, so each filter chip shows exactly how
 * many guests it would keep for the current search.
 */
export function countGuestDirectory(rows: GuestDirectoryRowLike[]): GuestDirectoryCounts {
  const counts: GuestDirectoryCounts = {
    all: rows.length, vip: 0, blacklist: 0, resident: 0, hasDoc: 0, noDoc: 0, needsReview: 0
  };
  for (const r of rows) {
    if (isVipGuest(r)) counts.vip += 1;
    if (isBlacklistedGuest(r)) counts.blacklist += 1;
    if (isResidentGuest(r)) counts.resident += 1;
    if (r.doc_status === 'HAS_DOC') counts.hasDoc += 1;
    else if (r.doc_status === 'NEEDS_REVIEW') counts.needsReview += 1;
    else counts.noDoc += 1;
  }
  return counts;
}

export interface GuestPage<T> {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  rows: T[];
}

/**
 * One page of an already filtered, stably ordered list. A page past
 * the end clamps to the last page (never an empty page while guests
 * exist); perPage is clamped to 1..100 per REQUEST — the directory
 * itself has no cap, every guest is reachable by paging.
 */
export function paginateGuestDirectory<T>(rows: T[], pageRaw: unknown, perPageRaw: unknown): GuestPage<T> {
  const perPage = Math.min(100, Math.max(1, Math.floor(Number(perPageRaw)) || 25));
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(totalPages, Math.max(1, Math.floor(Number(pageRaw)) || 1));
  return { page, perPage, total, totalPages, rows: rows.slice((page - 1) * perPage, page * perPage) };
}

/** Parse a boolean query flag: 1/true/yes/on (anything else = off). */
export function parseGuestFlag(raw: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(raw ?? '').trim().toLowerCase());
}

/* ------------------------------------------------------------------ */
/* Guest money (popup «الفلوس» tab)                                    */
/* ------------------------------------------------------------------ */

/**
 * One booking's money line, exactly as getBookingFinancialSummary
 * computes it for the booking card — the guest popup sums the same
 * numbers, never a second formula. Pending (معلّق) reduces the
 * guest's collectable due but is NEVER counted as collected:
 * officialDue counts approved only.
 */
export interface GuestMoneyBookingLine {
  bookingId: number;
  bookingNumber: string;
  status: string;
  currency: string;
  totalAmount: number;
  /** Approved inbound − approved refunds (confirmed collected). */
  approvedCollected: number;
  /** Recorded, awaiting manager approval — «معلّق», not collected. */
  pendingAmount: number;
  pendingCoveredDue: number;
  creditSpendApproved: number;
  creditSpendPending: number;
  /** Official due: total − approved − approved credit spend. */
  officialDue: number;
  /** What the guest still owes: official due − pending coverage. */
  guestDue: number;
  overpayment: number;
}

export interface GuestMoneyCurrencyTotal extends Omit<GuestMoneyBookingLine, 'bookingId' | 'bookingNumber' | 'status'> {
  bookings: number;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Totals grouped BY CURRENCY — amounts in different currencies are
 * never added together (no silent 1:1 conversion, ever).
 */
export function aggregateGuestMoney(lines: GuestMoneyBookingLine[]): GuestMoneyCurrencyTotal[] {
  const byCurrency = new Map<string, GuestMoneyCurrencyTotal>();
  for (const line of lines) {
    const currency = String(line.currency || '').toUpperCase() || 'EGP';
    let t = byCurrency.get(currency);
    if (!t) {
      t = {
        currency, bookings: 0, totalAmount: 0, approvedCollected: 0, pendingAmount: 0,
        pendingCoveredDue: 0, creditSpendApproved: 0, creditSpendPending: 0,
        officialDue: 0, guestDue: 0, overpayment: 0
      };
      byCurrency.set(currency, t);
    }
    t.bookings += 1;
    t.totalAmount = round2(t.totalAmount + line.totalAmount);
    t.approvedCollected = round2(t.approvedCollected + line.approvedCollected);
    t.pendingAmount = round2(t.pendingAmount + line.pendingAmount);
    t.pendingCoveredDue = round2(t.pendingCoveredDue + line.pendingCoveredDue);
    t.creditSpendApproved = round2(t.creditSpendApproved + line.creditSpendApproved);
    t.creditSpendPending = round2(t.creditSpendPending + line.creditSpendPending);
    t.officialDue = round2(t.officialDue + line.officialDue);
    t.guestDue = round2(t.guestDue + line.guestDue);
    t.overpayment = round2(t.overpayment + line.overpayment);
  }
  return [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}
