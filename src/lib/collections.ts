/**
 * Daily collection reminders (migration 034) — shared client types.
 *
 * The window is an invitation, never an interruption: it appears only
 * while the management-set count for the current day/shift is not yet
 * reached, it has NO backdrop (the page behind stays usable), and the
 * receptionist closes it himself. The badge + openable list stay
 * available in between appearances.
 */

export type PaymentSchedule = 'FULL' | 'DEPOSIT_BALANCE' | 'PER_DAY';

export const SCHEDULE_LABEL_AR: Record<PaymentSchedule, string> = {
  FULL: 'دفع كامل',
  DEPOSIT_BALANCE: 'عربون + باقي',
  PER_DAY: 'دفع يومي'
};

export const SCHEDULE_LABEL_EN: Record<PaymentSchedule, string> = {
  FULL: 'Pay in full',
  DEPOSIT_BALANCE: 'Deposit + balance',
  PER_DAY: 'Pay per day'
};

export function scheduleLabel(schedule: string | null | undefined, ar: boolean): string {
  const s = (schedule || 'FULL') as PaymentSchedule;
  return ar ? SCHEDULE_LABEL_AR[s] || SCHEDULE_LABEL_AR.FULL : SCHEDULE_LABEL_EN[s] || SCHEDULE_LABEL_EN.FULL;
}

export interface CollectionRow {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  currency: string;
  schedule: PaymentSchedule;
  dueToday: number;
  overdue: number;
  totalDue: number;
  daysLate: number;
  balanceDue: number;
  checkInDate: string;
  checkOutDate: string;
  earliestUnpaidDate: string;
  remindable: boolean;
  lastReminderAt: string | null;
  intervalDays: number;
  payLater: boolean;
  payLaterNote: string;
}

export interface FollowUpRow {
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  currency: string;
  schedule: PaymentSchedule;
  balanceDue: number;
  checkInDate: string;
  checkOutDate: string;
  payLaterNote: string;
}

export interface CollectionWindowState {
  show: boolean;
  periodKey: string;
  shownCount: number;
  times: number;
  mode: 'day' | 'shift';
  rowsCount: number;
}

export interface CollectionsToday {
  date: string;
  baseCurrency: string;
  rows: CollectionRow[];
  overdueRows: CollectionRow[];
  dueTodayCount: number;
  overdueCount: number;
  expectedTodayBase: number;
  overdueTotalBase: number;
  unconvertedCurrencies: string[];
  window: CollectionWindowState;
  frequency: { mode: 'day' | 'shift'; times: number; raw: string };
  frequencyOptions: Array<{ value: string; labelAr: string; labelEn: string }>;
  frequencyLabelAr: string;
  frequencyLabelEn: string;
}

export interface CollectionsMonitorData {
  date: string;
  baseCurrency: string;
  canSeeMonitor: boolean;
  rows: CollectionRow[];
  overdueRows: CollectionRow[];
  followUpRows: FollowUpRow[];
  monitor: {
    expectedToday: number;
    collectedToday: number;
    remaining: number;
    overdueTotal: number;
    overdueCount: number;
    dueTodayCount: number;
    followUpCount: number;
    unconvertedCurrencies: string[];
  };
  frequency: { mode: 'day' | 'shift'; times: number; raw: string };
  frequencyOptions: Array<{ value: string; labelAr: string; labelEn: string }>;
  frequencyLabelAr: string;
  frequencyLabelEn: string;
}

export function guestDisplayName(row: { guestNameAr: string; guestName: string }, ar: boolean): string {
  return ar ? row.guestNameAr || row.guestName : row.guestName || row.guestNameAr;
}
