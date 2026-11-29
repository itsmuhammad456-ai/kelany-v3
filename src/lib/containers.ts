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
  balance: number;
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
  return `${name} (${kind}) — ${c.balance.toLocaleString()} ${c.currency}${shared}`;
}

/**
 * Containers a payment in `currency` may land in: the container must
 * be in the payment currency itself or in the hotel base currency —
 * any other currency is refused by the server (409), so it is not
 * offered here at all.
 */
export function containersForCurrency(
  containers: ContainerOption[],
  currency: string,
  baseCurrency: string
): ContainerOption[] {
  const cur = String(currency || '').toUpperCase();
  const base = String(baseCurrency || '').toUpperCase();
  return containers.filter(
    (c) => c.is_active !== 0 && (c.currency.toUpperCase() === cur || c.currency.toUpperCase() === base)
  );
}

export async function fetchContainers(): Promise<ContainerOption[]> {
  const res = await apiFetch<{ containers: ContainerOption[] }>('/api/cash/containers');
  return res.containers || [];
}
