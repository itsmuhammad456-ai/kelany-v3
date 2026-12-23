import { apiFetch, apiUrl, getStoredToken } from './api';

/** Owner/partner periodic report (migration 065) — API client. */

export type OwnerPeriodKind = 'month' | 'quarter' | 'custom';

export interface GlAccountRow {
  code: string;
  nameAr: string;
  debit: number;
  credit: number;
  amount: number;
  pctOfTotal: number;
}

export interface OwnerReportData {
  period: { kind: OwnerPeriodKind; startDate: string; endDate: string; days: number; labelAr: string };
  currency: string;
  totalRevenue: number;
  totalExpense: number;
  netProfit: number;
  isLoss: boolean;
  isZero: boolean;
  revenueBySource: Array<{
    key: string; labelAr: string; amount: number; pctOfTotal: number; accounts: GlAccountRow[];
  }>;
  expenseAccounts: GlAccountRow[];
  kpis: {
    totalRooms: number; roomNightsSold: number; roomNightsAvailable: number;
    occupancyPct: number; adr: number; revPar: number;
  };
  partners: Array<{
    partnerId: number; nameAr: string; sharePercent: number; isActive: boolean;
    entitlementFromPeriod: number | null;
    distributedInPeriod: number; withdrawnInPeriod: number;
    remainingPayable: number; pendingWithdrawalNow: number;
  }>;
  sharesSum: number;
  sharesOk: boolean;
  sharesWarning: string;
  partnerTotals: {
    distributedInPeriod: number; withdrawnInPeriod: number;
    remainingPayable: number; pendingWithdrawalNow: number;
  };
  previous: {
    period: { startDate: string; endDate: string; days: number; labelAr: string };
    totalRevenue: number; totalExpense: number; netProfit: number;
    kpis: OwnerReportData['kpis'];
    deltas: {
      totalRevenue: { amount: number; pct: number | null };
      totalExpense: { amount: number; pct: number | null };
      netProfit: { amount: number; pct: number | null };
      occupancyPct: { amount: number; pct: number | null };
      adr: { amount: number; pct: number | null };
      revPar: { amount: number; pct: number | null };
      revenueBySource: Array<{ key: string; labelAr: string; amount: number; pct: number | null }>;
    };
  };
  reconciliation: {
    revenueBreakdownEqualsTotal: boolean;
    expenseBreakdownEqualsTotal: boolean;
    netEqualsRevenueMinusExpense: boolean;
    trialBalancePeriodBalanced: boolean;
    trialBalancePeriodDebit: number;
    trialBalancePeriodCredit: number;
    closedPeriodNet: number | null;
    closedPeriodNames: string[];
    netEqualsClosedPeriodNet: boolean | null;
    payable2305AsOfEnd: number;
    partnerRemainingSum: number;
    partnerRemainingEquals2305: boolean;
    entitlementSum: number | null;
    entitlementEqualsNet: boolean | null;
  };
  allChecksPass: boolean;
  generatedAt: string;
}

export interface OwnerSnapshot {
  id: number;
  period_kind: string;
  period_start: string;
  period_end: string;
  label_ar: string;
  source: string;
  currency: string;
  total_revenue: number;
  total_expense: number;
  net_profit: number;
  created_at: string;
}

export function ownerPeriodQuery(kind: OwnerPeriodKind, start: string, end: string): string {
  return `kind=${kind}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
}

export async function fetchOwnerReport(kind: OwnerPeriodKind, start: string, end: string): Promise<OwnerReportData> {
  return apiFetch<OwnerReportData>(`/api/owner-reports?${ownerPeriodQuery(kind, start, end)}`);
}

export async function fetchOwnerSnapshots(): Promise<{ snapshots: OwnerSnapshot[] }> {
  return apiFetch<{ snapshots: OwnerSnapshot[] }>('/api/owner-reports/snapshots');
}

export async function saveOwnerSnapshotApi(
  kind: OwnerPeriodKind, start: string, end: string
): Promise<{ snapshot: OwnerSnapshot; alreadyExisted: boolean }> {
  return apiFetch('/api/owner-reports/snapshots', {
    method: 'POST', idempotent: true,
    body: JSON.stringify({ kind, start, end })
  });
}

export async function fetchOwnerSnapshot(id: number): Promise<{ snapshot: OwnerSnapshot; report: OwnerReportData }> {
  return apiFetch(`/api/owner-reports/snapshots/${id}`);
}

/** Real .xlsx download with the auth header (never a query token). */
export async function downloadOwnerExcel(kind: OwnerPeriodKind, start: string, end: string): Promise<void> {
  const res = await fetch(apiUrl(`/api/owner-reports/export.xlsx?${ownerPeriodQuery(kind, start, end)}`), {
    headers: { Authorization: `Bearer ${getStoredToken() || ''}` }
  });
  if (!res.ok) {
    let message = 'تعذر تصدير ملف Excel';
    try {
      const j = await res.json();
      if (j?.message) message = j.message;
    } catch { /* keep default */ }
    throw new Error(message);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `kelany-owner-report-${start}_${end}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
