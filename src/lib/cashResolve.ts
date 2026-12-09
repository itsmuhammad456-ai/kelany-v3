/**
 * Cash auto-resolution + methods-that-actually-exist (bookings UX +
 * payment track). Pure functions with ZERO imports, so they are
 * unit-testable under `node --test` (the repo's other lib modules
 * import `./api` extensionless, which Node's type-stripping loader
 * cannot resolve — this module deliberately imports nothing).
 *
 * `CashContainerLike` is the structural shape the resolver needs
 * from a container — `ContainerOption` (src/lib/containers.ts)
 * satisfies it, so callers pass their real containers straight in.
 */

export interface CashContainerLike {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  kind: string;
  currency: string;
  is_active: number;
  boxes: Array<{ box_id: number; box_code: string; box_name_ar: string; is_primary: number }>;
}

/** The operation context of a cash payment decides which cash box the
 *  money belongs to — the same department → box map the server uses
 *  (`getBoxIdByDepartment`, migration 023): booking money is the
 *  front desk's, buffet money the buffet's, laundry money the front
 *  desk's (accommodation box), tour money the tours box's. The
 *  receptionist never picks this: cash is cash, its box is known. */
export type CashContext = 'BOOKING' | 'BUFFET' | 'LAUNDRY' | 'TOURS';

export const CASH_CONTEXTS: Record<CashContext, { boxCode: string; labelAr: string; labelEn: string }> = {
  BOOKING: { boxCode: 'CB-FD', labelAr: 'الإقامة', labelEn: 'Accommodation' },
  BUFFET: { boxCode: 'CB-FB', labelAr: 'البوفيه', labelEn: 'Buffet' },
  LAUNDRY: { boxCode: 'CB-FD', labelAr: 'الغسيل', labelEn: 'Laundry' },
  TOURS: { boxCode: 'CB-TOURS', labelAr: 'الجولات', labelEn: 'Tours' }
};

export interface CashResolution {
  container: CashContainerLike;
  /** The box the money actually lands in: the context box when the
   *  container is linked to it, else the container's primary box. */
  box: { box_id: number; box_code: string; box_name_ar: string; is_primary: number } | null;
  /** True when the container has a portion in the context box. */
  linkedToContextBox: boolean;
}

/** Containers a payment in `currency` may land in: ONLY containers
 *  in that same currency, active. (Same rule as
 *  `containersForCurrency` in containers.ts, restated here so this
 *  module stays import-free.) */
export function cashContainersForCurrency<T extends CashContainerLike>(containers: T[], currency: string): T[] {
  const cur = String(currency || '').toUpperCase();
  return containers.filter((c) => c.is_active !== 0 && c.currency.toUpperCase() === cur);
}

/**
 * The cash container for a payment in `currency` in a context box —
 * the receptionist never picks a container for cash, the system
 * derives it: a CASH-kind container in the same currency, active,
 * preferring one LINKED to the context box (a link row in
 * `cash_box_containers` — on a fresh seed every container is linked
 * to every box, so an EGP booking payment lands in the shared pot's
 * FD portion and a USD one in the USD cash pot's FD portion; the
 * server posts the movement into that box's portion and creates the
 * portion when it is still 0 — see `resolveCashTarget`). When no cash
 * container in that currency has a link row for the box at all (a
 * container created later from the Cash page), the first cash
 * container in the currency is used and the money lands in ITS
 * primary box — and the read-only destination line says exactly that
 * box, never the context box. Null when the hotel has no cash
 * container in the currency at all — the caller must say so instead
 * of offering a picker with nothing in it.
 * Pure function: unit-tested in tests/bookings_ux_payment.test.ts.
 */
export function resolveCashContainer<T extends CashContainerLike>(
  containers: T[],
  currency: string,
  boxCode: string
): CashResolution | null {
  const cash = cashContainersForCurrency(containers, currency).filter((c) => c.kind === 'CASH');
  if (cash.length === 0) return null;
  const linked = cash.find((c) => (c.boxes || []).some((b) => b.box_code === boxCode));
  if (linked) {
    return {
      container: linked,
      box: (linked.boxes || []).find((b) => b.box_code === boxCode) ?? null,
      linkedToContextBox: true
    };
  }
  const first = cash[0];
  const boxes = first.boxes || [];
  return {
    container: first,
    box: boxes.find((b) => b.is_primary === 1) ?? boxes[0] ?? null,
    linkedToContextBox: false
  };
}

/**
 * A payment method can be offered for a part only when the hotel
 * actually has somewhere to put the money: an active container of the
 * method's kind in the part's currency. CORPORATE_AR (آجل شركات) is
 * a receivable, not money in a till, so it needs no container.
 * `containerKind` is the kind from METHOD_OPTIONS (null = no
 * container needed). Cash is resolved by `resolveCashContainer`, so
 * a cash button shows exactly when the resolver finds a container.
 * Pure function: unit-tested in tests/bookings_ux_payment.test.ts.
 */
export function methodAvailableForCurrency<T extends CashContainerLike>(
  method: string,
  containerKind: string | null,
  containers: T[],
  currency: string,
  boxCode: string
): boolean {
  // CORPORATE_AR (آجل شركات) is a receivable, not money in a till,
  // so it needs no container. GUEST_CREDIT is internal too, but only
  // when the caller offers it explicitly — it must never appear just
  // because no container is needed (this modal never offers it).
  if (method === 'CORPORATE_AR') return true;
  if (method === 'GUEST_CREDIT') return false;
  if (method === 'CASH') return resolveCashContainer(containers, currency, boxCode) !== null;
  if (!containerKind) return false;
  return cashContainersForCurrency(containers, currency).some((c) => c.kind === containerKind);
}
