import type { DatabaseSync } from 'node:sqlite';
import { diffDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, createNotification, writeAuditLog } from '../middleware/auth.ts';
import { getAccountIdByRole, nextSequenceNumber, postJournalEntry } from './accountingService.ts';
import { broadcastEvent } from '../ws.ts';

export class ReservationError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function validateDateRange(checkInDate: string, checkOutDate: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkInDate) || !/^\d{4}-\d{2}-\d{2}$/.test(checkOutDate)) {
    throw new ReservationError('INVALID_DATES', 'Dates must be in YYYY-MM-DD format');
  }
  const nights = diffDaysISO(checkInDate, checkOutDate);
  if (nights <= 0) {
    throw new ReservationError('INVALID_DATE_RANGE', 'Check-out date must be after check-in date');
  }
  return nights;
}

export function checkRoomOverlap(
  db: DatabaseSync,
  propertyId: number,
  roomId: number,
  checkInDate: string,
  checkOutDate: string,
  excludeStayId?: number
) {
  const room = db
    .prepare('SELECT id, room_number, status, is_active FROM rooms WHERE id = ? AND property_id = ?')
    .get(roomId, propertyId) as { id: number; room_number: string; status: string; is_active: number } | undefined;

  if (!room || !room.is_active) {
    throw new ReservationError('ROOM_NOT_FOUND', 'Room not found or inactive', 404);
  }
  if (room.status === 'MAINTENANCE' || room.status === 'OUT_OF_SERVICE') {
    throw new ReservationError(
      'ROOM_UNAVAILABLE',
      `Room ${room.room_number} is currently in ${room.status} and cannot be booked`,
      409
    );
  }

  const conflict = db
    .prepare(
      `SELECT s.id, s.stay_number, s.check_in_date, s.check_out_date, b.booking_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.room_id = ?
         AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND s.check_in_date < ? AND s.check_out_date > ?
         AND (? IS NULL OR s.id != ?)
       LIMIT 1`
    )
    .get(propertyId, roomId, checkOutDate, checkInDate, excludeStayId ?? null, excludeStayId ?? null) as
    | { id: number; stay_number: string; check_in_date: string; check_out_date: string; booking_number: string }
    | undefined;

  if (conflict) {
    throw new ReservationError(
      'OVERLAPPING_BOOKING',
      `Room ${room.room_number} is already booked (${conflict.booking_number}: ${conflict.check_in_date} -> ${conflict.check_out_date})`,
      409
    );
  }
}

export function getAvailableRooms(
  db: DatabaseSync,
  propertyId: number,
  checkInDate: string,
  checkOutDate: string,
  roomTypeId?: number,
  excludeStayId?: number
) {
  validateDateRange(checkInDate, checkOutDate);
  const typeFilter = roomTypeId ? 'AND r.room_type_id = ?' : '';
  const params: (string | number | null)[] = [
    propertyId,
    checkOutDate,
    checkInDate,
    excludeStayId ?? null,
    excludeStayId ?? null,
    propertyId
  ];
  if (roomTypeId) params.push(roomTypeId);

  return db
    .prepare(
      `SELECT r.*, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.base_rate, rt.max_adults, rt.max_children,
              b.name_ar AS building_name_ar, b.name_en AS building_name_en,
              f.name_ar AS floor_name_ar, f.name_en AS floor_name_en
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN buildings b ON b.id = r.building_id
       JOIN floors f ON f.id = r.floor_id
       WHERE r.property_id = ? AND r.is_active = 1
         AND r.status NOT IN ('MAINTENANCE','OUT_OF_SERVICE')
         AND r.id NOT IN (
           SELECT s.room_id FROM stays s
           WHERE s.property_id = ?
             AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
             AND s.check_in_date < ? AND s.check_out_date > ?
             AND (? IS NULL OR s.id != ?)
         )
         ${typeFilter}
       ORDER BY r.room_number ASC`
    )
    .all(
      propertyId,
      propertyId,
      checkOutDate,
      checkInDate,
      excludeStayId ?? null,
      excludeStayId ?? null,
      ...(roomTypeId ? [roomTypeId] : [])
    );
}

export function calculateStayPricing(
  db: DatabaseSync,
  propertyId: number,
  roomId: number,
  ratePlanId: number | null,
  checkInDate: string,
  checkOutDate: string,
  nightlyRateOverride?: number,
  taxExempt = false
) {
  const nights = validateDateRange(checkInDate, checkOutDate);
  const prop = db
    .prepare('SELECT tax_rate, service_charge_rate FROM properties WHERE id = ?')
    .get(propertyId) as { tax_rate: number; service_charge_rate: number };

  const roomRow = db
    .prepare(
      `SELECT r.base_rate_override, rt.base_rate
       FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
       WHERE r.id = ? AND r.property_id = ?`
    )
    .get(roomId, propertyId) as { base_rate_override: number | null; base_rate: number } | undefined;

  if (!roomRow) throw new ReservationError('ROOM_NOT_FOUND', 'Room not found', 404);

  let baseNightly = roomRow.base_rate_override ?? roomRow.base_rate;
  let mealPlan = 'RO';

  if (ratePlanId) {
    const rp = db
      .prepare('SELECT meal_plan, multiplier, fixed_rate FROM rate_plans WHERE id = ? AND property_id = ?')
      .get(ratePlanId, propertyId) as { meal_plan: string; multiplier: number; fixed_rate: number | null } | undefined;
    if (rp) {
      mealPlan = rp.meal_plan;
      baseNightly = rp.fixed_rate !== null ? rp.fixed_rate : roundMoney(baseNightly * rp.multiplier);
    }
  }

  const nightlyRate = nightlyRateOverride !== undefined && nightlyRateOverride > 0 ? roundMoney(nightlyRateOverride) : roundMoney(baseNightly);
  const subtotalRoom = roundMoney(nightlyRate * nights);
  const serviceCharge = taxExempt ? 0 : roundMoney((subtotalRoom * prop.service_charge_rate) / 100);
  const taxAmount = taxExempt ? 0 : roundMoney((subtotalRoom * prop.tax_rate) / 100);
  const totalRoomAmount = roundMoney(subtotalRoom + serviceCharge + taxAmount);

  return { nights, mealPlan, nightlyRate, subtotalRoom, serviceCharge, taxAmount, totalRoomAmount };
}

export interface StayInput {
  roomId: number;
  checkInDate: string;
  checkOutDate: string;
  ratePlanId?: number | null;
  adults?: number;
  children?: number;
  nightlyRateOverride?: number;
  guestIds?: number[];
  notes?: string;
}

export function createBooking(
  db: DatabaseSync,
  params: {
    propertyId: number;
    primaryGuestId: number;
    bookingGroupId?: number | null;
    bookingSourceId?: number | null;
    corporateAccountId?: number | null;
    ratePlanId?: number | null;
    currency?: string;
    discountType?: 'NONE' | 'PERCENT' | 'FIXED';
    discountValue?: number;
    taxExempt?: boolean;
    depositExpected?: number;
    notes?: string;
    stays: StayInput[];
    user: AuthUser;
  }
) {
  if (!params.stays || params.stays.length === 0) {
    throw new ReservationError('STAYS_REQUIRED', 'At least one room stay is required');
  }

  // Deposit must be a non-negative amount. The upper bound (<= total) is
  // checked after pricing, once the total planned room amount is known.
  if (params.depositExpected !== undefined && params.depositExpected !== null && Number(params.depositExpected) < 0) {
    throw new ReservationError('INVALID_DEPOSIT', 'Deposit expected cannot be negative');
  }

  // Ensure no duplicate rooms with overlapping dates inside the same request payload
  for (let i = 0; i < params.stays.length; i++) {
    for (let j = i + 1; j < params.stays.length; j++) {
      const a = params.stays[i];
      const b = params.stays[j];
      if (a.roomId === b.roomId && a.checkInDate < b.checkOutDate && a.checkOutDate > b.checkInDate) {
        throw new ReservationError('DUPLICATE_ROOM_IN_BOOKING', 'Cannot book the same room twice for overlapping dates');
      }
    }
  }

  const bookingNumber = nextSequenceNumber(db, 'bookings', 'booking_number', 'BK', params.propertyId);
  const bkRes = db
    .prepare(
      `INSERT INTO bookings (
        property_id, booking_number, booking_group_id, primary_guest_id,
        booking_source_id, corporate_account_id, rate_plan_id, status,
        currency, discount_type, discount_value, deposit_expected, tax_exempt, notes, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.propertyId,
      bookingNumber,
      params.bookingGroupId ?? null,
      params.primaryGuestId,
      params.bookingSourceId ?? null,
      params.corporateAccountId ?? null,
      params.ratePlanId ?? null,
      params.currency || 'EGP',
      params.discountType || 'NONE',
      roundMoney(params.discountValue || 0),
      roundMoney(params.depositExpected || 0),
      params.taxExempt ? 1 : 0,
      params.notes || '',
      params.user.id
    );

  const bookingId = Number(bkRes.lastInsertRowid);
  const createdStays: Array<Record<string, unknown>> = [];

  params.stays.forEach((st, idx) => {
    validateDateRange(st.checkInDate, st.checkOutDate);
    checkRoomOverlap(db, params.propertyId, st.roomId, st.checkInDate, st.checkOutDate);

    const room = db
      .prepare('SELECT id, room_type_id, room_number, status FROM rooms WHERE id = ?')
      .get(st.roomId) as { id: number; room_type_id: number; room_number: string; status: string };

    const pricing = calculateStayPricing(
      db,
      params.propertyId,
      st.roomId,
      st.ratePlanId ?? params.ratePlanId ?? null,
      st.checkInDate,
      st.checkOutDate,
      st.nightlyRateOverride,
      Boolean(params.taxExempt)
    );

    const stayNumber = `${bookingNumber.replace('BK', 'ST')}-${idx + 1}`;
    const stayRes = db
      .prepare(
        `INSERT INTO stays (
          property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
          check_in_date, check_out_date, adults, children, nightly_rate, subtotal_room,
          tax_amount, service_charge_amount, total_room_amount, status, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?)`
      )
      .run(
        params.propertyId,
        bookingId,
        stayNumber,
        st.roomId,
        room.room_type_id,
        st.ratePlanId ?? params.ratePlanId ?? null,
        pricing.mealPlan,
        st.checkInDate,
        st.checkOutDate,
        st.adults || 1,
        st.children || 0,
        pricing.nightlyRate,
        pricing.subtotalRoom,
        pricing.taxAmount,
        pricing.serviceCharge,
        pricing.totalRoomAmount,
        st.notes || ''
      );

    const stayId = Number(stayRes.lastInsertRowid);
    const assignedGuests = st.guestIds && st.guestIds.length > 0 ? st.guestIds : [params.primaryGuestId];
    assignedGuests.forEach((gid, gIdx) => {
      db.prepare('INSERT OR IGNORE INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, ?)').run(
        stayId,
        gid,
        gIdx === 0 ? 1 : 0
      );
    });

    // If room was AVAILABLE and check-in is today, mark RESERVED
    if (room.status === 'AVAILABLE' && st.checkInDate <= formatDateISO()) {
      db.prepare("UPDATE rooms SET status = 'RESERVED' WHERE id = ?").run(room.id);
    }

    db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, new_data_json, performed_by)
       VALUES (?, ?, ?, 'CREATED', ?, ?, ?)`
    ).run(
      params.propertyId,
      bookingId,
      stayId,
      `Created stay ${stayNumber} in room ${room.room_number} (${st.checkInDate} to ${st.checkOutDate})`,
      JSON.stringify({ roomId: st.roomId, checkInDate: st.checkInDate, checkOutDate: st.checkOutDate, total: pricing.totalRoomAmount }),
      params.user.id
    );

    createdStays.push({ id: stayId, stayNumber, roomNumber: room.room_number, ...pricing });
  });

  // Deposit cannot exceed the total planned room amount for the booking.
  const totalPlanned = roundMoney(
    createdStays.reduce((sum, s) => sum + Number((s as { totalRoomAmount?: number }).totalRoomAmount || 0), 0)
  );
  const depositExpected = roundMoney(params.depositExpected || 0);
  if (depositExpected > totalPlanned + 0.01) {
    throw new ReservationError(
      'DEPOSIT_EXCEEDS_TOTAL',
      `Deposit expected (${depositExpected}) cannot exceed the total planned amount (${totalPlanned})`
    );
  }

  writeAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'BOOKING_CREATED',
    entityType: 'BOOKING',
    entityId: bookingId,
    after: { bookingNumber, staysCount: createdStays.length }
  });

  createNotification(db, {
    propertyId: params.propertyId,
    targetRoleCode: 'FRONT_DESK_MANAGER',
    category: 'RESERVATION',
    severity: 'info',
    titleAr: `حجز جديد ${bookingNumber}`,
    titleEn: `New Reservation ${bookingNumber}`,
    bodyAr: `تم إنشاء حجز بعدد ${createdStays.length} غرفة`,
    bodyEn: `Created reservation with ${createdStays.length} stay(s)`,
    linkRoute: '/reservations',
    entityType: 'BOOKING',
    entityId: bookingId
  });

  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { bookingId, bookingNumber });
  return { bookingId, bookingNumber, stays: createdStays };
}

export function updateStayDatesOrRoom(
  db: DatabaseSync,
  params: {
    propertyId: number;
    stayId: number;
    newRoomId?: number;
    newCheckInDate?: string;
    newCheckOutDate?: string;
    reason?: string;
    user: AuthUser;
  }
) {
  const stay = db
    .prepare(
      `SELECT s.*, b.tax_exempt, r.room_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(params.stayId, params.propertyId) as
    | {
        id: number;
        booking_id: number;
        stay_number: string;
        room_id: number;
        room_number: string;
        rate_plan_id: number | null;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        total_room_amount: number;
        status: string;
        tax_exempt: number;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status === 'CANCELLED' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('STAY_CLOSED', `Cannot modify stay in ${stay.status} status`, 409);
  }

  const targetRoomId = params.newRoomId ?? stay.room_id;
  const targetIn = params.newCheckInDate ?? stay.check_in_date;
  const targetOut = params.newCheckOutDate ?? stay.check_out_date;

  validateDateRange(targetIn, targetOut);
  checkRoomOverlap(db, params.propertyId, targetRoomId, targetIn, targetOut, stay.id);

  const newRoom = db
    .prepare('SELECT id, room_type_id, room_number, status FROM rooms WHERE id = ?')
    .get(targetRoomId) as { id: number; room_type_id: number; room_number: string; status: string };

  const pricing = calculateStayPricing(
    db,
    params.propertyId,
    targetRoomId,
    stay.rate_plan_id,
    targetIn,
    targetOut,
    targetRoomId === stay.room_id ? stay.nightly_rate : undefined,
    stay.tax_exempt === 1
  );

  db.prepare(
    `UPDATE stays
     SET room_id = ?, room_type_id = ?, check_in_date = ?, check_out_date = ?,
         nightly_rate = ?, subtotal_room = ?, tax_amount = ?, service_charge_amount = ?,
         total_room_amount = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(
    targetRoomId,
    newRoom.room_type_id,
    targetIn,
    targetOut,
    pricing.nightlyRate,
    pricing.subtotalRoom,
    pricing.taxAmount,
    pricing.serviceCharge,
    pricing.totalRoomAmount,
    stay.id
  );

  // If checked in and room changed, swap physical room statuses
  if (stay.status === 'CHECKED_IN' && targetRoomId !== stay.room_id) {
    db.prepare("UPDATE rooms SET status = 'DIRTY' WHERE id = ?").run(stay.room_id);
    db.prepare("UPDATE rooms SET status = 'OCCUPIED' WHERE id = ?").run(targetRoomId);
  }

  // If room folio charge already posted, adjust difference cleanly
  const existingRoomCharge = db
    .prepare("SELECT COALESCE(SUM(total_amount), 0) AS posted FROM folio_charges WHERE stay_id = ? AND charge_type = 'ROOM' AND status = 'POSTED'")
    .get(stay.id) as { posted: number };
  const diff = roundMoney(pricing.totalRoomAmount - existingRoomCharge.posted);
  if (existingRoomCharge.posted > 0 && Math.abs(diff) > 0.01) {
    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by
      ) VALUES (?, ?, ?, 'ADJUSTMENT', 'RESERVATIONS', ?, ?, 1, ?, 0, ?, ?, ?)`
    ).run(
      params.propertyId,
      stay.booking_id,
      stay.id,
      String(stay.id),
      `تعديل إقامة ${stay.stay_number} (${newRoom.room_number}: ${targetIn} → ${targetOut})`,
      diff,
      diff,
      formatDateISO(),
      params.user.id
    );
  }

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, old_data_json, new_data_json, performed_by)
     VALUES (?, ?, ?, 'MODIFIED', ?, ?, ?, ?)`
  ).run(
    params.propertyId,
    stay.booking_id,
    stay.id,
    params.reason || `Moved/resized to Room ${newRoom.room_number} (${targetIn} -> ${targetOut})`,
    JSON.stringify({ roomId: stay.room_id, checkInDate: stay.check_in_date, checkOutDate: stay.check_out_date, total: stay.total_room_amount }),
    JSON.stringify({ roomId: targetRoomId, checkInDate: targetIn, checkOutDate: targetOut, total: pricing.totalRoomAmount }),
    params.user.id
  );

  writeAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'STAY_MODIFIED',
    entityType: 'STAY',
    entityId: stay.id,
    reason: params.reason || 'Calendar/Reservation update',
    before: { room: stay.room_number, in: stay.check_in_date, out: stay.check_out_date },
    after: { room: newRoom.room_number, in: targetIn, out: targetOut }
  });

  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, bookingId: stay.booking_id });
  return { stayId: stay.id, roomNumber: newRoom.room_number, checkInDate: targetIn, checkOutDate: targetOut, pricing };
}

export function checkInStay(db: DatabaseSync, propertyId: number, stayId: number, user: AuthUser) {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, r.status AS room_status, b.primary_guest_id, b.booking_number
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        stay_number: string;
        room_id: number;
        room_number: string;
        room_status: string;
        primary_guest_id: number;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        subtotal_room: number;
        tax_amount: number;
        service_charge_amount: number;
        total_room_amount: number;
        status: string;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status !== 'CONFIRMED') {
    throw new ReservationError('INVALID_CHECKIN', `Cannot check in stay with status ${stay.status}`, 409);
  }
  if (stay.room_status === 'MAINTENANCE' || stay.room_status === 'OUT_OF_SERVICE' || stay.room_status === 'OCCUPIED') {
    throw new ReservationError('ROOM_NOT_READY', `Room ${stay.room_number} is currently ${stay.room_status}`, 409);
  }

  // Deposit enforcement: a stay cannot check in while its booking still
  // has an unpaid deposit. Only approved, settled payments count — a
  // pending-approval payment does not unlock check-in.
  const depositSummary = getBookingFinancialSummary(db, stay.booking_id);
  if (depositSummary.depositExpected > 0 && depositSummary.depositRemaining > 0.01) {
    throw new ReservationError(
      'DEPOSIT_REQUIRED',
      `Deposit required before check-in: ${depositSummary.depositRemaining} remaining of ${depositSummary.depositExpected} expected (paid ${depositSummary.depositPaid})`,
      409
    );
  }

  db.prepare("UPDATE stays SET status = 'CHECKED_IN', actual_check_in_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(stay.id);
  db.prepare("UPDATE rooms SET status = 'OCCUPIED' WHERE id = ?").run(stay.room_id);
  db.prepare(
    `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
     VALUES (?, ?, ?, 'OCCUPIED', ?, ?)`
  ).run(propertyId, stay.room_id, stay.room_status, `Check-in ${stay.stay_number}`, user.id);

  // Sync booking status
  syncBookingStatus(db, stay.booking_id);

  // Post room charge + balanced journal entry if not posted yet
  const alreadyPosted = db
    .prepare("SELECT id FROM folio_charges WHERE stay_id = ? AND charge_type = 'ROOM' AND status = 'POSTED' LIMIT 1")
    .get(stay.id);

  if (!alreadyPosted) {
    const nights = diffDaysISO(stay.check_in_date, stay.check_out_date);
    const lines = [
      {
        accountId: getAccountIdByRole(db, propertyId, 'GUEST_AR'),
        debit: stay.total_room_amount,
        credit: 0,
        description: `إقامة ${stay.stay_number} - غرفة ${stay.room_number}`,
        partyType: 'GUEST',
        partyId: stay.primary_guest_id
      },
      {
        accountId: getAccountIdByRole(db, propertyId, 'REV_ROOM'),
        debit: 0,
        credit: stay.subtotal_room,
        description: `إيراد غرفة ${stay.room_number}`
      }
    ];
    if (stay.tax_amount > 0) {
      lines.push({
        accountId: getAccountIdByRole(db, propertyId, 'VAT_PAYABLE'),
        debit: 0,
        credit: stay.tax_amount,
        description: 'ضريبة القيمة المضافة'
      });
    }
    if (stay.service_charge_amount > 0) {
      lines.push({
        accountId: getAccountIdByRole(db, propertyId, 'SERVICE_PAYABLE'),
        debit: 0,
        credit: stay.service_charge_amount,
        description: 'رسوم الخدمة'
      });
    }

    const je = postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `تسجيل وصول واستحقاق إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines
    });

    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'ROOM', 'FRONT_DESK', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `إقامة غرفة ${stay.room_number} (${nights} ليلة)`,
      nights,
      stay.nightly_rate,
      roundMoney(stay.tax_amount + stay.service_charge_amount),
      stay.total_room_amount,
      formatDateISO(),
      je.id,
      user.id
    );
  }

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CHECKED_IN', ?, ?)`
  ).run(propertyId, stay.booking_id, stay.id, `Checked in Room ${stay.room_number}`, user.id);

  broadcastEvent(propertyId, 'FRONTDESK_CHANGED', { stayId: stay.id, action: 'CHECK_IN' });
  return { stayId: stay.id, status: 'CHECKED_IN', roomNumber: stay.room_number };
}

export function checkOutStay(db: DatabaseSync, propertyId: number, stayId: number, user: AuthUser) {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, r.status AS room_status
       FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | { id: number; booking_id: number; stay_number: string; room_id: number; room_number: string; room_status: string; status: string }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status !== 'CHECKED_IN') {
    throw new ReservationError('INVALID_CHECKOUT', `Cannot check out stay with status ${stay.status}`, 409);
  }

  db.prepare("UPDATE stays SET status = 'CHECKED_OUT', actual_check_out_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(stay.id);
  db.prepare("UPDATE rooms SET status = 'DIRTY' WHERE id = ?").run(stay.room_id);
  db.prepare(
    `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
     VALUES (?, ?, ?, 'DIRTY', ?, ?)`
  ).run(propertyId, stay.room_id, stay.room_status, `Check-out ${stay.stay_number}`, user.id);

  // Automatically create Housekeeping cleaning task on checkout!
  db.prepare(
    `INSERT INTO housekeeping_tasks (property_id, room_id, stay_id, task_type, status, checklist_json, notes)
     VALUES (?, ?, ?, 'CHECKOUT_CLEAN', 'PENDING', '[{"item":"تغيير الملاءات","done":false},{"item":"تعقيم الحمام","done":false},{"item":"فحص المفقودات","done":false}]', ?)`
  ).run(propertyId, stay.room_id, stay.id, `مهمة تنظيف تلقائية بعد مغادرة ${stay.stay_number}`);

  syncBookingStatus(db, stay.booking_id);

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CHECKED_OUT', ?, ?)`
  ).run(propertyId, stay.booking_id, stay.id, `Checked out Room ${stay.room_number}`, user.id);

  createNotification(db, {
    propertyId,
    targetRoleCode: 'HOUSEKEEPING_STAFF',
    category: 'HOUSEKEEPING',
    severity: 'info',
    titleAr: `غرفة ${stay.room_number} بحاجة للتنظيف`,
    titleEn: `Room ${stay.room_number} Needs Checkout Cleaning`,
    bodyAr: `تم تسجيل مغادرة ${stay.stay_number}`,
    bodyEn: `Checkout completed for ${stay.stay_number}`,
    linkRoute: '/housekeeping',
    entityType: 'ROOM',
    entityId: stay.room_id
  });

  broadcastEvent(propertyId, 'FRONTDESK_CHANGED', { stayId: stay.id, action: 'CHECK_OUT' });
  return { stayId: stay.id, status: 'CHECKED_OUT', roomStatus: 'DIRTY' };
}

export function cancelStay(
  db: DatabaseSync,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  reason?: string,
  cancellationFeeOverride?: number
) {
  const stay = db
    .prepare(
      `SELECT s.*, r.room_number, b.primary_guest_id, b.booking_number
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        stay_number: string;
        room_id: number;
        room_number: string;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        primary_guest_id: number;
        status: string;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
  if (stay.status === 'CHECKED_IN' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('CANNOT_CANCEL', `Cannot cancel stay in ${stay.status} status`, 409);
  }
  if (stay.status === 'CANCELLED') {
    throw new ReservationError('ALREADY_CANCELLED', 'Stay is already cancelled', 409);
  }

  // Cancellation-fee policy (explicit and testable):
  // - An explicit fee in the request always wins, if >= 0.
  // - Otherwise: no fee if cancelling more than 1 day before check-in,
  //   one night's rate if check-in is today or tomorrow.
  // - No-show handling is the same rule applied at check-in date.
  let cancellationFee = 0;
  if (cancellationFeeOverride !== undefined && cancellationFeeOverride !== null) {
    cancellationFee = roundMoney(Number(cancellationFeeOverride));
    if (cancellationFee < 0) throw new ReservationError('INVALID_FEE', 'Cancellation fee cannot be negative');
  } else {
    const daysUntilCheckIn = diffDaysISO(formatDateISO(), stay.check_in_date);
    cancellationFee = daysUntilCheckIn <= 1 ? roundMoney(stay.nightly_rate) : 0;
  }

  db.prepare("UPDATE stays SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?").run(stay.id);
  db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(stay.room_id);

  // Post the cancellation fee as a folio charge + balanced journal entry,
  // so it shows in the guest balance instead of disappearing.
  if (cancellationFee > 0) {
    const je = postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `رسوم إلغاء إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines: [
        {
          accountId: getAccountIdByRole(db, propertyId, 'GUEST_AR'),
          debit: cancellationFee,
          credit: 0,
          description: `رسوم إلغاء ${stay.stay_number}`,
          partyType: 'GUEST',
          partyId: stay.primary_guest_id
        },
        {
          accountId: getAccountIdByRole(db, propertyId, 'REV_OTHER'),
          debit: 0,
          credit: cancellationFee,
          description: 'رسوم إلغاء حجز'
        }
      ]
    });

    db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'CANCELLATION_FEE', 'FRONT_DESK', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `رسوم إلغاء إقامة غرفة ${stay.room_number}`,
      cancellationFee,
      cancellationFee,
      formatDateISO(),
      je.id,
      user.id
    );
  }

  syncBookingStatus(db, stay.booking_id);

  db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CANCELLED', ?, ?)`
  ).run(
    propertyId,
    stay.booking_id,
    stay.id,
    `${reason || 'Cancelled'}${cancellationFee > 0 ? ` — cancellation fee ${cancellationFee}` : ' — no cancellation fee'}`,
    user.id
  );

  writeAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_CANCELLED',
    entityType: 'STAY',
    entityId: stay.id,
    reason: reason || 'Cancelled',
    after: { cancellationFee, roomNumber: stay.room_number }
  });

  broadcastEvent(propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, status: 'CANCELLED', cancellationFee });
  return { stayId: stay.id, status: 'CANCELLED', cancellationFee };
}

export function syncBookingStatus(db: DatabaseSync, bookingId: number): void {
  const stays = db.prepare('SELECT status FROM stays WHERE booking_id = ?').all(bookingId) as { status: string }[];
  if (stays.length === 0) return;

  const statuses = stays.map((s) => s.status);
  let nextStatus = 'CONFIRMED';
  if (statuses.every((s) => s === 'CANCELLED')) nextStatus = 'CANCELLED';
  else if (statuses.every((s) => s === 'CHECKED_OUT' || s === 'CANCELLED')) nextStatus = 'CHECKED_OUT';
  else if (statuses.every((s) => s === 'CHECKED_IN')) nextStatus = 'CHECKED_IN';
  else if (statuses.some((s) => s === 'CHECKED_OUT') && statuses.some((s) => s === 'CHECKED_IN')) nextStatus = 'PARTIAL_OUT';
  else if (statuses.some((s) => s === 'CHECKED_IN')) nextStatus = 'PARTIAL_IN';

  db.prepare("UPDATE bookings SET status = ?, updated_at = datetime('now') WHERE id = ?").run(nextStatus, bookingId);
}

export function getBookingFinancialSummary(db: DatabaseSync, bookingId: number) {
  const bookingRow = db
    .prepare('SELECT deposit_expected FROM bookings WHERE id = ?')
    .get(bookingId) as { deposit_expected: number } | undefined;
  const depositExpected = roundMoney(bookingRow?.deposit_expected || 0);

  const chargesRow = db
    .prepare("SELECT COALESCE(SUM(total_amount), 0) AS total_charges FROM folio_charges WHERE booking_id = ? AND status = 'POSTED'")
    .get(bookingId) as { total_charges: number };

  const stayPlannedRow = db
    .prepare("SELECT COALESCE(SUM(total_room_amount), 0) AS planned_rooms FROM stays WHERE booking_id = ? AND status = 'CONFIRMED'")
    .get(bookingId) as { planned_rooms: number };

  // Approved & settled (non-pending-gateway) inbound payments
  const paidRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY' THEN amount ELSE 0 END), 0) AS approved_paid,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status = 'PENDING_GATEWAY' THEN amount ELSE 0 END), 0) AS approved_awaiting_gateway,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS approved_refunded,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS pending_approval_paid,
         COALESCE(SUM(CASE WHEN status = 'REJECTED' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS rejected_paid
       FROM payments WHERE booking_id = ?`
    )
    .get(bookingId) as {
    approved_paid: number;
    approved_awaiting_gateway: number;
    approved_refunded: number;
    pending_approval_paid: number;
    rejected_paid: number;
  };

  const totalCharges = roundMoney(chargesRow.total_charges);
  const netCollected = roundMoney(paidRow.approved_paid - paidRow.approved_refunded);
  // Pending & rejected payments NEVER reduce the guest's official due balance!
  const balanceDue = roundMoney(totalCharges - netCollected);

  // Deposit: expected amount from the booking, paid from approved net collections.
  // Only approved, settled payments count toward the deposit — pending payments do not.
  const depositPaid = depositExpected > 0 ? roundMoney(Math.min(Math.max(netCollected, 0), depositExpected)) : 0;
  const depositRemaining = roundMoney(Math.max(depositExpected - netCollected, 0));
  const depositStatus =
    depositExpected <= 0 ? 'NONE' : depositRemaining <= 0.01 ? 'PAID' : depositPaid > 0 ? 'PARTIAL' : 'UNPAID';

  return {
    totalCharges,
    plannedUnpostedRoomAmount: roundMoney(stayPlannedRow.planned_rooms),
    approvedCollected: roundMoney(paidRow.approved_paid),
    approvedAwaitingGateway: roundMoney(paidRow.approved_awaiting_gateway),
    approvedRefunded: roundMoney(paidRow.approved_refunded),
    pendingApprovalAmount: roundMoney(paidRow.pending_approval_paid),
    rejectedAmount: roundMoney(paidRow.rejected_paid),
    netCollected,
    balanceDue,
    depositExpected,
    depositPaid,
    depositRemaining,
    depositStatus
  };
}
