import { apiFetch } from './api';

/**
 * Guest credit account (migration 041, track B).
 *
 * The balance belongs to the GUEST, not one booking. The server is the
 * only place that computes it (approved top-ups − approved spends −
 * approved refunds − pending reservations); the UI only displays it.
 * A pending top-up is shown separately and is never spendable.
 */

export interface GuestCreditBalance {
  currency: string;
  /** Approved top-ups − approved spends − approved refunds. */
  balance: number;
  /** Balance minus pending spends/refunds (what can be spent now). */
  available: number;
  /** Top-ups recorded but not yet approved (visible, never spendable). */
  pendingTopUp: number;
  pendingSpend: number;
  pendingRefund: number;
  reserved: number;
}

export type GuestCreditTxType = 'TOP_UP' | 'SPEND' | 'REFUND';
export type GuestCreditTxStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';

export interface GuestCreditTx {
  id: number;
  type: GuestCreditTxType;
  status: GuestCreditTxStatus;
  amount: number;
  currency: string;
  service_type: string | null;
  service_kind: string | null;
  service_reference: string | null;
  notes: string | null;
  created_at: string;
  approved_at: string | null;
  rejection_reason: string | null;
  recorded_by_name: string | null;
  approved_by_name: string | null;
}

export interface GuestCreditData {
  guest: { id: number; guest_code: string; full_name_ar: string | null; full_name: string | null; phone: string | null };
  balance: GuestCreditBalance;
  transactions: GuestCreditTx[];
}

export const GUEST_CREDIT_TYPE_AR: Record<string, string> = {
  TOP_UP: 'شحن رصيد',
  SPEND: 'صرف من الرصيد',
  REFUND: 'استرداد نقدي'
};

export const GUEST_CREDIT_SERVICE_AR: Record<string, string> = {
  FB: 'بوفيه',
  LAUNDRY: 'لاندري',
  TOURS: 'رحلات',
  ROOM: 'غرف',
  OTHER: 'خدمة أخرى'
};

export const GUEST_CREDIT_STATUS_AR: Record<string, string> = {
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  APPROVED: 'معتمد',
  REJECTED: 'مرفوض'
};

export async function fetchGuestCredit(guestId: number): Promise<GuestCreditData> {
  return apiFetch<GuestCreditData>(`/api/guests/${guestId}/credit`);
}

export async function topUpGuestCredit(
  guestId: number,
  body: { amount: number; containerId?: number; paymentMethod?: string; notes?: string }
): Promise<{ paymentId: number; approvalRequestId: number; creditTopUpPending: number }> {
  return apiFetch(`/api/guests/${guestId}/credit/top-up`, {
    method: 'POST',
    idempotent: true,
    body: JSON.stringify(body)
  });
}

export async function refundGuestCredit(
  guestId: number,
  body: { amount: number; containerId: number; notes?: string }
): Promise<{ transactionId: number; approvalRequestId: number; availableAfter: number }> {
  return apiFetch(`/api/guests/${guestId}/credit/refund`, {
    method: 'POST',
    idempotent: true,
    body: JSON.stringify(body)
  });
}
