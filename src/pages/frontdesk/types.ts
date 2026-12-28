// Shared data contract for the professional Reception Dashboard.
// Written by the coordinator so the backend agent and the four frontend
// component agents can work in parallel against the same shapes.
// GET /api/frontdesk/board returns BoardData (see backend brief).
// Frontend components import these types; FrontDeskPage.tsx wires them.

import type { AttentionReason } from '../../lib/needsAttention';

export interface FrontDeskStay {
  id: number;
  stay_number: string;
  booking_number: string;
  room_number: string;
  room_status: string;
  // Two-dimensional room state (migration 029): cleanliness is separate
  // from occupancy — CLEAN / DIRTY / CLEANING / INSPECTED / READY.
  room_hk_status?: string;
  room_type_name_ar: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
  check_in_date: string;
  check_out_date: string;
  status: string;
  // Balance still owed on the stay's booking, in the booking's currency
  // (from getBookingFinancialSummary, approved payments only). Present
  // on every stay row; the UI warns on departures when > 0.
  balance_due?: number;
  balance_currency?: string;
  // Guest view (server sends these snake_case, like the rest of the
  // board): guest_due counts pending payments as collected on the
  // guest; pending_amount is the pending total. Guest-facing "remaining"
  // must use guest_due, never balance_due — see src/lib/guestDue.ts.
  guest_due?: number;
  pending_amount?: number;
  pending_covered_due?: number;
  // "يحتاج انتباه" (program item 14, GAP §14) — all from the board
  // payload itself, no extra fetch:
  //   notes          — stay notes (stays.notes, already in s.*).
  //   booking_notes  — booking special requests / notes (bookings.notes).
  //   has_guest_note — 1 when the guest's file has a guest_notes row.
  //   attention_reasons — attached client-side by buildNeedsAttention;
  //     never sent by the server.
  notes?: string;
  booking_notes?: string | null;
  has_guest_note?: number | boolean;
  attention_reasons?: AttentionReason[];
  // Guest flags (migration 049): VIP level + blacklist, from the board
  // payload itself (g.vip_level / g.is_blacklisted / reasons).
  vip_level?: string;
  vip_reason?: string;
  is_blacklisted?: number | boolean;
  blacklist_reason?: string;
  /** Booking status + tentative deadline (migration 054). */
  booking_status?: string;
  tentative_deadline_at?: string | null;
}

export interface BoardKpis {
  arrivalsTotal: number;
  arrivalsDone: number;
  departuresTotal: number;
  departuresDone: number;
  inHouse: number;
  occupancyPct: number;
  roomsReady: number;
  roomsDirty: number;
  roomsOutOfService: number;
  revenueToday: number | null; // POSTED revenue today; null = manager money withheld
  collectedToday: number; // APPROVED payments created today, base currency
  pendingAmount: number; // PENDING_APPROVAL payments total (any date), base
  pendingCount: number;
  receivablesBase: number; // guests still owe, base currency
  expensesToday: number | null; // POSTED expenses today; null = withheld
}

export interface CollectedByMethod {
  method: string; // CASH | INSTAPAY | CARD | BANK | WALLET | OTHER
  label_ar: string;
  amount: number; // base currency
  count: number;
}

export interface CheckedOutBalance {
  booking_id: number;
  booking_number: string;
  guest_name: string;
  room_number: string;
  check_out_date: string;
  balance_due: number;
  currency: string;
  /** Server contract: remaining on the GUEST (total − approved − pending)
      and the pending amount covering the rest. NOTE — casing: the board
      actually sends these SNAKE_CASE (`guest_due`, `pending_amount`,
      `pending_covered_due`), like the rest of the board payload; the
      camelCase spellings are accepted too in case the server renames
      them later. The panel reads snake_case first. */
  guestDue?: number;
  pendingAmount?: number;
  guest_due?: number;
  pending_amount?: number;
  pending_covered_due?: number;
}

export interface HousekeepingSummary {
  dirty: number;
  cleaning: number;
  ready: number;
  inspectedPending: number;
  blockingArrivals: number;
  blockingList: Array<{
    stay_id: number;
    room_id: number;
    room_number: string;
    hk_status: string;
    guest_name: string;
    early_check_in_requested: number;
    early_check_in_time: string | null;
    task_id: number | null;
    task_status: string | null;
    assigned_name: string | null;
    due_at: string | null;
  }>;
  earlyCheckinsWaiting: number;
  checkoutsPending: number;
  slaDueNow: number;
  todayProgressPct: number;
  tasksToday: number;
}

export interface BoardData {
  today: string;
  arrivals: FrontDeskStay[];
  departures: FrontDeskStay[];
  inHouse: FrontDeskStay[];
  overdue: FrontDeskStay[];
  tomorrowArrivals: FrontDeskStay[];
  /** Tentative arrivals today/tomorrow — visible with deadline,
   *  never counted as confirmed arrivals. Optional for old payloads. */
  tentativeArrivals?: FrontDeskStay[];
  checkedOutWithBalance: CheckedOutBalance[];
  kpis: BoardKpis;
  collectedByMethod: CollectedByMethod[];
  pendingApprovalsCount: number;
  baseCurrency: string;
  // Housekeeping summary (migration 029) — blocking arrivals + counts.
  housekeeping?: HousekeepingSummary;
  // Custody handovers today (program item 18, GAP §18) — the "تسليم"
  // counter next to arrivals/departures. Same single source as the
  // custody ledger in the Shifts page (custody_handovers, created
  // today only). Optional: older responses / cached payloads may not
  // carry it; the UI treats a missing value as zero handovers.
  handoversToday?: HandoversTodaySummary;
  // Currencies that could not be converted to base (no stored FX rate)
  // — excluded from the totals, never added 1:1. Optional: older
  // responses / cached payloads may not carry them.
  collectedFxUnconvertedCurrencies?: string[];
  pendingFxUnconvertedCurrencies?: string[];
  receivablesFxUnconvertedCurrencies?: string[];
}

export interface HandoverRow {
  id: number;
  shift_name: string;
  shift_date: string;
  expected_cash: number;
  counted_cash: number;
  variance: number;
  outgoing_name: string;
  notes: string;
}

/* ------------------------------------------------------------------ */
/* Custody handovers today (program item 18, GAP §18) — the "تسليم"  */
/* counter in the front-desk KPI strip. One row per custody handover  */
/* created today, from the custody_handovers table (migration 045) —  */
/* the same single source as the custody ledger in the Shifts page.   */
/* A handover is an OPERATIONAL custody record, never a money move.   */
/* ------------------------------------------------------------------ */

export interface CustodyHandoverToday {
  id: number;
  shift_number: string;
  from_user_name: string;
  to_user_name: string;
  container_name_ar: string;
  amount: number;
  currency: string;
  status: 'PENDING' | 'COMPLETED';
  created_at: string;
}

export interface HandoversTodaySummary {
  total: number;
  completed: number;
  pending: number;
  handovers: CustodyHandoverToday[];
}

/* ------------------------------------------------------------------ */
/* Guest currency exchange (الصرافة) — frozen contract, see            */
/* src/pages/frontdesk/ExchangeModal.tsx.                              */
/*   GET  /api/frontdesk/exchange/options                              */
/*   GET  /api/frontdesk/exchange/quote?direction=&foreignCurrency=    */
/*        &foreignAmount=                                              */
/*   POST /api/frontdesk/exchange                                      */
/*   GET  /api/frontdesk/exchange/:id                                  */
/* ------------------------------------------------------------------ */

export type ExchangeDirection = 'FOREIGN_TO_BASE' | 'BASE_TO_FOREIGN';
export type ExchangeApprovalMethod = 'SYSTEM' | 'PHONE';

export interface ExchangeForeignCurrency {
  code: string;
  nameAr: string;
  containerId: number;
}

export interface ExchangeOptions {
  baseCurrency: string;
  fdBoxName: string;
  foreignCurrencies: ExchangeForeignCurrency[];
}

export interface ExchangeQuoteIssue {
  code: string;
  message: string;
  maxAvailable?: number;
}

export interface ExchangeQuote {
  direction: ExchangeDirection;
  foreignCurrency: string;
  foreignAmount: number;
  baseCurrency: string;
  // Nullable when the rate is unknown — the backend returns nulls (never
  // 1:1) and the modal must render '—' instead of 0.00 in that case.
  baseAmount: number | null;
  fxRate: number | null;
  fxSource: string | null;
  fxRateAt: string | null;
  fromContainerId: number | null;
  fromContainerNameAr: string | null;
  fromContainerCurrency: string | null;
  toContainerId: number | null;
  toContainerNameAr: string | null;
  toContainerCurrency: string | null;
  boxId: number;
  boxNameAr: string;
  sourcePortion: number | null;
  sourcePortionAfter: number | null;
  issues: ExchangeQuoteIssue[];
  canExecute: boolean;
}

export interface ExchangeRecord {
  id: number;
  exchangeNumber: string;
  voucherNumber: string | null;
  status: string;
  direction: ExchangeDirection;
  foreignCurrency: string;
  foreignAmount: number;
  baseCurrency: string;
  baseAmount: number;
  fxRate: number | null;
  fxSource: string;
  fxRateAt: string | null;
  guestName: string;
  roomNumber: string | null;
  approvalMethod: ExchangeApprovalMethod;
  approverName: string | null;
  approvalRequestNumber: string | null;
  approvalRequestId: number | null;
  journalEntryId: number | null;
  journalNumber?: string | null;
  executedAt: string | null;
  // Full row only (GET /api/frontdesk/exchange/:id)
  requesterName?: string;
  approverUserName?: string | null;
  guestId?: number | null;
  bookingId?: number | null;
  stayId?: number | null;
  boxNameAr?: string;
  notes?: string | null;
  createdAt?: string | null;
}
