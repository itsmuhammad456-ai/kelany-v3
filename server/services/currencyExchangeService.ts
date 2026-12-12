import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError, getAccountIdByRole, nextSequenceNumber, postJournalEntry } from './accountingService.ts';
import {
  applyContainerDelta,
  getBoxIdByDepartment,
  getPortionBalance,
  type ContainerRow
} from './cashContainerService.ts';
import { getBaseCurrency, getStoredRate } from './fxService.ts';

/**
 * Guest currency exchange (الصرافة) at the front desk.
 *
 * The guest hands the receptionist foreign cash and receives the
 * base-currency equivalent from the front-desk drawer (CB-FD) at the
 * STORED rate — or the reverse (guest gives base cash, receives
 * foreign cash). The money never leaves the drawer: it is a
 * container transfer inside CB-FD between the shared base cash
 * container and the foreign cash container, at the FROZEN quoted
 * amounts. The guest always gets exactly what was quoted — the
 * destination amount is never recomputed from a rate at execution
 * time, and there is NO auto-cover: the drawer is the drawer, so a
 * shortfall is refused with the available amount named.
 *
 * The journal is posted in the base currency, with the spread going
 * to the FX gain/loss accounts (G1 fix — migration 032 adds 4910/5910):
 * each leg is valued at the CURRENT stored rate for its own currency,
 * so the container GL accounts match their real balances exactly.
 * The guest still gets exactly what was quoted — the frozen quoted
 * amounts move the containers; only the GL valuation uses the stored
 * rate, and the difference between the two valuations is a real FX
 * gain/loss for the hotel, not something to bury in a container
 * account. When the quoted rate equals the stored rate the spread is
 * zero and no FX leg is posted.
 */

export type ExchangeDirection = 'FOREIGN_TO_BASE' | 'BASE_TO_FOREIGN';

export type CurrencyExchangeRow = {
  id: number;
  property_id: number;
  exchange_number: string;
  guest_name: string;
  guest_id: number | null;
  booking_id: number | null;
  stay_id: number | null;
  room_number: string | null;
  direction: ExchangeDirection;
  foreign_currency: string;
  foreign_amount: number;
  base_currency: string;
  base_amount: number;
  fx_rate: number;
  fx_source: string;
  fx_rate_at: string | null;
  from_container_id: number;
  to_container_id: number;
  cash_box_id: number;
  status: string;
  approval_method: string | null;
  approver_name: string | null;
  approval_request_id: number | null;
  voucher_number: string | null;
  journal_entry_id: number | null;
  notes: string | null;
  requested_by: number;
  approved_by: number | null;
  approved_at: string | null;
  executed_at: string | null;
  rejection_reason: string | null;
  created_at: string;
};

export async function getExchangeOrThrow(db: Db, propertyId: number, exchangeId: number): Promise<CurrencyExchangeRow> {
  const row = await db
    .prepare('SELECT * FROM currency_exchanges WHERE id = ? AND property_id = ?')
    .get(exchangeId, propertyId) as CurrencyExchangeRow | undefined;
  if (!row) throw new AccountingError('NOT_FOUND', 'عملية الصرافة غير موجودة', 404);
  return row;
}

/**
 * Serialize a currency_exchanges row to the camelCase shape the
 * frontend ExchangeRecord type expects. The raw DB row is snake_case;
 * returning it unwrapped would render every field undefined in the
 * modal's success state and receipt (caught at integration, before
 * any push). Extras come from joins the caller already made.
 */
export type SerializedExchange = {
  id: number;
  exchangeNumber: string;
  voucherNumber: string | null;
  status: string;
  direction: ExchangeDirection;
  foreignCurrency: string;
  foreignAmount: number;
  baseCurrency: string;
  baseAmount: number;
  fxRate: number;
  fxSource: string;
  fxRateAt: string | null;
  guestName: string;
  roomNumber: string | null;
  approvalMethod: 'SYSTEM' | 'PHONE';
  approverName: string | null;
  approvalRequestNumber: string | null;
  approvalRequestId: number | null;
  journalEntryId: number | null;
  journalNumber: string | null;
  executedAt: string | null;
  requesterName: string | null;
  approverUserName: string | null;
  guestId: number | null;
  bookingId: number | null;
  stayId: number | null;
  boxNameAr: string | null;
  notes: string | null;
  createdAt: string;
};

export function serializeExchange(
  row: CurrencyExchangeRow,
  extras?: {
    approvalRequestNumber?: string | null;
    journalNumber?: string | null;
    requesterName?: string | null;
    approverUserName?: string | null;
    boxNameAr?: string | null;
  }
): SerializedExchange {
  return {
    id: row.id,
    exchangeNumber: row.exchange_number,
    voucherNumber: row.voucher_number,
    status: row.status,
    direction: row.direction,
    foreignCurrency: row.foreign_currency,
    foreignAmount: row.foreign_amount,
    baseCurrency: row.base_currency,
    baseAmount: row.base_amount,
    fxRate: row.fx_rate,
    fxSource: row.fx_source,
    fxRateAt: row.fx_rate_at,
    guestName: row.guest_name,
    roomNumber: row.room_number,
    approvalMethod: row.approval_method === 'PHONE' ? 'PHONE' : 'SYSTEM',
    approverName: row.approver_name,
    approvalRequestNumber: extras?.approvalRequestNumber ?? null,
    approvalRequestId: row.approval_request_id,
    journalEntryId: row.journal_entry_id,
    journalNumber: extras?.journalNumber ?? null,
    executedAt: row.executed_at,
    requesterName: extras?.requesterName ?? null,
    approverUserName: extras?.approverUserName ?? null,
    guestId: row.guest_id,
    bookingId: row.booking_id,
    stayId: row.stay_id,
    boxNameAr: extras?.boxNameAr ?? null,
    notes: row.notes,
    createdAt: row.created_at
  };
}

export async function nextExchangeNumber(db: Db, propertyId: number): Promise<string> {
  return await nextSequenceNumber(db, 'currency_exchanges', 'exchange_number', 'EXC', propertyId);
}

/**
 * Resolve the two containers an exchange moves between, plus the
 * front-desk drawer. Base cash = the CASH-kind container in the base
 * currency that is shared (CNT-CB-FB); foreign cash = the single
 * CASH-kind container in the foreign currency.
 */
export async function resolveExchangeContainers(
  db: Db,
  propertyId: number,
  foreignCurrency: string
): Promise<{ baseContainer: ContainerRow; foreignContainer: ContainerRow; fdBoxId: number; fdBoxNameAr: string }> {
  const base = await getBaseCurrency(db, propertyId);
  const foreign = String(foreignCurrency || '').toUpperCase();

  const baseContainer = await db
    .prepare(
      `SELECT * FROM cash_containers
       WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) = ? AND is_shared = true AND is_active = true
       ORDER BY id ASC LIMIT 1`
    )
    .get(propertyId, base) as ContainerRow | undefined;
  if (!baseContainer) {
    throw new AccountingError('CONTAINER_NOT_FOUND', `لا توجد حاوية نقدية مشتركة بالعملة الأساسية (${base})`, 404);
  }

  const foreignContainer = await db
    .prepare(
      `SELECT * FROM cash_containers
       WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) = ? AND is_active = true
       ORDER BY id ASC LIMIT 1`
    )
    .get(propertyId, foreign) as ContainerRow | undefined;
  if (!foreignContainer) {
    throw new AccountingError('CONTAINER_NOT_FOUND', `لا توجد حاوية نقدية بعملة ${foreign} — لا يمكن صرف هذه العملة`, 404);
  }

  const fdBoxId = await getBoxIdByDepartment(db, propertyId, 'FRONT_DESK');
  if (!fdBoxId) {
    throw new AccountingError('CASH_BOX_NOT_FOUND', 'لا توجد خزنة استقبال (FRONT_DESK) لتنفيذ الصرافة منها', 404);
  }
  const fdBox = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(fdBoxId, propertyId) as
    | { name_ar: string }
    | undefined;

  return { baseContainer, foreignContainer, fdBoxId, fdBoxNameAr: fdBox?.name_ar || '' };
}

/** Which container is the source / destination for a direction. */
export function exchangeSides(
  direction: ExchangeDirection,
  baseContainer: ContainerRow,
  foreignContainer: ContainerRow
): { from: ContainerRow; to: ContainerRow } {
  return direction === 'FOREIGN_TO_BASE'
    ? { from: baseContainer, to: foreignContainer }
    : { from: foreignContainer, to: baseContainer };
}

/**
 * Quote an exchange at the STORED foreign→base rate. Refuses (never
 * 1:1) when no rate is known.
 */
export async function computeExchangeQuote(
  db: Db,
  propertyId: number,
  direction: ExchangeDirection,
  foreignCurrency: string,
  foreignAmount: number
): Promise<{ fxRate: number; fxSource: string; fxRateAt: string; baseAmount: number; baseCurrency: string }> {
  const base = await getBaseCurrency(db, propertyId);
  const foreign = String(foreignCurrency || '').toUpperCase();
  if (!['FOREIGN_TO_BASE', 'BASE_TO_FOREIGN'].includes(direction)) {
    throw new AccountingError('INVALID_DIRECTION', 'اتجاه الصرافة غير صحيح', 400);
  }
  const amt = roundMoney(Number(foreignAmount || 0));
  if (!Number.isFinite(amt) || amt <= 0) {
    throw new AccountingError('AMOUNT_INVALID', 'مبلغ الصرافة يجب أن يكون رقمًا أكبر من صفر', 400);
  }
  const stored = await getStoredRate(db, propertyId, foreign, base);
  if (!stored) {
    throw new AccountingError(
      'FX_RATE_UNKNOWN',
      `لا يوجد سعر صرف معروف من ${foreign} إلى ${base} — حدّث أسعار الصرف قبل الصرافة`,
      400
    );
  }
  return {
    fxRate: stored.rate,
    fxSource: stored.source,
    fxRateAt: stored.fetchedAt,
    baseAmount: roundMoney(amt * stored.rate),
    baseCurrency: base
  };
}

/**
 * Value of an amount in the base currency at the CURRENT stored rate.
 * A base-currency amount is already base; a foreign amount is
 * converted at the stored rate — and refuses (never 1:1) when no rate
 * is known. This is the GL valuation of a container movement, NOT the
 * quoted amount the guest was promised.
 */
async function valueInBaseCurrency(
  db: Db,
  propertyId: number,
  currency: string,
  amount: number
): Promise<number> {
  const base = await getBaseCurrency(db, propertyId);
  if (String(currency).toUpperCase() === base.toUpperCase()) return roundMoney(amount);
  const stored = await getStoredRate(db, propertyId, currency, base);
  if (!stored) {
    throw new AccountingError(
      'FX_RATE_UNKNOWN',
      `لا يوجد سعر صرف معروف من ${currency} إلى ${base} لترحيل القيد`,
      400
    );
  }
  return roundMoney(amount * stored.rate);
}

/**
 * Execute an APPROVED exchange: move the frozen amounts between the
 * two containers inside the FD drawer, post ONE balanced journal,
 * audit. The caller owns the exchange-row status update (approval
 * flow vs phone path) — this only moves money + journal + audit.
 * Throws INSUFFICIENT_CASH 409 (naming the box and the available
 * amount) when the FD source portion cannot cover the frozen
 * from-amount. No auto-cover: the drawer is the drawer.
 */
export async function executeExchangeTransfer(
  db: Db,
  propertyId: number,
  exchange: CurrencyExchangeRow,
  approver: AuthUser
): Promise<{ journalEntryId: number; journalNumber: string }> {
  const { baseContainer, foreignContainer, fdBoxId, fdBoxNameAr } = await resolveExchangeContainers(
    db,
    propertyId,
    exchange.foreign_currency
  );
  const { from, to } = exchangeSides(exchange.direction, baseContainer, foreignContainer);

  // Frozen amounts — the guest gets exactly what was quoted.
  const fromAmount =
    exchange.direction === 'FOREIGN_TO_BASE' ? roundMoney(exchange.base_amount) : roundMoney(exchange.foreign_amount);
  const toAmount =
    exchange.direction === 'FOREIGN_TO_BASE' ? roundMoney(exchange.foreign_amount) : roundMoney(exchange.base_amount);

  // Strict FD-portion sufficiency, no auto-cover.
  const sourcePortion = await getPortionBalance(db, propertyId, from.id, fdBoxId);
  if (sourcePortion < fromAmount) {
    throw new AccountingError(
      'INSUFFICIENT_CASH',
      `الحصة المتاحة من حاوية ${from.name_ar} في خزنة ${fdBoxNameAr} ${sourcePortion} ${from.currency} والمبلغ المطلوب ${fromAmount} ${from.currency}`,
      409
    );
  }

  // G1: value EACH leg at the CURRENT stored rate for its own
  // currency. The frozen quote decides what the guest receives (the
  // container movements above); the GL legs must reflect what those
  // movements are worth now, or the foreign container's GL account
  // drifts from its real balance by the spread. The spread itself is
  // a real FX gain/loss (4910/5910), never absorbed into a container.
  const valueGivenBase = await valueInBaseCurrency(db, propertyId, from.currency, fromAmount);
  const valueReceivedBase = await valueInBaseCurrency(db, propertyId, to.currency, toAmount);
  const fxGainLoss = roundMoney(valueReceivedBase - valueGivenBase);

  // from→to stored rate for the movement rows (falls back to the
  // frozen quote, inverted when the quote runs the other way).
  const storedFx = await getStoredRate(db, propertyId, from.currency, to.currency);
  const fxRate =
    storedFx?.rate ??
    (exchange.direction === 'FOREIGN_TO_BASE' ? 1 / exchange.fx_rate : exchange.fx_rate);
  const fxSource = storedFx?.source ?? exchange.fx_source;

  const jeLines: Array<{ accountId: number; debit: number; credit: number; description: string }> = [
    { accountId: to.account_id, debit: valueReceivedBase, credit: 0, description: `صرافة وارد من ${from.name_ar}` },
    { accountId: from.account_id, debit: 0, credit: valueGivenBase, description: `صرافة صادر إلى ${to.name_ar}` }
  ];
  if (fxGainLoss > 0) {
    jeLines.push({
      accountId: await getAccountIdByRole(db, propertyId, 'FX_GAIN'),
      debit: 0,
      credit: fxGainLoss,
      description: `أرباح فرق صرف — سعر التنفيذ ${exchange.fx_rate} مقابل السعر المخزّن`
    });
  } else if (fxGainLoss < 0) {
    jeLines.push({
      accountId: await getAccountIdByRole(db, propertyId, 'FX_LOSS'),
      debit: Math.abs(fxGainLoss),
      credit: 0,
      description: `خسائر فرق صرف — سعر التنفيذ ${exchange.fx_rate} مقابل السعر المخزّن`
    });
  }

  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: formatDateISO(),
    sourceModule: 'CURRENCY_EXCHANGE',
    sourceId: exchange.id,
    referenceNumber: exchange.exchange_number,
    description: `صرافة للضيف ${exchange.guest_name}: ${exchange.foreign_amount} ${exchange.foreign_currency} = ${exchange.base_amount} ${exchange.base_currency} بسعر ${exchange.fx_rate}${fxGainLoss !== 0 ? ` — فرق صرف ${fxGainLoss > 0 ? '+' : ''}${fxGainLoss}` : ''}`,
    createdBy: exchange.requested_by,
    approvedBy: approver.id,
    lines: jeLines
  });

  const outDescription = `صرافة ${exchange.exchange_number} — ${fromAmount} ${from.currency} = ${toAmount} ${to.currency} بسعر ${exchange.fx_rate} (${exchange.fx_source}) — الضيف ${exchange.guest_name}`;
  await applyContainerDelta(db, propertyId, from, -fromAmount, {
    txType: 'TRANSFER_OUT',
    boxTxType: 'TRANSFER_OUT',
    description: outDescription,
    journalEntryId: je.id,
    counterContainerId: to.id,
    boxId: fdBoxId,
    fxRate,
    fxSource,
    amountConverted: toAmount,
    referenceType: 'CURRENCY_EXCHANGE',
    referenceId: String(exchange.id),
    userId: approver.id
  });
  await applyContainerDelta(db, propertyId, to, toAmount, {
    txType: 'TRANSFER_IN',
    boxTxType: 'TRANSFER_IN',
    description: `صرافة ${exchange.exchange_number} — ${fromAmount} ${from.currency} = ${toAmount} ${to.currency} بسعر ${exchange.fx_rate} (${exchange.fx_source}) — الضيف ${exchange.guest_name}`,
    journalEntryId: je.id,
    counterContainerId: from.id,
    boxId: fdBoxId,
    fxRate,
    fxSource,
    amountConverted: fromAmount,
    referenceType: 'CURRENCY_EXCHANGE',
    referenceId: String(exchange.id),
    userId: approver.id
  });

  await writeArabicAuditLog(db, {
    propertyId,
    userId: approver.id,
    username: approver.username,
    action: 'CURRENCY_EXCHANGE_EXECUTED',
    entityType: 'CURRENCY_EXCHANGE',
    entityId: exchange.id,
    entityLabel: exchange.exchange_number,
    messageAr: `تم تنفيذ صرف عملة للضيف ${exchange.guest_name}: ${exchange.foreign_amount} ${exchange.foreign_currency} = ${exchange.base_amount} ${exchange.base_currency} بسعر ${exchange.fx_rate} (${exchange.fx_source}) — سند الصرف ${exchange.exchange_number} — قيد ${je.entryNumber}`,
    after: {
      exchangeId: exchange.id,
      exchangeNumber: exchange.exchange_number,
      direction: exchange.direction,
      foreignAmount: exchange.foreign_amount,
      foreignCurrency: exchange.foreign_currency,
      baseAmount: exchange.base_amount,
      baseCurrency: exchange.base_currency,
      fxRate: exchange.fx_rate,
      valueGivenBase,
      valueReceivedBase,
      fxGainLoss,
      journalEntryId: je.id,
      journalNumber: je.entryNumber
    }
  });

  return { journalEntryId: je.id, journalNumber: je.entryNumber };
}
