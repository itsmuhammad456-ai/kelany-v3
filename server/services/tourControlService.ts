import { isPostgres, withTransaction, type Db } from '../db/database.ts';
import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import {
  assertCashBoxBaseCurrency,
  getAccountIdByRole,
  getCostCenterIdByCode,
  nextSequenceNumber,
  postJournalEntry
} from './accountingService.ts';
import {
  applyContainerDelta,
  assertContainerCurrency,
  getBoxIdByDepartment,
  resolveCashTarget
} from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import { getBookingFinancialSummaries } from './reservationService.ts';
import { writeArabicAuditLog } from '../middleware/auth.ts';
import { assertMethodContainerLink } from './paymentMethodService.ts';
import { assertDayOpen } from './dayLockService.ts';


export class TourControlError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type SettlementStatus = 'UNPAID' | 'PARTIAL' | 'SETTLED' | 'NO_DUE';

export interface TourControlRow {
  id: number;
  tourBookingNumber: string;
  tourId: number;
  tourNameAr: string;
  tourNameEn: string;
  tourDate: string;
  supplierId: number | null;
  supplierName: string;
  customerName: string;
  bookingId: number | null;
  bookingNumber: string | null;
  billingMode: string;
  status: string;
  adults: number;
  children: number;
  totalAmount: number;
  totalCost: number;
  commissionAmount: number;
  /** Cash actually received for THIS booking (direct cash, or approved guest-credit spend). */
  collected: number;
  /** Why the collected figure is what it is (folio / pending credit / direct cash). */
  collectedNote: 'DIRECT' | 'FOLIO' | 'CREDIT_APPROVED' | 'CREDIT_PENDING' | 'MIGRATED';
  /** Still owed by the guest (migrated rows: total − historical − later collections). */
  guestDue: number;
  /** Kelany 1 migration label + source snapshot; empty for native rows. */
  sourceLabel: string;
  sourceRoomNumber: string;
  sourceEmployeeName: string;
  historicalCollected: number;
  historicalSupplierPaid: number;
  /** Guest-folio snapshot for ROOM_CHARGE bookings (booking currency). Null otherwise. */
  folio: { total: number; collected: number; due: number; currency: string } | null;
  settled: number;
  due: number;
  settlementStatus: SettlementStatus;
  /** Frozen direct-collection FX (migration 094); null = base / folio. */
  payCurrency: string | null;
  payOriginalAmount: number | null;
  payExchangeRate: number | null;
}

export interface TourControlResult {
  rows: TourControlRow[];
  suppliers: Array<{ id: number; name: string; openDue: number }>;
  totals: {
    bookings: number;
    revenue: number;
    directCollected: number;
    onFolio: number;
    cost: number;
    settled: number;
    due: number;
    profit: number;
    guestDue: number;
    historicalCollected: number;
    historicalSupplierPaid: number;
  };
}

function settlementStatusOf(cost: number, settled: number): SettlementStatus {
  if (roundMoney(cost) <= 0) return 'NO_DUE';
  if (roundMoney(settled) <= 0) return 'UNPAID';
  if (roundMoney(settled) < roundMoney(cost)) return 'PARTIAL';
  return 'SETTLED';
}

/** Settled amount per tour booking, from the allocation table (single source). */
async function settledByBooking(db: Db, propertyId: number): Promise<Map<number, number>> {
  const rows = (await db
    .prepare(
      `SELECT a.tour_booking_id AS booking_id, COALESCE(SUM(a.amount), 0) AS settled
       FROM tour_settlement_allocations a
       JOIN tour_supplier_settlements s ON s.id = a.settlement_id
       WHERE s.property_id = ?
       GROUP BY a.tour_booking_id`
    )
    .all(propertyId)) as Array<{ booking_id: number; settled: number }>;
  const map = new Map(rows.map((r) => [r.booking_id, roundMoney(r.settled)]));
  // Kelany 1 migrated rows: supplier-paid history counts as settled for
  // the open due, but it never posted a journal or container movement
  // here (migration 097) — the GL cross-check reads allocations only.
  const historical = (await db
    .prepare(
      `SELECT id AS booking_id, historical_supplier_paid_amount AS settled FROM tour_bookings
       WHERE property_id = ? AND historical_supplier_paid_amount > 0`
    )
    .all(propertyId)) as Array<{ booking_id: number; settled: number }>;
  for (const r of historical) map.set(r.booking_id, roundMoney((map.get(r.booking_id) || 0) + Number(r.settled || 0)));
  return map;
}

/** Later Kelany-3 collections of migrated guest dues, per booking. */
async function laterCollectedByBooking(db: Db, propertyId: number): Promise<Map<number, number>> {
  const rows = (await db
    .prepare(
      `SELECT tour_booking_id AS booking_id, COALESCE(SUM(amount), 0) AS collected
       FROM tour_guest_collections WHERE property_id = ? GROUP BY tour_booking_id`
    )
    .all(propertyId)) as Array<{ booking_id: number; collected: number }>;
  return new Map(rows.map((r) => [r.booking_id, roundMoney(r.collected)]));
}

/** Approved guest-credit spend per tour booking (service_order_id = tour booking id). */
async function creditSpendByBooking(db: Db, propertyId: number): Promise<Map<number, 'APPROVED' | 'PENDING'>> {
  const rows = (await db
    .prepare(
      `SELECT service_order_id AS booking_id, status FROM guest_credit_transactions
       WHERE property_id = ? AND service_type = 'TOURS' AND type = 'SPEND' AND service_kind = 'FOLIO'`
    )
    .all(propertyId)) as Array<{ booking_id: number; status: string }>;
  const map = new Map<number, 'APPROVED' | 'PENDING'>();
  for (const r of rows) {
    // APPROVED wins: a booking is collected once its spend is approved.
    if (r.status === 'APPROVED') map.set(r.booking_id, 'APPROVED');
    else if (!map.has(r.booking_id)) map.set(r.booking_id, 'PENDING');
  }
  return map;
}

export async function getTourControl(
  db: Db,
  propertyId: number,
  filters: { from?: string; to?: string; supplierId?: number; status?: string; folioLimit?: number }
): Promise<TourControlResult> {
  const conditions: string[] = ['tb.property_id = ?', "tb.status != 'CANCELLED'"];
  const params: Array<string | number> = [propertyId];
  if (filters.from) {
    conditions.push('tb.tour_date >= ?');
    params.push(filters.from);
  }
  if (filters.to) {
    conditions.push('tb.tour_date <= ?');
    params.push(filters.to);
  }
  if (filters.supplierId) {
    conditions.push('COALESCE(tb.supplier_id, t.supplier_id) = ?');
    params.push(filters.supplierId);
  }
  const rows = (await db
    .prepare(
      `SELECT tb.id, tb.tour_booking_number, tb.tour_id, tb.tour_date, tb.booking_id,
              tb.customer_name, tb.adults, tb.children, tb.total_amount, tb.total_cost,
              tb.commission_amount, tb.billing_mode, tb.status, tb.source_system,
              tb.source_label, tb.source_room_number, tb.source_employee_name,
              tb.historical_collected_amount, tb.historical_supplier_paid_amount,
              tb.pay_currency, tb.pay_original_amount, tb.pay_exchange_rate,
              t.name_ar AS tour_name_ar, t.name_en AS tour_name_en,
              COALESCE(tb.supplier_id, t.supplier_id) AS supplier_id, s.name AS supplier_name,
              bk.booking_number AS booking_number, bk.currency AS booking_currency
       FROM tour_bookings tb
       JOIN tours t ON t.id = tb.tour_id
       LEFT JOIN suppliers s ON s.id = COALESCE(tb.supplier_id, t.supplier_id)
       LEFT JOIN bookings bk ON bk.id = tb.booking_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY tb.tour_date DESC, tb.id DESC`
    )
    .all(...params)) as Array<Record<string, unknown>>;

  const settledMap = await settledByBooking(db, propertyId);
  const laterCollectedMap = await laterCollectedByBooking(db, propertyId);
  const creditMap = await creditSpendByBooking(db, propertyId);

  // QA30 (perf): folio snapshots were one full getBookingFinancialSummary
  // PER room-charge row (~8 SQL each; 10,808 statements / ~700ms at
  // 4,000 tour bookings). Preload them with the batched twin — same
  // values. folioLimit (overview: only the first N rows are ever sent)
  // skips summaries nobody will see; KPIs never read folio.
  const folioBookingIds: number[] = [];
  for (const [idx, r] of rows.entries()) {
    if (filters.folioLimit !== undefined && idx >= filters.folioLimit) break;
    if (String(r.source_system || '') === 'KELANY1') continue;
    if (String(r.billing_mode || 'ROOM_CHARGE') === 'ROOM_CHARGE' && r.booking_id) {
      folioBookingIds.push(Number(r.booking_id));
    }
  }
  const folioFins = await getBookingFinancialSummaries(db, folioBookingIds);

  const out: TourControlRow[] = [];
  for (const r of rows) {
    const id = Number(r.id);
    const total = roundMoney(Number(r.total_amount || 0));
    const cost = roundMoney(Number(r.total_cost || 0));
    const settled = roundMoney(settledMap.get(id) || 0);
    const due = roundMoney(Math.max(cost - settled, 0));
    const billingMode = String(r.billing_mode || 'ROOM_CHARGE');
    let collected = 0;
    let collectedNote: TourControlRow['collectedNote'] = 'FOLIO';
    let folio: TourControlRow['folio'] = null;
    const isMigrated = String(r.source_system || '') === 'KELANY1';
    const historicalCollected = roundMoney(Number(r.historical_collected_amount || 0));
    const historicalSupplierPaid = roundMoney(Number(r.historical_supplier_paid_amount || 0));
    let guestDue = 0;
    if (isMigrated) {
      collected = roundMoney(historicalCollected + (laterCollectedMap.get(id) || 0));
      collectedNote = 'MIGRATED';
      guestDue = roundMoney(Math.max(total - collected, 0));
    } else if (billingMode === 'DIRECT_PAYMENT') {
      // Cash landed in the TOURS box at booking time (journal Dr cash).
      collected = total;
      collectedNote = 'DIRECT';
    } else if (billingMode === 'GUEST_CREDIT') {
      const spend = creditMap.get(id);
      if (spend === 'APPROVED') {
        collected = total;
        collectedNote = 'CREDIT_APPROVED';
      } else {
        collected = 0;
        collectedNote = 'CREDIT_PENDING';
      }
    } else if (r.booking_id) {
      // ROOM_CHARGE: the money is collected with the guest folio, never
      // per-tour — show the folio snapshot so the manager sees where it stands.
      const fin = folioFins.get(Number(r.booking_id));
      folio = fin
        ? {
            total: roundMoney(fin.totalAmount),
            collected: roundMoney(fin.netCollected),
            due: roundMoney(fin.balanceDue),
            currency: fin.currency
          }
        : null;
    }
    const status = settlementStatusOf(cost, settled);
    if (filters.status && filters.status !== status) continue;
    out.push({
      id,
      tourBookingNumber: String(r.tour_booking_number || ''),
      tourId: Number(r.tour_id),
      tourNameAr: String(r.tour_name_ar || ''),
      tourNameEn: String(r.tour_name_en || ''),
      tourDate: String(r.tour_date || ''),
      supplierId: r.supplier_id === null ? null : Number(r.supplier_id),
      supplierName: String(r.supplier_name || '—'),
      customerName: String(r.customer_name || ''),
      bookingId: r.booking_id === null ? null : Number(r.booking_id),
      bookingNumber: r.booking_number === null ? null : String(r.booking_number),
      billingMode,
      status: String(r.status || ''),
      adults: Number(r.adults || 0),
      children: Number(r.children || 0),
      totalAmount: total,
      totalCost: cost,
      commissionAmount: roundMoney(Number(r.commission_amount || 0)),
      collected,
      collectedNote,
      guestDue,
      sourceLabel: String(r.source_label || ''),
      sourceRoomNumber: String(r.source_room_number || ''),
      sourceEmployeeName: String(r.source_employee_name || ''),
      historicalCollected,
      historicalSupplierPaid,
      folio,
      settled,
      due,
      settlementStatus: status,
      payCurrency: r.pay_currency ? String(r.pay_currency) : null,
      payOriginalAmount: r.pay_original_amount === null || r.pay_original_amount === undefined ? null : roundMoney(Number(r.pay_original_amount)),
      payExchangeRate: r.pay_exchange_rate === null || r.pay_exchange_rate === undefined ? null : Number(r.pay_exchange_rate)
    });
  }

  // Suppliers with their open due (same source: bookings minus allocations).
  const supplierRows = (await db
    .prepare(
      `SELECT s.id AS id, s.name AS name,
              COALESCE((
                SELECT SUM(tb3.total_cost) FROM tour_bookings tb3
                JOIN tours t3 ON t3.id = tb3.tour_id
                WHERE tb3.property_id = ? AND COALESCE(tb3.supplier_id, t3.supplier_id) = s.id AND tb3.status != 'CANCELLED'
              ), 0) AS cost,
              COALESCE((
                SELECT SUM(a.amount) FROM tour_settlement_allocations a
                JOIN tour_supplier_settlements st ON st.id = a.settlement_id
                JOIN tour_bookings tb2 ON tb2.id = a.tour_booking_id
                JOIN tours t2 ON t2.id = tb2.tour_id
                WHERE st.property_id = ? AND COALESCE(tb2.supplier_id, t2.supplier_id) = s.id
              ), 0) + COALESCE((
                SELECT SUM(tb4.historical_supplier_paid_amount) FROM tour_bookings tb4
                JOIN tours t4 ON t4.id = tb4.tour_id
                WHERE tb4.property_id = ? AND COALESCE(tb4.supplier_id, t4.supplier_id) = s.id AND tb4.status != 'CANCELLED'
              ), 0) AS settled
       FROM suppliers s
       WHERE s.property_id = ?
       GROUP BY s.id ORDER BY s.name`
    )
    .all(propertyId, propertyId, propertyId, propertyId)) as Array<{ id: number; name: string; cost: number; settled: number }>;
  const suppliers = supplierRows.map((s) => ({
    id: s.id,
    name: s.name,
    openDue: roundMoney(Math.max(Number(s.cost || 0) - Number(s.settled || 0), 0))
  }));

  const totals = {
    bookings: out.length,
    revenue: roundMoney(out.reduce((s, r) => s + r.totalAmount, 0)),
    directCollected: roundMoney(out.reduce((s, r) => s + (r.collectedNote === 'DIRECT' || r.collectedNote === 'CREDIT_APPROVED' || r.collectedNote === 'MIGRATED' ? r.collected : 0), 0)),
    onFolio: roundMoney(out.reduce((s, r) => s + (r.collectedNote === 'FOLIO' ? r.totalAmount : 0), 0)),
    cost: roundMoney(out.reduce((s, r) => s + r.totalCost, 0)),
    settled: roundMoney(out.reduce((s, r) => s + r.settled, 0)),
    due: roundMoney(out.reduce((s, r) => s + r.due, 0)),
    guestDue: roundMoney(out.reduce((s, r) => s + r.guestDue, 0)),
    historicalCollected: roundMoney(out.reduce((s, r) => s + r.historicalCollected, 0)),
    historicalSupplierPaid: roundMoney(out.reduce((s, r) => s + r.historicalSupplierPaid, 0)),
    profit: 0
  };
  totals.profit = roundMoney(totals.revenue - totals.cost);
  return { rows: out, suppliers, totals };
}

export interface TourProfitRow {
  key: string;
  label: string;
  bookings: number;
  participants: number;
  revenue: number;
  cost: number;
  commission: number;
  settled: number;
  unsettledCost: number;
  profit: number;
  marginPct: number;
}

export interface TourProfitReport {
  from: string;
  to: string;
  byTour: TourProfitRow[];
  bySupplier: TourProfitRow[];
  totals: TourProfitRow;
  /** Ledger cross-check: same sources as the GL page, never a second source. */
  glCheck: {
    /** All-time posted REV_TOURS credits (journal, source TOURS) vs all-time non-cancelled booking revenue. */
    revenueJournal: number;
    revenueBookings: number;
    revenueDiff: number;
    /** All-time posted tour-cost debits (COGS_SERVICES, cost centre CC-TOURS, source TOURS) vs all-time settled. */
    settledJournal: number;
    settledAllocations: number;
    settledDiff: number;
    /** Posted REV_TOURS credits whose entry date falls inside the period (timing info only: a booking posts its revenue on its booking date, the report groups by tour date). */
    periodRevenueJournal: number;
  };
}

function toProfitRow(key: string, label: string, agg: { bookings: number; participants: number; revenue: number; cost: number; commission: number; settled: number }): TourProfitRow {
  const revenue = roundMoney(agg.revenue);
  const cost = roundMoney(agg.cost);
  return {
    key,
    label,
    bookings: agg.bookings,
    participants: agg.participants,
    revenue,
    cost,
    commission: roundMoney(agg.commission),
    settled: roundMoney(agg.settled),
    unsettledCost: roundMoney(Math.max(cost - agg.settled, 0)),
    profit: roundMoney(revenue - cost),
    marginPct: revenue > 0 ? roundMoney(((revenue - cost) / revenue) * 100) : 0
  };
}

export async function getTourProfitReport(
  db: Db,
  propertyId: number,
  filters: { from?: string; to?: string; supplierId?: number; tourId?: number }
): Promise<TourProfitReport> {
  const conditions: string[] = ['tb.property_id = ?', "tb.status != 'CANCELLED'"];
  const params: Array<string | number> = [propertyId];
  if (filters.from) {
    conditions.push('tb.tour_date >= ?');
    params.push(filters.from);
  }
  if (filters.to) {
    conditions.push('tb.tour_date <= ?');
    params.push(filters.to);
  }
  if (filters.supplierId) {
    conditions.push('COALESCE(tb.supplier_id, t.supplier_id) = ?');
    params.push(filters.supplierId);
  }
  if (filters.tourId) {
    conditions.push('tb.tour_id = ?');
    params.push(filters.tourId);
  }
  const where = conditions.join(' AND ');

  // Aggregate in JS with the settled map (allocations + historical
  // Kelany 1 paid): the correlated SQL version breaks Postgres
  // GROUP BY (42803) once the historical sum joins the select list.
  const settledMap = await settledByBooking(db, propertyId);
  const bookingRows = (await db
    .prepare(
      `SELECT tb.id AS id, tb.tour_id AS tour_id, t.name_ar AS tour_label,
              COALESCE(tb.supplier_id, t.supplier_id) AS supplier_id, s.name AS supplier_label,
              tb.adults AS adults, tb.children AS children,
              tb.total_amount AS revenue, tb.total_cost AS cost, tb.commission_amount AS commission
       FROM tour_bookings tb JOIN tours t ON t.id = tb.tour_id
       LEFT JOIN suppliers s ON s.id = COALESCE(tb.supplier_id, t.supplier_id)
       WHERE ${where}`
    )
    .all(...params)) as Array<Record<string, unknown>>;
  type Agg = { id: number; label: string; bookings: number; participants: number; revenue: number; cost: number; commission: number; settled: number };
  const aggregate = (keyOf: (r: Record<string, unknown>) => number, labelOf: (r: Record<string, unknown>) => string): Agg[] => {
    const map = new Map<number, Agg>();
    for (const r of bookingRows) {
      const id = keyOf(r);
      const agg = map.get(id) || { id, label: labelOf(r), bookings: 0, participants: 0, revenue: 0, cost: 0, commission: 0, settled: 0 };
      agg.bookings += 1;
      agg.participants += Number(r.adults || 0) + Number(r.children || 0);
      agg.revenue = roundMoney(agg.revenue + Number(r.revenue || 0));
      agg.cost = roundMoney(agg.cost + Number(r.cost || 0));
      agg.commission = roundMoney(agg.commission + Number(r.commission || 0));
      agg.settled = roundMoney(agg.settled + (settledMap.get(Number(r.id)) || 0));
      map.set(id, agg);
    }
    return [...map.values()].sort((a, b) => b.revenue - a.revenue);
  };
  const byTourRaw = aggregate((r) => Number(r.tour_id), (r) => String(r.tour_label || ''));
  const bySupplierRaw = aggregate((r) => Number(r.supplier_id || 0), (r) => String(r.supplier_label || '—'));

  const byTour = byTourRaw.map((r) =>
    toProfitRow(`tour-${r.id}`, r.label, r)
  );
  const bySupplier = bySupplierRaw.map((r) =>
    toProfitRow(`supplier-${r.id}`, r.label, r)
  );
  const totals = toProfitRow('total', 'الإجمالي', {
    bookings: byTour.reduce((s, r) => s + r.bookings, 0),
    participants: byTour.reduce((s, r) => s + r.participants, 0),
    revenue: byTour.reduce((s, r) => s + r.revenue, 0),
    cost: byTour.reduce((s, r) => s + r.cost, 0),
    commission: byTour.reduce((s, r) => s + r.commission, 0),
    settled: byTour.reduce((s, r) => s + r.settled, 0)
  });

  // ---- Ledger cross-check (all-time: exact by construction) ----
  // Every tour booking posts exactly one journal (source TOURS) crediting
  // REV_TOURS with total_amount at booking time; every settlement posts
  // exactly one journal (source TOURS) debiting COGS_SERVICES on cost
  // centre CC-TOURS with the settled amount. Non-cancelled bookings are
  // the same population the reports service aggregates, so the two sides
  // must agree to the fils — any difference is a real data bug, not timing.
  const revAccountId = await getAccountIdByRole(db, propertyId, 'REV_TOURS');
  const cogsAccountId = await getAccountIdByRole(db, propertyId, 'COGS_SERVICES');
  const ccToursId = await getCostCenterIdByCode(db, propertyId, 'CC-TOURS');
  const revenueJournal = roundMoney(
    Number(
      (
        await db
          .prepare(
            `SELECT COALESCE(SUM(jl.credit), 0) AS s FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.journal_entry_id
             WHERE je.property_id = ? AND je.source_module = 'TOURS' AND je.status = 'POSTED'
               AND jl.account_id = ?`
          )
          .get(propertyId, revAccountId) as { s: number }
      ).s || 0
    )
  );
  // Migrated Kelany 1 revenue never journalled here; only the part
  // collected later in Kelany 3 credits REV_TOURS, so the GL side is
  // native booking revenue + later migrated collections.
  const revenueBookings = roundMoney(
    Number(
      (
        await db
          .prepare(
            `SELECT COALESCE(SUM(total_amount), 0) AS s FROM tour_bookings
             WHERE property_id = ? AND status != 'CANCELLED' AND source_system != 'KELANY1'`
          )
          .get(propertyId) as { s: number }
      ).s || 0
    ) +
      Number(
        (
          await db
            .prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM tour_guest_collections WHERE property_id = ?')
            .get(propertyId) as { s: number }
        ).s || 0
      )
  );
  const settledJournal = roundMoney(
    Number(
      (
        await db
          .prepare(
            `SELECT COALESCE(SUM(jl.debit), 0) AS s FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.journal_entry_id
             WHERE je.property_id = ? AND je.source_module = 'TOURS' AND je.status = 'POSTED'
               AND jl.account_id = ? AND jl.cost_center_id ${ccToursId === null ? 'IS NULL' : '= ?'}`
          )
          .get(propertyId, cogsAccountId, ...(ccToursId === null ? [] : [ccToursId])) as { s: number }
      ).s || 0
    )
  );
  const settledAllocations = roundMoney(
    Number(
      (
        await db
          .prepare(
            `SELECT COALESCE(SUM(a.amount), 0) AS s FROM tour_settlement_allocations a
             JOIN tour_supplier_settlements st ON st.id = a.settlement_id
             WHERE st.property_id = ?`
          )
          .get(propertyId) as { s: number }
      ).s || 0
    )
  );
  // Conditional date clauses, not `(? IS NULL OR je.entry_date >= ?)`:
  // the IS NULL parameter cannot be type-inferred by Postgres.
  const periodRevenueJournal =
    filters.from || filters.to
      ? roundMoney(
          Number(
            (
              await db
                .prepare(
                  `SELECT COALESCE(SUM(jl.credit), 0) AS s FROM journal_lines jl
                   JOIN journal_entries je ON je.id = jl.journal_entry_id
                   WHERE je.property_id = ? AND je.source_module = 'TOURS' AND je.status = 'POSTED'
                     AND jl.account_id = ?
                     ${filters.from ? 'AND je.entry_date >= ?' : ''} ${filters.to ? 'AND je.entry_date <= ?' : ''}`
                )
                .get(propertyId, revAccountId, ...(filters.from ? [filters.from] : []), ...(filters.to ? [filters.to] : [])) as { s: number }
            ).s || 0
          )
        )
      : revenueJournal;

  return {
    from: filters.from || '',
    to: filters.to || '',
    byTour,
    bySupplier,
    totals,
    glCheck: {
      revenueJournal,
      revenueBookings,
      revenueDiff: roundMoney(revenueJournal - revenueBookings),
      settledJournal,
      settledAllocations,
      settledDiff: roundMoney(settledJournal - settledAllocations),
      periodRevenueJournal
    }
  };
}

export async function listTourSettlements(
  db: Db,
  propertyId: number,
  filters: { supplierId?: number; from?: string; to?: string }
): Promise<Array<{
  id: number;
  settlementNumber: string;
  settlementDate: string;
  supplierId: number;
  supplierName: string;
  amount: number;
  containerName: string | null;
  journalEntryId: number | null;
  note: string;
  createdByName: string;
  createdAt: string;
  allocations: Array<{ tourBookingNumber: string; tourNameAr: string; amount: number }>;
}>> {
  const conditions: string[] = ['st.property_id = ?'];
  const params: Array<string | number> = [propertyId];
  if (filters.supplierId) {
    conditions.push('st.supplier_id = ?');
    params.push(filters.supplierId);
  }
  if (filters.from) {
    conditions.push('st.settlement_date >= ?');
    params.push(filters.from);
  }
  if (filters.to) {
    conditions.push('st.settlement_date <= ?');
    params.push(filters.to);
  }
  const rows = (await db
    .prepare(
      `SELECT st.*, s.name AS supplier_name, cc.name_ar AS container_name, u.full_name AS created_by_name
       FROM tour_supplier_settlements st
       JOIN suppliers s ON s.id = st.supplier_id
       LEFT JOIN cash_containers cc ON cc.id = st.container_id
       LEFT JOIN users u ON u.id = st.created_by
       WHERE ${conditions.join(' AND ')}
       ORDER BY st.settlement_date DESC, st.id DESC LIMIT 100`
    )
    .all(...params)) as Array<Record<string, unknown>>;
  return await Promise.all(rows.map(async (r) => ({
    id: Number(r.id),
    settlementNumber: String(r.settlement_number),
    settlementDate: String(r.settlement_date),
    supplierId: Number(r.supplier_id),
    supplierName: String(r.supplier_name || ''),
    amount: roundMoney(Number(r.amount || 0)),
    containerName: r.container_name === null ? null : String(r.container_name),
    journalEntryId: r.journal_entry_id === null ? null : Number(r.journal_entry_id),
    note: String(r.note || ''),
    createdByName: String(r.created_by_name || ''),
    createdAt: String(r.created_at || ''),
    allocations: (
      await db
        .prepare(
          `SELECT tb.tour_booking_number AS tour_booking_number, t.name_ar AS tour_name_ar, a.amount AS amount
           FROM tour_settlement_allocations a
           JOIN tour_bookings tb ON tb.id = a.tour_booking_id
           JOIN tours t ON t.id = tb.tour_id
           WHERE a.settlement_id = ? ORDER BY a.id`
        )
        .all(Number(r.id)) as Array<{ tour_booking_number: string; tour_name_ar: string; amount: number }>
    ).map((a) => ({ tourBookingNumber: a.tour_booking_number, tourNameAr: a.tour_name_ar, amount: roundMoney(a.amount) }))
  })));
}

/**
 * Pay a tour supplier (the operating company) out of the TOURS cash box.
 *
 * The hotel owes the supplier each booking's stored total_cost. The payment
 * is allocated FIFO across the supplier's open bookings (oldest tour_date
 * first); when a booking is named it is allocated first, the remainder
 * spills FIFO to the supplier's other open bookings. Overpaying the
 * supplier's total open due is refused — no overpayment is ever recorded.
 *
 * Money: one balanced journal (Dr COGS_SERVICES 5102 on CC-TOURS / Cr the
 * paying container's account) + a WITHDRAWAL of the TOURS portion of that
 * container. The portion-sufficiency check refuses a settlement the safe
 * cannot cover. Audited.
 */
export async function recordSupplierSettlement(
  db: Db,
  propertyId: number,
  params: {
    supplierId: number;
    tourBookingId?: number | null;
    amount: unknown;
    containerId?: number | null;
    settlementDate?: string;
    note?: string;
    userId: number;
  }
): Promise<{ settlementId: number; settlementNumber: string; amount: number; journalEntryId: number; allocations: Array<{ tourBookingId: number; amount: number }> }> {
  const amount = parseStrictMoney(params.amount);
  if (amount === null) throw new TourControlError('INVALID_AMOUNT', 'مبلغ السداد يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط', 400);
  const settlementDate = params.settlementDate || formatDateISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(settlementDate) || Number.isNaN(Date.parse(settlementDate))) {
    throw new TourControlError('INVALID_DATE', 'تاريخ السداد غير صالح — اختر تاريخًا صحيحًا', 400);
  }
  // QA29: the journal used to post at any client date — backdated
  // into a closed month or future-dated at will.
  if (settlementDate > formatDateISO()) {
    throw new TourControlError('INVALID_DATE', 'تاريخ السداد في المستقبل — السداد يُسجَّل بتاريخ اليوم أو تاريخ مفتوح سابق', 400);
  }
  await assertDayOpen(db, propertyId, settlementDate);
  const supplier = (await db.prepare('SELECT id, name FROM suppliers WHERE id = ? AND property_id = ?').get(params.supplierId, propertyId)) as
    | { id: number; name: string }
    | undefined;
  if (!supplier) throw new TourControlError('SUPPLIER_NOT_FOUND', 'الشركة غير موجودة', 404);

  // Open bookings of this supplier (non-cancelled), oldest first.
  const open = (await db
    .prepare(
      `SELECT tb.id AS id, tb.tour_booking_number AS num, tb.total_cost AS cost,
              COALESCE((SELECT SUM(a.amount) FROM tour_settlement_allocations a WHERE a.tour_booking_id = tb.id), 0)
              + COALESCE(tb.historical_supplier_paid_amount, 0) AS settled
       FROM tour_bookings tb JOIN tours t ON t.id = tb.tour_id
       WHERE tb.property_id = ? AND COALESCE(tb.supplier_id, t.supplier_id) = ? AND tb.status != 'CANCELLED'
       ORDER BY tb.tour_date ASC, tb.id ASC`
    )
    .all(propertyId, params.supplierId)) as Array<{ id: number; num: string; cost: number; settled: number }>;
  const openRows = open
    .map((r) => ({ id: r.id, num: r.num, openDue: roundMoney(Math.max(Number(r.cost || 0) - Number(r.settled || 0), 0)) }))
    .filter((r) => r.openDue > 0);
  const totalOpen = roundMoney(openRows.reduce((s, r) => s + r.openDue, 0));
  if (amount > totalOpen) {
    throw new TourControlError(
      'OVER_SETTLEMENT',
      `مبلغ السداد ${amount} يتجاوز المستحق المفتوح للشركة ${totalOpen} — لا يُسجَّل سداد أكبر من المستحق`,
      409
    );
  }
  if (params.tourBookingId) {
    const named = openRows.find((r) => r.id === Number(params.tourBookingId));
    if (!named) {
      throw new TourControlError('BOOKING_NOT_OPEN', 'الحجز المحدد ليس له مستحق مفتوح لدى هذه الشركة', 409);
    }
  }

  // Cash: the money leaves the TOURS box's portion of the container.
  const toursBoxId = await getBoxIdByDepartment(db, propertyId, 'TOURS');
  const target = await resolveCashTarget(db, propertyId, {
    containerId: params.containerId ? Number(params.containerId) : undefined,
    cashBoxId: toursBoxId ?? undefined
  });
  if (!target) throw new TourControlError('CASH_BOX_REQUIRED', 'خزنة الرحلات غير موجودة — لا يمكن السداد نقدًا', 400);
  if (target.container) {
    await assertContainerCurrency(db, propertyId, target.container, await getBaseCurrency(db, propertyId));
    // QA29 (098): supplier settlement pays from tours cash — bank /
    // wallet / laundry pots refuse (seed portion-links are not a
    // payment-method link).
    await assertMethodContainerLink(db, propertyId, {
      storedMethod: 'CASH', containerId: target.container.id, department: 'TOURS',
      currency: await getBaseCurrency(db, propertyId)
    });
  } else await assertCashBoxBaseCurrency(db, propertyId, target.box);

  return await withTransaction(async () => {
    // QA29: re-derive the open due INSIDE the transaction (booking
    // rows locked on Postgres) — two concurrent settlements both
    // passed the pre-check and paid the same company due twice.
    if (isPostgres()) {
      await db.prepare(
        `SELECT tb.id FROM tour_bookings tb JOIN tours t ON t.id = tb.tour_id
         WHERE tb.property_id = ? AND COALESCE(tb.supplier_id, t.supplier_id) = ? AND tb.status != 'CANCELLED'
         FOR UPDATE OF tb`
      ).all(propertyId, params.supplierId);
    }
    const openNow = (await db
      .prepare(
        `SELECT tb.id AS id, tb.tour_booking_number AS num, tb.total_cost AS cost,
                COALESCE((SELECT SUM(a.amount) FROM tour_settlement_allocations a WHERE a.tour_booking_id = tb.id), 0)
                + COALESCE(tb.historical_supplier_paid_amount, 0) AS settled
         FROM tour_bookings tb JOIN tours t ON t.id = tb.tour_id
         WHERE tb.property_id = ? AND COALESCE(tb.supplier_id, t.supplier_id) = ? AND tb.status != 'CANCELLED'
         ORDER BY tb.tour_date ASC, tb.id ASC`
      )
      .all(propertyId, params.supplierId)) as Array<{ id: number; num: string; cost: number; settled: number }>;
    const openRowsNow = openNow
      .map((r) => ({ id: r.id, num: r.num, openDue: roundMoney(Math.max(Number(r.cost || 0) - Number(r.settled || 0), 0)) }))
      .filter((r) => r.openDue > 0);
    const totalOpenNow = roundMoney(openRowsNow.reduce((sum, r) => sum + r.openDue, 0));
    if (amount > totalOpenNow) {
      throw new TourControlError(
        'OVER_SETTLEMENT',
        `مبلغ السداد ${amount} يتجاوز المستحق المفتوح للشركة ${totalOpenNow} — لا يُسجَّل سداد أكبر من المستحق`,
        409
      );
    }
    if (params.tourBookingId && !openRowsNow.some((r) => r.id === Number(params.tourBookingId))) {
      throw new TourControlError('BOOKING_NOT_OPEN', 'الحجز المحدد ليس له مستحق مفتوح لدى هذه الشركة', 409);
    }
    const settlementNumber = await nextSequenceNumber(db, 'tour_supplier_settlements', 'settlement_number', 'TSS', propertyId);
    const settlementId = Number(
      (
        await db
          .prepare(
            `INSERT INTO tour_supplier_settlements
             (property_id, supplier_id, settlement_number, settlement_date, amount, container_id, note, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(propertyId, supplier.id, settlementNumber, settlementDate, amount, target.container ? target.container.id : null, params.note || '', params.userId)
      ).lastInsertRowid
    );

    // FIFO allocation: the named booking first, then oldest open first.
    const ordered = params.tourBookingId
      ? [openRowsNow.find((r) => r.id === Number(params.tourBookingId))!, ...openRowsNow.filter((r) => r.id !== Number(params.tourBookingId))]
      : openRowsNow;
    let remaining = amount;
    const allocations: Array<{ tourBookingId: number; amount: number }> = [];
    for (const row of ordered) {
      if (remaining <= 0) break;
      const alloc = roundMoney(Math.min(row.openDue, remaining));
      if (alloc <= 0) continue;
      await db.prepare('INSERT INTO tour_settlement_allocations (settlement_id, tour_booking_id, amount) VALUES (?, ?, ?)').run(settlementId, row.id, alloc);
      allocations.push({ tourBookingId: row.id, amount: alloc });
      remaining = roundMoney(remaining - alloc);
    }

    // GL: Dr tour cost (5102, cost centre CC-TOURS) / Cr paying container.
    // The cost is recognised when it is PAID here; the booking itself only
    // ever posted revenue (Dr cash/AR / Cr REV_TOURS) — see getTourProfitReport.
    const ccToursId = await getCostCenterIdByCode(db, propertyId, 'CC-TOURS');
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: settlementDate,
      sourceModule: 'TOURS',
      sourceId: settlementId,
      referenceNumber: settlementNumber,
      description: `سداد شركة رحلات ${supplier.name} — ${settlementNumber}`,
      createdBy: params.userId,
      lines: [
        { accountId: await getAccountIdByRole(db, propertyId, 'COGS_SERVICES'), debit: amount, credit: 0, costCenterId: ccToursId, description: `تكلفة رحلات مسددة — ${supplier.name}` },
        { accountId: target.cashAccountId, debit: 0, credit: amount, description: `سداد ${supplier.name} من خزنة الرحلات` }
      ]
    });
    await db.prepare('UPDATE tour_supplier_settlements SET journal_entry_id = ? WHERE id = ?').run(je.id, settlementId);

    if (target.container) {
      await applyContainerDelta(db, propertyId, target.container, -amount, {
        txType: 'WITHDRAWAL',
        boxTxType: 'PAYMENT',
        description: `سداد شركة رحلات ${supplier.name} — ${settlementNumber}`,
        journalEntryId: je.id,
        boxId: target.box.id,
        referenceType: 'TOUR_SETTLEMENT',
        referenceId: String(settlementId),
        userId: params.userId
      });
    } else {
      const newBal = roundMoney(Number(target.box.current_balance || 0) - amount);
      if (newBal < 0) throw new TourControlError('INSUFFICIENT_CASH', 'رصيد خزنة الرحلات غير كافٍ للسداد', 409);
      await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, target.box.id);
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'PAYMENT', ?, ?, ?, 'TOUR_SETTLEMENT', ?, ?, ?, ?)`
      ).run(propertyId, target.box.id, amount, -amount, newBal, String(settlementId), `سداد شركة رحلات ${supplier.name} — ${settlementNumber}`, je.id, params.userId);
    }

    await writeArabicAuditLog(db, {
      propertyId,
      userId: params.userId,
      action: 'TOUR_SUPPLIER_SETTLEMENT',
      entityType: 'TOUR_SUPPLIER_SETTLEMENT',
      entityId: settlementId,
      entityLabel: settlementNumber,
      messageAr: `تم سداد ${amount} لشركة الرحلات ${supplier.name} (${settlementNumber}) من خزنة الرحلات — قيد ${je.entryNumber}`,
      after: { settlementId, settlementNumber, supplierId: supplier.id, amount, journalEntryId: je.id, allocations }
    });

    return { settlementId, settlementNumber, amount, journalEntryId: je.id, allocations };
  });
}

/**
 * Numbers-first overview for the redesigned tours page (2026-12-28).
 * One read model over the SAME sources as the control view: period
 * totals come from getTourControl rows, today/upcoming/open-due/
 * overdue from plain aggregates over tour_bookings minus settlement
 * allocations. Profit/due figures are computed here; the route
 * strips them for viewers without tours.profit.view.
 */
export interface TourOverview {
  today: string;
  period: { from: string; to: string };
  kpis: {
    todayBookings: number;
    todayPax: number;
    upcoming7Bookings: number;
    upcoming7Pax: number;
    periodBookings: number;
    periodRevenue: number;
    periodDirectCollected: number;
    periodOnFolio: number;
    periodProfit: number;
    periodMarginPct: number;
    periodCommission: number;
    periodGuestDue: number;
    openDue: number;
    openDueBookings: number;
    overdueDue: number;
    overdueBookings: number;
  };
  nextTours: Array<{ id: number; tourBookingNumber: string; tourNameAr: string; tourDate: string; customerName: string; pax: number; totalAmount: number }>;
  rows: Array<Omit<TourControlRow, 'tourNameEn' | 'bookingId'>>;
  suppliers: Array<{ id: number; name: string; openDue: number }>;
}

export async function getTourOverview(
  db: Db,
  propertyId: number,
  filters: { from?: string; to?: string }
): Promise<TourOverview> {
  const today = formatDateISO();
  const from = filters.from || `${today.slice(0, 8)}01`;
  const to = filters.to || today;
  const control = await getTourControl(db, propertyId, { folioLimit: 300 });
  const periodRows = control.rows.filter((r) => r.tourDate >= from && r.tourDate <= to);
  const sum = (rows: TourControlRow[], f: (r: TourControlRow) => number) =>
    roundMoney(rows.reduce((s, r) => s + f(r), 0));
  const revenue = sum(periodRows, (r) => r.totalAmount);
  const profit = roundMoney(revenue - sum(periodRows, (r) => r.totalCost));
  const in7 = new Date(`${today}T00:00:00Z`);
  in7.setUTCDate(in7.getUTCDate() + 7);
  const in7Iso = in7.toISOString().slice(0, 10);
  const todayRows = control.rows.filter((r) => r.tourDate === today);
  const upcomingRows = control.rows.filter((r) => r.tourDate > today && r.tourDate <= in7Iso);
  const openRows = control.rows.filter((r) => r.due > 0);
  const overdueRows = openRows.filter((r) => r.tourDate < today);
  const nextTours = control.rows
    .filter((r) => r.tourDate >= today)
    .sort((a, b) => (a.tourDate === b.tourDate ? a.id - b.id : a.tourDate < b.tourDate ? -1 : 1))
    .slice(0, 5)
    .map((r) => ({
      id: r.id,
      tourBookingNumber: r.tourBookingNumber,
      tourNameAr: r.tourNameAr,
      tourDate: r.tourDate,
      customerName: r.customerName,
      pax: r.adults + r.children,
      totalAmount: r.totalAmount
    }));
  return {
    today,
    period: { from, to },
    kpis: {
      todayBookings: todayRows.length,
      todayPax: todayRows.reduce((s, r) => s + r.adults + r.children, 0),
      upcoming7Bookings: upcomingRows.length,
      upcoming7Pax: upcomingRows.reduce((s, r) => s + r.adults + r.children, 0),
      periodBookings: periodRows.length,
      periodRevenue: revenue,
      periodDirectCollected: sum(periodRows, (r) =>
        r.collectedNote === 'DIRECT' || r.collectedNote === 'CREDIT_APPROVED' || r.collectedNote === 'MIGRATED' ? r.collected : 0
      ),
      periodOnFolio: sum(periodRows, (r) => (r.collectedNote === 'FOLIO' ? r.totalAmount : 0)),
      periodProfit: profit,
      periodMarginPct: revenue > 0 ? roundMoney((profit / revenue) * 100) : 0,
      periodCommission: sum(periodRows, (r) => r.commissionAmount),
      periodGuestDue: sum(periodRows, (r) => r.guestDue),
      openDue: sum(openRows, (r) => r.due),
      openDueBookings: openRows.length,
      overdueDue: sum(overdueRows, (r) => r.due),
      overdueBookings: overdueRows.length
    },
    nextTours,
    // QA30: tourNameEn/bookingId are never rendered by ToursPage —
    // dropping them trims every overview payload (300 rows) for free.
    rows: control.rows.slice(0, 300).map(({ tourNameEn: _en, bookingId: _bid, ...r }) => r),
    suppliers: control.suppliers
  };
}
