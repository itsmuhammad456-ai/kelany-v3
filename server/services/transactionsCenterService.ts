// Transactions Center (program item 5) — read-only unified view over the
// existing journal entries. No migration, no writes: every derived field
// (activity, cash box, pending age) is computed from journal_entries /
// journal_lines / cash_boxes at read time.
//
// Activity taxonomy: a journal's `source_module` is grouped into the
// business activity it belongs to. Modules not listed here (MANUAL,
// CLOSING, ACCOUNTING, ...) fall into OTHER — the map is closed on
// purpose so a new module can never silently claim a wrong activity.
export const TRANSACTION_ACTIVITIES = [
  'ROOMS',
  'BUFFET',
  'LAUNDRY',
  'TOURS',
  'EXPENSES',
  'HR',
  'CASH',
  'INVENTORY',
  'OTHER'
] as const;
export type TransactionActivity = (typeof TRANSACTION_ACTIVITIES)[number];

export const ACTIVITY_LABELS_AR: Record<TransactionActivity, string> = {
  ROOMS: 'غرف',
  BUFFET: 'بوفيه',
  LAUNDRY: 'لاندري',
  TOURS: 'رحلات',
  EXPENSES: 'مصروفات',
  HR: 'موارد بشرية',
  CASH: 'خزينة ونقدية',
  INVENTORY: 'مخزون وصيانة',
  OTHER: 'أخرى'
};

export const ACTIVITY_LABELS_EN: Record<TransactionActivity, string> = {
  ROOMS: 'Rooms',
  BUFFET: 'Buffet',
  LAUNDRY: 'Laundry',
  TOURS: 'Tours',
  EXPENSES: 'Expenses',
  HR: 'HR',
  CASH: 'Cash & treasury',
  INVENTORY: 'Inventory & maintenance',
  OTHER: 'Other'
};

// source_module -> activity. Expenses stay their own page with their own
// approval workflow (deliberately NOT merged into the center); their
// journal entries merely show up here under the EXPENSES activity, like
// every other posted journal.
const ACTIVITY_BY_SOURCE_MODULE: Record<string, TransactionActivity> = {
  FRONT_DESK: 'ROOMS',
  PAYMENTS: 'ROOMS',
  GATEWAY_SETTLEMENT: 'ROOMS',
  CHANNELS: 'ROOMS',
  FB_POS: 'BUFFET',
  FB_STAFF: 'BUFFET',
  FB_VOID: 'BUFFET',
  FB_COUNT: 'BUFFET',
  FB_WASTE: 'BUFFET',
  FB_EDIT: 'BUFFET',
  FB_CREDIT: 'BUFFET',
  FB_SETTLEMENT: 'BUFFET',
  FB_PURCHASE: 'BUFFET',
  LAUNDRY: 'LAUNDRY',
  TOURS: 'TOURS',
  EXPENSES: 'EXPENSES',
  HR_PAYROLL: 'HR',
  HR_ADVANCE: 'HR',
  HR_ADVANCE_SETTLE: 'HR',
  HR_PAYROLL_PAYMENT: 'HR',
  HR_PAYROLL_REVERSAL: 'HR',
  CASH: 'CASH',
  CASH_BOX: 'CASH',
  CASH_CONTAINER: 'CASH',
  CASH_TRANSFER: 'CASH',
  CASH_CONTAINER_TRANSFER: 'CASH',
  CASH_RECONCILE: 'CASH',
  SHIFT_RECEIVE: 'CASH',
  CURRENCY_EXCHANGE: 'CASH',
  INVENTORY: 'INVENTORY',
  PROCUREMENT: 'INVENTORY',
  MAINTENANCE: 'INVENTORY'
};

export function activityOf(sourceModule: string): TransactionActivity {
  return ACTIVITY_BY_SOURCE_MODULE[sourceModule] || 'OTHER';
}

/** Every source_module that maps to a named activity (OTHER = the rest). */
export const MAPPED_SOURCE_MODULES: string[] = Object.keys(ACTIVITY_BY_SOURCE_MODULE);

export function sourceModulesForActivity(activity: string): string[] | null {
  if (!TRANSACTION_ACTIVITIES.includes(activity as TransactionActivity)) return null;
  if (activity === 'OTHER') return null; // OTHER is "not in the map" — handled by the caller.
  return Object.entries(ACTIVITY_BY_SOURCE_MODULE)
    .filter(([, a]) => a === activity)
    .map(([m]) => m);
}

export function isKnownActivity(activity: string): activity is TransactionActivity {
  return (TRANSACTION_ACTIVITIES as readonly string[]).includes(activity);
}

// Pending-age buckets for DRAFT (pending) entries, in whole days since
// created_at. Mirrors the V2 escalation steps (2 days, then 5 days).
export const PENDING_AGE_BUCKETS = ['lt2', '2-5', 'gt5'] as const;
export type PendingAgeBucket = (typeof PENDING_AGE_BUCKETS)[number];

export function isPendingAgeBucket(v: string): v is PendingAgeBucket {
  return (PENDING_AGE_BUCKETS as readonly string[]).includes(v);
}

export function pendingAgeBucketOf(ageDays: number | null): PendingAgeBucket | null {
  if (ageDays === null || ageDays === undefined || ageDays < 0) return null;
  if (ageDays < 2) return 'lt2';
  if (ageDays <= 5) return '2-5';
  return 'gt5';
}

// Journal status as the center shows it: POSTED = confirmed,
// DRAFT = pending, REVERSED = reversed. Anything else is rejected
// by the route (never silently mapped).
export const TRANSACTION_STATUSES = ['POSTED', 'DRAFT', 'REVERSED'] as const;
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

export function isTransactionStatus(v: string): v is TransactionStatus {
  return (TRANSACTION_STATUSES as readonly string[]).includes(v);
}
