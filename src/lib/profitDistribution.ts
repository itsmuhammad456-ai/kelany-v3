import { apiFetch } from './api';

/** Profit distribution (migration 043, البند 21) — API client. */

export interface Partner {
  id: number;
  name_ar: string;
  name_en: string;
  share_percent: number;
  linked_user_id: number | null;
  is_active: number;
  created_at: string;
}

export interface PartnerBalance {
  currency: string;
  distributed: number;
  withdrawn: number;
  pendingWithdrawal: number;
  available: number;
}

export interface Distribution {
  id: number;
  distribution_number: string;
  fiscal_period_id: number;
  period_start: string;
  period_end: string;
  total_profit: number;
  total_distributed: number;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'REVERSED';
  approval_request_id: number | null;
  journal_entry_id: number | null;
  rejection_reason: string;
  reversal_journal_entry_id: number | null;
  reversal_reason: string;
  created_by_name?: string;
  approved_by_name?: string;
  journal_entry_number?: string | null;
  period_name?: string;
  created_at: string;
  approved_at: string | null;
}

export interface DistributionLine {
  id: number;
  distribution_id: number;
  partner_id: number;
  share_percent: number;
  amount: number;
  partner_name_ar?: string;
  partner_name_en?: string;
  withdrawn?: number;
  remaining?: number;
}

export interface Withdrawal {
  id: number;
  withdrawal_number: string;
  partner_id: number;
  amount: number;
  currency: string;
  container_id: number;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'REVERSED';
  approval_request_id: number | null;
  journal_entry_id: number | null;
  rejection_reason: string;
  partner_name_ar?: string;
  partner_name_en?: string;
  container_name_ar?: string;
  journal_entry_number?: string | null;
  created_at: string;
  approved_at: string | null;
}

export interface FiscalPeriodOption {
  id: number;
  period_name: string;
  start_date: string;
  end_date: string;
  status: string;
  netIncome: number;
  distributed: number;
  remaining: number;
  activeDistributionId: number | null;
  activeDistributionNumber: string | null;
  activeDistributionStatus: string | null;
}

export interface DistributionPreview {
  period: { id: number; period_name: string; start_date: string; end_date: string; status: string };
  netIncome: number;
  distributed: number;
  remaining: number;
  sharesSum: number;
  lines: Array<{ partnerId: number; partnerNameAr: string; sharePercent: number; amount: number }>;
  total: number;
}

export interface ProfitOverview {
  partners: Array<Partner & { balance: PartnerBalance }>;
  sharesSum: number;
  payable2305: number;
  retained3102Credit: number;
  currency: string;
}

export const DIST_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  APPROVED: 'معتمدة ومرحّلة',
  REJECTED: 'مرفوضة',
  REVERSED: 'معكوسة'
};

export const DIST_STATUS_CLS: Record<string, string> = {
  DRAFT: 'bg-slate-100 text-slate-600 border-slate-200',
  PENDING_APPROVAL: 'bg-amber-100 text-amber-800 border-amber-200',
  APPROVED: 'bg-emerald-100 text-emerald-700 border-emerald-200',
  REJECTED: 'bg-rose-100 text-rose-700 border-rose-200',
  REVERSED: 'bg-violet-100 text-violet-700 border-violet-200'
};

export async function fetchOverview(): Promise<ProfitOverview> {
  return apiFetch<ProfitOverview>('/api/profit-distributions/overview');
}

export async function fetchPeriods(): Promise<{ periods: FiscalPeriodOption[] }> {
  return apiFetch<{ periods: FiscalPeriodOption[] }>('/api/profit-distributions/periods');
}

export async function fetchPartners(): Promise<{ partners: Partner[]; sharesSum: number; currency: string }> {
  return apiFetch<{ partners: Partner[]; sharesSum: number; currency: string }>('/api/profit-distributions/partners');
}

export async function createPartnerApi(body: { nameAr: string; nameEn?: string; sharePercent: number }): Promise<{ partner: Partner }> {
  return apiFetch<{ partner: Partner }>('/api/profit-distributions/partners', { method: 'POST', idempotent: true, body: JSON.stringify(body) });
}

export async function updatePartnerApi(
  id: number,
  body: { nameAr?: string; nameEn?: string; sharePercent?: number; isActive?: number; reason?: string }
): Promise<{ partner: Partner }> {
  return apiFetch<{ partner: Partner }>(`/api/profit-distributions/partners/${id}`, { method: 'PUT', idempotent: true, body: JSON.stringify(body) });
}

export async function fetchDistributions(): Promise<{ distributions: Distribution[] }> {
  return apiFetch<{ distributions: Distribution[] }>('/api/profit-distributions');
}

export async function fetchDistributionDetail(id: number): Promise<{ distribution: Distribution; lines: DistributionLine[] }> {
  return apiFetch<{ distribution: Distribution; lines: DistributionLine[] }>(`/api/profit-distributions/${id}`);
}

export async function fetchDistributionReport(id: number): Promise<{
  distribution: Distribution;
  lines: DistributionLine[];
  partners: Array<{
    partnerId: number; nameAr: string; sharePercent: number; amount: number;
    withdrawnFromThis: number; remainingFromThis: number;
    distributedTotal: number; withdrawnTotal: number; remainingTotal: number;
  }>;
  checks: { payable2305EqualsRemainingSum: boolean; payable2305: number; remainingSum: number; distributedEqualsJournalCredits: boolean; retained3102Credit: number };
  approvedDistributionsTotal: number;
  distributionJournalCredits2305: number;
}> {
  return apiFetch(`/api/profit-distributions/${id}/report`);
}

export async function previewDistributionApi(periodId: number): Promise<DistributionPreview> {
  return apiFetch<DistributionPreview>('/api/profit-distributions/preview', { method: 'POST', body: JSON.stringify({ periodId }) });
}

export async function createDistributionApi(periodId: number): Promise<{ distribution: Distribution }> {
  return apiFetch<{ distribution: Distribution }>('/api/profit-distributions', { method: 'POST', idempotent: true, body: JSON.stringify({ periodId }) });
}

export async function submitDistributionApi(id: number): Promise<{ distribution: Distribution; approvalRequestId: number; approvalRequestNumber: string }> {
  return apiFetch(`/api/profit-distributions/${id}/submit`, { method: 'POST', idempotent: true, body: JSON.stringify({}) });
}

export async function deleteDistributionApi(id: number): Promise<{ ok: boolean }> {
  return apiFetch(`/api/profit-distributions/${id}/delete`, { method: 'POST', idempotent: true, body: JSON.stringify({}) });
}

export async function fetchWithdrawals(partnerId?: number): Promise<{ withdrawals: Withdrawal[] }> {
  const q = partnerId ? `?partnerId=${partnerId}` : '';
  return apiFetch<{ withdrawals: Withdrawal[] }>(`/api/profit-distributions/withdrawals${q}`);
}

export async function previewWithdrawalApi(partnerId: number, containerId?: number | null): Promise<{
  partner: Partner; balance: PartnerBalance;
  container: { id: number; name_ar: string; currency: string } | null;
  portionInMain: number | null; mainBoxName: string | null; currency: string;
}> {
  const q = `?partnerId=${partnerId}${containerId ? `&containerId=${containerId}` : ''}`;
  return apiFetch(`/api/profit-distributions/withdrawals/preview${q}`);
}

export async function createWithdrawalApi(body: { partnerId: number; amount: number; containerId: number; notes?: string }): Promise<{
  withdrawal: Withdrawal; approvalRequestId: number; approvalRequestNumber: string; availableAfter: number;
}> {
  return apiFetch('/api/profit-distributions/withdrawals', { method: 'POST', idempotent: true, body: JSON.stringify(body) });
}

export async function fetchPartnerStatement(partnerId: number): Promise<{
  partner: Partner; balance: PartnerBalance;
  distributions: Array<{
    distribution_number: string; period_start: string; period_end: string; status: string;
    total_profit: number; share_percent: number; amount: number; withdrawn: number; remaining: number;
  }>;
  withdrawals: Withdrawal[];
}> {
  return apiFetch(`/api/profit-distributions/partners/${partnerId}/statement`);
}
