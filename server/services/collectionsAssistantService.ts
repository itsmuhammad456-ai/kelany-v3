import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency } from './fxService.ts';
import {
  computeCollections,
  todayInPropertyTimezone,
  type CollectionRow,
  type FollowUpRow
} from './collectionService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { roundMoney } from '../utils/crypto.ts';


/**
 * Collections / debts answer for the Kelany assistant (read-only).
 *
 * «مين عليه فلوس؟» / «إيه المتأخر؟» / «مين أكلم النهاردة؟» — who
 * owes money, how much, how late, who to call today, what is waiting
 * for confirmation, and which trusted guests pay later.
 *
 * Sources are the SAME as the daily briefing's collections section
 * (item 1) — computeCollections, the daily collection reminders —
 * never a parallel definition that could drift:
 * - The list is `allRows`: EVERY due-today/overdue booking (the
 *   briefing's list). The monitor headline (expectedToday /
 *   overdueTotal) is computed over exactly this set, so headline and
 *   detail can never disagree. (The receptionist window's `rows` is a
 *   narrower, remindable-only subset for the auto-popup rhythm — using
 *   it here would make the headline overstate the list, so it is NOT
 *   the answer's list. A row already reminded within its rhythm is
 *   shown with a «سبق تذكيرها» marker instead of being hidden: the
 *   money is still owed today, the receptionist just need not call
 *   twice.)
 * - `remaining` is the whole GUEST due on every in-scope booking
 *   (future nights included) — a different, clearly labelled total.
 * - Pending-approval money is NEVER counted as collected: it is shown
 *   in its own section (fully covered rows) and inline on the rows it
 *   partly covers, always labelled "بانتظار التأكيد".
 * - Trusted / pay-later bookings are manager follow-ups: shown with
 *   their note and their balance, never hidden, never in the call list.
 *
 * Permissions mirror the pending-approval visibility rule (the
 * "pending rule" the briefing's approvals section uses):
 * - Gate: frontdesk.operate / reservations.view / dashboard.view
 *   (the board gate) — without any of them the answer is refused.
 * - See-all: approvals.view. Without it the answer is scoped to
 *   bookings the user created (computeCollections createdBy scope).
 *   A user with board access but no own bookings gets a calm empty
 *   answer, not a refusal.
 *
 * The assistant executes nothing: this is a report and a call list only.
 * It never records a payment, never sends a message, never approves.
 */

export interface CollectionsRowItem {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  currency: string;
  schedule: string;
  dueToday: number;
  overdue: number;
  totalDue: number;
  pendingAmount: number;
  daysLate: number;
  balanceDue: number;
  earliestUnpaidDate: string;
  /** False when already reminded within the booking's rhythm (shown with a «سبق تذكيرها» marker, not hidden). */
  remindable: boolean;
}

export interface CollectionsFollowUpItem {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  currency: string;
  schedule: string;
  balanceDue: number;
  pendingAmount: number;
  payLaterNote: string;
  checkInDate: string;
  checkOutDate: string;
}

export interface CollectionsRich {
  kind: 'collections';
  date: string;
  dateLabel: string;
  baseCurrency: string;
  /** True when the answer is scoped to the user's own bookings. */
  ownOnly: boolean;
  expectedToday: number;
  collectedToday: number;
  remaining: number;
  overdueTotal: number;
  overdueCount: number;
  dueTodayCount: number;
  followUpCount: number;
  pendingAwaitingConfirmation: number;
  pendingCount: number;
  unconvertedCurrencies: string[];
  /** Call-today list: EVERY due-today/overdue booking, oldest/most-late first (capped at 10). */
  rows: CollectionsRowItem[];
  /** Total due-today/overdue rows before the cap. */
  rowsTotal: number;
  /** Fully covered by pending-approval payments — never collected again. */
  pendingRows: CollectionsRowItem[];
  /** Trusted / pay-later — manager follow-up only. */
  followUps: CollectionsFollowUpItem[];
}

const MAX_ITEMS = 10;

/** The board gate — same as the daily briefing's board sections. */
export function canSeeCollections(user: AuthUser): boolean {
  // Front desk (own bookings) or money-side roles (accounting /
  // payments). dashboard.view alone — held by every role — never
  // opens guest balances.
  return (
    user.permissions.includes('frontdesk.operate') ||
    user.permissions.includes('reservations.view') ||
    user.permissions.includes('accounting.view') ||
    user.permissions.includes('payments.view')
  );
}

/** Manager sees all; a receptionist sees only bookings he created. */
export function collectionsSeeAll(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

function toRowItem(r: CollectionRow): CollectionsRowItem {
  return {
    bookingNumber: r.bookingNumber,
    roomNumber: r.roomNumber,
    guestName: String(r.guestNameAr || r.guestName),
    currency: r.currency,
    schedule: r.schedule,
    dueToday: roundMoney(r.dueToday),
    overdue: roundMoney(r.overdue),
    totalDue: roundMoney(r.totalDue),
    pendingAmount: roundMoney(r.pendingAmount),
    daysLate: r.daysLate,
    balanceDue: roundMoney(r.balanceDue),
    earliestUnpaidDate: r.earliestUnpaidDate,
    remindable: r.remindable
  };
}

function toFollowUpItem(f: FollowUpRow): CollectionsFollowUpItem {
  return {
    bookingNumber: f.bookingNumber,
    roomNumber: f.roomNumber,
    guestName: String(f.guestNameAr || f.guestName),
    currency: f.currency,
    schedule: f.schedule,
    balanceDue: roundMoney(f.balanceDue),
    pendingAmount: roundMoney(f.pendingAmount),
    payLaterNote: f.payLaterNote || '',
    checkInDate: f.checkInDate,
    checkOutDate: f.checkOutDate
  };
}

/** Oldest / most-late first: longest overdue, then largest amount. */
function byLate(a: CollectionRow, b: CollectionRow): number {
  return b.daysLate - a.daysLate || b.totalDue - a.totalDue;
}

/**
 * The collections answer for today (property timezone). Returns null
 * when the caller may not see the board at all — the handler refuses
 * then. Otherwise always returns a payload, even when nothing is due.
 */
export async function getCollectionsAnswer(db: Db, user: AuthUser): Promise<CollectionsRich | null> {
  if (!canSeeCollections(user)) return null;
  const pid = user.propertyId;
  const baseCurrency = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const seeAll = collectionsSeeAll(user);
  const coll = await computeCollections(db, pid, today, seeAll ? undefined : { createdBy: user.id });
  const m = coll.monitor;
  const rows = [...coll.allRows].sort(byLate);
  const pendingRows = [...coll.pendingRows].sort(byLate);
  const followUps = [...coll.followUpRows].sort((a, b) => b.balanceDue - a.balanceDue);
  return {
    kind: 'collections',
    date: today,
    dateLabel: formatDateAr(today),
    baseCurrency,
    ownOnly: !seeAll,
    expectedToday: m.expectedToday,
    collectedToday: m.collectedToday,
    remaining: m.remaining,
    overdueTotal: m.overdueTotal,
    overdueCount: m.overdueCount,
    dueTodayCount: m.dueTodayCount,
    followUpCount: m.followUpCount,
    pendingAwaitingConfirmation: m.pendingAwaitingConfirmation,
    pendingCount: m.pendingCount,
    unconvertedCurrencies: m.unconvertedCurrencies,
    rows: rows.slice(0, MAX_ITEMS).map(toRowItem),
    rowsTotal: rows.length,
    pendingRows: pendingRows.slice(0, MAX_ITEMS).map(toRowItem),
    followUps: followUps.slice(0, MAX_ITEMS).map(toFollowUpItem)
  };
}
