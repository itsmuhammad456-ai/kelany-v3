import { apiFetch } from './api';

/**
 * Cash containers (migration 015) — shared by every payment form.
 * The user picks a CONTAINER, never a cash box: the box is derived
 * from the container on the server (primary_box_id).
 */

export interface ContainerOption {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  kind: string;
  currency: string;
  /** Live balance (mirrors read from their primary box). */
  balance?: number;
  is_shared: number;
  is_mirror: number;
  is_active: number;
  boxes: Array<{ box_id: number; box_code: string; box_name_ar: string; is_primary: number }>;
}

export const CONTAINER_KIND_AR: Record<string, string> = {
  CASH: 'نقدي',
  INSTAPAY: 'إنستا باي',
  WALLET: 'محفظة إلكترونية',
  FAWRY: 'ماكينة فوري',
  BANK: 'حساب بنكي',
  OTHER: 'أخرى'
};

export function containerLabel(c: ContainerOption, ar: boolean): string {
  const name = ar ? c.name_ar : c.name_en;
  const kind = CONTAINER_KIND_AR[c.kind] || c.kind;
  const shared =
    c.boxes.length > 1
      ? ` — ${ar ? 'مشترك' : 'Shared'}: ${c.boxes.map((b) => b.box_name_ar).join('، ')}`
      : '';
  return c.balance === undefined ? `${name} (${kind}) — ${c.currency}${shared}` : `${name} (${kind}) — ${c.balance.toLocaleString()} ${c.currency}${shared}`;
}

/**
 * Containers a payment in `currency` may land in: ONLY containers in
 * that same currency. A container in any other currency is never
 * offered — not even a base-currency one — so a EUR payment lists EUR
 * containers only and a USD payment lists USD containers only. The
 * server still refuses any third-currency container with 409, and
 * still accepts a base-currency container when an API/settlement flow
 * sends one directly (card/bank settlements land in base), but the
 * cashier-facing pickers never offer it: money paid in a currency
 * belongs in a container of that currency, and a hotel with no such
 * container yet must create one (Cash page) instead of silently
 * dropping foreign cash into a base-currency till.
 *
 * When the list is empty the caller must show a clear message ("no
 * container in this currency") instead of an empty select — see the
 * booking payment modal and the POS/Tours pickers.
 */
export function containersForCurrency(
  containers: ContainerOption[],
  currency: string
): ContainerOption[] {
  const cur = String(currency || '').toUpperCase();
  return containers.filter((c) => c.is_active !== 0 && c.currency.toUpperCase() === cur);
}

export async function fetchContainers(): Promise<ContainerOption[]> {
  const res = await apiFetch<{ containers: ContainerOption[] }>('/api/cash/containers/picker');
  return res.containers || [];
}
