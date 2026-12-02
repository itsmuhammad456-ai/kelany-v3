// Shared data contract for the professional Reception Dashboard.
// Written by the coordinator so the backend agent and the four frontend
// component agents can work in parallel against the same shapes.
// GET /api/frontdesk/board returns BoardData (see backend brief).
// Frontend components import these types; FrontDeskPage.tsx wires them.

export interface FrontDeskStay {
  id: number;
  stay_number: string;
  booking_number: string;
  room_number: string;
  room_status: string;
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
  revenueToday: number; // POSTED revenue JE lines today, base currency
  collectedToday: number; // APPROVED payments created today, base currency
  pendingAmount: number; // PENDING_APPROVAL payments total (any date), base
  pendingCount: number;
  receivablesBase: number; // guests still owe, base currency
  expensesToday: number; // POSTED expense JE lines today, base currency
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
}

export interface BoardData {
  today: string;
  arrivals: FrontDeskStay[];
  departures: FrontDeskStay[];
  inHouse: FrontDeskStay[];
  overdue: FrontDeskStay[];
  tomorrowArrivals: FrontDeskStay[];
  checkedOutWithBalance: CheckedOutBalance[];
  kpis: BoardKpis;
  collectedByMethod: CollectedByMethod[];
  pendingApprovalsCount: number;
  baseCurrency: string;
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
