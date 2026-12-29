import { createHash } from 'node:crypto';
import { isPostgres, withTransaction, type Db } from '../db/database.ts';
import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import { getAccountIdByRole, getCostCenterIdByCode, nextSequenceNumber, postJournalEntry } from './accountingService.ts';
import { applyContainerDelta, assertContainerCurrency, getBoxIdByDepartment, resolveCashTarget } from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import { writeArabicAuditLog } from '../middleware/auth.ts';
import { assertMethodContainerLink } from './paymentMethodService.ts';

/**
 * Kelany 1 → Kelany 3 tours migration (migration 097).
 *
 * Historical collected / supplier-paid amounts are stored on the
 * booking row and create NO journal and NO container movement — that
 * money moved in the old system. The open guest due and supplier due
 * are real balances here: collecting the guest due later
 * (collectMigratedTourDue) and settling the supplier later
 * (recordSupplierSettlement) each post one balanced journal and move
 * the tours container exactly once.
 */

export class TourMigrationError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface Kelany1TourRow {
  tourDate: string;
  tourName: string;
  supplierName: string;
  guestName: string;
  roomNumber: string;
  saleAmount: number;
  costAmount: number;
  guestCollected: number;
  collectedCurrency: string;
  guestRemaining: number;
  supplierPaid: number;
  supplierRemaining: number;
  employeeName: string;
}

const norm = (s: string) =>
  String(s || '')
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/[إأآا]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Stable source reference from row content — re-import never duplicates. */
export function kelany1SourceRef(row: Kelany1TourRow): string {
  const key = [
    row.tourDate, row.tourName, row.supplierName, row.guestName, row.roomNumber,
    row.saleAmount.toFixed(2), row.costAmount.toFixed(2), row.guestCollected.toFixed(2),
    row.collectedCurrency, row.guestRemaining.toFixed(2), row.supplierPaid.toFixed(2),
    row.supplierRemaining.toFixed(2), row.employeeName
  ].join('|');
  return `K1-TOUR-${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32)}`;
}

function validateRow(raw: Record<string, unknown>, index: number): Kelany1TourRow {
  const money = (key: string) => {
    const n = parseStrictMoney(raw[key], { allowZero: true });
    if (n === null) throw new TourMigrationError('INVALID_ROW', `صف ${index + 1}: مبلغ «${key}» غير صالح`, 400);
    return n;
  };
  const row: Kelany1TourRow = {
    tourDate: String(raw.tourDate || '').slice(0, 10),
    tourName: String(raw.tourName || '').trim(),
    supplierName: String(raw.supplierName || '').trim(),
    guestName: String(raw.guestName || '').trim(),
    roomNumber: String(raw.roomNumber || '').trim(),
    saleAmount: money('saleAmount'),
    costAmount: money('costAmount'),
    guestCollected: money('guestCollected'),
    collectedCurrency: String(raw.collectedCurrency || '').trim().toUpperCase(),
    guestRemaining: money('guestRemaining'),
    supplierPaid: money('supplierPaid'),
    supplierRemaining: money('supplierRemaining'),
    employeeName: String(raw.employeeName || '').trim()
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.tourDate) || Number.isNaN(Date.parse(row.tourDate))) {
    throw new TourMigrationError('INVALID_ROW', `صف ${index + 1}: تاريخ الرحلة غير صالح`, 400);
  }
  if (!row.tourName || !row.supplierName) {
    throw new TourMigrationError('INVALID_ROW', `صف ${index + 1}: اسم الرحلة والشركة مطلوبان`, 400);
  }
  if (roundMoney(row.guestCollected + row.guestRemaining) !== row.saleAmount) {
    throw new TourMigrationError('INVALID_ROW', `صف ${index + 1}: تحصيل النزيل + المتبقي لا يساوي سعر البيع`, 400);
  }
  if (roundMoney(row.supplierPaid + row.supplierRemaining) !== row.costAmount) {
    throw new TourMigrationError('INVALID_ROW', `صف ${index + 1}: سداد الشركة + المتبقي لا يساوي التكلفة`, 400);
  }
  return row;
}

async function findOrCreateSupplier(db: Db, pid: number, name: string): Promise<{ id: number; created: boolean }> {
  const existing = (await db.prepare('SELECT id, name FROM suppliers WHERE property_id = ?').all(pid)) as Array<{ id: number; name: string }>;
  const hit = existing.find((s) => norm(s.name) === norm(name));
  if (hit) return { id: Number(hit.id), created: false };
  const code = `SUP-K1-${createHash('sha256').update(norm(name), 'utf8').digest('hex').slice(0, 10).toUpperCase()}`;
  const ins = await db
    .prepare('INSERT INTO suppliers (property_id, code, name, is_active) VALUES (?, ?, ?, ?)')
    .run(pid, code, name, true);
  return { id: Number(ins.lastInsertRowid), created: true };
}

async function findOrCreateCatalogTour(
  db: Db, pid: number, name: string, supplierId: number
): Promise<{ id: number; created: boolean }> {
  const existing = (await db
    .prepare('SELECT id, name_ar, supplier_id FROM tours WHERE property_id = ?')
    .all(pid)) as Array<{ id: number; name_ar: string; supplier_id: number | null }>;
  const hit = existing.find((t) => norm(t.name_ar) === norm(name) && Number(t.supplier_id || 0) === supplierId);
  if (hit) return { id: Number(hit.id), created: false };
  const code = `TOUR-K1-${createHash('sha256').update(`${norm(name)}|${supplierId}`, 'utf8').digest('hex').slice(0, 10).toUpperCase()}`;
  // Historical sale is a booking TOTAL with no participant count in the
  // source, so no per-person price can be derived honestly. The catalog
  // entry is created INACTIVE with zero prices for the manager to price
  // and activate; migrated bookings keep their frozen totals regardless.
  const ins = await db
    .prepare(
      `INSERT INTO tours (property_id, code, name_ar, name_en, supplier_id, capacity, adult_price, child_price, cost_per_person, commission_percent, is_active)
       VALUES (?, ?, ?, ?, ?, 20, 0, 0, 0, 0, ?)`
    )
    .run(pid, code, name, name, supplierId, false);
  return { id: Number(ins.lastInsertRowid), created: true };
}

/** Match a real stay only when room + date + guest name all agree uniquely. */
async function matchStay(
  db: Db, pid: number, row: Kelany1TourRow
): Promise<{ bookingId: number; stayId: number; guestId: number } | null> {
  if (!row.roomNumber || !row.guestName) return null;
  const stays = (await db
    .prepare(
      `SELECT st.id AS stay_id, st.booking_id AS booking_id, bk.primary_guest_id AS guest_id,
              g.full_name AS full_name, g.full_name_ar AS full_name_ar
       FROM stays st
       JOIN rooms r ON r.id = st.room_id
       JOIN bookings bk ON bk.id = st.booking_id
       JOIN guests g ON g.id = bk.primary_guest_id
       WHERE st.property_id = ? AND r.room_number = ?
         AND st.check_in_date <= ? AND st.check_out_date >= ?
         AND st.status != 'CANCELLED' AND bk.status != 'CANCELLED'`
    )
    .all(pid, row.roomNumber, row.tourDate, row.tourDate)) as Array<Record<string, unknown>>;
  const wanted = norm(row.guestName);
  const hits = stays.filter((s) => {
    const names = [norm(String(s.full_name || '')), norm(String(s.full_name_ar || ''))].filter(Boolean);
    return names.some((n) => n === wanted || n.includes(wanted) || wanted.includes(n));
  });
  if (hits.length !== 1) return null;
  return { bookingId: Number(hits[0].booking_id), stayId: Number(hits[0].stay_id), guestId: Number(hits[0].guest_id) };
}

/** Match the recording employee by unique name-token subset; else null. */
async function matchEmployeeUserId(db: Db, pid: number, employeeName: string): Promise<number | null> {
  if (!employeeName) return null;
  const employees = (await db
    .prepare('SELECT id, full_name, user_id FROM employees WHERE property_id = ?')
    .all(pid)) as Array<{ id: number; full_name: string; user_id: number | null }>;
  const wantedTokens = norm(employeeName).split(' ').filter(Boolean);
  const hits = employees.filter((e) => {
    const tokens = norm(e.full_name).split(' ').filter(Boolean);
    return wantedTokens.every((t) => tokens.includes(t)) || tokens.every((t) => wantedTokens.includes(t));
  });
  if (hits.length !== 1 || !hits[0].user_id) return null;
  return Number(hits[0].user_id);
}

export interface Kelany1ImportResult {
  imported: number;
  skippedExisting: number;
  suppliersCreated: number;
  catalogToursCreated: number;
  staysMatched: number;
  totals: {
    bookings: number; revenue: number; cost: number; profit: number;
    historicalCollected: number; guestDue: number;
    historicalSupplierPaid: number; supplierDue: number;
  };
}

export async function importKelany1Tours(
  db: Db, propertyId: number, rawRows: unknown, user: { id: number; username?: string }
): Promise<Kelany1ImportResult> {
  if (!Array.isArray(rawRows) || rawRows.length === 0 || rawRows.length > 1000) {
    throw new TourMigrationError('INVALID_ROWS', 'أرسل صفوف الرحلات المرحّلة أولاً', 400);
  }
  const rows = rawRows.map((r, i) => validateRow((r || {}) as Record<string, unknown>, i));
  // QA29: historical amounts are base-currency figures — a row whose
  // collected currency is foreign/bogus used to import 1:1 as EGP and
  // corrupt the open guest due. Convert in Kelany 1 first, or the
  // manager records the FX explicitly; never guess a rate here.
  const baseCurrency = (await getBaseCurrency(db, propertyId)).toUpperCase();
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i].collectedCurrency) rows[i].collectedCurrency = baseCurrency;
    if (rows[i].collectedCurrency !== baseCurrency) {
      throw new TourMigrationError(
        'INVALID_ROW',
        `صف ${i + 1}: عملة التحصيل التاريخي ${rows[i].collectedCurrency} ليست العملة الأساسية ${baseCurrency} — حوّل المبلغ للعملة الأساسية بسعره التاريخي قبل الترحيل حتى لا يُرحَّل 1:1`,
        400
      );
    }
  }
  const refs = rows.map(kelany1SourceRef);
  if (new Set(refs).size !== refs.length) {
    throw new TourMigrationError('DUPLICATE_ROWS', 'فيه صفوف مكررة حرفيًا في الملف — راجعها قبل الترحيل', 400);
  }

  return await withTransaction(async () => {
    let imported = 0;
    let skippedExisting = 0;
    let suppliersCreated = 0;
    let catalogToursCreated = 0;
    let staysMatched = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const sourceRef = refs[i];
      const existing = await db
        .prepare('SELECT id FROM tour_bookings WHERE property_id = ? AND source_ref = ?')
        .get(propertyId, sourceRef);
      if (existing) { skippedExisting++; continue; }

      const supplier = await findOrCreateSupplier(db, propertyId, row.supplierName);
      if (supplier.created) suppliersCreated++;
      const catalog = await findOrCreateCatalogTour(db, propertyId, row.tourName, supplier.id);
      if (catalog.created) catalogToursCreated++;
      const stay = await matchStay(db, propertyId, row);
      if (stay) staysMatched++;
      const employeeUserId = await matchEmployeeUserId(db, propertyId, row.employeeName);
      const num = await nextSequenceNumber(db, 'tour_bookings', 'tour_booking_number', 'TUR', propertyId, Number(row.tourDate.slice(0, 4)));

      await db
        .prepare(
          `INSERT INTO tour_bookings (
             property_id, tour_booking_number, tour_id, tour_date, booking_id, stay_id, guest_id,
             customer_name, adults, children, total_amount, total_cost, commission_amount,
             billing_mode, status, participants_json, journal_entry_id, created_by, supplier_id,
             source_system, source_ref, source_label, source_guest_name, source_room_number,
             source_employee_name, historical_collected_amount, historical_collected_currency,
             historical_supplier_paid_amount
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, 'DIRECT_PAYMENT', 'COMPLETED', '[]', NULL, ?, ?,
                     'KELANY1', ?, 'مرحّلة من كيلاني 1', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          propertyId, num, catalog.id, row.tourDate,
          stay?.bookingId ?? null, stay?.stayId ?? null, stay?.guestId ?? null,
          row.guestName || 'عميل خارجي — مرحّل من كيلاني 1',
          row.saleAmount, row.costAmount,
          employeeUserId ?? user.id, supplier.id,
          sourceRef, row.guestName, row.roomNumber, row.employeeName,
          row.guestCollected, row.collectedCurrency, row.supplierPaid
        );
      imported++;
    }

    const totals = {
      bookings: rows.length,
      revenue: roundMoney(rows.reduce((s, r) => s + r.saleAmount, 0)),
      cost: roundMoney(rows.reduce((s, r) => s + r.costAmount, 0)),
      profit: 0,
      historicalCollected: roundMoney(rows.reduce((s, r) => s + r.guestCollected, 0)),
      guestDue: roundMoney(rows.reduce((s, r) => s + r.guestRemaining, 0)),
      historicalSupplierPaid: roundMoney(rows.reduce((s, r) => s + r.supplierPaid, 0)),
      supplierDue: roundMoney(rows.reduce((s, r) => s + r.supplierRemaining, 0))
    };
    totals.profit = roundMoney(totals.revenue - totals.cost);

    await writeArabicAuditLog(db, {
      propertyId, userId: user.id, username: user.username,
      action: 'TOURS_KELANY1_IMPORTED', entityType: 'TOUR_BOOKING', entityId: 'KELANY1-IMPORT',
      entityLabel: 'رحلات مرحّلة من كيلاني 1',
      messageAr: `تم ترحيل ${imported} رحلة من كيلاني 1 (${skippedExisting} موجودة من قبل) بمبيعات ${totals.revenue} وربح ${totals.profit} — المحصّل والمسدّد تاريخيًا بلا قيود جديدة، ومتبقي نزيل ${totals.guestDue} ومستحق شركات ${totals.supplierDue}`,
      after: { imported, skippedExisting, suppliersCreated, catalogToursCreated, staysMatched, totals }
    });

    return { imported, skippedExisting, suppliersCreated, catalogToursCreated, staysMatched, totals };
  });
}

/**
 * Collect the still-open guest due of a migrated tour inside Kelany 3.
 * One balanced journal (Dr tours container / Cr REV_TOURS for the part
 * collected here) + one container deposit. Over-collection refused.
 */
export async function collectMigratedTourDue(
  db: Db, propertyId: number,
  params: { tourBookingId: number; amount: unknown; containerId?: number | null; userId: number; username?: string }
): Promise<{ collectionId: number; amount: number; guestDueAfter: number; journalEntryId: number }> {
  const amount = parseStrictMoney(params.amount);
  if (amount === null) throw new TourMigrationError('INVALID_AMOUNT', 'مبلغ التحصيل يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط', 400);
  const booking = (await db
    .prepare(
      `SELECT tb.*, t.name_ar AS tour_name_ar FROM tour_bookings tb JOIN tours t ON t.id = tb.tour_id
       WHERE tb.id = ? AND tb.property_id = ?`
    )
    .get(params.tourBookingId, propertyId)) as Record<string, unknown> | undefined;
  if (!booking) throw new TourMigrationError('NOT_FOUND', 'حجز الرحلة غير موجود', 404);
  if (String(booking.source_system || '') !== 'KELANY1') {
    throw new TourMigrationError('NOT_MIGRATED', 'التحصيل اللاحق ده للرحلات المرحّلة من كيلاني 1 بس', 409);
  }
  const later = (await db
    .prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM tour_guest_collections WHERE tour_booking_id = ?')
    .get(params.tourBookingId)) as { s: number };
  const guestDue = roundMoney(
    Number(booking.total_amount || 0) - Number(booking.historical_collected_amount || 0) - Number(later.s || 0)
  );
  if (amount > guestDue) {
    throw new TourMigrationError('OVER_COLLECTION', `مبلغ التحصيل ${amount} يتجاوز المتبقي على النزيل ${guestDue} — لا يُسجَّل تحصيل أكبر من المستحق`, 409);
  }

  const toursBoxId = await getBoxIdByDepartment(db, propertyId, 'TOURS');
  const target = await resolveCashTarget(db, propertyId, {
    containerId: params.containerId ? Number(params.containerId) : undefined,
    cashBoxId: toursBoxId ?? undefined
  });
  if (!target) throw new TourMigrationError('CASH_BOX_REQUIRED', 'خزنة الرحلات غير موجودة — لا يمكن التحصيل نقدًا', 400);
  if (target.container) {
    await assertContainerCurrency(db, propertyId, target.container, await getBaseCurrency(db, propertyId));
    // QA29 (098): migrated-due collection is tours cash — bank /
    // wallet / laundry pots refuse even though the seed portion-links
    // every container to the tours box.
    await assertMethodContainerLink(db, propertyId, {
      storedMethod: 'CASH', containerId: target.container.id, department: 'TOURS',
      currency: await getBaseCurrency(db, propertyId)
    });
  }

  return await withTransaction(async () => {
    // QA29: re-read the due INSIDE the transaction (row-locked on
    // Postgres) — two concurrent full collections both passed the
    // pre-check above and double-collected the same due.
    if (isPostgres()) {
      await db.prepare('SELECT id FROM tour_bookings WHERE id = ? AND property_id = ? FOR UPDATE').get(params.tourBookingId, propertyId);
    }
    const laterNow = (await db
      .prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM tour_guest_collections WHERE tour_booking_id = ?')
      .get(params.tourBookingId)) as { s: number };
    const dueNow = roundMoney(
      Number(booking.total_amount || 0) - Number(booking.historical_collected_amount || 0) - Number(laterNow.s || 0)
    );
    if (amount > dueNow) {
      throw new TourMigrationError('OVER_COLLECTION', `مبلغ التحصيل ${amount} يتجاوز المتبقي على النزيل ${Math.max(dueNow, 0)} — لا يُسجَّل تحصيل أكبر من المستحق`, 409);
    }
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'TOURS',
      referenceNumber: String(booking.tour_booking_number),
      description: `تحصيل متبقي رحلة مرحّلة من كيلاني 1 ${String(booking.tour_name_ar)} (${String(booking.tour_booking_number)})`,
      createdBy: params.userId,
      lines: [
        { accountId: target.cashAccountId, debit: amount, credit: 0 },
        { accountId: await getAccountIdByRole(db, propertyId, 'REV_TOURS'), debit: 0, credit: amount, costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-TOURS') }
      ]
    });
    const ins = await db
      .prepare(
        `INSERT INTO tour_guest_collections (property_id, tour_booking_id, amount, container_id, journal_entry_id, note, collected_by)
         VALUES (?, ?, ?, ?, ?, 'تحصيل متبقي رحلة مرحّلة من كيلاني 1', ?)`
      )
      .run(propertyId, params.tourBookingId, amount, target.container ? target.container.id : null, je.id, params.userId);
    const collectionId = Number(ins.lastInsertRowid);
    if (target.container) {
      await applyContainerDelta(db, propertyId, target.container, amount, {
        txType: 'DEPOSIT', boxTxType: 'RECEIPT',
        description: `تحصيل متبقي رحلة ${String(booking.tour_booking_number)}`,
        journalEntryId: je.id, boxId: target.box.id, userId: params.userId,
        referenceType: 'TOUR', referenceId: String(params.tourBookingId)
      });
    } else {
      const newBal = roundMoney(Number(target.box.current_balance || 0) + amount);
      await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, target.box.id);
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'TOUR', ?, ?, ?, ?)`
      ).run(propertyId, target.box.id, amount, amount, newBal, String(params.tourBookingId), `تحصيل متبقي رحلة ${String(booking.tour_booking_number)}`, je.id, params.userId);
    }
    await writeArabicAuditLog(db, {
      propertyId, userId: params.userId, username: params.username,
      action: 'TOUR_MIGRATED_DUE_COLLECTED', entityType: 'TOUR_BOOKING', entityId: params.tourBookingId,
      entityLabel: String(booking.tour_booking_number),
      messageAr: `تم تحصيل ${amount} متبقي رحلة مرحّلة من كيلاني 1 (${String(booking.tour_booking_number)}) بقيد متوازن — المتبقي بعدها ${roundMoney(guestDue - amount)}`,
      after: { collectionId, amount, guestDueAfter: roundMoney(guestDue - amount), journalEntryId: je.id }
    });
    return { collectionId, amount, guestDueAfter: roundMoney(guestDue - amount), journalEntryId: je.id };
  });
}

/**
 * Manager cancellation of a native tour booking (also the cleanup path
 * for labelled live-test bookings): reverses its journal, removes the
 * folio charge, refunds the tours container portion for direct cash,
 * and marks the booking CANCELLED so period numbers exclude it.
 * Migrated Kelany 1 rows and bookings with settlements/collections
 * refuse — their money history is never silently erased.
 */
export async function cancelTourBooking(
  db: Db, propertyId: number,
  params: { tourBookingId: number; reason: string; userId: number; username?: string }
): Promise<{ tourBookingId: number; status: string }> {
  const reason = String(params.reason || '').trim();
  if (reason.length < 3) throw new TourMigrationError('REASON_REQUIRED', 'سبب إلغاء حجز الرحلة مطلوب', 400);
  const booking = (await db
    .prepare('SELECT * FROM tour_bookings WHERE id = ? AND property_id = ?')
    .get(params.tourBookingId, propertyId)) as Record<string, unknown> | undefined;
  if (!booking) throw new TourMigrationError('NOT_FOUND', 'حجز الرحلة غير موجود', 404);
  if (String(booking.status) === 'CANCELLED') throw new TourMigrationError('ALREADY_CANCELLED', 'حجز الرحلة ملغى بالفعل', 409);
  if (String(booking.source_system || '') === 'KELANY1') {
    throw new TourMigrationError('MIGRATED_LOCKED', 'الرحلات المرحّلة من كيلاني 1 لا تُلغى من هنا — تاريخها المالي محفوظ كما هو', 409);
  }
  const allocations = Number(((await db
    .prepare('SELECT COUNT(*) AS n FROM tour_settlement_allocations WHERE tour_booking_id = ?')
    .get(params.tourBookingId)) as { n: number }).n);
  const collections = Number(((await db
    .prepare('SELECT COUNT(*) AS n FROM tour_guest_collections WHERE tour_booking_id = ?')
    .get(params.tourBookingId)) as { n: number }).n);
  if (allocations > 0 || collections > 0) {
    throw new TourMigrationError('HAS_SETTLEMENTS', 'الحجز عليه سدادات أو تحصيلات مسجلة — عالجه بتصحيح مدير موثّق لا بالإلغاء', 409);
  }
  const { reverseJournalEntry } = await import('./accountingService.ts');
  return await withTransaction(async () => {
    if (booking.journal_entry_id) {
      await reverseJournalEntry(db, propertyId, Number(booking.journal_entry_id), params.userId, params.username || '', `إلغاء حجز رحلة ${String(booking.tour_booking_number)}: ${reason}`);
    }
    await db.prepare("DELETE FROM folio_charges WHERE property_id = ? AND source_module = 'TOURS' AND source_id = ?")
      .run(propertyId, String(params.tourBookingId));
    if (String(booking.billing_mode) === 'DIRECT_PAYMENT') {
      const tx = (await db
        .prepare(
          `SELECT container_id, cash_box_id, signed_amount, currency FROM cash_container_transactions
           WHERE property_id = ? AND journal_entry_id = ? AND signed_amount > 0
           ORDER BY id DESC LIMIT 1`
        )
        .get(propertyId, Number(booking.journal_entry_id || 0))) as Record<string, unknown> | undefined;
      if (tx?.container_id) {
        const container = (await db.prepare('SELECT * FROM cash_containers WHERE id = ? AND property_id = ?')
          .get(Number(tx.container_id), propertyId)) as never;
        await applyContainerDelta(db, propertyId, container, -Number(tx.signed_amount), {
          txType: 'WITHDRAWAL', boxTxType: 'PAYMENT',
          description: `رد تحصيل رحلة ملغاة ${String(booking.tour_booking_number)}`,
          boxId: tx.cash_box_id ? Number(tx.cash_box_id) : null,
          referenceType: 'TOUR_CANCEL', referenceId: String(params.tourBookingId),
          userId: params.userId
        });
      }
    }
    await db.prepare("UPDATE tour_bookings SET status = 'CANCELLED' WHERE id = ? AND property_id = ?")
      .run(params.tourBookingId, propertyId);
    await writeArabicAuditLog(db, {
      propertyId, userId: params.userId, username: params.username,
      action: 'TOUR_BOOKING_CANCELLED', entityType: 'TOUR_BOOKING', entityId: params.tourBookingId,
      entityLabel: String(booking.tour_booking_number),
      messageAr: `تم إلغاء حجز الرحلة ${String(booking.tour_booking_number)} بسبب: ${reason} — عُكس قيده وحُذف بند الفوليو`,
      after: { status: 'CANCELLED', reason }
    });
    return { tourBookingId: params.tourBookingId, status: 'CANCELLED' };
  });
}
