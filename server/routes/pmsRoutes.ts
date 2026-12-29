import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, withTransaction } from '../db/database.ts';
import { kelanyUploadDir, ensureDir } from '../utils/paths.ts';
import { sanitizeImageUpload } from '../utils/uploadMagic.ts';
import { clampPaginationInt } from '../utils/pagination.ts';
import { stripInvisibleControls } from '../utils/sensitiveText.ts';
import {
  STORAGE_BUCKETS,
  StorageError,
  assertBucketReady,
  deleteStoredObject,
  getObject,
  getStoredObject,
  parseStoredKey,
  putObject,
  storedValueBelongsToBucket
} from '../db/storage.ts';
import { addDaysISO, formatDateISO, parseStrictInteger, parseStrictMoney, parseStrictRate, roundMoney } from '../utils/crypto.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, tryIdempotentReplay, writeAuditLog } from '../middleware/auth.ts';
import { latestClose, requireBusinessDayOpen } from '../services/dayLockService.ts';
import {
  assertSaneMoney,
  calculateStayPricing,
  calculateWholeSuitePricing,
  bulkGroupCheckIn,
  bulkGroupCheckOut,
  cancelGroup,
  cancelStay,
  checkInStay,
  markStayNoShow,
  checkOutStay,
  computeStandardNightlyRate,
  convertBookingStatus,
  extendTentativeDeadline,
  createBooking,
  deriveNightlyFromTotal,
  effectiveCapacity,
  effectiveStayRange,
  getAvailableRooms,
  getBookingBuffetSummary,
  getBookingChannelBadge,
  getBookingDailySchedule,
  getBookingFinancialSummary,
  normalizePaymentSchedule,
  getReceivablesBase,
  getBookingFinancialSummaries,
  getBookingChannelBadges,
  getBookingBuffetSummaries,
  buildDailySchedule,
  getBookingServicesSummary,
  getGroupFinancialSummary,
  getPolicyCancellationFee,
  getSuiteAvailability,
  getSuiteChildren,
  getSuiteWithChildren,
  halfDayFlagsFromMode,
  normalizeExtraBeds,
  previewBookingEdit,
  ReservationError,
  resolveExplicitHalfDayAmount,
  resolveExtraBed,
  splitSuiteRate,
  syncBookingStatus,
  syncGroupStatus,
  updateBooking,
  updateStayDatesOrRoom
} from '../services/reservationService.ts';
import { ACTIVE_CURRENCIES, getBaseCurrency, getExchangeRate, getFxStaleHours, getHalfDayPercent, getSetting, halfDayAmount, sumInBaseCurrency, getStoredRate, storedRateOrNull } from '../services/fxService.ts';
import {
  COLLECTION_FREQUENCY_OPTIONS,
  collectionFrequencyLabel,
  computeCollections,
  getCollectionReminderFrequency,
  getWindowState,
  recordWindowShown,
  todayInPropertyTimezone
} from '../services/collectionService.ts';
import { createApprovalRequest } from '../services/approvalService.ts';
import {
  computeExchangeQuote,
  exchangeSides,
  executeExchangeTransfer,
  getExchangeOrThrow,
  nextExchangeNumber,
  resolveExchangeContainers,
  serializeExchange
} from '../services/currencyExchangeService.ts';
import { getBoxIdByDepartment, getPortionBalance, resolveCashTarget } from '../services/cashContainerService.ts';
import { writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError, nextSequenceNumber } from '../services/accountingService.ts';
import { runDocumentOcr, refocusOcrField, validateUserZones, OcrEngineError, type UserZones, type FocusFieldKey } from '../services/ocrService.ts';
import { checkFrame, type FrameCheckResult } from '../services/frameCheck.ts';
import { PreprocessError } from '../services/ocrPreprocess.ts';
import { applyPerspectiveToFile, PerspectiveError } from '../services/perspectiveService.ts';
import { detectImageFormat } from '../services/ocrUploadValidation.ts';
import { parseRoomImagePaths } from '../services/roomPhotosAssistantService.ts';
import { openOutOfOrderTicket } from '../services/maintenanceService.ts';
import { broadcastEvent } from '../ws.ts';
import { emitNotification } from '../services/notificationService.ts';
import { createPaymentRecord, resolvePaymentFx } from './financeRoutes.ts';
import { getGuestCreditBalance } from '../services/guestCreditService.ts';
import { listHandoversToday } from '../services/custodyService.ts';
import { buildGuestMergePreview, executeGuestMerge, GuestMergeError, maskGuestRow, maskNationalId, canViewFullNationalId } from '../services/guestMergeService.ts';
import { canonicalPhoneDigits, digitsOnly, escapeLike, normalizeSearchText } from '../../src/lib/guestSearch.ts';
import {
  aggregateGuestMoney,
  parseGuestFlag,
  type GuestMoneyBookingLine
} from '../../src/lib/guestDirectory.ts';
import type { GuestDocStatusFilter } from '../../src/lib/guestDocStatus.ts';
import { egyptianIdError, normalizeIdNumber, parseGuestDate } from '../../src/lib/ocrReview.ts';
import { parseEgyptianNationalId } from '../services/egyptianId.ts';

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, same as datetime('now')). */
function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Guest DATE columns (date_of_birth / id_issue_date / id_expiry_date)
 * are DATE on Postgres, TEXT on SQLite. An empty string is accepted
 * by SQLite and REJECTED by Postgres — the live approval failure of
 * 2026-12-20 (front scan: issue/expiry are on the card back, so they
 * arrive empty). Empty therefore becomes NULL, known formats
 * normalize to ISO, and an impossible date is a specific Arabic
 * error naming the field instead of a hidden 500.
 */
/**
 * Room/suite capacity (QA 2026-12-27): whole people within sane
 * bounds. Negative, fractional, NaN or 999999 capacities poisoned
 * availability answers (the assistant promising beds that do not
 * exist); undefined keeps the caller's default.
 */
function capacityOrNull(value: unknown, max: number): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
  return Number.isInteger(n) && n >= 0 && n <= max ? n : -1;
}

function guestDateOrThrow(value: unknown, labelAr: string): string | null {
  const parsed = parseGuestDate(value, labelAr);
  if (!parsed.ok) throw new ReservationError('INVALID_DATE', parsed.message, 400);
  return parsed.value;
}



/**
 * ID issue/expiry impossibilities (QA 2026-12-28): a card issued
 * tomorrow, or expiring before it was issued, is a misread/typo —
 * refused in Arabic naming the problem. An EXPIRED card is a policy
 * question (Muhammad's call), not an impossibility: it still records.
 */
function assertIdDatesSane(issue: string | null, expiry: string | null): void {
  const todayIso = formatDateISO();
  if (issue && issue > todayIso) {
    throw new ReservationError('INVALID_DATE', 'تاريخ إصدار البطاقة في المستقبل — راجع التاريخ على البطاقة', 400);
  }
  if (issue && expiry && expiry < issue) {
    throw new ReservationError('INVALID_DATE', 'تاريخ انتهاء البطاقة قبل تاريخ إصدارها — راجع التاريخين على البطاقة', 400);
  }
}

const uploadDir = kelanyUploadDir();
ensureDir(uploadDir);
const upload = multer({
  dest: path.join(uploadDir, 'ocr'),
  // QA 2026-12-26: bound fields/parts too — zones/perspective are
  // small JSON; unbounded multipart fields are a memory DoS.
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 16, parts: 24, fieldSize: 64 * 1024 },
  // Images only. HEIC (iPhone default) is rejected with a clear message —
  // this build cannot decode it server-side; the user retakes as JPEG/PNG.
  fileFilter: (req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      (req as unknown as Record<string, unknown>).ocrRejectedFile = true;
      cb(null, false);
    }
  }
});

export const pmsRouter = Router();

/** Strict switch (QA27): "false"/[] must never mean ON. */
function strictSwitch(raw: unknown): boolean | null {
  if (raw === true || raw === 1 || raw === '1' || raw === 'true') return true;
  if (raw === false || raw === 0 || raw === '0' || raw === 'false') return false;
  return null;
}
/** Bounded catalogue text; objects/arrays are not names. */
function catalogueText(raw: unknown, max = 200): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  return v.length > 0 && v.length <= max ? v : null;
}

/**
 * Resolve the base→booking FX rate for pricing a booking (creation,
 * wizard quote, edit, preview). Room/suite rates live in the hotel base
 * currency; a booking in another currency converts them at the live
 * rate — never by copying base-currency numbers 1:1 under a foreign
 * label (a USD booking used to store 1,800 EGP as 1,800 USD). Unknown
 * rate (no live rate, no stored rate) blocks the operation: pricing
 * blind would silently misstate the total. A stale rate blocks too
 * unless the caller confirmed it — mirroring resolvePaymentFx.
 */
async function resolveBookingFxRate(
  db: ReturnType<typeof getDb>,
  propertyId: number,
  currency: string | undefined,
  staleRateConfirmed?: boolean
): Promise<number> {
  const base = await getBaseCurrency(db, propertyId);
  const cur = String(currency || base).toUpperCase();
  if (cur === base) return 1;
  const fx = await getExchangeRate(db, propertyId, base, cur);
  if (!fx.rate) {
    throw new AccountingError(
      'FX_RATE_UNKNOWN',
      `تعذر الحصول على سعر صرف ${base} إلى ${cur} لتسعير الحجز — تحقق من الاتصال أو حدّث الأسعار`
    );
  }
  if (fx.stale && !staleRateConfirmed) {
    throw new AccountingError(
      'FX_RATE_STALE',
      `سعر صرف ${base} إلى ${cur} قديم (منذ ${fx.staleHours ?? '?'} ساعة، والحد المسموح ${await getFxStaleHours(db, propertyId)} ساعة) — أكّد استخدام السعر القديم أو حدّثه قبل المتابعة`,
      409
    );
  }
  return fx.rate;
}

// ===== RATE-OVERRIDE GATE (migration 042 / design §4) =====
//
// A nightly-rate cut below the standard rate needs a manager approval:
// the receptionist's PATCH never applies it directly. The gate lives
// ONLY here, on the server — the UI is display + warning, never the
// protection. Rules (design §4.1/§4.2/§8):
// - "Cut" = explicit nightlyRateOverride < standard rate for that stay
//   (frozen base_nightly_rate when known, else the live catalogue
//   standard). A raise (>= standard) applies immediately for any role,
//   with a full audit row. An override equal to the stored rate is a no-op.
// - Whole-suite children are one unit: any rate change on them is 409
//   SUITE_RATE_CHANGE_NOT_ALLOWED, for every role including SYSTEM_ADMIN.
// - Closed stays (CANCELLED / CHECKED_OUT / NO_SHOW) are 409 STAY_CLOSED.
// - A second pending RATE_OVERRIDE on the same stay is 409
//   DUPLICATE_RATE_REQUEST with the first request's number.
// - SYSTEM_ADMIN applies any change immediately, but it is NEVER silent:
//   one RATE_CHANGE_BY_SYSTEM_ADMIN row per changed stay (§9 row 2).
// - The approval amount is |Δ total_room_amount + half-day| after the
//   booking discount (PERCENT shrinks it; FIXED does not).
type RateCutEntry = {
  stayId: number | null;
  roomId: number;
  roomNumber: string;
  checkInDate: string;
  checkOutDate: string;
  oldNightlyRate: number;
  requestedNightlyRate: number;
  baseNightlyRate: number;
  nights: number;
  /** Half-day (reference edit model): the cut may be rate-only,
   * half-day-only, or combined. halfDayOld is the stored total;
   * halfDayNew is the requested explicit total (undefined = derived
   * at the target nightly, i.e. no separate half-day change).
   * halfDayBefore/After are the target flags for the executor. */
  halfDayOld: number;
  halfDayNew?: number;
  halfDayBefore?: boolean;
  halfDayAfter?: boolean;
  /** True when the nightly rate itself moves (a rate-only cut, a
   * raise, or a combined change). False for a half-day-only cut. */
  rateChanged: boolean;
};

async function pendingRateRequest(
  db: ReturnType<typeof getDb>,
  propertyId: number,
  stayId: number
): Promise<{ request_number: string } | undefined> {
  return await db
    .prepare(
      `SELECT request_number FROM approval_requests
       WHERE property_id = ? AND operation_type = 'RATE_OVERRIDE' AND entity_type = 'STAY'
         AND entity_id = ? AND status = 'PENDING_APPROVAL' ORDER BY id ASC LIMIT 1`
    )
    .get(propertyId, String(stayId)) as { request_number: string } | undefined;
}

/** Amount of a rate cut: |new total (room + half-day) − old total|, after the booking discount.
 * `halfDayOverride` is an explicit requested half-day total (reference
 * edit model); without it the half-day is the derived default at the
 * requested rate. */
async function rateCutAmount(
  db: ReturnType<typeof getDb>,
  propertyId: number,
  args: {
    roomId: number;
    ratePlanId?: number | null;
    checkInDate: string;
    checkOutDate: string;
    taxExempt: boolean;
    fxRate: number;
    channelId?: number | null;
    roomTypeId?: number | null;
    suiteId?: number | null;
    suiteMode?: string;
    requestedRate: number;
    oldTotal: number;
    halfDayBefore: boolean;
    halfDayAfter: boolean;
    /** Explicit requested half-day total (overrides the derived default). */
    halfDayOverride?: number;
    discountType: string;
    discountValue: number;
  }
): Promise<{ amount: number; nights: number; halfDayNew: number; newTotal: number }> {
  const pricing = await calculateStayPricing(
    db,
    propertyId,
    args.roomId,
    args.ratePlanId ?? null,
    args.checkInDate,
    args.checkOutDate,
    args.requestedRate,
    args.taxExempt,
    args.fxRate
  );
  const hdCount = (args.halfDayBefore ? 1 : 0) + (args.halfDayAfter ? 1 : 0);
  const halfDayNew =
    args.halfDayOverride !== undefined
      ? roundMoney(args.halfDayOverride)
      : halfDayAmount(pricing.nightlyRate, await getHalfDayPercent(db, propertyId), hdCount);
  const newTotal = roundMoney(pricing.totalRoomAmount + halfDayNew);
  const factor = args.discountType === 'PERCENT' ? Math.max(0, 1 - Math.max(0, args.discountValue) / 100) : 1;
  return { amount: roundMoney(Math.abs(newTotal - args.oldTotal) * factor), nights: pricing.nights, halfDayNew, newTotal };
}

// ===== CREATE-TIME RATE GATE (addendum 2) =====
//
// Creating a booking below the standard rate follows the same rule as
// editing one: the booking is created AT THE STANDARD rate (live) and
// one RATE_OVERRIDE request per cut stay waits for the manager; on
// approval the cut applies to THIS booking only (the room's base price
// never moves). SYSTEM_ADMIN creates at the cut rate immediately —
// createBooking writes the RATE_CHANGE_BY_SYSTEM_ADMIN rows.
// Whole-suite bookings are skipped: the server ignores overrides in
// suite pricing, so there is no cut to gate.
type CreateRateCut = RateCutEntry & { inputIndex: number };

async function computeCreateRateCuts(
  db: ReturnType<typeof getDb>,
  pid: number,
  args: {
    stays: Array<Record<string, unknown>>;
    ratePlanId?: number | null;
    taxExempt: boolean;
    fxRate: number;
    channelId?: number | null;
    collectionMode?: string;
    halfDayMode?: string;
    suiteMode: string;
  }
): Promise<CreateRateCut[]> {
  if (args.suiteMode === 'WHOLE') return [];
  const modeFlags = halfDayFlagsFromMode(args.halfDayMode ?? 'NONE');
  const cuts: CreateRateCut[] = [];
  for (const [idx, st] of args.stays.entries()) {
    const roomId = Number(st.roomId);
    const checkIn = String(st.checkInDate || '');
    const checkOut = String(st.checkOutDate || '');
    if (!roomId || !checkIn || !checkOut) continue; // createBooking throws
    const room = await db.prepare('SELECT room_number, room_type_id FROM rooms WHERE id = ?').get(roomId) as
      | { room_number: string; room_type_id: number }
      | undefined;
    if (!room) continue; // createBooking throws ROOM_NOT_FOUND
    const stayChannelId =
      st.channelId !== undefined && st.channelId !== null ? Number(st.channelId) : (args.channelId ?? null);
    const stayMode = (st.collectionMode as string | undefined) ?? args.collectionMode;
    const isChannelStay = Boolean(stayChannelId) && stayMode === 'CHANNEL_COLLECTED' && !st.extensionOfStayId;
    const ratePlanId = (st.ratePlanId as number | undefined) ?? args.ratePlanId ?? null;
    const base = await computeStandardNightlyRate(db, pid, {
      roomId,
      ratePlanId,
      checkInDate: checkIn,
      checkOutDate: checkOut,
      taxExempt: args.taxExempt,
      fxRate: args.fxRate,
      channelId: isChannelStay ? stayChannelId : null,
      roomTypeId: room.room_type_id
    });
    const nights = Math.max(1, Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86400000) || 0);
    // Rate ↔ total: either may be sent; both must agree (same tolerance
    // as the edit gate).
    let requested: number | undefined =
      st.nightlyRateOverride !== undefined && st.nightlyRateOverride !== null ? (st.nightlyRateOverride as number) : undefined;
    if (requested !== undefined) requested = assertSaneMoney(requested, 'سعر الليلة', 1_000_000);
    const targetTotal =
      st.totalRoomAmount !== undefined && st.totalRoomAmount !== null ? assertSaneMoney(st.totalRoomAmount, 'إجمالي سعر الغرفة') : undefined;
    if (targetTotal !== undefined && Number.isFinite(targetTotal)) {
      const derived = await deriveNightlyFromTotal(db, pid, {
        roomId,
        ratePlanId,
        checkInDate: checkIn,
        checkOutDate: checkOut,
        taxExempt: args.taxExempt,
        fxRate: args.fxRate,
        targetTotalRoomAmount: targetTotal
      });
      if (requested !== undefined) {
        const implied = await calculateStayPricing(db, pid, roomId, ratePlanId, checkIn, checkOut, requested, args.taxExempt, args.fxRate);
        if (Math.abs(roundMoney(implied.totalRoomAmount) - roundMoney(targetTotal)) > 0.01 + 0.01 * nights) {
          throw new ReservationError(
            'RATE_TOTAL_MISMATCH',
            `سعر الليلة (${requested}) لا يطابق الإجمالي المُرسل (${targetTotal}) — عدّل أحدهما`,
            409
          );
        }
      } else {
        requested = derived;
      }
    }
    const targetHdBefore = st.halfDayBefore !== undefined ? Boolean(st.halfDayBefore) : modeFlags.before;
    const targetHdAfter = st.halfDayAfter !== undefined ? Boolean(st.halfDayAfter) : modeFlags.after;
    const hasExplicitHd =
      st.halfDayAmount !== undefined || st.halfDayBeforeAmount !== undefined || st.halfDayAfterAmount !== undefined;
    let requestedHdTotal: number | undefined;
    let hdCut = false;
    if (hasExplicitHd) {
      const targetNightly = requested ?? base;
      requestedHdTotal = resolveExplicitHalfDayAmount({
        nightlyRate: targetNightly,
        percent: await getHalfDayPercent(db, pid),
        before: targetHdBefore,
        after: targetHdAfter,
        halfDayAmount: st.halfDayAmount as number | undefined,
        halfDayBeforeAmount: st.halfDayBeforeAmount as number | undefined,
        halfDayAfterAmount: st.halfDayAfterAmount as number | undefined
      });
      const defaultHdTotal = halfDayAmount(
        targetNightly,
        await getHalfDayPercent(db, pid),
        (targetHdBefore ? 1 : 0) + (targetHdAfter ? 1 : 0)
      );
      hdCut = roundMoney(requestedHdTotal) < roundMoney(defaultHdTotal) - 0.01;
    }
    const rateCut = requested !== undefined && roundMoney(requested) < roundMoney(base);
    if (!rateCut && !hdCut) continue;
    cuts.push({
      inputIndex: idx,
      stayId: null,
      roomId,
      roomNumber: room.room_number,
      checkInDate: checkIn,
      checkOutDate: checkOut,
      oldNightlyRate: base,
      requestedNightlyRate: roundMoney(requested ?? base),
      baseNightlyRate: base,
      nights,
      halfDayOld: 0,
      halfDayNew: requestedHdTotal !== undefined ? roundMoney(requestedHdTotal) : undefined,
      halfDayBefore: targetHdBefore,
      halfDayAfter: targetHdAfter,
      rateChanged: requested !== undefined && roundMoney(requested) !== roundMoney(base)
    });
  }
  return cuts;
}

/**
 * After a gated creation, turn each cut into a pending RATE_OVERRIDE
 * request + §9 row 3 audit on the BOOKING, in the same transaction
 * that created the booking. `createdStays` is createBooking's return
 * (same order as the input stays); `bookingChannelId`/`suiteMode` are
 * the booking's own values.
 */
async function createRateApprovalsForCuts(
  db: ReturnType<typeof getDb>,
  pid: number,
  args: {
    bookingId: number;
    bookingNumber: string;
    currency: string;
    fxRate: number;
    taxExempt: boolean;
    discountType: string;
    discountValue: number;
    reason: string;
    requestedBy: number;
    requesterName: string;
    bookingChannelId: number | null;
    suiteMode: string;
    cuts: CreateRateCut[];
    createdStays: Array<{ id?: number; roomNumber?: string }>;
  }
): Promise<Array<Record<string, unknown>>> {
  const rateApprovals: Array<Record<string, unknown>> = [];
  for (const cut of args.cuts) {
    const created = args.createdStays[cut.inputIndex];
    if (!created?.id) {
      throw new ReservationError('STAY_NOT_FOUND', 'الإقامة الجديدة لم تُنشأ — تعذّر إنشاء طلب الاعتماد', 500);
    }
    const stayId = Number(created.id);
    const fresh = await db.prepare('SELECT * FROM stays WHERE id = ?').get(stayId) as {
      id: number;
      room_id: number;
      room_type_id: number;
      rate_plan_id: number | null;
      check_in_date: string;
      check_out_date: string;
      nightly_rate: number;
      total_room_amount: number;
      half_day_amount: number;
      half_day_before: number;
      half_day_after: number;
      suite_id: number | null;
      collection_mode: string;
      extension_of_stay_id: number | null;
    };
    const isChannelStay =
      Boolean(args.bookingChannelId) && fresh.collection_mode === 'CHANNEL_COLLECTED' && !fresh.extension_of_stay_id;
    const amt = await rateCutAmount(db, pid, {
      roomId: fresh.room_id,
      ratePlanId: fresh.rate_plan_id,
      checkInDate: fresh.check_in_date,
      checkOutDate: fresh.check_out_date,
      taxExempt: args.taxExempt,
      fxRate: args.fxRate,
      channelId: isChannelStay ? args.bookingChannelId : null,
      roomTypeId: fresh.room_type_id,
      suiteId: fresh.suite_id,
      suiteMode: args.suiteMode,
      requestedRate: cut.requestedNightlyRate,
      oldTotal: roundMoney(fresh.total_room_amount + (fresh.half_day_amount || 0)),
      halfDayBefore: cut.halfDayBefore ?? Boolean(fresh.half_day_before),
      halfDayAfter: cut.halfDayAfter ?? Boolean(fresh.half_day_after),
      halfDayOverride: cut.halfDayNew,
      discountType: args.discountType,
      discountValue: args.discountValue
    });
    const approval = await createApprovalRequest(db, {
      propertyId: pid,
      operationType: 'RATE_OVERRIDE',
      entityType: 'STAY',
      entityId: stayId,
      bookingId: args.bookingId,
      amount: amt.amount,
      currency: args.currency,
      reason: args.reason,
      payload: {
        stayId,
        bookingId: args.bookingId,
        roomNumber: cut.roomNumber,
        oldNightlyRate: fresh.nightly_rate,
        requestedNightlyRate: cut.requestedNightlyRate,
        baseNightlyRate: cut.baseNightlyRate,
        nights: amt.nights,
        currency: args.currency,
        reason: args.reason,
        halfDayOld: fresh.half_day_amount || 0,
        halfDayNew: amt.halfDayNew,
        halfDayBefore: cut.halfDayBefore ?? Boolean(fresh.half_day_before),
        halfDayAfter: cut.halfDayAfter ?? Boolean(fresh.half_day_after)
      },
      requestedBy: args.requestedBy
    });
    const hdPart =
      cut.halfDayNew !== undefined
        ? ` ونصف اليوم من ${fresh.half_day_amount || 0} إلى ${cut.halfDayNew} ${args.currency}`
        : '';
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: args.requestedBy,
      username: args.requesterName,
      action: 'RATE_CHANGE_REQUESTED',
      entityType: 'BOOKING',
      entityId: args.bookingId,
      entityLabel: args.bookingNumber,
      messageAr: `طلب ${args.requesterName} خفض سعر الليلة للغرفة ${cut.roomNumber} من ${fresh.nightly_rate} إلى ${cut.requestedNightlyRate} ${args.currency}${hdPart} — الطلب ${approval.requestNumber} بانتظار الاعتماد — السبب: ${args.reason}`,
      reason: args.reason,
      before: { nightlyRate: fresh.nightly_rate, halfDayAmount: fresh.half_day_amount || 0, totalRoomAmount: roundMoney(fresh.total_room_amount + (fresh.half_day_amount || 0)) },
      after: { requestedNightlyRate: cut.requestedNightlyRate, halfDayAmount: amt.halfDayNew, approvalRequestNumber: approval.requestNumber }
    });
    rateApprovals.push({
      stayId,
      roomNumber: cut.roomNumber,
      approvalRequestId: approval.id,
      approvalRequestNumber: approval.requestNumber,
      oldNightlyRate: fresh.nightly_rate,
      requestedNightlyRate: cut.requestedNightlyRate,
      baseNightlyRate: cut.baseNightlyRate,
      halfDayOld: fresh.half_day_amount || 0,
      halfDayNew: amt.halfDayNew,
      amount: amt.amount,
      currency: args.currency
    });
  }
  return rateApprovals;
}

/** Remaining / paid / currency for a booking, for create/edit responses. */
async function bookingBalanceBlock(db: ReturnType<typeof getDb>, bookingId: number, currency: string) {
  const fin = await getBookingFinancialSummary(db, bookingId);
  return {
    remaining: fin.balanceDue,
    guestDue: fin.guestDue,
    paid: fin.netCollected,
    pending: fin.pendingApprovalAmount,
    currency,
    totalAmount: fin.totalAmount
  };
}

/** Channel badge + pending rate requests + daily table for a booking
 * (addendum 1 + addendum 4): the same blocks on list, detail and room
 * page, so the card never has to guess. `live_base_rate` comes from
 * the stays SELECT (COALESCE room override / type rate). */
async function enrichBookingPayload(
  db: ReturnType<typeof getDb>,
  pid: number,
  bookingId: number,
  stays: Array<Record<string, unknown>>
) {
  const badge = await getBookingChannelBadge(db, pid, bookingId);
  const pendingRateRequests = await db
    .prepare(
      `SELECT request_number, entity_id AS stay_id, amount, currency, requested_at
       FROM approval_requests
       WHERE property_id = ? AND booking_id = ? AND operation_type = 'RATE_OVERRIDE' AND status = 'PENDING_APPROVAL'
       ORDER BY id ASC`
    )
    .all(pid, bookingId);
  const enrichedStays = stays.map((st) => {
    const b = badge.stays[Number(st.id)];
    return {
      ...st,
      // Fit-warning capacity (migration 053): base capacity from the
      // room type + 1 per extra bed on this stay.
      capacity: Number(st.max_adults || 0) + Number(st.max_children || 0),
      effective_capacity: effectiveCapacity(Number(st.max_adults || 0), Number(st.max_children || 0), Number(st.extra_beds || 0)),
      channel_nightly_rate: b?.channelNightlyRate ?? null,
      direct_nightly_rate: b?.directNightlyRate ?? null,
      settlement_status: b?.settlementStatus ?? null,
      channel_received: b?.channelReceived ?? 0,
      channel_outstanding: b?.channelOutstanding ?? 0
    };
  });
  return {
    channel: badge.channel,
    pendingRateRequests,
    dailySchedule: await getBookingDailySchedule(db, pid, bookingId),
    stays: enrichedStays
  };
}

// ===== ROOMS & PROPERTY STRUCTURE =====
pmsRouter.get('/rooms/meta', requireAuth, requirePermission('rooms.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const buildings = await db.prepare('SELECT * FROM buildings WHERE property_id = ?').all(pid);
  const floors = await db.prepare('SELECT * FROM floors WHERE property_id = ? ORDER BY building_id, floor_number').all(pid);
  const roomTypes = await db.prepare(
    `SELECT rt.*, (SELECT COUNT(*) FROM rooms r WHERE r.room_type_id = rt.id AND r.property_id = ? AND r.is_active = true) AS rooms_count
     FROM room_types rt WHERE rt.property_id = ?`
  ).all(pid, pid);
  const ratePlans = await db.prepare('SELECT * FROM rate_plans WHERE property_id = ? AND is_active = true').all(pid);
  const bookingSources = await db.prepare('SELECT * FROM booking_sources WHERE property_id = ? AND is_active = true').all(pid);
  const corporateAccounts = await db.prepare('SELECT * FROM corporate_accounts WHERE property_id = ? AND is_active = true').all(pid);
  const roomStats = await db.prepare(
    `SELECT status, COUNT(*) AS c FROM rooms WHERE property_id = ? AND is_active = true GROUP BY status`
  ).all(pid);
  // Role scoping (069): rates/plans/corporate accounts are
  // reservations/manager data — HK/laundry/maintenance get structure only.
  const perms = new Set(req.user!.permissions);
  const canRates = perms.has('rooms.manage') || perms.has('reservations.view');
  res.json({
    buildings, floors,
    roomTypes: canRates ? roomTypes : (roomTypes as Array<Record<string, unknown>>).map((t) => { const c = { ...t }; delete c.base_rate; return c; }),
    ratePlans: canRates ? ratePlans : [],
    bookingSources: perms.has('reservations.view') ? bookingSources : [],
    corporateAccounts: canRates ? corporateAccounts : [],
    roomStats
  });
});

pmsRouter.get('/rooms', requireAuth, requirePermission('rooms.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const rooms = await db
    .prepare(
      `SELECT r.*, rt.code AS room_type_code, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.base_rate, COALESCE(r.base_rate_override, rt.base_rate) AS effective_rate,
              rt.max_adults, rt.max_children,
              b.name_ar AS building_name_ar, b.name_en AS building_name_en,
              f.name_ar AS floor_name_ar, f.name_en AS floor_name_en,
              (SELECT g.full_name_ar || ' (' || bk.booking_number || ')'
               FROM stays s
               JOIN bookings bk ON bk.id = s.booking_id
               JOIN guests g ON g.id = bk.primary_guest_id
               WHERE s.room_id = r.id AND s.status = 'CHECKED_IN' LIMIT 1) AS current_guest_info,
              (SELECT COUNT(*) FROM maintenance_requests mr
               WHERE mr.room_id = r.id AND mr.property_id = r.property_id
                 AND mr.status IN ('OPEN','IN_PROGRESS')) AS open_maintenance_count,
              (SELECT COUNT(*) FROM maintenance_requests mr
               WHERE mr.room_id = r.id AND mr.property_id = r.property_id
                 AND mr.stop_sale_room = true
                 AND mr.status IN ('OPEN','IN_PROGRESS')) AS out_of_order_count,
              (SELECT COUNT(*) FROM stays s
               WHERE s.room_id = r.id AND s.property_id = r.property_id
                 AND s.status = 'CHECKED_IN') AS checked_in_count,
              (SELECT COUNT(*) FROM stays s
               WHERE s.room_id = r.id AND s.property_id = r.property_id
                 AND s.status IN ('CONFIRMED','TENTATIVE')
                 AND s.check_in_date <= ? AND s.check_out_date > ?) AS covering_stay_count
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN buildings b ON b.id = r.building_id
       JOIN floors f ON f.id = r.floor_id
       WHERE r.property_id = ? AND r.is_active = true
       ORDER BY r.room_number ASC`
    )
    .all(formatDateISO(), formatDateISO(), pid) as Array<Record<string, unknown>>;
  const perms = new Set(req.user!.permissions);
  const canRates = perms.has('rooms.manage') || perms.has('reservations.view');
  const canGuest = perms.has('reservations.view') || perms.has('guests.view');
  res.json({
    rooms: rooms.map((r) => {
      const c = { ...r };
      if (!canRates) { delete c.base_rate; delete c.effective_rate; delete c.base_rate_override; }
      if (!canGuest) c.current_guest_info = null;
      // QA28 roles: stored status said AVAILABLE while an overlapping
      // stay covered today (creation rightly refused, display lied).
      // Derive the display status from live stays; stored status is
      // kept in stored_status for housekeeping flows.
      c.stored_status = c.status;
      if (Number(c.checked_in_count || 0) > 0) c.status = 'OCCUPIED';
      else if (c.status === 'AVAILABLE' && Number(c.covering_stay_count || 0) > 0) c.status = 'RESERVED';
      return c;
    })
  });
});

// Room photo (wave-3 item 22) — GET /api/rooms/:id/image/:index.
// Same pattern as GET /api/ocr/image/:id: requireAuth + the Rooms
// page gate (rooms.view), the file is read from disk and served
// inline with its real format detected from magic bytes. The stored
// paths are relative to the uploads dir (see
// roomPhotosAssistantService.ts for the format contract);
// parseRoomImagePaths drops absolute paths and `..` escapes, and the
// resolve below refuses anything that would escape the uploads dir.
pmsRouter.get('/rooms/:id/image/:index', requireAuth, requirePermission('rooms.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const roomId = Number(req.params.id);
  const index = Number(req.params.index);
  const room = await db
    .prepare('SELECT id, images_json FROM rooms WHERE id = ? AND property_id = ? AND is_active = true')
    .get(roomId, req.user!.propertyId) as { id: number; images_json: unknown } | undefined;
  if (!room) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Room photo not found' });
    return;
  }
  const paths = parseRoomImagePaths(room.images_json);
  if (!Number.isInteger(index) || index < 0 || index >= paths.length) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Room photo not found' });
    return;
  }
  // Durable storage (Vercel batch 2): entries in `room-photos/<name>`
  // key form resolve through the storage layer (Supabase bucket
  // `room-photos` or local disk). Legacy entries relative to the
  // uploads dir (e.g. `rooms/102-1.jpg`) keep resolving locally, and
  // in Supabase mode are looked up as keys in the room-photos bucket.
  const entry = paths[index];
  // QA 2026-12-27: never serve another bucket's object (ID scans,
  // backups) through the room-photo route, however it was planted.
  const entryKey = parseStoredKey(entry);
  if (entryKey && entryKey.bucket !== STORAGE_BUCKETS.roomPhotos) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Room photo not found' });
    return;
  }
  let imageBytes: Buffer | null = null;
  try {
    if (parseStoredKey(entry)) {
      imageBytes = (await getStoredObject(entry))?.buffer ?? null;
    } else {
      const resolved = path.resolve(uploadDir, entry);
      if (resolved.startsWith(uploadDir + path.sep) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        imageBytes = fs.readFileSync(resolved);
      } else {
        imageBytes = (await getObject(STORAGE_BUCKETS.roomPhotos, entry))?.buffer ?? null;
      }
    }
  } catch (err) {
    if (err instanceof StorageError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  }
  if (!imageBytes) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Room photo not found' });
    return;
  }
  const fmt = detectImageFormat(imageBytes.subarray(0, 12));
  if (!fmt) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Room photo not found' });
    return;
  }
  res.set('Content-Type', `image/${fmt}`);
  // Stored bytes are user uploads: never let a browser sniff them into
  // HTML/script, and sandbox any document interpretation.
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Disposition', `inline; filename="room-${roomId}-${index}.${fmt === 'jpeg' ? 'jpg' : fmt}"`);
  res.send(imageBytes);
});

pmsRouter.post('/rooms', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { buildingId, floorId, roomTypeId, roomNumber, baseRateOverride, notes, bathroomType } = req.body || {};
  if (!buildingId || !floorId || !roomTypeId || !roomNumber) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Missing required room fields' });
    return;
  }
  const baseRateOverrideN = baseRateOverride === undefined || baseRateOverride === null || baseRateOverride === '' ? null : parseStrictMoney(baseRateOverride, { allowZero: true });
  if (baseRateOverride !== undefined && baseRateOverride !== null && baseRateOverride !== '' && baseRateOverrideN === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر الغرفة يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' });
    return;
  }
  const bt = ['PRIVATE', 'SHARED', 'EXTERNAL'].includes(String(bathroomType || '')) ? String(bathroomType) : 'PRIVATE';
  const r = await db
    .prepare(
      `INSERT INTO rooms (property_id, building_id, floor_id, room_type_id, room_number, base_rate_override, notes, bathroom_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(pid, Number(buildingId), Number(floorId), Number(roomTypeId), String(roomNumber).trim(), baseRateOverrideN, notes || '', bt);
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId: Number(r.lastInsertRowid) });
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

pmsRouter.patch('/rooms/:id/status', requireAuth, requirePermission('rooms.manage', 'housekeeping.operate', 'maintenance.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const roomId = Number(req.params.id);
  const { status, reason } = req.body || {};
  const allowed = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE'];
  if (!allowed.includes(status)) {
    res.status(400).json({ error: 'INVALID_STATUS', message: 'حالة الغرفة غير صالحة — اختر حالة من القائمة' });
    return;
  }
  // Per-role transitions (069): HK moves cleanliness only,
  // maintenance moves block/return only, rooms.manage moves all.
  const perms = new Set(req.user!.permissions);
  if (!perms.has('rooms.manage')) {
    const hkOk = perms.has('housekeeping.operate') && ['DIRTY', 'CLEANING', 'AVAILABLE'].includes(status);
    const mtOk = perms.has('maintenance.operate') && ['MAINTENANCE', 'OUT_OF_SERVICE', 'DIRTY'].includes(status);
    if (!hkOk && !mtOk) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'ليس لديك صلاحية لنقل الغرفة لهذه الحالة — النظافة لحالات التنظيف والصيانة لحالات الحظر فقط' });
      return;
    }
  }
  await withTransaction(async () => {
    const db = getDb();
    const rm = await db.prepare('SELECT id, status FROM rooms WHERE id = ? AND property_id = ?').get(roomId, pid) as { id: number; status: string } | undefined;
    if (!rm) throw new ReservationError('ROOM_NOT_FOUND', 'الغرفة غير موجودة — حدّث الصفحة وحاول تاني', 404);
    // An open out-of-order maintenance ticket holds the room: a manual
    // status flip must not reopen (and re-sell) it behind maintenance's
    // back. Close the ticket first — that returns the room as DIRTY.
    if (!['MAINTENANCE', 'OUT_OF_SERVICE'].includes(status)) {
      const hold = await openOutOfOrderTicket(db, pid, roomId);
      if (hold) {
        throw new ReservationError(
          'ROOM_OUT_OF_ORDER_HELD',
          `الغرفة خارج الخدمة ببلاغ صيانة مفتوح (${hold.ticket_number}) — اقفل البلاغ أولًا عشان ترجع الغرفة، ما ينفعش تتفتح يدويًا وهي لسه في الصيانة`,
          409
        );
      }
    }
    if (!perms.has('rooms.manage') && status === 'AVAILABLE' && !['DIRTY', 'CLEANING'].includes(rm.status)) {
      throw new ReservationError('INVALID_TRANSITION', 'لا يمكن إتاحة الغرفة من حالتها الحالية — الإتاحة بعد التنظيف فقط', 409);
    }
    if (!perms.has('rooms.manage') && ['DIRTY', 'CLEANING'].includes(status) && ['OCCUPIED', 'RESERVED'].includes(rm.status) && perms.has('housekeeping.operate') && !perms.has('maintenance.operate')) {
      throw new ReservationError('INVALID_TRANSITION', 'الغرفة مشغولة أو محجوزة — لا يمكن تغيير حالة نظافتها يدويًا الآن', 409);
    }
    await db.prepare('UPDATE rooms SET status = ? WHERE id = ?').run(status, roomId);
    // Keep the cleanliness dimension in sync when the manual status is
    // itself a cleanliness state; the check-in gate still reads hk_status.
    if (status === 'DIRTY') await db.prepare("UPDATE rooms SET hk_status = 'DIRTY' WHERE id = ?").run(roomId);
    if (status === 'CLEANING') await db.prepare("UPDATE rooms SET hk_status = 'CLEANING' WHERE id = ?").run(roomId);
    if (status === 'AVAILABLE') await db.prepare("UPDATE rooms SET hk_status = 'CLEAN' WHERE id = ? AND hk_status IN ('DIRTY','CLEANING')").run(roomId);
    await db.prepare(
      'INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(pid, roomId, rm.status, status, reason || 'Manual update', req.user!.id);
  });
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId, status });
  res.json({ ok: true, status });
});

// ===== BULK ROOM ACTIONS (program item 20, GAP §20) =====
// One bulk call for the room checkboxes in RoomsPage: status / price
// override / deactivate over an explicit room list. Same validation
// and per-room audit as the single-room endpoints above — a room that
// fails validation (unknown id, room in use for deactivation) rejects
// the WHOLE batch, so a bulk click never half-applies. Price changes
// (like every price change in this file) apply to new bookings only:
// a stay stores its own nightly_rate at creation.
const BULK_ROOM_STATUSES = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE'] as const;

pmsRouter.post('/rooms/bulk', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = (req.body || {}) as { roomIds?: unknown; action?: string; status?: string; baseRateOverride?: unknown; reason?: string };
  if (!Array.isArray(b.roomIds) || b.roomIds.length === 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'roomIds مطلوب — اختر غرفة واحدة على الأقل' });
    return;
  }
  const ids = [...new Set(b.roomIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0 || ids.length > 100) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'roomIds يجب أن تكون بين 1 و 100 غرفة' });
    return;
  }
  const action = String(b.action || '');
  if (!['status', 'price', 'deactivate'].includes(action)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'action يجب أن يكون status أو price أو deactivate' });
    return;
  }
  const status = action === 'status' ? String(b.status || '') : undefined;
  if (action === 'status' && !(BULK_ROOM_STATUSES as readonly string[]).includes(status as string)) {
    res.status(400).json({ error: 'INVALID_STATUS', message: 'حالة الغرفة غير صالحة' });
    return;
  }
  let price: number | null | undefined;
  if (action === 'price') {
    if (b.baseRateOverride === null || b.baseRateOverride === undefined || b.baseRateOverride === '') price = null;
    else {
      price = parseStrictMoney(b.baseRateOverride, { allowZero: true });
      if (price === null) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر الغرفة يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' });
        return;
      }
    }
  }
  const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim() : 'تعديل جماعي من إدارة الغرف';

  // --- Validate EVERY room first: any failure rejects the whole batch.
  const failed: Array<{ roomId: number; roomNumber: string | null; error: string; message: string }> = [];
  const rooms: Array<{ id: number; room_number: string; status: string; base_rate_override: number | null }> = [];
  for (const id of ids) {
    const rm = await db
      .prepare('SELECT id, room_number, status, base_rate_override FROM rooms WHERE id = ? AND property_id = ?')
      .get(id, pid) as { id: number; room_number: string; status: string; base_rate_override: number | null } | undefined;
    if (!rm) {
      failed.push({ roomId: id, roomNumber: null, error: 'ROOM_NOT_FOUND', message: 'الغرفة غير موجودة' });
      continue;
    }
    if (action === 'status' && status && !['MAINTENANCE', 'OUT_OF_SERVICE'].includes(status)) {
      const hold = await openOutOfOrderTicket(db, pid, id);
      if (hold) {
        failed.push({
          roomId: id, roomNumber: rm.room_number, error: 'ROOM_OUT_OF_ORDER_HELD',
          message: `الغرفة خارج الخدمة ببلاغ صيانة مفتوح (${hold.ticket_number}) — اقفل البلاغ أولًا`
        });
        continue;
      }
    }
    if (action === 'deactivate') {
      const active = await db
        .prepare(`SELECT COUNT(*) AS c FROM stays WHERE room_id = ? AND status IN ('CONFIRMED','TENTATIVE','CHECKED_IN')`)
        .get(id) as { c: number };
      if (active.c > 0) {
        failed.push({ roomId: id, roomNumber: rm.room_number, error: 'ROOM_IN_USE', message: 'لا يمكن إيقاف الغرفة — لديها حجوزات نشطة' });
        continue;
      }
    }
    rooms.push(rm);
  }
  if (failed.length > 0) {
    res.status(409).json({ error: 'BULK_VALIDATION_FAILED', message: 'تعذّر تطبيق الإجراء الجماعي — راجع الغرف المرفوضة', failed });
    return;
  }

  await withTransaction(async () => {
    const db = getDb();
    for (const rm of rooms) {
      if (action === 'status' && status) {
        await db.prepare('UPDATE rooms SET status = ? WHERE id = ?').run(status, rm.id);
        // Same hk_status sync as the single-room status endpoint.
        if (status === 'DIRTY') await db.prepare("UPDATE rooms SET hk_status = 'DIRTY' WHERE id = ?").run(rm.id);
        if (status === 'CLEANING') await db.prepare("UPDATE rooms SET hk_status = 'CLEANING' WHERE id = ?").run(rm.id);
        if (status === 'AVAILABLE') await db.prepare("UPDATE rooms SET hk_status = 'CLEAN' WHERE id = ? AND hk_status IN ('DIRTY','CLEANING')").run(rm.id);
        await db.prepare(
          'INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(pid, rm.id, rm.status, status, reason, req.user!.id);
        await roomAudit(db, pid, req.user!, 'ROOM_STATUS_CHANGED', 'ROOM', rm.id, rm.room_number,
          `تم تغيير حالة الغرفة ${rm.room_number} جماعياً من ${rm.status} إلى ${status}`,
          { status: rm.status }, { status });
      } else if (action === 'price') {
        await db.prepare('UPDATE rooms SET base_rate_override = ? WHERE id = ?').run(price ?? null, rm.id);
        await roomAudit(db, pid, req.user!, 'ROOM_UPDATED', 'ROOM', rm.id, rm.room_number,
          price === null
            ? `تم تعديل سعر الغرفة ${rm.room_number} جماعياً — عودة للسعر الأساسي للنوع (يطبَّق على الحجوزات الجديدة فقط)`
            : `تم تعديل سعر الغرفة ${rm.room_number} جماعياً إلى ${price} (يطبَّق على الحجوزات الجديدة فقط)`,
          { base_rate_override: rm.base_rate_override }, { base_rate_override: price ?? null });
      } else {
        await db.prepare('UPDATE rooms SET is_active = false WHERE id = ?').run(rm.id);
        await roomAudit(db, pid, req.user!, 'ROOM_DEACTIVATED', 'ROOM', rm.id, rm.room_number,
          `تم إيقاف الغرفة ${rm.room_number} جماعياً (إيقاف وليس حذفاً نهائياً)`);
      }
      broadcastEvent(pid, 'ROOMS_CHANGED', { roomId: rm.id });
    }
  });
  res.json({ ok: true, count: rooms.length, applied: rooms.map((r) => ({ roomId: r.id, roomNumber: r.room_number })) });
});

pmsRouter.post('/rooms/types', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { code, nameAr, nameEn, baseRate, maxAdults, maxChildren, amenities, descriptionAr, descriptionEn } = req.body || {};
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم نوع الغرفة مطلوب بالعربية والإنجليزية' });
    return;
  }
  const baseRateN = baseRate === undefined || baseRate === null || baseRate === '' ? 0 : parseStrictMoney(baseRate, { allowZero: true });
  if (baseRateN === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السعر الأساسي يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' });
    return;
  }
  const maxAdultsN = capacityOrNull(maxAdults, 100);
  const maxChildrenN = capacityOrNull(maxChildren, 100);
  if (maxAdultsN === -1 || maxChildrenN === -1) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعة الغرفة لازم تكون أعدادًا صحيحة معقولة (بالغين وأطفال) — راجع الأرقام' });
    return;
  }
  const typeCode = String(code || `RT${Date.now() % 100000}`).trim();
  const r = await db
    .prepare(
      `INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pid,
      typeCode,
      nameAr,
      nameEn,
      baseRateN,
      maxAdultsN ?? 2,
      maxChildrenN ?? 1,
      JSON.stringify(Array.isArray(amenities) ? amenities : []),
      descriptionAr || '',
      descriptionEn || ''
    );
  await writeArabicAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'ROOM_TYPE_CREATED',
    entityType: 'ROOM_TYPE',
    entityId: Number(r.lastInsertRowid),
    entityLabel: String(nameAr),
    messageAr: `تم إنشاء نوع غرفة جديد: ${nameAr} بسعر أساسي ${baseRateN}`
  });
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

// ===== ROOMS / BUILDINGS / PRICING MANAGEMENT (all via popups in the UI) =====
// Price changes only ever affect FUTURE bookings: a stay stores its own
// nightly_rate at creation, so editing a type price or a room override
// never rewrites an old booking or payment.
async function roomAudit(db: ReturnType<typeof getDb>, pid: number, user: NonNullable<AuthedRequest['user']>, action: string, entityType: string, entityId: number, label: string, messageAr: string, before?: unknown, after?: unknown) {
  await writeArabicAuditLog(db, {
    propertyId: pid,
    userId: user!.id,
    username: user!.username,
    action,
    entityType,
    entityId,
    entityLabel: label,
    messageAr,
    before,
    after
  });
}

pmsRouter.post('/rooms/buildings', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { code, nameAr, nameEn } = req.body || {};
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم المبنى مطلوب بالعربية والإنجليزية' });
    return;
  }
  const bCode = String(code || `BLD${Date.now() % 100000}`).trim();
  try {
    const r = await db
      .prepare('INSERT INTO buildings (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)')
      .run(pid, bCode, nameAr, nameEn);
    const id = Number(r.lastInsertRowid);
    await roomAudit(db, pid, req.user!, 'BUILDING_CREATED', 'BUILDING', id, String(nameAr), `تم إنشاء مبنى جديد: ${nameAr}`);
    res.status(201).json({ id });
  } catch {
    res.status(409).json({ error: 'DUPLICATE_CODE', message: 'كود المبنى مستخدم من قبل' });
  }
});

pmsRouter.patch('/rooms/buildings/:id', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, isActive } = req.body || {};
  const old = await db.prepare('SELECT * FROM buildings WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'المبنى غير موجود' }); return; }
  const sets: string[] = [];
  const vals: Array<string | number | boolean> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (isActive !== undefined) {
    const sw = strictSwitch(isActive);
    if (sw === null) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'حالة التفعيل غير صحيحة' }); return; }
    sets.push('is_active = ?'); vals.push(sw);
  }
  if (sets.length > 0) await db.prepare(`UPDATE buildings SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  await roomAudit(db, pid, req.user!, 'BUILDING_UPDATED', 'BUILDING', id, old.name_ar, `تم تعديل المبنى: ${old.name_ar} إلى ${nameAr ?? old.name_ar}`, { name_ar: old.name_ar }, { name_ar: nameAr ?? old.name_ar });
  res.json({ ok: true });
});

pmsRouter.post('/rooms/floors', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { buildingId, floorNumber, nameAr, nameEn } = req.body || {};
  const b = await db.prepare('SELECT id FROM buildings WHERE id = ? AND property_id = ?').get(Number(buildingId), pid);
  if (!b) { res.status(404).json({ error: 'NOT_FOUND', message: 'المبنى غير موجود' }); return; }
  if (floorNumber === undefined || floorNumber === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'رقم الطابق مطلوب' });
    return;
  }
  try {
    const r = await db
      .prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, ?, ?, ?)')
      .run(pid, Number(buildingId), Number(floorNumber), nameAr || `الطابق ${floorNumber}`, nameEn || `Floor ${floorNumber}`);
    const id = Number(r.lastInsertRowid);
    await roomAudit(db, pid, req.user!, 'FLOOR_CREATED', 'FLOOR', id, String(nameAr || floorNumber), `تم إنشاء طابق جديد: ${nameAr || `الطابق ${floorNumber}`}`);
    res.status(201).json({ id });
  } catch {
    res.status(409).json({ error: 'DUPLICATE_FLOOR', message: 'هذا الطابق موجود بالفعل في المبنى' });
  }
});

pmsRouter.patch('/rooms/floors/:id', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn } = req.body || {};
  const old = await db.prepare('SELECT * FROM floors WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'الطابق غير موجود' }); return; }
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (sets.length > 0) await db.prepare(`UPDATE floors SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  await roomAudit(db, pid, req.user!, 'FLOOR_UPDATED', 'FLOOR', id, old.name_ar, `تم تعديل الطابق: ${old.name_ar} إلى ${nameAr ?? old.name_ar}`);
  res.json({ ok: true });
});

pmsRouter.patch('/rooms/types/:id', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, baseRate, maxAdults, maxChildren, amenities, descriptionAr, descriptionEn } = req.body || {};
  const old = await db.prepare('SELECT * FROM room_types WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string; base_rate: number }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'نوع الغرفة غير موجود' }); return; }
  const baseRateN = baseRate === undefined ? undefined : parseStrictMoney(baseRate, { allowZero: true, max: 1_000_000 });
  if (baseRateN === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السعر الأساسي يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' });
    return;
  }
  const nameArN = nameAr === undefined ? undefined : catalogueText(nameAr);
  const nameEnN = nameEn === undefined ? undefined : catalogueText(nameEn);
  const maxAdultsN = maxAdults === undefined ? undefined : parseStrictInteger(maxAdults, { min: 0, max: 50 });
  const maxChildrenN = maxChildren === undefined ? undefined : parseStrictInteger(maxChildren, { min: 0, max: 50 });
  if (nameArN === null || nameEnN === null || maxAdultsN === null || maxChildrenN === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم نوع الغرفة والسعة يجب أن تكون قيمًا صحيحة — راجعها وحاول تاني' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (nameArN !== undefined) { sets.push('name_ar = ?'); vals.push(nameArN); }
  if (nameEnN !== undefined) { sets.push('name_en = ?'); vals.push(nameEnN); }
  if (baseRateN !== undefined) { sets.push('base_rate = ?'); vals.push(baseRateN); }
  if (maxAdultsN !== undefined) { sets.push('max_adults = ?'); vals.push(maxAdultsN); }
  if (maxChildrenN !== undefined) { sets.push('max_children = ?'); vals.push(maxChildrenN); }
  if (amenities !== undefined) { sets.push('amenities_json = ?'); vals.push(JSON.stringify(Array.isArray(amenities) ? amenities : [])); }
  if (descriptionAr !== undefined) { sets.push('description_ar = ?'); vals.push(descriptionAr); }
  if (descriptionEn !== undefined) { sets.push('description_en = ?'); vals.push(descriptionEn); }
  if (sets.length > 0) await db.prepare(`UPDATE room_types SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  const priceNote =
    baseRateN !== undefined && baseRateN !== old.base_rate
      ? ` — تم تعديل السعر الأساسي من ${old.base_rate} إلى ${baseRateN} (يطبَّق على الحجوزات الجديدة فقط، ولا يغيّر حجوزات أو دفعات سابقة)`
      : '';
  await roomAudit(
    db, pid, req.user!, 'ROOM_TYPE_UPDATED', 'ROOM_TYPE', id, old.name_ar,
    `تم تعديل نوع الغرفة: ${old.name_ar}${priceNote}`,
    { name_ar: old.name_ar, base_rate: old.base_rate },
    { name_ar: nameAr ?? old.name_ar, base_rate: baseRateN !== undefined ? baseRateN : old.base_rate }
  );
  res.json({ ok: true });
});

pmsRouter.patch('/rooms/:id', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { buildingId, floorId, roomTypeId, roomNumber, baseRateOverride, notes, status, isActive } = req.body || {};
  const old = await db.prepare('SELECT * FROM rooms WHERE id = ? AND property_id = ?').get(id, pid) as
    | { room_number: string; base_rate_override: number | null; status: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'الغرفة غير موجودة' }); return; }
  if (buildingId !== undefined) {
    const b = await db.prepare('SELECT id FROM buildings WHERE id = ? AND property_id = ?').get(Number(buildingId), pid);
    if (!b) { res.status(404).json({ error: 'NOT_FOUND', message: 'المبنى غير موجود' }); return; }
  }
  if (floorId !== undefined) {
    const f = await db.prepare('SELECT id, building_id FROM floors WHERE id = ? AND property_id = ?').get(Number(floorId), pid) as
      | { building_id: number }
      | undefined;
    if (!f) { res.status(404).json({ error: 'NOT_FOUND', message: 'الطابق غير موجود' }); return; }
    const targetBuilding = buildingId !== undefined ? Number(buildingId) : undefined;
    if (targetBuilding !== undefined && f.building_id !== targetBuilding) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الطابق لا ينتمي إلى المبنى المختار' });
      return;
    }
  }
  if (roomTypeId !== undefined) {
    const t = await db.prepare('SELECT id FROM room_types WHERE id = ? AND property_id = ?').get(Number(roomTypeId), pid);
    if (!t) { res.status(404).json({ error: 'NOT_FOUND', message: 'نوع الغرفة غير موجود' }); return; }
  }
  const baseRateOverrideN = baseRateOverride === undefined || baseRateOverride === null || baseRateOverride === '' ? baseRateOverride : parseStrictMoney(baseRateOverride, { allowZero: true });
  if (baseRateOverrideN === null && baseRateOverride !== null && baseRateOverride !== '') {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر الغرفة يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' });
    return;
  }
  const allowedStatus = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE'];
  if (status !== undefined && !allowedStatus.includes(status)) {
    res.status(400).json({ error: 'INVALID_STATUS', message: 'حالة الغرفة غير صالحة' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number | boolean | null> = [];
  if (buildingId !== undefined) { sets.push('building_id = ?'); vals.push(Number(buildingId)); }
  if (floorId !== undefined) { sets.push('floor_id = ?'); vals.push(Number(floorId)); }
  if (roomTypeId !== undefined) { sets.push('room_type_id = ?'); vals.push(Number(roomTypeId)); }
  if (roomNumber !== undefined) { sets.push('room_number = ?'); vals.push(String(roomNumber).trim()); }
  if (baseRateOverride !== undefined) { sets.push('base_rate_override = ?'); vals.push(baseRateOverride === null || baseRateOverride === '' ? null : (baseRateOverrideN as number)); }
  // Bathroom: PRIVATE (inside the room), SHARED, or EXTERNAL (outside the
  // room — the composite-suite case, e.g. a corridor bathroom).
  if ((req.body || {}).bathroomType !== undefined) {
    const bt = String((req.body || {}).bathroomType);
    if (!['PRIVATE', 'SHARED', 'EXTERNAL'].includes(bt)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'نوع الحمام غير صالح' });
      return;
    }
    sets.push('bathroom_type = ?');
    vals.push(bt);
  }
  if (notes !== undefined) { sets.push('notes = ?'); vals.push(notes); }
  if (status !== undefined) { sets.push('status = ?'); vals.push(status); }
  if (isActive !== undefined) {
    const sw = strictSwitch(isActive);
    if (sw === null) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'حالة التفعيل غير صحيحة' }); return; }
    sets.push('is_active = ?'); vals.push(sw);
  }
  if (sets.length === 0) { res.json({ ok: true }); return; }
  try {
    await db.prepare(`UPDATE rooms SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  } catch {
    res.status(409).json({ error: 'DUPLICATE_ROOM', message: 'رقم الغرفة مستخدم من قبل' });
    return;
  }
  if (status !== undefined && status !== old.status) {
    await db.prepare(
      'INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(pid, id, old.status, status, 'تعديل من إدارة الغرف', req.user!.id);
  }
  const priceNote =
    baseRateOverride !== undefined && (baseRateOverrideN ?? old.base_rate_override) !== (old.base_rate_override ?? NaN)
      ? ` — تم تعديل سعر الغرفة (يطبَّق على الحجوزات الجديدة فقط)`
      : '';
  await roomAudit(
    db, pid, req.user!, 'ROOM_UPDATED', 'ROOM', id, old.room_number,
    `تم تعديل الغرفة ${old.room_number}${roomNumber !== undefined && roomNumber !== old.room_number ? ` إلى ${roomNumber}` : ''}${priceNote}`,
    { room_number: old.room_number, base_rate_override: old.base_rate_override },
    { room_number: roomNumber ?? old.room_number, base_rate_override: baseRateOverrideN ?? old.base_rate_override }
  );
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId: id });
  res.json({ ok: true });
});

pmsRouter.delete('/rooms/:id', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const old = await db.prepare('SELECT * FROM rooms WHERE id = ? AND property_id = ?').get(id, pid) as
    | { room_number: string }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'الغرفة غير موجودة' }); return; }
  const active = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM stays WHERE room_id = ? AND status IN ('CONFIRMED','TENTATIVE','CHECKED_IN')`
    )
    .get(id) as { c: number };
  if (active.c > 0) {
    res.status(409).json({ error: 'ROOM_IN_USE', message: 'لا يمكن إيقاف الغرفة — لديها حجوزات نشطة' });
    return;
  }
  await db.prepare('UPDATE rooms SET is_active = false WHERE id = ?').run(id);
  await roomAudit(db, pid, req.user!, 'ROOM_DEACTIVATED', 'ROOM', id, old.room_number, `تم إيقاف الغرفة ${old.room_number} (إيقاف وليس حذفاً نهائياً)`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { roomId: id });
  res.json({ ok: true });
});

// Rate plans = seasonal / date-range pricing. A plan with dates and a
// fixed rate (or multiplier) overrides the room-type base rate for stays
// inside its range — the same table calculateStayPricing already uses.
pmsRouter.post('/rooms/rate-plans', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { code, nameAr, nameEn, mealPlan, roomTypeId, corporateAccountId, multiplier, fixedRate, startDate, endDate } = req.body || {};
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم خطة السعر مطلوب بالعربية والإنجليزية' });
    return;
  }
  if (startDate && endDate && endDate < startDate) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'تاريخ نهاية الخطة يجب أن يكون بعد تاريخ البداية' });
    return;
  }
  const multiplierN = multiplier === undefined || multiplier === null || multiplier === '' ? 1.0 : parseStrictRate(multiplier);
  if (multiplierN === null || multiplierN > 10) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'معامل السعر يجب أن يكون رقمًا عاديًا أكبر من صفر ولا يتجاوز ١٠ أضعاف السعر الأساسي' });
    return;
  }
  const fixedRateN = fixedRate === undefined || fixedRate === null || fixedRate === '' ? null : parseStrictMoney(fixedRate, { allowZero: true });
  if (fixedRate !== undefined && fixedRate !== null && fixedRate !== '' && fixedRateN === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السعر الثابت يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' });
    return;
  }
  const planCode = String(code || `RP${Date.now() % 100000}`).trim();
  try {
    const r = await db
      .prepare(
        `INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, room_type_id, corporate_account_id, multiplier, fixed_rate, start_date, end_date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pid, planCode, nameAr, nameEn, mealPlan || 'RO',
        roomTypeId ? Number(roomTypeId) : null,
        corporateAccountId ? Number(corporateAccountId) : null,
        multiplierN,
        fixedRateN,
        startDate || null, endDate || null
      );
    const id = Number(r.lastInsertRowid);
    await roomAudit(db, pid, req.user!, 'RATE_PLAN_CREATED', 'RATE_PLAN', id, String(nameAr), `تم إنشاء خطة سعر جديدة: ${nameAr}${startDate ? ` (${startDate} إلى ${endDate || '—'})` : ''}`);
    res.status(201).json({ id });
  } catch {
    res.status(409).json({ error: 'DUPLICATE_CODE', message: 'كود خطة السعر مستخدم من قبل' });
  }
});

pmsRouter.patch('/rooms/rate-plans/:id', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, mealPlan, roomTypeId, corporateAccountId, multiplier, fixedRate, startDate, endDate, isActive } = req.body || {};
  const old = await db.prepare('SELECT * FROM rate_plans WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string; start_date: string | null; end_date: string | null }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'خطة السعر غير موجودة' }); return; }
  const newStart = startDate !== undefined ? startDate : old.start_date;
  const newEnd = endDate !== undefined ? endDate : old.end_date;
  if (newStart && newEnd && newEnd < newStart) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'تاريخ نهاية الخطة يجب أن يكون بعد تاريخ البداية' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number | boolean | null> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (mealPlan !== undefined) { sets.push('meal_plan = ?'); vals.push(mealPlan); }
  if (roomTypeId !== undefined) { sets.push('room_type_id = ?'); vals.push(roomTypeId ? Number(roomTypeId) : null); }
  if (corporateAccountId !== undefined) { sets.push('corporate_account_id = ?'); vals.push(corporateAccountId ? Number(corporateAccountId) : null); }
  if (multiplier !== undefined) {
    const m = parseStrictRate(multiplier);
    if (m === null || m > 10) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'معامل السعر يجب أن يكون رقمًا عاديًا أكبر من صفر ولا يتجاوز ١٠ أضعاف السعر الأساسي' }); return; }
    sets.push('multiplier = ?'); vals.push(m);
  }
  if (fixedRate !== undefined) {
    const fr = fixedRate === null || fixedRate === '' ? null : parseStrictMoney(fixedRate, { allowZero: true });
    if (fixedRate !== null && fixedRate !== '' && fr === null) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السعر الثابت يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' }); return; }
    sets.push('fixed_rate = ?'); vals.push(fr);
  }
  if (startDate !== undefined) { sets.push('start_date = ?'); vals.push(startDate || null); }
  if (endDate !== undefined) { sets.push('end_date = ?'); vals.push(endDate || null); }
  if (isActive !== undefined) {
    const sw = strictSwitch(isActive);
    if (sw === null) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'حالة التفعيل غير صحيحة' }); return; }
    sets.push('is_active = ?'); vals.push(sw);
  }
  if (sets.length > 0) await db.prepare(`UPDATE rate_plans SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  await roomAudit(db, pid, req.user!, 'RATE_PLAN_UPDATED', 'RATE_PLAN', id, old.name_ar, `تم تعديل خطة السعر: ${old.name_ar} (يطبَّق على الحجوزات الجديدة فقط)`);
  res.json({ ok: true });
});

// ===== COMPOSITE SUITES =====
// A suite is a parent unit of 2+ child rooms. Each child keeps its own
// price and can be booked individually; the whole suite has its own
// nightly price and is bookable ONLY when every child room is free.
// A whole-suite booking is stored as one stay per child room, so the
// normal per-room overlap checks enforce the rule automatically.
pmsRouter.get('/rooms/suites', requireAuth, requirePermission('rooms.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const checkInDate = String(req.query.checkInDate || formatDateISO());
  const checkOutDate = String(req.query.checkOutDate || checkInDate);
  const suites = await db.prepare('SELECT * FROM suites WHERE property_id = ? ORDER BY name_ar ASC').all(pid) as Array<{
    id: number; code: string; name_ar: string; name_en: string; building_id: number | null; floor_id: number | null;
    whole_rate: number; max_adults: number; max_children: number; description_ar: string; description_en: string; is_active: number;
  }>;
  const out = await Promise.all(suites.map(async (s) => {
    const children = await getSuiteChildren(db, pid, s.id);
    let status: 'FREE' | 'PARTIAL' | 'FULL' = 'FREE';
    let available = true;
    let blockedRooms: string[] = [];
    try {
      const avail = await getSuiteAvailability(db, pid, s.id, checkInDate, checkOutDate);
      available = avail.available;
      blockedRooms = avail.blockedRooms;
      status = blockedRooms.length === 0 ? 'FREE' : blockedRooms.length >= children.length ? 'FULL' : 'PARTIAL';
    } catch {
      status = 'FREE';
    }
    return { ...s, children, status, available, blockedRooms, checkInDate, checkOutDate };
  }));
  res.json({ suites: out });
});

pmsRouter.post('/rooms/suites', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const { nameAr, nameEn, code, buildingId, floorId, wholeRate, maxAdults, maxChildren, descriptionAr, descriptionEn, roomIds } = b;
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم السويت مطلوب بالعربية والإنجليزية' });
    return;
  }
  const wholeRateN = parseStrictMoney(wholeRate);
  if (wholeRateN === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر السويت الكامل يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط' });
    return;
  }
  const suiteAdultsN = capacityOrNull(maxAdults, 500);
  const suiteChildrenN = capacityOrNull(maxChildren, 500);
  if (suiteAdultsN === -1 || suiteChildrenN === -1) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعة السويت لازم تكون أعدادًا صحيحة معقولة (بالغين وأطفال) — راجع الأرقام' });
    return;
  }
  const rooms: number[] = Array.isArray(roomIds) ? roomIds.map(Number).filter(Boolean) : [];
  if (rooms.length < 2) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السويت يجب أن يضم غرفتين على الأقل' });
    return;
  }
  const suiteId = await withTransaction(async () => {
    const db = getDb();
    for (const roomId of rooms) {
      const room = await db.prepare('SELECT id, is_active FROM rooms WHERE id = ? AND property_id = ?').get(roomId, pid) as
        | { id: number; is_active: number }
        | undefined;
      if (!room || !room.is_active) throw new ReservationError('ROOM_NOT_FOUND', `Room ${roomId} not found or inactive`, 404);
      const taken = await db.prepare('SELECT suite_id FROM suite_rooms WHERE room_id = ? AND property_id = ?').get(roomId, pid) as
        | { suite_id: number }
        | undefined;
      if (taken) throw new ReservationError('ROOM_IN_SUITE', `الغرفة ${roomId} تنتمي بالفعل إلى سويت آخر`, 409);
    }
    const codeVal = String(code || `SUI${Date.now() % 100000}`).trim();
    const r = await db
      .prepare(
        `INSERT INTO suites (property_id, code, name_ar, name_en, building_id, floor_id, whole_rate, max_adults, max_children, description_ar, description_en)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, codeVal, nameAr, nameEn, buildingId ? Number(buildingId) : null, floorId ? Number(floorId) : null,
        wholeRateN, suiteAdultsN ?? 0, suiteChildrenN ?? 0, descriptionAr || '', descriptionEn || '');
    const id = Number(r.lastInsertRowid);
    for (const [idx, roomId] of rooms.entries()) {
      await db.prepare('INSERT INTO suite_rooms (property_id, suite_id, room_id, sort_order) VALUES (?, ?, ?, ?)')
        .run(pid, id, roomId, idx);
    }
    return id;
  });
  await roomAudit(db, pid, req.user!, 'SUITE_CREATED', 'SUITE', suiteId, nameAr, `تم إنشاء السويت: ${nameAr} بسعر كامل ${Number(wholeRate)} / ليلة (${rooms.length} غرف)`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId });
  res.status(201).json({ id: suiteId });
});

pmsRouter.patch('/rooms/suites/:id', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { nameAr, nameEn, buildingId, floorId, wholeRate, maxAdults, maxChildren, descriptionAr, descriptionEn, isActive } = req.body || {};
  const old = await db.prepare('SELECT * FROM suites WHERE id = ? AND property_id = ?').get(id, pid) as
    | { name_ar: string; whole_rate: number }
    | undefined;
  if (!old) { res.status(404).json({ error: 'NOT_FOUND', message: 'السويت غير موجود' }); return; }
  const wholeRateN = wholeRate === undefined ? undefined : parseStrictMoney(wholeRate);
  if (wholeRateN === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعر السويت الكامل يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number | boolean | null> = [];
  if (nameAr !== undefined) { sets.push('name_ar = ?'); vals.push(nameAr); }
  if (nameEn !== undefined) { sets.push('name_en = ?'); vals.push(nameEn); }
  if (buildingId !== undefined) { sets.push('building_id = ?'); vals.push(buildingId ? Number(buildingId) : null); }
  if (floorId !== undefined) { sets.push('floor_id = ?'); vals.push(floorId ? Number(floorId) : null); }
  if (wholeRateN !== undefined) { sets.push('whole_rate = ?'); vals.push(wholeRateN); }
  if (maxAdults !== undefined || maxChildren !== undefined) {
    const a = capacityOrNull(maxAdults, 500);
    const c = capacityOrNull(maxChildren, 500);
    if (a === -1 || c === -1) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سعة السويت لازم تكون أعدادًا صحيحة معقولة (بالغين وأطفال) — راجع الأرقام' }); return; }
    if (maxAdults !== undefined && a !== null) { sets.push('max_adults = ?'); vals.push(a); }
    if (maxChildren !== undefined && c !== null) { sets.push('max_children = ?'); vals.push(c); }
  }
  if (descriptionAr !== undefined) { sets.push('description_ar = ?'); vals.push(descriptionAr); }
  if (descriptionEn !== undefined) { sets.push('description_en = ?'); vals.push(descriptionEn); }
  if (isActive !== undefined) {
    const sw = strictSwitch(isActive);
    if (sw === null) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'حالة التفعيل غير صحيحة' }); return; }
    sets.push('is_active = ?'); vals.push(sw);
  }
  if (sets.length > 0) await db.prepare(`UPDATE suites SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  if (wholeRateN !== undefined && wholeRateN !== old.whole_rate) {
    await roomAudit(db, pid, req.user!, 'SUITE_PRICE_UPDATED', 'SUITE', id, old.name_ar,
      `تم تعديل سعر السويت الكامل "${old.name_ar}" من ${old.whole_rate} إلى ${Number(wholeRate)} / ليلة — يطبَّق على الحجوزات الجديدة فقط، ولا يغيّر أي حجز أو دفعة سابقة`,
      { wholeRate: old.whole_rate }, { wholeRate: wholeRateN });
  } else {
    await roomAudit(db, pid, req.user!, 'SUITE_UPDATED', 'SUITE', id, old.name_ar, `تم تعديل السويت: ${old.name_ar}`);
  }
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId: id });
  res.json({ ok: true });
});

pmsRouter.post('/rooms/suites/:id/rooms', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const suiteId = Number(req.params.id);
  const roomId = Number(req.body?.roomId);
  const suite = await getSuiteWithChildren(db, pid, suiteId);
  if (!suite) { res.status(404).json({ error: 'NOT_FOUND', message: 'السويت غير موجود' }); return; }
  const room = await db.prepare('SELECT id, room_number, is_active FROM rooms WHERE id = ? AND property_id = ?').get(roomId, pid) as
    | { id: number; room_number: string; is_active: number }
    | undefined;
  if (!room || !room.is_active) { res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'الغرفة غير موجودة أو غير مفعّلة' }); return; }
  const taken = await db.prepare('SELECT suite_id FROM suite_rooms WHERE room_id = ? AND property_id = ?').get(roomId, pid);
  if (taken) { res.status(409).json({ error: 'ROOM_IN_SUITE', message: 'الغرفة تنتمي بالفعل إلى سويت آخر' }); return; }
  await db.prepare('INSERT INTO suite_rooms (property_id, suite_id, room_id, sort_order) VALUES (?, ?, ?, ?)')
    .run(pid, suiteId, roomId, suite.children.length);
  await roomAudit(db, pid, req.user!, 'SUITE_ROOM_ADDED', 'SUITE', suiteId, suite.name_ar, `تمت إضافة الغرفة #${room.room_number} إلى السويت "${suite.name_ar}"`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId });
  res.status(201).json({ ok: true });
});

pmsRouter.delete('/rooms/suites/:id/rooms/:roomId', requireAuth, requirePermission('rooms.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const suiteId = Number(req.params.id);
  const roomId = Number(req.params.roomId);
  const suite = await getSuiteWithChildren(db, pid, suiteId);
  if (!suite) { res.status(404).json({ error: 'NOT_FOUND', message: 'السويت غير موجود' }); return; }
  if (suite.children.length <= 2) {
    res.status(409).json({ error: 'SUITE_TOO_SMALL', message: 'السويت يجب أن يضم غرفتين على الأقل — لا يمكن حذف هذه الغرفة' });
    return;
  }
  const activeStay = await db
    .prepare(
      `SELECT s.id FROM stays s JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.suite_id = ? AND s.room_id = ? AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT') LIMIT 1`
    )
    .get(pid, suiteId, roomId);
  if (activeStay) {
    res.status(409).json({ error: 'ROOM_IN_USE', message: 'الغرفة لها حجوزات نشطة في هذا السويت — لا يمكن حذفها الآن' });
    return;
  }
  await db.prepare('DELETE FROM suite_rooms WHERE property_id = ? AND suite_id = ? AND room_id = ?').run(pid, suiteId, roomId);
  await roomAudit(db, pid, req.user!, 'SUITE_ROOM_REMOVED', 'SUITE', suiteId, suite.name_ar, `تمت إزالة غرفة من السويت "${suite.name_ar}"`);
  broadcastEvent(pid, 'ROOMS_CHANGED', { suiteId });
  res.json({ ok: true });
});

// ===== GUESTS & CRM =====
// Batch C (approved 2026-12-20): server-side pagination + filtering —
// the silent 100-guest cap is gone. Every guest is reachable by
// paging; the response carries the honest filtered `total` and chip
// `counts` (over the search-matched set, before the other filters).
// Query: q (Arabic-normalized search, guestSearch.ts), page, perPage
// (alias: limit — the booking wizard already sends limit=40),
// docStatus=ALL|HAS_DOC|NO_DOC|NEEDS_REVIEW, vip=1, blacklist=1,
// resident=1 (currently checked in). Filters combine with search.
// Speed batch B (2026-12-22): search/filter/counts/pagination all run
// in SQL (the old code loaded EVERY guest into JS and filtered there
// — 1.3s at 5,003 guests). The Arabic normalization of guestSearch.ts
// is mirrored as a replace() chain so SQLite and Postgres match the
// same spellings (ة/ه، ي/ى، أإآ/ا، diacritics, Eastern digits, +20
// phone folding); only the requested page's rows leave the server.
const GUEST_NORM_REPLACEMENTS: Array<[string, string]> = [
  ...'٠١٢٣٤٥٦٧٨٩'.split('').map((d, i) => [d, String(i)] as [string, string]),
  ...'۰۱۲۳۴۵۶۷۸۹'.split('').map((d, i) => [d, String(i)] as [string, string]),
  ...'ًٌٍَُِّْٰـ'.split('').map((d) => [d, ''] as [string, string]),
  ['أ', 'ا'], ['إ', 'ا'], ['آ', 'ا'], ['ٱ', 'ا'],
  ['ة', 'ه'], ['ى', 'ي'], ['ؤ', 'و'], ['ئ', 'ي']
];
function guestNormExpr(col: string): string {
  let expr = `lower(COALESCE(${col}, ''))`;
  for (const [from, to] of GUEST_NORM_REPLACEMENTS) {
    expr = `replace(${expr}, '${from}', '${to}')`;
  }
  // Collapse runs of spaces (normalizeSearchText collapses whitespace).
  expr = `replace(replace(${expr}, '  ', ' '), '  ', ' ')`;
  return expr;
}
function guestDigitsExpr(col: string): string {
  let expr = `COALESCE(${col}, '')`;
  for (const [from, to] of GUEST_NORM_REPLACEMENTS.slice(0, 20)) {
    expr = `replace(${expr}, '${from}', '${to}')`;
  }
  for (const ch of ['+', '-', ' ', '(', ')', '.', '/']) {
    expr = `replace(${expr}, '${ch}', '')`;
  }
  return expr;
}
const GUEST_DOC_STATUS_EXPR = `(CASE
  WHEN EXISTS (SELECT 1 FROM ocr_documents o WHERE o.guest_id = g.id AND o.property_id = g.property_id AND o.status = 'PENDING_REVIEW') THEN 'NEEDS_REVIEW'
  WHEN EXISTS (SELECT 1 FROM ocr_documents o WHERE o.guest_id = g.id AND o.property_id = g.property_id AND o.status = 'APPROVED') THEN 'HAS_DOC'
  ELSE 'NO_DOC' END)`;
const GUEST_RESIDENT_EXPR = `EXISTS (
  SELECT 1 FROM stay_guests sg JOIN stays s ON s.id = sg.stay_id
  WHERE sg.guest_id = g.id AND s.property_id = g.property_id
    AND s.status IN ('CHECKED_IN', 'IN_HOUSE'))`;

pmsRouter.get('/guests', requireAuth, requirePermission('guests.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const q = String(req.query.q || '').trim();
  const docStatusRaw = String(req.query.docStatus || 'ALL').trim().toUpperCase();
  if (!['ALL', 'HAS_DOC', 'NO_DOC', 'NEEDS_REVIEW'].includes(docStatusRaw)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'docStatus must be ALL, HAS_DOC, NO_DOC or NEEDS_REVIEW' });
    return;
  }
  const filters = {
    docStatus: docStatusRaw as GuestDocStatusFilter,
    vipOnly: parseGuestFlag(req.query.vip),
    blacklistOnly: parseGuestFlag(req.query.blacklist),
    residentOnly: parseGuestFlag(req.query.resident)
  };

  // Search predicate in SQL, mirroring matchesGuestSearch.
  const searchParams: string[] = [];
  let searchSql = '';
  if (q) {
    const qNorm = normalizeSearchText(q);
    const like = `%${escapeLike(qNorm)}%`;
    const parts: string[] = [];
    for (const col of ['g.full_name', 'g.full_name_ar', 'g.guest_code', 'g.email']) {
      parts.push(`${guestNormExpr(col)} LIKE ? ESCAPE '\\'`);
      searchParams.push(like);
    }
    const qDigits = digitsOnly(q);
    if (qDigits.length >= 3) {
      parts.push(`${guestDigitsExpr('g.id_number')} LIKE ? ESCAPE '\\'`);
      searchParams.push(`%${qDigits}%`);
      const phoneDigits = guestDigitsExpr('g.phone');
      const phoneCanon = `(CASE WHEN ${phoneDigits} LIKE '0020%' AND length(${phoneDigits}) > 4 THEN '0' || substr(${phoneDigits}, 5)
                                WHEN ${phoneDigits} LIKE '20%' AND length(${phoneDigits}) = 12 THEN '0' || substr(${phoneDigits}, 3)
                                ELSE ${phoneDigits} END)`;
      parts.push(`${phoneCanon} LIKE ? ESCAPE '\\'`);
      searchParams.push(`%${canonicalPhoneDigits(q)}%`);
      parts.push(`${phoneDigits} LIKE ? ESCAPE '\\'`);
      searchParams.push(`%${qDigits}%`);
      if (/gst/i.test(q)) {
        parts.push(`${guestDigitsExpr('g.guest_code')} LIKE ? ESCAPE '\\'`);
        searchParams.push(`%${qDigits}%`);
      }
    }
    searchSql = ` AND (${parts.join(' OR ')})`;
  }
  const baseWhere = `g.property_id = ? AND g.merged_into_guest_id IS NULL${searchSql}`;

  // QA 2026-12-27 (perf): ONE pass over the search-matched set.
  // Before: the counts query and the page-ids query each re-ran the
  // full Arabic-normalisation replace() chain over every guest
  // (403ms p50 at 6k guests for a name search), and the counts query
  // ran resident/doc EXISTS probes per guest (73ms even unfiltered).
  // Now resident/doc flags come from two derived sets joined once,
  // and counts + filter + page slice are computed in JS over the
  // matched id/flag rows (small: id + 4 flags). Definitions are the
  // exact same predicates as GUEST_RESIDENT_EXPR/GUEST_DOC_STATUS_EXPR.
  const matched = await db
    .prepare(
      `SELECT g.id AS id,
         (CASE WHEN UPPER(COALESCE(g.vip_level, 'STANDARD')) NOT IN ('', 'STANDARD') THEN 1 ELSE 0 END) AS is_vip,
         (CASE WHEN g.is_blacklisted = true THEN 1 ELSE 0 END) AS is_black,
         (CASE WHEN res.guest_id IS NOT NULL THEN 1 ELSE 0 END) AS is_res,
         (CASE WHEN COALESCE(doc.lvl, 0) = 2 THEN 'NEEDS_REVIEW'
               WHEN COALESCE(doc.lvl, 0) = 1 THEN 'HAS_DOC' ELSE 'NO_DOC' END) AS ds
       FROM guests g
       LEFT JOIN (
         SELECT DISTINCT sg.guest_id AS guest_id FROM stay_guests sg
         JOIN stays s ON s.id = sg.stay_id
         WHERE s.property_id = ? AND s.status IN ('CHECKED_IN', 'IN_HOUSE')
       ) res ON res.guest_id = g.id
       LEFT JOIN (
         SELECT guest_id,
           MAX(CASE WHEN status = 'PENDING_REVIEW' THEN 2
                    WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS lvl
         FROM ocr_documents WHERE property_id = ? GROUP BY guest_id
       ) doc ON doc.guest_id = g.id
       WHERE ${baseWhere}
       ORDER BY g.id DESC`
    )
    .all(pid, pid, pid, ...searchParams) as Array<{ id: number; is_vip: number; is_black: number; is_res: number; ds: string }>;
  const counts = { all: matched.length, vip: 0, blacklist: 0, resident: 0, hasDoc: 0, noDoc: 0, needsReview: 0 };
  for (const r of matched) {
    counts.vip += Number(r.is_vip || 0);
    counts.blacklist += Number(r.is_black || 0);
    counts.resident += Number(r.is_res || 0);
    if (r.ds === 'HAS_DOC') counts.hasDoc++;
    else if (r.ds === 'NEEDS_REVIEW') counts.needsReview++;
    else counts.noDoc++;
  }
  const filtered = matched.filter((r) =>
    (filters.docStatus === 'ALL' || r.ds === filters.docStatus) &&
    (!filters.vipOnly || Number(r.is_vip) === 1) &&
    (!filters.blacklistOnly || Number(r.is_black) === 1) &&
    (!filters.residentOnly || Number(r.is_res) === 1));
  const total = filtered.length;
  const perPage = Math.min(100, Math.max(1, Math.floor(Number(req.query.perPage ?? req.query.limit ?? 25)) || 25));
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(totalPages, Math.max(1, Math.floor(Number(req.query.page ?? 1)) || 1));
  const pageIds = filtered.slice((page - 1) * perPage, page * perPage).map((r) => Number(r.id));

  let guests: Array<Record<string, unknown>> = [];
  if (pageIds.length > 0) {
    const placeholders = pageIds.map(() => '?').join(',');
    const full = await db
      .prepare(
        `SELECT g.id, g.guest_code, g.full_name, g.full_name_ar, g.document_type, g.id_number,
                g.nationality, g.date_of_birth, g.id_issue_date, g.id_expiry_date, g.gender,
                g.phone, g.email, g.address, g.vip_level, g.vip_reason, g.is_blacklisted,
                g.blacklist_reason, g.marital_status, g.spouse_full_name, g.spouse_id_number,
                g.created_at, g.updated_at,
                (SELECT COUNT(*) FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id WHERE sg.guest_id = g.id) AS total_stays,
                (SELECT MAX(s.check_in_date) FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id WHERE sg.guest_id = g.id) AS last_visit,
                u.full_name AS created_by_name,
                ${GUEST_DOC_STATUS_EXPR} AS doc_status,
                (CASE WHEN ${GUEST_RESIDENT_EXPR} THEN 1 ELSE 0 END) AS is_resident,
                (SELECT r.room_number FROM stay_guests sg
                   JOIN stays s ON s.id = sg.stay_id JOIN rooms r ON r.id = s.room_id
                  WHERE sg.guest_id = g.id AND s.property_id = g.property_id
                    AND s.status IN ('CHECKED_IN', 'IN_HOUSE')
                  ORDER BY s.id DESC LIMIT 1) AS current_room_number
         FROM guests g
         LEFT JOIN users u ON u.id = g.created_by
         WHERE g.property_id = ? AND g.id IN (${placeholders})`
      )
      .all(pid, ...pageIds) as Array<Record<string, unknown>>;
    const byId = new Map(full.map((g) => [Number(g.id), g]));
    guests = pageIds.map((id) => byId.get(id)).filter((g): g is Record<string, unknown> => Boolean(g));
  }
  // Batch A: national ID masked server-side unless guests.manage
  // (manager/reception). Search above ran on the full value, so a
  // buffet user can still find a guest by a number the guest reads out,
  // but the response never carries more than the last 4 digits.
  res.json({
    guests: guests.map((g) => maskGuestRow(g, req.user!.permissions)),
    total,
    page,
    perPage,
    totalPages,
    counts
  });
});

// Program item 11 (GAP §11): pending OCR drafts ("مسودات معلقة") for the
// guests directory. Read-only; no PII beyond the guest name (already
// visible in the directory) and the scan metadata the receptionist needs
// to find the draft. The counter the frontend shows is `total` — counted
// by the same query that returns the rows, so the two can never drift.
// Rows are oldest-first: the review queue. Unlinked scans (guest_id NULL)
// are included — a draft not yet attached to a guest is still pending.
// No LIMIT on the count; the list itself is capped at 100 rows.
pmsRouter.get('/guests/pending-documents', requireAuth, requirePermission('guests.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const rows = await db
    .prepare(
      `SELECT o.id, o.document_type, o.overall_confidence, o.status, o.created_at,
              o.guest_id, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name,
              u.full_name AS scanned_by_name
       FROM ocr_documents o
       LEFT JOIN guests g ON g.id = o.guest_id
       JOIN users u ON u.id = o.scanned_by
       WHERE o.property_id = ? AND o.status = 'PENDING_REVIEW'
       ORDER BY o.created_at ASC, o.id ASC LIMIT 100`
    )
    .all(pid) as Array<Record<string, unknown>>;
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS c FROM ocr_documents WHERE property_id = ? AND status = 'PENDING_REVIEW'`)
    .get(pid) as { c: number };
  res.json({
    total: totalRow.c,
    documents: rows.map((d) => ({
      id: d.id,
      document_type: d.document_type,
      overall_confidence: d.overall_confidence,
      status: d.status,
      created_at: d.created_at,
      guest_id: d.guest_id,
      guest_name: (d.guest_name_ar as string) || (d.guest_name as string) || null,
      scanned_by_name: d.scanned_by_name,
    })),
  });
});

pmsRouter.get('/guests/:id', requireAuth, requirePermission('guests.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const gid = Number(req.params.id);
  // Program item 16 (GAP §16): same quick fields as the directory list
  // (visit count, last visit, created-by name) so the guest card shows
  // them without a second round-trip.
  const guest = await db
    .prepare(
      `SELECT g.*,
              (SELECT COUNT(*) FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id WHERE sg.guest_id = g.id) AS total_stays,
              (SELECT MAX(s.check_in_date) FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id WHERE sg.guest_id = g.id) AS last_visit,
              u.full_name AS created_by_name,
              (SELECT CASE
                 WHEN EXISTS (SELECT 1 FROM ocr_documents o WHERE o.guest_id = g.id AND o.property_id = g.property_id AND o.status = 'PENDING_REVIEW') THEN 'NEEDS_REVIEW'
                 WHEN EXISTS (SELECT 1 FROM ocr_documents o WHERE o.guest_id = g.id AND o.property_id = g.property_id AND o.status = 'APPROVED') THEN 'HAS_DOC'
                 ELSE 'NO_DOC' END) AS doc_status,
              (CASE WHEN EXISTS (
                 SELECT 1 FROM stay_guests sg JOIN stays s ON s.id = sg.stay_id
                 WHERE sg.guest_id = g.id AND s.property_id = g.property_id
                   AND s.status IN ('CHECKED_IN', 'IN_HOUSE')
               ) THEN 1 ELSE 0 END) AS is_resident,
              (SELECT r.room_number FROM stay_guests sg
                 JOIN stays s ON s.id = sg.stay_id JOIN rooms r ON r.id = s.room_id
                WHERE sg.guest_id = g.id AND s.property_id = g.property_id
                  AND s.status IN ('CHECKED_IN', 'IN_HOUSE')
                ORDER BY s.id DESC LIMIT 1) AS current_room_number
       FROM guests g
       LEFT JOIN users u ON u.id = g.created_by
       WHERE g.id = ? AND g.property_id = ?`
    )
    .get(gid, pid);
  if (!guest) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'النزيل غير موجود — ابحث عنه أو أنشئ ملف نزيل جديد.' });
    return;
  }
  // Batch C: stays history is server-paginated (weak-device safe) —
  // the popup pages through it instead of downloading every stay.
  const staysPerPage = Math.min(50, Math.max(1, Math.floor(Number(req.query.staysPerPage)) || 10));
  const staysTotalRow = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
       WHERE sg.guest_id = ? AND s.property_id = ?`
    )
    .get(gid, pid) as { c: number };
  const staysTotal = Number(staysTotalRow.c || 0);
  const staysTotalPages = Math.max(1, Math.ceil(staysTotal / staysPerPage));
  const staysPage = Math.min(staysTotalPages, Math.max(1, Math.floor(Number(req.query.staysPage)) || 1));
  const stays = await db
    .prepare(
      `SELECT s.*, r.room_number, bk.booking_number, bk.status AS booking_status, bk.currency AS booking_currency
       FROM stays s
       JOIN stay_guests sg ON sg.stay_id = s.id
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings bk ON bk.id = s.booking_id
       WHERE sg.guest_id = ? AND s.property_id = ?
       ORDER BY s.check_in_date DESC, s.id DESC LIMIT ? OFFSET ?`
    )
    .all(gid, pid, staysPerPage, (staysPage - 1) * staysPerPage);
  const notesTotalRow = await db
    .prepare('SELECT COUNT(*) AS c FROM guest_notes WHERE guest_id = ? AND property_id = ?')
    .get(gid, pid) as { c: number };
  const notes = await db
    .prepare('SELECT * FROM guest_notes WHERE guest_id = ? AND property_id = ? ORDER BY created_at DESC, id DESC LIMIT 20')
    .all(gid, pid);
  const paymentsTotalRow = await db
    .prepare('SELECT COUNT(*) AS c FROM payments WHERE guest_id = ? AND property_id = ?')
    .get(gid, pid) as { c: number };
  const payments = await db
    .prepare('SELECT * FROM payments WHERE guest_id = ? AND property_id = ? ORDER BY created_at DESC, id DESC LIMIT 50')
    .all(gid, pid);
  // Batch C money tab: due/credit breakdown from the SAME source as
  // the booking card (getBookingFinancialSummary per primary-guest
  // booking; cancelled/no-show excluded, tentative included and
  // labelled by its status). Pending (معلّق) reduces the guest's
  // collectable due, never counts as collected; totals group by
  // currency — different currencies are never added 1:1. The credit
  // balance is the guest-level 2304 account (base currency).
  const moneyBookings = await db
    .prepare(
      `SELECT id, booking_number, status, currency FROM bookings
       WHERE property_id = ? AND primary_guest_id = ? AND status NOT IN ('CANCELLED', 'NO_SHOW')
       ORDER BY id DESC`
    )
    .all(pid, gid) as Array<{ id: number; booking_number: string; status: string; currency: string }>;
  const moneyLines: GuestMoneyBookingLine[] = [];
  for (const b of moneyBookings) {
    const fin = await getBookingFinancialSummary(db, Number(b.id));
    moneyLines.push({
      bookingId: Number(b.id),
      bookingNumber: b.booking_number,
      status: b.status,
      currency: fin.currency,
      totalAmount: fin.totalAmount,
      approvedCollected: fin.netCollected,
      pendingAmount: fin.pendingApprovalAmount,
      pendingCoveredDue: fin.pendingCoveredDue,
      creditSpendApproved: fin.creditSpendApproved,
      creditSpendPending: fin.creditSpendPending,
      officialDue: fin.balanceDue,
      guestDue: fin.guestDue,
      overpayment: fin.overpayment
    });
  }
  const credit = await getGuestCreditBalance(db, pid, gid);
  res.json({
    guest: maskGuestRow(guest as Record<string, unknown>, req.user!.permissions),
    stays,
    staysPage,
    staysPerPage,
    staysTotal,
    staysTotalPages,
    notes,
    notesTotal: Number(notesTotalRow.c || 0),
    payments,
    paymentsTotal: Number(paymentsTotalRow.c || 0),
    money: {
      bookings: moneyLines,
      byCurrency: aggregateGuestMoney(moneyLines),
      credit
    }
  });
});

// QA28 roles P0: the ONLY path to a full national ID in the guest
// file — explicit ocr.view_pii permission + a reason + audit log.
// List/detail/booking/search payloads are always masked.
pmsRouter.post('/guests/:id/reveal-national-id', requireAuth, requirePermission('ocr.view_pii'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const gid = Number(req.params.id);
  const reason = String((req.body || {}).reason || '').trim();
  if (reason.length < 3) {
    res.status(400).json({ error: 'REASON_REQUIRED', message: 'سبب إظهار الرقم القومي كاملًا مطلوب (3 أحرف على الأقل) ويُسجَّل في التدقيق' });
    return;
  }
  const guest = await db.prepare('SELECT id, guest_code, id_number, spouse_id_number FROM guests WHERE id = ? AND property_id = ?').get(gid, pid) as
    | { id: number; guest_code: string; id_number: string | null; spouse_id_number: string | null } | undefined;
  if (!guest) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'النزيل غير موجود' });
    return;
  }
  await writeArabicAuditLog(db, {
    propertyId: pid, userId: req.user!.id, username: req.user!.username,
    action: 'NATIONAL_ID_REVEALED', entityType: 'GUEST', entityId: guest.id, entityLabel: guest.guest_code,
    messageAr: `تم إظهار الرقم القومي كاملًا للنزيل ${guest.guest_code} — السبب: ${reason}`,
    reason
  });
  res.json({ ok: true, guestId: guest.id, id_number: guest.id_number || '', spouse_id_number: guest.spouse_id_number || '' });
});

pmsRouter.post('/guests', requireAuth, requirePermission('guests.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  // Trimmed names: a spaces-only name is no name (Arabic refusal).
  // Control / bidi-override characters are stripped (they corrupt
  // lists and can disguise text); length caps stop 1000+ char abuse
  // while staying far above any real name (track B 2026-12-23).
  const cleanText = (v: unknown) => String(v ?? '').replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ').trim().replace(/\s+/g, ' ');
  const fullName = cleanText(b.fullName);
  const fullNameAr = cleanText(b.fullNameAr);
  if (!fullName && !fullNameAr) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم النزيل مطلوب' });
    return;
  }
  const phone = cleanText(b.phone);
  const email = cleanText(b.email);
  const address = cleanText(b.address);
  const nationality = cleanText(b.nationality);
  const maritalStatus = cleanText(b.maritalStatus);
  const lengthChecks: Array<[string, string, number]> = [
    [fullName, 'اسم النزيل', 200], [fullNameAr, 'اسم النزيل بالعربية', 200],
    [phone, 'رقم الهاتف', 32], [email, 'البريد الإلكتروني', 254],
    [address, 'العنوان', 500], [nationality, 'الجنسية', 100], [maritalStatus, 'الحالة الاجتماعية', 50]
  ];
  for (const [value, label, max] of lengthChecks) {
    if (value.length > max) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: `${label} طويل جدًا — الحد الأقصى ${max} حرف، راجع البيانات` });
      return;
    }
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'البريد الإلكتروني غير صحيح — راجعه أو اتركه فارغًا' });
    return;
  }
  if (phone && !/^[+0-9][0-9\s()-]*$/.test(phone)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'رقم الهاتف يجب أن يكون أرقامًا فقط (مع + في الأول لو دولي)' });
    return;
  }
  const vipLevel = String(b.vipLevel || 'STANDARD').trim().toUpperCase() || 'STANDARD';
  if (!['STANDARD', 'GOLD', 'VIP'].includes(vipLevel)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'مستوى النزيل غير صحيح' });
    return;
  }
  let companyId: number | null = null;
  if (b.companyId !== undefined && b.companyId !== null && b.companyId !== '') {
    companyId = Number(b.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الشركة المختارة غير صحيحة — اختر شركة من القائمة أو اتركها فارغة' });
      return;
    }
    const company = await db.prepare('SELECT id FROM corporate_accounts WHERE id = ? AND property_id = ?').get(companyId, pid);
    if (!company) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الشركة المختارة غير موجودة — اختر شركة من القائمة أو اتركها فارغة' });
      return;
    }
  }
  const dob = guestDateOrThrow(b.dateOfBirth, 'تاريخ الميلاد');
  if (dob) {
    const todayIso = formatDateISO(); // Cairo hotel date (QA 2026-12-27)
    const minDob = `${Number(todayIso.slice(0, 4)) - 120}${todayIso.slice(4)}`;
    if (dob > todayIso || dob < minDob) {
      res.status(400).json({ error: 'INVALID_DATE', message: 'تاريخ الميلاد غير منطقي — راجع السنة على البطاقة' });
      return;
    }
  }
  // Normalized ID stored (Eastern digits -> Western, spaces/dashes
  // stripped) so duplicate checks and search always match the stored
  // value. When the document is a national ID and a number was typed,
  // it must be a structurally valid Egyptian national ID (14 digits,
  // century, real birth date, governorate) — empty stays allowed
  // (never block reception on the non-essential).
  const rawDocType = String(b.documentType || 'NATIONAL_ID').trim().toUpperCase() || 'NATIONAL_ID';
  const documentType = ['NATIONAL', 'EGY_ID', 'EGY_ID_FRONT', 'EGY_ID_BACK'].includes(rawDocType) ? 'NATIONAL_ID' : rawDocType;
  if (!['NATIONAL_ID', 'PASSPORT', 'OTHER'].includes(documentType)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'نوع المستند غير صحيح — اختر بطاقة قومية أو جواز سفر أو مستند آخر' });
    return;
  }
  const idNumber = normalizeIdNumber(String(b.idNumber || ''));
  const isNationalDoc = ['NATIONAL_ID', 'NATIONAL', 'EGY_ID', 'EGY_ID_FRONT', 'EGY_ID_BACK'].includes(documentType);
  if (idNumber && isNationalDoc) {
    const parsed = parseEgyptianNationalId(idNumber);
    if (!parsed || !parsed.structureOk) {
      res.status(400).json({
        error: 'INVALID_NATIONAL_ID',
        message: egyptianIdError(idNumber) || 'الرقم القومي غير صحيح — راجع الرقم على البطاقة (14 رقمًا بتاريخ ميلاد ومحافظة صحيحين)'
      });
      return;
    }
  }
  // Duplicate prevention check by ID number or phone
  if (idNumber) {
    const dup = await db
      .prepare('SELECT id, guest_code, full_name, full_name_ar, id_number FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
      .get(pid, idNumber);
    if (dup && !b.forceCreate) {
      res.status(409).json({ error: 'DUPLICATE_GUEST', message: 'يوجد ملف نزيل بنفس الرقم القومي بالفعل — افتح الملف الموجود بدل إنشاء ملف مكرر.', existingGuest: maskGuestRow(dup as Record<string, unknown>, req.user!.permissions) });
      return;
    }
  }
  const code = await nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
  // Guest flags are manager-only (migration 049): a receptionist may
  // create a plain guest, but a VIP level is a manager decision — the
  // booking wizard never sends vipLevel, so reception is unaffected.
  if (vipLevel !== 'STANDARD' && !req.user!.permissions.includes('approvals.view')) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'تعيين مستوى VIP صلاحية مدير فقط' });
    return;
  }
  const idIssueDate = guestDateOrThrow(b.idIssueDate, 'تاريخ إصدار البطاقة');
  const idExpiryDate = guestDateOrThrow(b.idExpiryDate, 'تاريخ انتهاء البطاقة');
  assertIdDatesSane(idIssueDate, idExpiryDate);
  const r = await db
    .prepare(
      `INSERT INTO guests (
        property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality,
        date_of_birth, id_issue_date, id_expiry_date, phone, email, address, company_id, vip_level,
        marital_status, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pid,
      code,
      fullName || fullNameAr,
      fullNameAr || fullName,
      documentType,
      idNumber,
      nationality,
      dob,
      idIssueDate,
      idExpiryDate,
      phone,
      email,
      address,
      companyId,
      vipLevel,
      // Batch B: marital status is shown/persisted, never required.
      maritalStatus,
      req.user!.id
    );
  const guest = await db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(r.lastInsertRowid));
  res.status(201).json({ guest: maskGuestRow(guest as Record<string, unknown>, req.user!.permissions) });
});

pmsRouter.post('/guests/:id/notes', requireAuth, requirePermission('guests.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const gid = Number(req.params.id);
  const { noteType, title, details } = req.body || {};
  if ((title !== undefined && typeof title !== 'string') || (details !== undefined && typeof details !== 'string')) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الملاحظة لازم تكون نصًا — راجع اللي كتبته' });
    return;
  }
  // Bidi/zero-width stripped at write time (QA 2026-12-27): notes are
  // echoed in guest lists and assistant answers, where spoofing
  // characters could disguise text. The words themselves are kept.
  const cleanTitle = stripInvisibleControls(String(title || '')).trim();
  const cleanDetails = stripInvisibleControls(String(details || '')).trim();
  if (cleanTitle.length > 200 || cleanDetails.length > 2000) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الملاحظة طويلة جدًا — اختصرها وحاول تاني' });
    return;
  }
  const guestRow = await db.prepare('SELECT id FROM guests WHERE id = ? AND property_id = ?').get(gid, req.user!.propertyId);
  if (!guestRow) {
    res.status(404).json({ error: 'GUEST_NOT_FOUND', message: 'النزيل غير موجود' });
    return;
  }
  const r = await db
    .prepare('INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.user!.propertyId, gid, String(noteType || 'NOTE').slice(0, 50), cleanTitle || 'ملاحظة', cleanDetails, req.user!.id);
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

// Guest flags (migration 049): VIP level + blacklist, manager only.
// This endpoint is the ONLY way to change the flags from the UI — the
// receptionist sees them (badge + check-in warning) but cannot change
// them. Blacklisting requires a non-empty reason; un-blacklisting
// clears it. The change is audit-logged (who flagged whom, and why).
pmsRouter.patch('/guests/:id/flags', requireAuth, requirePermission('guests.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const gid = Number(req.params.id);
  if (!req.user!.permissions.includes('approvals.view')) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'تعيين VIP / القائمة السوداء صلاحية مدير فقط' });
    return;
  }
  const b = req.body || {};
  const guest = await db.prepare('SELECT * FROM guests WHERE id = ? AND property_id = ? AND merged_into_guest_id IS NULL').get(gid, pid) as Record<string, unknown> | undefined;
  if (!guest) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'النزيل غير موجود — ابحث عنه أو أنشئ ملف نزيل جديد.' });
    return;
  }
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (b.vipLevel !== undefined) {
    const v = String(b.vipLevel).toUpperCase();
    if (!['STANDARD', 'GOLD', 'VIP'].includes(v)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'vipLevel must be STANDARD, GOLD or VIP' });
      return;
    }
    sets.push('vip_level = ?');
    vals.push(v);
  }
  if (b.vipReason !== undefined) {
    sets.push('vip_reason = ?');
    vals.push(String(b.vipReason || '').slice(0, 500));
  }
  if (b.isBlacklisted !== undefined) {
    const flag = b.isBlacklisted === true || b.isBlacklisted === 1 || b.isBlacklisted === '1';
    if (flag) {
      const reason = String(b.blacklistReason || '').trim();
      if (!reason) {
        res.status(400).json({ error: 'VALIDATION_ERROR', message: 'سبب القائمة السوداء مطلوب' });
        return;
      }
      sets.push('is_blacklisted = true', 'blacklist_reason = ?');
      vals.push(reason.slice(0, 500));
    } else {
      sets.push('is_blacklisted = false', "blacklist_reason = ''");
    }
  } else if (b.blacklistReason !== undefined) {
    // Reason edit without toggling the flag — only meaningful when
    // the guest is already blacklisted.
    if (!guest.is_blacklisted) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الضيف ليس في القائمة السوداء' });
      return;
    }
    sets.push('blacklist_reason = ?');
    vals.push(String(b.blacklistReason || '').trim().slice(0, 500));
  }
  if (sets.length === 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'لا توجد حقول للتحديث' });
    return;
  }
  const before = { vip_level: guest.vip_level, vip_reason: guest.vip_reason, is_blacklisted: guest.is_blacklisted, blacklist_reason: guest.blacklist_reason };
  await db.prepare(`UPDATE guests SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...vals, nowSql(), gid);
  const after = await db.prepare('SELECT vip_level, vip_reason, is_blacklisted, blacklist_reason FROM guests WHERE id = ?').get(gid);
  await roomAudit(db, pid, req.user!, 'GUEST_FLAGS_UPDATED', 'GUEST', gid, String(guest.full_name_ar || guest.full_name || ''), `تم تحديث علامات النزيل ${guest.full_name_ar || guest.full_name}`, before, after);
  res.json({ ok: true, flags: after });
});

// Guest merge (Batch A, approved 2026-12-20): preview first, explicit
// confirmation, every guest-linked record moves (credit ledger,
// payments, folio, invoices, approvals, buffet/laundry/tours, journal
// party rows, documents, notes, companion links), and a blacklist on
// either profile survives on the merged profile. See
// server/services/guestMergeService.ts for the full table audit.
pmsRouter.post('/guests/merge/preview', requireAuth, requirePermission('guests.merge'), async (req: AuthedRequest, res) => {
  const { sourceGuestId, targetGuestId } = req.body || {};
  try {
    const preview = await buildGuestMergePreview(
      getDb(), req.user!.propertyId, Number(sourceGuestId), Number(targetGuestId), req.user!.permissions
    );
    res.json({ preview });
  } catch (e) {
    if (e instanceof GuestMergeError) {
      res.status(e.statusCode).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

pmsRouter.post('/guests/merge', requireAuth, requirePermission('guests.merge'), async (req: AuthedRequest, res) => {
  const pid = req.user!.propertyId;
  const { sourceGuestId, targetGuestId, reason, confirmed } = req.body || {};
  if (!sourceGuestId || !targetGuestId || Number(sourceGuestId) === Number(targetGuestId) || !String(reason || '').trim()) {
    res.status(400).json({ error: 'INVALID_MERGE', message: 'اختر ملفين مختلفين واكتب سبب الدمج' });
    return;
  }
  // Explicit confirmation is mandatory: the caller must have seen the
  // preview (what moves, balances, blacklist) and confirmed it. An
  // unconfirmed call changes nothing and returns the preview instead.
  if (confirmed !== true) {
    try {
      const preview = await buildGuestMergePreview(getDb(), pid, Number(sourceGuestId), Number(targetGuestId), req.user!.permissions);
      res.status(400).json({
        error: 'CONFIRMATION_REQUIRED',
        message: 'راجع معاينة الدمج ثم أكّد التنفيذ صراحة — لم يتغير أي شيء',
        preview,
      });
    } catch (e) {
      if (e instanceof GuestMergeError) {
        res.status(e.statusCode).json({ error: e.code, message: e.message });
        return;
      }
      throw e;
    }
    return;
  }
  try {
    let result: Awaited<ReturnType<typeof executeGuestMerge>> | null = null;
    await withTransaction(async () => {
      const db = getDb();
      result = await executeGuestMerge(db, pid, Number(sourceGuestId), Number(targetGuestId), req.user!.permissions);
      await db.prepare(
        'INSERT INTO guest_merge_logs (property_id, source_guest_id, target_guest_id, merged_by, reason, snapshot_json) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(pid, Number(sourceGuestId), Number(targetGuestId), req.user!.id, String(reason), JSON.stringify({
        source: result.sourceSnapshot,
        targetBefore: result.targetBefore,
        movedCounts: result.movedCounts,
        credit: result.preview.credit,
        blacklist: result.preview.blacklist,
      }));
      await writeAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'GUEST_MERGED',
        entityType: 'GUEST',
        entityId: targetGuestId,
        reason: String(reason),
        before: { source: result.sourceSnapshot, target: result.targetBefore },
        after: {
          survivor: result.survivor,
          movedCounts: result.movedCounts,
          combinedCreditBalance: result.preview.credit.combinedBalance,
          blacklistResult: result.preview.blacklist.result,
        },
      });
    });
    const credit = await getGuestCreditBalance(getDb(), pid, Number(targetGuestId));
    res.json({
      ok: true,
      movedCounts: result!.movedCounts,
      survivor: maskGuestRow(result!.survivor, req.user!.permissions),
      creditBalance: credit,
      blacklist: result!.preview.blacklist,
    });
  } catch (e) {
    if (e instanceof GuestMergeError) {
      res.status(e.statusCode).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

// ===== OCR DOCUMENTS =====
pmsRouter.get('/ocr/documents', requireAuth, requirePermission('ocr.scan', 'ocr.approve'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const canViewPii = req.user!.permissions.includes('ocr.view_pii');
  // Crop-first (2026-12-05): the guest-details page fetches its own
  // saved (cropped) documents with ?guestId=.
  const guestIdParam = typeof req.query?.guestId === 'string' ? Number(req.query.guestId) : NaN;
  const byGuest = Number.isFinite(guestIdParam) && guestIdParam > 0;
  const docs = await db
    .prepare(
      `SELECT o.*, u1.full_name AS scanned_by_name, u2.full_name AS approved_by_name
       FROM ocr_documents o
       JOIN users u1 ON u1.id = o.scanned_by
       LEFT JOIN users u2 ON u2.id = o.approved_by
       WHERE o.property_id = ? ${byGuest ? 'AND o.guest_id = ? ' : ''}ORDER BY o.created_at DESC LIMIT 50`
    )
    .all(...(byGuest ? [req.user!.propertyId, guestIdParam] : [req.user!.propertyId])) as Array<Record<string, unknown>>;

  // PII allow-list: raw_text / extracted_json / corrected_json and the
  // on-disk image_path are returned ONLY to ocr.view_pii holders. Lower
  // roles (ocr.scan) see the status/confidence metadata they need to do
  // their job and nothing that identifies the guest. image_path never
  // leaves the server for any caller.
  const sanitized = docs.map((d) => {
    const base = {
      id: d.id,
      document_type: d.document_type,
      overall_confidence: d.overall_confidence,
      status: d.status,
      requires_human_review: d.requires_human_review,
      scanned_by: d.scanned_by,
      scanned_by_name: d.scanned_by_name,
      approved_by_name: d.approved_by_name,
      created_at: d.created_at,
      guest_id: d.guest_id,
      booking_id: d.booking_id,
      image_url: canViewPii ? `/api/ocr/image/${d.id}` : null
    };
    if (!canViewPii) return base;
    return {
      ...base,
      raw_text: d.raw_text,
      extracted_json: d.extracted_json,
      confidence_json: d.confidence_json,
      corrected_json: d.corrected_json
    };
  });
  res.json({ documents: sanitized, canViewPii });
});

pmsRouter.get('/ocr/image/:id', requireAuth, requirePermission('ocr.view_pii'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const doc = await db
    .prepare('SELECT image_path FROM ocr_documents WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { image_path: string } | undefined;
  if (!doc) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'OCR image not found' });
    return;
  }
  // Durable storage (Vercel batch 2): new scans store an
  // `ocr-documents/<name>` key served from Supabase Storage (or local
  // disk in local mode); legacy rows hold a raw filesystem path and
  // keep resolving locally. Auth + ocr.view_pii gate above unchanged;
  // no public/signed URLs for guest ID documents.
  let storedObj;
  try {
    // QA 2026-12-27: an OCR row planted with another bucket's key
    // (e.g. a backup) is not a guest document — refuse to serve it.
    storedObj = storedValueBelongsToBucket(doc.image_path, STORAGE_BUCKETS.ocrDocuments)
      ? await getStoredObject(doc.image_path)
      : null;
  } catch (err) {
    if (err instanceof StorageError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  }
  if (!storedObj) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'OCR image not found' });
    return;
  }
  // Audit every PII image view (who looked at which document, when).
  await writeAuditLog(db, {
    propertyId: req.user!.propertyId,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'OCR_IMAGE_VIEWED',
    entityType: 'OCR_DOCUMENT',
    entityId: Number(req.params.id)
  });
  // Multer stores the upload with NO extension, so res.sendFile cannot
  // infer the MIME type and falls back to application/octet-stream —
  // the browser then offers the file as a download instead of showing
  // it (2026-12-06: the user reported "a link to save it" instead of
  // a preview). Detect the real format from magic bytes — the upload
  // was validated the same way at scan time — and serve it inline as
  // a real image. The ocr.view_pii gate above is unchanged.
  const imageBytes = storedObj.buffer;
  const fmt = detectImageFormat(imageBytes.subarray(0, 12));
  // QA 2026-12-26: this was the one file serve WITHOUT nosniff/CSP,
  // and non-image bytes fell back to the stored content type — a
  // legacy/planted HTML payload could render inline on our origin.
  // Bytes decide: not a JPEG/PNG/WebP means 404, never a sniff.
  if (!fmt) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'OCR image not found' });
    return;
  }
  res.set('Content-Type', `image/${fmt}`);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Disposition', `inline; filename="ocr-${Number(req.params.id)}.${fmt === 'jpeg' ? 'jpg' : fmt}"`);
  res.send(imageBytes);
});

// Frame check for live camera capture (auto-capture track, 2026-12-07):
// a pre-flight verdict on ONE snapshot — is the card found, lit,
// straight, unclipped and big enough to read? Runs Paddle text-box
// detection only (no Tesseract, ~1-2s warm on one core); nothing is
// written to the DB and the uploaded snapshot is deleted, so this is
// not a scan and writes no audit row. The detection queue is shared
// with full scans, so a check that waits behind a running scan is a
// 503 OCR_BUSY after 8s — the client retries instead of hanging.
// The verdict is advisory: the modal always offers "use this photo
// anyway", so a wrong verdict never blocks a scan.
pmsRouter.post('/ocr/check-frame', requireAuth, requirePermission('ocr.scan'), upload.single('image'), async (req: AuthedRequest, res) => {
  const file = req.file;
  if (!file) {
    if ((req as unknown as Record<string, unknown>).ocrRejectedFile) {
      res.status(400).json({
        error: 'UNSUPPORTED_FILE_TYPE',
        message: 'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
      });
    } else {
      res.status(400).json({ error: 'IMAGE_REQUIRED', message: 'ارفع صورة البطاقة أولاً' });
    }
    return;
  }
  const uploadedBytes = fs.readFileSync(file.path);
  try {
    fs.unlinkSync(file.path);
  } catch {
    // best effort cleanup of the probe snapshot
  }
  if (!detectImageFormat(uploadedBytes)) {
    res.status(400).json({
      error: 'UNSUPPORTED_FILE_TYPE',
      message: 'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
    });
    return;
  }
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CHECK_FRAME_TIMEOUT')), 8000);
      (t as unknown as { unref?: () => void }).unref?.();
    });
    const result: FrameCheckResult = await Promise.race([checkFrame(uploadedBytes), timeout]);
    res.status(200).json(result);
  } catch (err) {
    if (err instanceof Error && err.message === 'CHECK_FRAME_TIMEOUT') {
      res.status(503).json({ error: 'OCR_BUSY', message: 'محرك قراءة البطاقة مشغول بمسح تاني — استنى لحظة وحاول تاني.' });
      return;
    }
    console.error('[ocr] unexpected frame-check failure:', err);
    res.status(502).json({ error: 'OCR_ENGINE_FAILED', message: 'تعذّر فحص صورة البطاقة — صوّرها أوضح وحاول تاني.' });
  }
});

pmsRouter.post('/ocr/scan', requireAuth, requirePermission('ocr.scan'), upload.single('image'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const file = req.file;

  if (!file) {
    if ((req as unknown as Record<string, unknown>).ocrRejectedFile) {
      res.status(400).json({
        error: 'UNSUPPORTED_FILE_TYPE',
        message: 'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
      });
    } else {
      res.status(400).json({ error: 'IMAGE_REQUIRED', message: 'ارفع صورة البطاقة أو جواز السفر أولاً.' });
    }
    return;
  }

  // DoS guard (WP-1): magic bytes from the actual file content. The
  // multer MIME filter trusts the client-supplied Content-Type, so a text
  // file spoofed as image/png passes it — the baseline repro proved such
  // a file makes Tesseract's pixReadStream throw inside its worker
  // thread, uncaught, killing the whole Node process. Nothing that is
  // not a JPEG/PNG/WebP ever reaches the OCR engine.
  const uploadedBytes = fs.readFileSync(file.path);
  if (!detectImageFormat(uploadedBytes)) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // best effort cleanup of the rejected upload
    }
    res.status(400).json({
      error: 'UNSUPPORTED_FILE_TYPE',
      message: 'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
    });
    return;
  }

  // Perspective correction (crop feature): the client sends the original
  // photo + 4 relative corner points in `perspective`. The server warps
  // the card quad to a straight rectangle IN PLACE — the stored file is
  // the flattened card, so the review image and the OCR engine both see
  // straight text. A bad quad is a 400 (client validates first); an
  // unexpected warp failure falls back to the original photo so the scan
  // is never blocked by the correction step.
  const rawPerspective = req.body?.perspective;
  // Crop-first mode: a successful perspective warp means the stored
  // file IS the flattened card — card detection is skipped below.
  let perspectiveApplied = false;
  if (typeof rawPerspective === 'string' && rawPerspective.trim()) {
    try {
      const warped = await applyPerspectiveToFile(file.path, JSON.parse(rawPerspective));
      perspectiveApplied = true;
      console.log(`[ocr] perspective warp applied: ${warped.width}x${warped.height}`);
    } catch (err) {
      if (err instanceof PerspectiveError) {
        try { fs.unlinkSync(file.path); } catch { /* best effort */ }
        res.status(400).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof SyntaxError) {
        try { fs.unlinkSync(file.path); } catch { /* best effort */ }
        res.status(400).json({ error: 'INVALID_PERSPECTIVE', message: 'perspective: could not parse the corner points' });
        return;
      }
      console.error('[ocr] perspective warp failed, scanning the original photo:', err);
    }
  }

  // Manual zones (zones track, 2026-12-06): the client sends the boxes
  // the receptionist drew on the photo (`zones` JSON: {name, number,
  // husbandName} in relative 0–1 coords). Validated before any engine
  // runs — a bad zones payload is a 400, never a scan.
  let zones: UserZones | undefined;
  const rawZones = req.body?.zones;
  if (typeof rawZones === 'string' && rawZones.trim()) {
    try {
      const parsedZones = JSON.parse(rawZones) as unknown;
      const zoneErr = validateUserZones(parsedZones);
      if (zoneErr) {
        res.status(400).json({ error: 'INVALID_ZONES', message: zoneErr });
        return;
      }
      zones = parsedZones as UserZones;
    } catch (err) {
      if (err instanceof SyntaxError) {
        res.status(400).json({ error: 'INVALID_ZONES', message: 'zones: could not parse the region coordinates' });
        return;
      }
      throw err;
    }
  }
  // Engine failure is honest: 502, no DB row, uploaded file deleted.
  // The modal sends `documentSide` and `templateId` (not `side`) — read
  // those, with `side` as a fallback for older clients.
  const rawSide = typeof req.body?.documentSide === 'string' ? req.body.documentSide : req.body?.side;
  const rawTemplateId = typeof req.body?.templateId === 'string' ? req.body.templateId : undefined;
  // OCR engine: `ocr_engine` setting ('tesseract' default; 'paddle'
  // selects PaddleOCR-ONNX). The default stays Tesseract: on the
  // 49-image specimen set (2026-12-04 final comparison) PaddleOCR
  // scored 73.9% field accuracy with 16 false accepts vs Tesseract's
  // 83.9% / 5, at ~2x the single-core time — it did not win the set.
  // Durable storage pre-flight (Vercel batch 2): in Supabase mode a
  // missing `ocr-documents` bucket must fail clearly BEFORE the OCR
  // engine burns CPU, never after a successful scan.
  try {
    await assertBucketReady(STORAGE_BUCKETS.ocrDocuments);
  } catch (err) {
    try { fs.unlinkSync(file.path); } catch { /* best effort */ }
    if (err instanceof StorageError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  }
  const engineSetting = (await getSetting(db, pid, 'ocr_engine', 'tesseract')).trim().toLowerCase();
  let extraction;
  try {
    extraction = await runDocumentOcr(file.path, {
      documentType: typeof req.body?.documentType === 'string' ? req.body.documentType : undefined,
      languageHint: typeof req.body?.languageHint === 'string' ? req.body.languageHint : undefined,
      mode: req.body?.mode === 'accurate' ? 'accurate' : 'fast',
      side: rawSide === 'back' ? 'back' : rawSide === 'front' ? 'front' : undefined,
      templateId: rawTemplateId,
      // Crop-first mode: the client cropped the card (rectangular crop
      // or perspective warp) or sent a pre-cropped image — the stored
      // file IS the card, so card detection is skipped server-side.
      // Manual zones also skip detection (the zones are relative to the
      // uploaded image itself).
      cropped: req.body?.cropped === 'true' || req.body?.cropped === '1' || perspectiveApplied || Boolean(zones),
      zones,
      engine: engineSetting === 'paddle' ? 'paddle' : 'tesseract'
    });
  } catch (err) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // best effort cleanup of the orphaned upload
    }
    if (err instanceof PreprocessError) {
      res.status(400).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof OcrEngineError) {
      const status = err.code === 'OCR_BUSY' ? 503 : 502;
      res.status(status).json({ error: err.code, message: 'تعذّرت قراءة البطاقة — صوّرها أوضح وحاول تاني، أو اكتب البيانات يدويًا.' });
      return;
    }
    // The entire OCR execution is wrapped: ANY unexpected error is an
    // honest 502, never a re-throw (a re-thrown error here used to escape
    // as an unhandled rejection) and never a process crash.
    console.error('[ocr] unexpected scan failure:', err);
    res.status(502).json({ error: 'OCR_ENGINE_FAILED', message: 'تعذّرت قراءة البطاقة — صوّرها أوضح وحاول تاني، أو اكتب البيانات يدويًا.' });
    return;
  }
  // Durable save (Vercel batch 2): the scratch upload (multer disk,
  // /tmp on Vercel) is only for OCR processing. The lasting copy goes
  // to Supabase Storage bucket `ocr-documents` (or local disk in
  // local mode) and the DB stores the `ocr-documents/<name>` key.
  // A storage failure is an honest error with NO DB row — a scan is
  // never recorded pointing at a file that was not saved.
  const finalBytes = fs.readFileSync(file.path);
  const finalFmt = detectImageFormat(finalBytes.subarray(0, 12));
  // QA 2026-12-26: store a clean re-encode, not the raw upload —
  // an ID-card photo's EXIF (GPS/device) and any appended polyglot
  // payload must not persist in the document store. The engine has
  // already decoded these bytes, so a sanitize failure here means
  // the file is not a sound image: honest Arabic refusal, no row.
  const cleanBytes = finalFmt ? await sanitizeImageUpload(finalBytes, finalFmt) : null;
  if (!finalFmt || !cleanBytes) {
    try { fs.unlinkSync(file.path); } catch { /* best effort */ }
    res.status(400).json({
      error: 'UNSUPPORTED_FILE_TYPE',
      message: 'صورة البطاقة مش سليمة — صوّرها من جديد بصيغة JPEG أو PNG وحاول تاني.'
    });
    return;
  }
  const storedName = `${path.basename(file.path)}.${finalFmt === 'jpeg' ? 'jpg' : finalFmt}`;
  let storedPath: string;
  try {
    storedPath = await putObject(
      STORAGE_BUCKETS.ocrDocuments,
      storedName,
      cleanBytes,
      `image/${finalFmt}`
    );
  } catch (err) {
    try { fs.unlinkSync(file.path); } catch { /* best effort */ }
    if (err instanceof StorageError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  }
  try { fs.unlinkSync(file.path); } catch { /* scratch cleanup, best effort */ }

  // Duplicate check against existing guests
  const idNum = extraction.fields.idNumber.value;
  const duplicateGuest = idNum
    ? await db
        .prepare('SELECT id, guest_code, full_name, full_name_ar, id_number FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
        .get(pid, idNum)
    : null;

  const ins = await db
    .prepare(
      `INSERT INTO ocr_documents (
        property_id, booking_id, guest_id, document_type, image_path, raw_text, extracted_json,
        confidence_json, overall_confidence, status, requires_human_review, scanned_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', true, ?)`
    )
    .run(
      pid,
      req.body?.bookingId ? Number(req.body.bookingId) : null,
      // Audit fix: a scan opened from a guest file links to that guest
      // immediately (was booking_id only), so it shows in the file.
      req.body?.guestId ? Number(req.body.guestId) : null,
      extraction.documentType,
      storedPath,
      extraction.rawText,
      // extracted_json stores the fields map PLUS the template blocks
      // (marriage / idBack) so a re-opened document still knows its
      // template. OcrPage.openReview reads both the old flat-fields
      // shape and this shape. Manual zones are stored too, so a
      // re-opened zones document still shows the drawn regions.
      JSON.stringify({
        fields: extraction.fields,
        template: extraction.template,
        // Audit fix: warnings persist with the draft so re-opening it
        // shows the same Arabic banner as the fresh scan.
        warnings: extraction.warnings || [],
        ...(extraction.marriage ? { marriage: extraction.marriage } : {}),
        ...(extraction.idBack ? { idBack: extraction.idBack } : {}),
        ...(extraction.zones ? { zones: extraction.zones } : {})
      }),
      JSON.stringify({
        fullName: extraction.fields.fullName.confidence,
        idNumber: extraction.fields.idNumber.confidence,
        nationality: extraction.fields.nationality.confidence,
        dateOfBirth: extraction.fields.dateOfBirth.confidence,
        issueDate: extraction.fields.issueDate.confidence,
        expiryDate: extraction.fields.expiryDate.confidence
      }),
      extraction.overallConfidence,
      req.user!.id
    );

  const docId = Number(ins.lastInsertRowid);
  // Audit fix (re-scan duplicates): when the modal re-scans / takes a
  // new photo in the SAME session, it names the previous pending draft
  // it created; that draft is auto-rejected as superseded (audited)
  // instead of piling up in the OCR list. Only the same user's own
  // still-pending draft in this property can be superseded this way.
  const supersedesId = req.body?.supersedesDocumentId ? Number(req.body.supersedesDocumentId) : null;
  if (supersedesId && supersedesId !== docId) {
    const prev = await db
      .prepare("SELECT id FROM ocr_documents WHERE id = ? AND property_id = ? AND status = 'PENDING_REVIEW' AND scanned_by = ?")
      .get(supersedesId, pid, req.user!.id) as { id: number } | undefined;
    if (prev) {
      await db.prepare(
        "UPDATE ocr_documents SET status = 'REJECTED', reviewed_by = ?, reviewed_at = ?, notes = ? WHERE id = ?"
      ).run(req.user!.id, nowSql(), `Superseded by re-scan in the same session (document #${docId})`, supersedesId);
      await writeAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'OCR_SUPERSEDED',
        entityType: 'OCR_DOCUMENT',
        entityId: supersedesId,
        after: { supersededByDocumentId: docId }
      });
    }
  }
  await writeAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'OCR_SCANNED',
    entityType: 'OCR_DOCUMENT',
    entityId: docId,
    after: { overallConfidence: extraction.overallConfidence, idNumber: idNum }
  });

  res.status(201).json({
    documentId: docId,
    status: 'PENDING_REVIEW',
    requiresHumanReview: extraction.requiresHumanReview,
    extraction,
    duplicateGuest,
    // Per-scan diagnostics (build version, language-data source +
    // sizes, preprocessed-image stats, per-pass text lengths) — the
    // receptionist can paste this when a scan reads 0% so the failure
    // is diagnosed from facts, not guessed.
    diagnostics: extraction.diagnostics ?? null
  });
});

// Focus-field re-read (focus track, 2026-12-08): after the user confirms
// one field in the review modal, re-extract ONLY the other field with
// the full effort ("ركّز على الفاضي"). The confirmed field is never
// re-read and can never be overwritten — the result contains only the
// target field, and the value is always returned as needsReview (a
// proposal the user still confirms). Stateless: no DB write; the modal
// holds the value until review approve.
pmsRouter.post('/ocr/documents/:id/focus-field', requireAuth, requirePermission('ocr.scan'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const docId = Number(req.params.id);
  const { field } = req.body || {};
  if (!['fullNameAr', 'idNumber', 'husbandName'].includes(field)) {
    return res.status(400).json({ error: 'FOCUS_FIELD_INVALID', message: 'field must be fullNameAr, idNumber or husbandName' });
  }
  const focusField = field as FocusFieldKey;
  const row = await db.prepare('SELECT image_path, extracted_json FROM ocr_documents WHERE id = ? AND property_id = ?').get(docId, pid) as
    { image_path: string; extracted_json: string } | undefined;
  if (!row) return res.status(404).json({ error: 'OCR_DOCUMENT_NOT_FOUND' });
  let stored: Record<string, unknown> = {};
  try { stored = JSON.parse(row.extracted_json || '{}') as Record<string, unknown>; } catch { stored = {}; }
  const template = String((stored as { template?: unknown }).template || '');
  if (focusField === 'husbandName' ? template !== 'EGY_ID_BACK' : template !== 'EGY_ID_FRONT') {
    return res.status(400).json({ error: 'FOCUS_NOT_SUPPORTED', message: `field ${focusField} is not supported for template ${template || 'unknown'}` });
  }
  const storedObj = await (storedValueBelongsToBucket(row.image_path, STORAGE_BUCKETS.ocrDocuments)
    ? getStoredObject(row.image_path)
    : Promise.resolve(null)).catch((err) => {
    if (err instanceof StorageError) return null;
    throw err;
  });
  if (!storedObj) return res.status(404).json({ error: 'OCR_IMAGE_NOT_FOUND' });
  // Drawn zone from a zones scan (validated; invalid stored zones fall
  // back to the template zone rather than failing the re-read).
  let drawnZone;
  const zones = (stored as { zones?: Record<string, unknown> }).zones;
  const zoneKey = focusField === 'fullNameAr' ? 'name' : focusField === 'idNumber' ? 'number' : 'husbandName';
  if (zones && typeof zones === 'object' && zones[zoneKey]) {
    const candidate = { [zoneKey]: zones[zoneKey] };
    if (!validateUserZones(candidate)) drawnZone = zones[zoneKey] as { x: number; y: number; width: number; height: number };
  }
  try {
    const image = storedObj.buffer;
    const result = await refocusOcrField(image, focusField, { drawnZone });
    res.json({ documentId: docId, ...result });
  } catch (err) {
    if (err instanceof OcrEngineError) {
      return res.status(502).json({ error: 'OCR_ENGINE_UNAVAILABLE', message: err.message });
    }
    console.error('[ocr] focus-field failed', err);
    return res.status(500).json({ error: 'OCR_FOCUS_FAILED', message: 'تعذّرت إعادة القراءة المركزة — حاول تاني أو اكتب القيمة يدويًا.' });
  }
});

pmsRouter.post('/ocr/documents/:id/review', requireAuth, requirePermission('ocr.approve'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const docId = Number(req.params.id);
  const { decision, correctedFields, linkGuestId, bookingId, notes } = req.body || {};

  if (!['APPROVE', 'REJECT'].includes(decision)) {
    res.status(400).json({ error: 'INVALID_DECISION', message: 'اختر «اعتماد» أو «رفض» أولاً' });
    return;
  }

  const outcome = await withTransaction(async () => {
    const db = getDb();
    const doc = await db.prepare('SELECT * FROM ocr_documents WHERE id = ? AND property_id = ?').get(docId, pid) as
      | { id: number; status: string; extracted_json: string; document_type: string; booking_id: number | null }
      | undefined;
    if (!doc) throw new ReservationError('NOT_FOUND', 'OCR document not found', 404);
    if (doc.status !== 'PENDING_REVIEW') {
      throw new ReservationError('ALREADY_REVIEWED', 'OCR document already reviewed', 409);
    }

    if (decision === 'REJECT') {
      await db.prepare(
        "UPDATE ocr_documents SET status = 'REJECTED', reviewed_by = ?, reviewed_at = ?, notes = ? WHERE id = ?"
      ).run(req.user!.id, nowSql(), notes || 'Rejected by reviewer', docId);
      return { status: 'REJECTED' };
    }

    const fields = correctedFields || {};
    // The stored extraction shape (fields + template + marriage/idBack)
    // tells us whether this is a back or marriage document even when
    // the client does not send a template.
    let storedTemplate = '';
    try {
      const stored = JSON.parse(doc.extracted_json || '{}') as { template?: string };
      storedTemplate = stored.template || '';
    } catch {
      // Old rows: template unknown, fall through to the default gate.
    }
    const isBackDoc = storedTemplate === 'EGY_ID_BACK' || fields.template === 'EGY_ID_BACK';
    const isMarriageDoc = storedTemplate === 'MARRIAGE_CERT' || fields.template === 'MARRIAGE_CERT';
    // G3: a '?' placeholder must never be stored in a name — the reviewer
    // may leave whatever the machine read in the field, and MRZ '?' runs
    // used to land verbatim in guests.full_name / full_name_ar.
    const cleanName = (v: unknown): string =>
      String(v || '')
        .replace(/\?+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // Muhammad (2026-12-20): the Latin/English name is FULLY OPTIONAL
    // — «الاسم عربي، الاسم إنجليزي على حساب البطاقة أو الباسبود». It
    // is stored only when the document actually carries it (passport
    // MRZ); approval never blocks on it and no transliteration is
    // forced. The Arabic name is the required primary (a passport
    // with only a Latin name still approves on that name).
    const latinNameRaw = cleanName(fields.fullName);
    const latinName = /[\u0600-\u06FF]/.test(latinNameRaw) ? '' : latinNameRaw;
    const fullName = latinName || cleanName(fields.fullNameAr);
    // G3: full_name_ar is Arabic only. Never duplicate the Latin name
    // into it (the old `fullNameAr || fullName` fallback stored the
    // garbled Latin MRZ string as the "Arabic" name); leave it empty
    // when no clean Arabic name exists.
    const fullNameAr = cleanName(fields.fullNameAr);
    // Audit fix: Eastern Arabic digits + spaces normalize before any
    // validation or matching (٠١٢… typed by reception = 012…).
    const idNumber = normalizeIdNumber(String(fields.idNumber || ''));
    const isEgyptianIdDoc = storedTemplate === 'EGY_ID_FRONT' || fields.template === 'EGY_ID_FRONT'
      || isMarriageDoc || String(fields.documentType || doc.document_type || '') === 'NATIONAL_ID';
    // DATE columns: empty -> NULL (Postgres rejects ''), formats
    // normalize, impossible dates fail with the field named in Arabic.
    const dateOfBirth = guestDateOrThrow(fields.dateOfBirth, 'تاريخ الميلاد');
    const issueDate = guestDateOrThrow(fields.issueDate, 'تاريخ إصدار البطاقة');
    const expiryDate = guestDateOrThrow(fields.expiryDate, 'تاريخ انتهاء البطاقة');
    const spouseDateOfBirth = guestDateOrThrow(fields.spouseDateOfBirth, 'تاريخ ميلاد الزوجة');
    assertIdDatesSane(issueDate, expiryDate);
    if (dateOfBirth && dateOfBirth > formatDateISO()) {
      throw new ReservationError('INVALID_DATE', 'تاريخ الميلاد في المستقبل — راجع القراءة على البطاقة قبل الاعتماد', 400);
    }
    if (spouseDateOfBirth && spouseDateOfBirth > formatDateISO()) {
      throw new ReservationError('INVALID_DATE', 'تاريخ ميلاد الزوجة في المستقبل — راجع القراءة على البطاقة قبل الاعتماد', 400);
    }
    if (isBackDoc) {
      // A back scan carries no name or ID number — it supplements an
      // existing guest (the front scan created the record). Crop-first
      // scope (2026-12-05): the ONLY back field is the husband's name
      // (wife's card) — approval requires a linked guest + a husband
      // name to apply. Other back readings (factory number, dates,
      // address) stay on the document record (corrected_json) for
      // review/audit, but no longer gate approval.
      const linkId = linkGuestId ? Number(linkGuestId) : null;
      if (!linkId) {
        throw new ReservationError(
          'MISSING_OCR_FIELDS',
          'اربط ظهر البطاقة بملف نزيل موجود قبل الاعتماد — امسح الوجه أولًا أو افتح المسح من ملف النزيل.'
        );
      }
      // Audit fix: a back scan approves WITHOUT a husband name (a
      // man's card, or an unreadable one) — address/expiry still
      // record on the guest. Husband name is required only when the
      // marital status actually indicates a married woman.
      const marital = String(fields.maritalStatus || '').trim();
      const marriedFemale = /متزوجة/.test(marital) || (/married/i.test(marital) && /female|أنثى|انثى/i.test(String(fields.gender || '')));
      if (marriedFemale && !String(fields.husbandName || '').trim()) {
        throw new ReservationError(
          'MISSING_OCR_FIELDS',
          'الحالة الاجتماعية «متزوجة» — اكتب اسم الزوج من ظهر البطاقة قبل الاعتماد.'
        );
      }
    } else {
      if (!fullName) {
        throw new ReservationError('MISSING_OCR_FIELDS', 'الاسم العربي مطلوب قبل الاعتماد — الاسم اللاتيني اختياري ولا يوقف الاعتماد.');
      }
      if (!idNumber) {
        throw new ReservationError('MISSING_OCR_FIELDS', 'رقم الهوية مطلوب قبل الاعتماد.');
      }
      // Audit fix: an Egyptian national ID is exactly 14 digits.
      if (isEgyptianIdDoc) {
        const idErr = egyptianIdError(idNumber);
        if (idErr) throw new ReservationError('INVALID_ID_NUMBER', idErr);
      }
    }
    // Crop-first scope: on a back doc the husband's name IS the linked
    // guest's spouse name (the wife's record) — write it to
    // spouse_full_name on approval. Marriage certificates still use
    // spouseFullName (the wife) as before.
    const spouseFullName = cleanName(fields.spouseFullName) || (isBackDoc ? cleanName(fields.husbandName) : '');
    const spouseIdNumber = normalizeIdNumber(String(fields.spouseIdNumber || ''));
    // Batch B — marital status («اظهر بس مش مطلوبه»): shown and
    // persisted, NEVER required. Empty preserves the stored value on
    // a linked guest and stores '' on a new one; approval never
    // blocks on it. A marriage certificate proves the marriage, so
    // an empty marital status on that document records متزوج for the
    // husband (the wife's file records متزوجة below).
    const maritalStatus = String(fields.maritalStatus || '').trim()
      || (isMarriageDoc ? 'متزوج' : '');

    // One update path for every approve that lands on an EXISTING guest
    // (duplicate match or explicit link): corrected fields are applied,
    // empty ones preserve the stored value. Linking used to skip all
    // guest updates entirely, so corrections on a linked guest were lost.
    const applyCorrectedToGuest = async (gid: number) => {
      // Audit fix: a corrected national ID actually lands on the guest
      // (it used to be silently dropped) — but never over another
      // guest who already owns that number.
      if (idNumber) {
        const owner = await db
          .prepare('SELECT id, guest_code FROM guests WHERE property_id = ? AND id_number = ? AND id != ? AND merged_into_guest_id IS NULL LIMIT 1')
          .get(pid, idNumber, gid) as { id: number; guest_code: string } | undefined;
        if (owner) {
          throw new ReservationError(
            'ID_NUMBER_CONFLICT',
            `الرقم القومي مسجل بالفعل على ملف نزيل آخر (${owner.guest_code}) — لم يتم الاعتماد. راجع الرقم أو افتح الملف الموجود.`,
            409
          );
        }
      }
      await db.prepare(
        `UPDATE guests SET
           full_name = COALESCE(NULLIF(?, ''), full_name),
           id_number = COALESCE(NULLIF(?, ''), id_number),
           full_name_ar = COALESCE(NULLIF(?, ''), full_name_ar),
           nationality = COALESCE(NULLIF(?, ''), nationality),
           date_of_birth = COALESCE(?, date_of_birth),
           id_issue_date = COALESCE(?, id_issue_date),
           id_expiry_date = COALESCE(?, id_expiry_date),
           gender = COALESCE(NULLIF(?, ''), gender),
           address = COALESCE(NULLIF(?, ''), address),
           spouse_full_name = COALESCE(NULLIF(?, ''), spouse_full_name),
           spouse_id_number = COALESCE(NULLIF(?, ''), spouse_id_number),
           marital_status = COALESCE(NULLIF(?, ''), marital_status),
           updated_at = ?
         WHERE id = ?`
      ).run(
        // Latin name optional: empty preserves the stored value, the
        // Arabic name never overwrites a real Latin name.
        latinName,
        idNumber,
        fullNameAr,
        fields.nationality || '',
        dateOfBirth,
        issueDate,
        expiryDate,
        fields.gender || '',
        fields.address || '',
        spouseFullName,
        spouseIdNumber,
        maritalStatus,
        nowSql(),
        gid
      );
    };

    let guestId = linkGuestId ? Number(linkGuestId) : null;
    // Audit fix: the response states what ACTUALLY happened — created
    // a new file vs linked to the existing one — even when the
    // reviewer chose «new file» but the number already had a guest.
    let guestAction: 'created' | 'linked' = 'linked';
    if (guestId) {
      const linked = await db
        .prepare('SELECT id FROM guests WHERE property_id = ? AND id = ? AND merged_into_guest_id IS NULL')
        .get(pid, guestId) as { id: number } | undefined;
      if (!linked) throw new ReservationError('NOT_FOUND', 'ملف النزيل المرتبط غير موجود — أعد اختيار النزيل.', 404);
      await applyCorrectedToGuest(guestId);
    } else {
      let existing = idNumber
        ? await db
            .prepare('SELECT id FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
            .get(pid, idNumber) as { id: number } | undefined
        : undefined;
      // Muhammad (2026-12-20): link by phone too when the ID finds no
      // file — only on an unambiguous single canonical-phone match.
      if (!existing && String(fields.phone || '').trim()) {
        const phoneCanon = canonicalPhoneDigits(String(fields.phone));
        if (phoneCanon.length >= 10) {
          const candidates = await db
            .prepare("SELECT id, phone FROM guests WHERE property_id = ? AND merged_into_guest_id IS NULL AND phone != ''")
            .all(pid) as Array<{ id: number; phone: string }>;
          const phoneMatches = candidates.filter((c) => canonicalPhoneDigits(c.phone) === phoneCanon);
          if (phoneMatches.length === 1) existing = { id: phoneMatches[0].id };
        }
      }
      if (existing) {
        guestId = existing.id;
        await applyCorrectedToGuest(guestId);
      } else {
        guestAction = 'created';
        const gCode = await nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
        const gIns = await db
          .prepare(
            `INSERT INTO guests (
              property_id, guest_code, full_name, full_name_ar, document_type, id_number,
              nationality, date_of_birth, id_issue_date, id_expiry_date, phone, gender, address,
              spouse_full_name, spouse_id_number, marital_status, created_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            pid,
            gCode,
            fullName,
            fullNameAr,
            fields.documentType || doc.document_type,
            idNumber,
            fields.nationality || '',
            dateOfBirth,
            issueDate,
            expiryDate,
            fields.phone || '',
            fields.gender || '',
            fields.address || '',
            spouseFullName,
            spouseIdNumber,
            maritalStatus,
            req.user!.id
          );
        guestId = Number(gIns.lastInsertRowid);
      }
    }

    // Marriage certificate: create-or-link the wife as a second guest
    // (dedup by her national ID). Her spouse fields point back at the
    // husband, and the husband's record already carries her name/ID
    // (spouse_full_name / spouse_id_number, applied above). Runs only
    // when the wife's ID and at least one marriage anchor (date or
    // certificate number) are present — otherwise the primary guest is
    // still created with the spouse fields, and the wife is linked later.
    let spouseGuestId: number | null = null;
    let spouseGuestAction: 'created' | 'linked' | null = null;
    // Audit fix: the wife's file is created/linked on her name + ID
    // alone — a missing marriage date / certificate number used to
    // silently skip her file entirely.
    if (isMarriageDoc && (spouseIdNumber || spouseFullName)) {
      if (!spouseFullName || !spouseIdNumber) {
        throw new ReservationError('MISSING_OCR_FIELDS', 'اسم الزوجة ورقمها القومي مطلوبان لإنشاء ملفها من قسيمة الزواج.');
      }
      const wifeIdErr = egyptianIdError(spouseIdNumber);
      if (wifeIdErr) throw new ReservationError('INVALID_ID_NUMBER', `الرقم القومي للزوجة: ${wifeIdErr}`);
      const spouseNameAr = /[\u0600-\u06FF]/.test(spouseFullName) ? spouseFullName : '';
      const spouseDob = spouseDateOfBirth;
      const spouseNat = String(fields.spouseNationality || '').trim();
      const existingSpouse = await db
        .prepare('SELECT id FROM guests WHERE property_id = ? AND id_number = ? AND merged_into_guest_id IS NULL LIMIT 1')
        .get(pid, spouseIdNumber) as { id: number } | undefined;
      if (existingSpouse) {
        spouseGuestId = existingSpouse.id;
        spouseGuestAction = 'linked';
        await db.prepare(
          `UPDATE guests SET
             full_name = COALESCE(NULLIF(?, ''), full_name),
             full_name_ar = COALESCE(NULLIF(?, ''), full_name_ar),
             nationality = COALESCE(NULLIF(?, ''), nationality),
             date_of_birth = COALESCE(?, date_of_birth),
             gender = COALESCE(NULLIF(?, ''), gender),
             spouse_full_name = COALESCE(NULLIF(?, ''), spouse_full_name),
             spouse_id_number = COALESCE(NULLIF(?, ''), spouse_id_number),
             marital_status = COALESCE(NULLIF(?, ''), marital_status),
             updated_at = ?
           WHERE id = ?`
        ).run(spouseFullName, spouseNameAr, spouseNat, spouseDob, 'female', fullName, idNumber, 'متزوجة', nowSql(), spouseGuestId);
      } else {
        const sCode = await nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
        const sIns = await db
          .prepare(
            `INSERT INTO guests (
              property_id, guest_code, full_name, full_name_ar, document_type, id_number,
              nationality, date_of_birth, phone, gender, address,
              spouse_full_name, spouse_id_number, marital_status, created_by
            ) VALUES (?, ?, ?, ?, 'NATIONAL_ID', ?, ?, ?, '', 'female', '', ?, ?, ?, ?)`
          )
          .run(
            pid,
            sCode,
            spouseFullName,
            spouseNameAr,
            spouseIdNumber,
            spouseNat,
            spouseDob,
            fullName,
            idNumber,
            'متزوجة',
            req.user!.id
          );
        spouseGuestId = Number(sIns.lastInsertRowid);
        spouseGuestAction = 'created';
      }
    }

    await db.prepare(
      `UPDATE ocr_documents
       SET status = 'APPROVED', guest_id = ?, booking_id = COALESCE(?, booking_id),
           corrected_json = ?, reviewed_by = ?, approved_by = ?,
           reviewed_at = ?, approved_at = ?, notes = ?
       WHERE id = ?`
    ).run(guestId, bookingId ? Number(bookingId) : null, JSON.stringify(fields), req.user!.id, req.user!.id, nowSql(), nowSql(), notes || '', docId);

    await writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'OCR_APPROVED',
      entityType: 'OCR_DOCUMENT',
      entityId: docId,
      after: { guestId, idNumber, fullName, ...(spouseGuestId ? { spouseGuestId } : {}) }
    });

    return {
      status: 'APPROVED',
      guestId,
      guestAction,
      linkedToExistingGuest: guestAction === 'linked',
      ...(spouseGuestId ? { spouseGuestId, spouseGuestAction } : {})
    };
  });

  res.json(outcome);
});

// DELETE an OCR document: removes the row AND its stored image
// (Supabase Storage object or local file).
// Manager-only (ocr.approve, like review). 404 when the document does
// not exist. A missing image file never blocks deleting the row.
pmsRouter.delete('/ocr/documents/:id', requireAuth, requirePermission('ocr.approve'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const docId = Number(req.params.id);
  const doc = await db.prepare('SELECT id, image_path, status FROM ocr_documents WHERE id = ? AND property_id = ?').get(docId, pid) as
    | { id: number; image_path: string; status: string }
    | undefined;
  if (!doc) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'OCR document not found' });
    return;
  }
  if (doc.image_path && storedValueBelongsToBucket(doc.image_path, STORAGE_BUCKETS.ocrDocuments)) {
    // Durable storage (Vercel batch 2): deletes the bucket object for
    // key-form paths, the local file for legacy paths. Best effort:
    // the row delete below still runs. QA 2026-12-27: a planted
    // foreign-bucket key (backup/room photo) is never deleted here.
    await deleteStoredObject(doc.image_path);
  }
  await db.prepare('DELETE FROM ocr_documents WHERE id = ?').run(docId);
  await writeAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'OCR_DOCUMENT_DELETED',
    entityType: 'OCR_DOCUMENT',
    entityId: docId,
    before: { status: doc.status }
  });
  res.json({ status: 'DELETED', documentId: docId });
});

// ===== RESERVATIONS, GROUPS & CALENDAR =====
pmsRouter.get('/reservations/availability', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const { checkInDate, checkOutDate, roomTypeId, excludeStayId } = req.query;
  const rooms = await getAvailableRooms(
    db,
    req.user!.propertyId,
    String(checkInDate || ''),
    String(checkOutDate || ''),
    roomTypeId ? Number(roomTypeId) : undefined,
    excludeStayId ? Number(excludeStayId) : undefined
  );
  // Suites for the same range: a suite is bookable as a whole ONLY when
  // every child room is free; individual children stay bookable.
  const suites = await Promise.all((await db.prepare('SELECT id FROM suites WHERE property_id = ? AND is_active = true').all(req.user!.propertyId) as Array<{ id: number }>).map(
    async (s) => {
      const suite = (await getSuiteWithChildren(db, req.user!.propertyId, s.id))!;
      const avail = await getSuiteAvailability(db, req.user!.propertyId, s.id, String(checkInDate || ''), String(checkOutDate || ''));
      return { ...suite, children: avail.children, available: avail.available, blockedRooms: avail.blockedRooms };
    }
  ));
  // Extra-bed nightly price (migration 053, base currency; 0 = off)
  // so the booking wizard can show/hide the option without a second call.
  const extraBedPrice = Number(await getSetting(db, req.user!.propertyId, 'extra_bed_price', '0')) || 0;
  res.json({ rooms, suites, extraBedPrice });
});

pmsRouter.get('/reservations/calendar', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const startDate = String(req.query.startDate || formatDateISO());
  const endDate = String(req.query.endDate || startDate);

  const rooms = await db
    .prepare(
      `SELECT r.id, r.room_number, r.status, r.building_id, r.floor_id, r.room_type_id,
              rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en, rt.base_rate,
              b.name_ar AS building_name_ar, f.name_ar AS floor_name_ar,
              su.id AS suite_id, su.name_ar AS suite_name_ar, su.name_en AS suite_name_en,
              su.whole_rate AS suite_whole_rate
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN buildings b ON b.id = r.building_id
       JOIN floors f ON f.id = r.floor_id
       LEFT JOIN suite_rooms sr ON sr.room_id = r.id AND sr.property_id = r.property_id
       LEFT JOIN suites su ON su.id = sr.suite_id AND su.is_active = true
       WHERE r.property_id = ? AND r.is_active = true
       ORDER BY r.room_number ASC`
    )
    .all(pid);

  // Suites for this range: each suite's children, its occupancy status,
  // and any whole-suite booking overlapping the range — so the calendar
  // can group a suite's rooms together and show at a glance whether the
  // suite is fully booked, partially occupied, or free.
  const suites = await Promise.all((await db.prepare('SELECT * FROM suites WHERE property_id = ? AND is_active = true ORDER BY name_ar ASC').all(pid) as Array<{
    id: number; name_ar: string; name_en: string; whole_rate: number;
  }>).map(async (s) => {
    const children = await getSuiteChildren(db, pid, s.id);
    const childIds = new Set(children.map((c) => c.room_id));
    const overlapping = (await db.prepare(
      `SELECT DISTINCT s.booking_id, bk.booking_number, g.full_name_ar, g.full_name,
              MIN(s.check_in_date) AS check_in_date, MAX(s.check_out_date) AS check_out_date
       FROM stays s
       JOIN bookings bk ON bk.id = s.booking_id
       JOIN guests g ON g.id = bk.primary_guest_id
       WHERE s.property_id = ? AND s.suite_id = ? AND bk.suite_mode = 'WHOLE'
         AND s.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date <= ? AND s.check_out_date >= ?
       GROUP BY s.booking_id, bk.booking_number, g.full_name_ar, g.full_name`
    ).all(pid, s.id, endDate, startDate) as Array<Record<string, unknown>>).map((b) => ({
      bookingId: b.booking_id, bookingNumber: b.booking_number,
      guestNameAr: b.full_name_ar, guestName: b.full_name,
      checkInDate: b.check_in_date, checkOutDate: b.check_out_date
    }));
    // Per-child occupancy in this range (any overlapping non-cancelled stay).
    const occupiedChildIds = new Set<number>();
    for (const st of await db.prepare(
      `SELECT room_id FROM stays
       WHERE property_id = ? AND suite_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')
         AND check_in_date <= ? AND check_out_date >= ?`
    ).all(pid, s.id, endDate, startDate) as Array<{ room_id: number }>) occupiedChildIds.add(st.room_id);
    const occupiedCount = children.filter((c) => occupiedChildIds.has(c.room_id)).length;
    const status = occupiedCount === 0 ? 'FREE' : occupiedCount >= children.length ? 'FULL' : 'PARTIAL';
    return {
      id: s.id, nameAr: s.name_ar, nameEn: s.name_en, wholeRate: s.whole_rate,
      children: children.map((c) => ({ roomId: c.room_id, roomNumber: c.room_number, occupied: occupiedChildIds.has(c.room_id) })),
      occupiedCount, totalCount: children.length, status, wholeBookings: overlapping
    };
  }));

  const stays = await db
    .prepare(
      `SELECT s.*, bk.booking_number, bk.booking_group_id, bk.suite_mode, bk.status AS booking_status,
              bk.tentative_deadline_at, g.full_name, g.full_name_ar, g.vip_level,
              g.is_blacklisted, g.blacklist_reason, g.vip_reason,
              su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
       FROM stays s
       JOIN bookings bk ON bk.id = s.booking_id
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN suites su ON su.id = s.suite_id
       WHERE s.property_id = ? AND s.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date <= ? AND s.check_out_date >= ?
       ORDER BY s.check_in_date ASC`
    )
    // Widen the window by a day each side so a stay whose half-day makes
    // its effective range overlap the window is not missed.
    .all(pid, addDaysISO(endDate, 1), addDaysISO(startDate, -1)) as Array<Record<string, unknown>>;

  // Half-day widens the blocked window: expose the effective dates the
  // calendar must render so a half-day stay blocks the neighbouring day.
  const staysWithEffective = stays.map((s) => {
    const { effectiveIn, effectiveOut } = effectiveStayRange({
      check_in_date: String(s.check_in_date),
      check_out_date: String(s.check_out_date),
      half_day_before: Number(s.half_day_before || 0),
      half_day_after: Number(s.half_day_after || 0)
    });
    return { ...s, effectiveCheckInDate: effectiveIn, effectiveCheckOutDate: effectiveOut };
  });

  res.json({ rooms, stays: staysWithEffective, suites, channelBlocks: await db
    .prepare(
      `SELECT cb.*, c.code AS channel_code, c.name_ar AS channel_name_ar, r.room_number
       FROM channel_blocks cb
       JOIN channel_listings cl ON cl.id = cb.channel_listing_id
       JOIN channels c ON c.id = cl.channel_id
       JOIN rooms r ON r.id = cb.room_id
       WHERE cb.property_id = ? AND cb.status IN ('ACTIVE','CONFLICT')
         AND cb.start_date <= ? AND cb.end_date >= ?
       ORDER BY cb.start_date ASC`
    )
    .all(pid, endDate, startDate) });
});

pmsRouter.get('/reservations/groups', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const q = String(req.query.q || '').trim();
  const statusFilter = String(req.query.status || '').trim();
  const where: string[] = ['bg.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (q) {
    where.push("(lower(bg.group_name) LIKE lower(?) ESCAPE '\\' OR lower(bg.group_code) LIKE lower(?) ESCAPE '\\' OR lower(ca.name) LIKE lower(?) ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    params.push(like, like, like);
  }
  if (statusFilter) {
    where.push('bg.status = ?');
    params.push(statusFilter);
  }
  const groups = await db
    .prepare(
      `SELECT bg.*, ca.name AS corporate_name, g.full_name_ar AS leader_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.booking_group_id = bg.id) AS bookings_count,
              (SELECT COUNT(*) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS stays_count,
              (SELECT COALESCE(SUM(s.adults + s.children), 0) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS total_guests,
              (SELECT MIN(s.check_in_date) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS min_check_in,
              (SELECT MAX(s.check_out_date) FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_group_id = bg.id AND s.status != 'CANCELLED') AS max_check_out
       FROM booking_groups bg
       LEFT JOIN corporate_accounts ca ON ca.id = bg.corporate_account_id
       LEFT JOIN guests g ON g.id = bg.leader_guest_id
       WHERE ${where.join(' AND ')} ORDER BY bg.id DESC`
    )
    .all(...params) as Array<Record<string, unknown> & { id: number }>;
  // Group totals are expressed in the BASE currency. The old query
  // summed stay totals (each in its booking's currency) 1:1 with
  // payments.amount (base currency) — a USD group of 6,048 due with a
  // 6,045 EGP payment showed 3 remaining instead of ~5,922 USD. Sum
  // each booking's own financial summary (total and net collected, in
  // the booking currency) and convert each to base at the latest
  // stored rate before adding — never add across currencies.
  const base = await getBaseCurrency(db, pid);
  const enriched = await Promise.all(groups.map(async (g) => {
    // Keep the stored lifecycle status truthful: it used to never be
    // written at all, so a group stayed ACTIVE forever. Sync from the
    // bookings on read (only writes when the derived status changed).
    const derived = await syncGroupStatus(db, g.id);
    const bookings = await db
      .prepare('SELECT id, currency FROM bookings WHERE property_id = ? AND booking_group_id = ?')
      .all(pid, g.id) as Array<{ id: number; currency: string }>;
    // Group totals in the BASE currency. A booking in a currency with
    // NO stored rate is EXCLUDED from both totals (never added 1:1)
    // and its currency is flagged, so the group never shows a wrong
    // converted total. Pending-approval money and overpayment are
    // reported as their own figures: pending NEVER reduces the due,
    // and overpayment is shown, never netted silently (P1-11).
    const fins = await Promise.all(bookings.map(async (b) => ({ fin: await getBookingFinancialSummary(db, b.id), currency: String(b.currency || base) })));
    const totalConv = await sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.totalAmount, currency: x.currency })));
    const paidConv = await sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.netCollected, currency: x.currency })));
    const dueConv = await sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.balanceDue, currency: x.currency })));
    const pendingConv = await sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.pendingApprovalAmount, currency: x.currency })));
    const overConv = await sumInBaseCurrency(db, pid, fins.map((x) => ({ amount: x.fin.overpayment, currency: x.currency })));
    const fxUnconvertedCurrencies = [...new Set([...totalConv.unconvertedCurrencies, ...paidConv.unconvertedCurrencies])].sort();
    return {
      ...g,
      status: derived,
      total_amount: totalConv.total,
      paid_amount: paidConv.total,
      due_amount: dueConv.total,
      pending_amount: pendingConv.total,
      overpayment_amount: overConv.total,
      totals_currency: base,
      fx_unconverted: fxUnconvertedCurrencies.length > 0 ? 1 : 0,
      fx_unconverted_currencies: fxUnconvertedCurrencies
    };
  }));
  res.json({ groups: enriched });
});

pmsRouter.get('/reservations/groups/:id', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const groupId = Number(req.params.id);
  const group = await db
    .prepare(
      `SELECT bg.*, ca.name AS corporate_name, g.full_name_ar AS leader_name
       FROM booking_groups bg
       LEFT JOIN corporate_accounts ca ON ca.id = bg.corporate_account_id
       LEFT JOIN guests g ON g.id = bg.leader_guest_id
       WHERE bg.id = ? AND bg.property_id = ?`
    )
    .get(groupId, pid);
  if (!group) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Group not found' });
    return;
  }
  const bookings = await db
    .prepare(
      `SELECT bk.*, g.full_name, g.full_name_ar, g.phone, bs.name_ar AS source_name_ar, bs.name_en AS source_name_en
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ?
       ORDER BY bk.id DESC`
    )
    .all(pid, groupId) as Array<{ id: number }>;
  const enriched = await Promise.all(bookings.map(async (b) => {
    const stays = await db
      .prepare(
        `SELECT s.*, r.room_number, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
                su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
         FROM stays s JOIN rooms r ON r.id = s.room_id JOIN room_types rt ON rt.id = s.room_type_id
         LEFT JOIN suites su ON su.id = s.suite_id
         WHERE s.booking_id = ? ORDER BY s.id ASC`
      )
      .all(b.id);
    const financials = await getBookingFinancialSummary(db, b.id);
    return { ...b, stays, financials };
  }));
  // The group folio: one balance for the whole group (sum of the
  // bookings' summaries, FX-safe, pending shown separately) + the
  // master payment history (each group payment with its per-booking
  // allocations). The stored status is synced from the bookings.
  const summary = await getGroupFinancialSummary(db, pid, groupId);
  await syncGroupStatus(db, groupId);
  const groupPayments = await db
    .prepare(
      `SELECT gp.*, u.full_name AS recorded_by_name, cc.name_ar AS container_name_ar
       FROM group_payments gp
       LEFT JOIN users u ON u.id = gp.recorded_by
       LEFT JOIN cash_containers cc ON cc.id = gp.container_id
       WHERE gp.property_id = ? AND gp.group_id = ? ORDER BY gp.id DESC`
    )
    .all(pid, groupId) as Array<Record<string, unknown> & { id: number }>;
  const paymentsWithAllocations = await Promise.all(groupPayments.map(async (gp) => ({
    ...gp,
    allocations: await db
      .prepare(
        `SELECT a.*, bk.booking_number, p.payment_number
         FROM group_payment_allocations a
         JOIN bookings bk ON bk.id = a.booking_id
         JOIN payments p ON p.id = a.payment_id
         WHERE a.group_payment_id = ? ORDER BY a.id ASC`
      )
      .all(gp.id)
  })));
  res.json({ group: { ...group, status: summary.derivedStatus }, bookings: enriched, summary, groupPayments: paymentsWithAllocations });
});

pmsRouter.post('/reservations/groups', requireAuth, requirePermission('reservations.create'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { groupName, corporateAccountId, leaderGuestId, contactPhone, contactEmail, notes } = req.body || {};
  if (!groupName) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'groupName is required' });
    return;
  }
  const code = await nextSequenceNumber(db, 'booking_groups', 'group_code', 'GRP', pid);
  const r = await db
    .prepare(
      `INSERT INTO booking_groups (property_id, group_code, group_name, corporate_account_id, leader_guest_id, contact_phone, contact_email, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(pid, code, groupName, corporateAccountId ?? null, leaderGuestId ?? null, contactPhone || '', contactEmail || '', notes || '', req.user!.id);
  res.status(201).json({ id: Number(r.lastInsertRowid), groupCode: code });
});

// ===== GROUP OPERATIONS (Track 1 P1) =====
// Edit the master record (rename, corporate, leader, contact, notes).
// The status lifecycle is derived from the bookings (syncGroupStatus),
// never typed in by hand.
pmsRouter.patch('/reservations/groups/:id', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const groupId = Number(req.params.id);
  const group = await db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, pid);
  if (!group) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Group not found' });
    return;
  }
  const b = req.body || {};
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  // A key present in the body is set (null clears); an absent key is untouched.
  const put = (col: string, value: string | number | null | undefined) => {
    if (value !== undefined) {
      sets.push(`${col} = ?`);
      params.push(value);
    }
  };
  put('group_name', typeof b.groupName === 'string' && b.groupName.trim() ? b.groupName.trim() : undefined);
  put('corporate_account_id', b.corporateAccountId === undefined ? undefined : b.corporateAccountId === null ? null : Number(b.corporateAccountId));
  put('leader_guest_id', b.leaderGuestId === undefined ? undefined : b.leaderGuestId === null ? null : Number(b.leaderGuestId));
  put('contact_phone', b.contactPhone);
  put('contact_email', b.contactEmail);
  put('notes', b.notes);
  if (sets.length === 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Nothing to update' });
    return;
  }
  sets.push('updated_at = ?');
  params.push(nowSql());
  await db.prepare(`UPDATE booking_groups SET ${sets.join(', ')} WHERE id = ?`).run(...params, groupId);
  await writeArabicAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'GROUP_UPDATED',
    entityType: 'GROUP',
    entityId: groupId,
    entityLabel: `GRP-${groupId}`,
    messageAr: 'تم تعديل بيانات المجموعة',
    after: b
  });
  res.json({ ok: true, id: groupId });
});

// Bulk check-in / check-out for a whole group — one action for all its
// rooms. Per-stay guards (dirty-room gate, balance block on check-out)
// still apply per stay; the response lists what moved and what failed,
// with the reason, per room. (Check-in is not gated on the deposit —
// owner decision 2026-12-03.)
pmsRouter.post('/reservations/groups/:id/check-in', requireAuth, requirePermission('frontdesk.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await bulkGroupCheckIn(db, req.user!.propertyId, Number(req.params.id), req.user!);
  res.json({ ok: true, ...out });
});

pmsRouter.post('/reservations/groups/:id/check-out', requireAuth, requirePermission('frontdesk.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await bulkGroupCheckOut(db, req.user!.propertyId, Number(req.params.id), req.user!);
  res.json({ ok: true, ...out });
});

// Cancel a whole group (every CONFIRMED stay, policy fee each). A guest
// who is already checked in is skipped, never cancelled by a group action.
pmsRouter.post('/reservations/groups/:id/cancel', requireAuth, requirePermission('reservations.cancel'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await cancelGroup(db, req.user!.propertyId, Number(req.params.id), req.user!, (req.body || {}).reason || 'Group cancelled');
  res.json({ ok: true, ...out });
});

// Group payment (settle the master): ONE payment from the group leader
// that the server splits across the group's bookings, oldest arrival
// first, each split recorded as a normal per-booking payment (same
// approval flow, same container rule, same frozen FX). The amount is in
// the BASE currency (the group folio is base-denominated); each booking's
// share is converted to its own currency at the STORED rate — never 1:1.
// A booking with no stored rate is skipped and reported, never guessed.
// Overpaying the group due is refused, naming the due.
pmsRouter.post('/reservations/groups/:id/pay', requireAuth, requirePermission('payments.record'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const groupId = Number(req.params.id);
  const b = req.body || {};
  const summary = await getGroupFinancialSummary(db, pid, groupId);
  const base = summary.baseCurrency;
  const amountBase = parseStrictMoney(b.amountBase ?? b.amount);
  if (amountBase === null) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'مبلغ الدفعة الجماعية يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط' });
    return;
  }
  if (amountBase > summary.totalsBase.guestDue + 0.01) {
    res.status(409).json({
      error: 'GROUP_PAYMENT_EXCEEDS_DUE',
      message: `الدفعة الجماعية ${amountBase} ${base} أكبر من مستحق المجموعة ${summary.totalsBase.guestDue} ${base} — ادفع المستحق فقط`,
      due: summary.totalsBase.guestDue,
      currency: base
    });
    return;
  }
  const containerId = b.containerId ? Number(b.containerId) : null;
  if (!containerId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اختر الحاوية أولاً — الدفع بيتم من حاوية، مش من خزنة مباشرة.' });
    return;
  }
  const target = await resolveCashTarget(db, pid, { containerId });
  if (!target) {
    res.status(404).json({ error: 'CASH_BOX_NOT_FOUND', message: 'الحاوية المختارة غير موجودة — اختر حاوية تانية.' });
    return;
  }
  const staleRateConfirmed = Boolean(b.staleRateConfirmed);
  // Allocation plan (stored rates only): oldest arrival first.
  let remaining = amountBase;
  const plan: Array<{ line: (typeof summary.bookings)[number]; allocBase: number; allocBooking: number }> = [];
  const skipped: Array<{ bookingNumber: string; currency: string; reason: string }> = [];
  for (const line of summary.bookings) {
    if (remaining <= 0.005) break;
    // Guest view: a booking whose due is already covered by pending
    // payments owes nothing more — never allocate a new payment to it.
    if (line.guestDue <= 0.005) continue;
    const dueConv = await sumInBaseCurrency(db, pid, [{ amount: line.guestDue, currency: line.currency }]);
    if (dueConv.unconvertedCurrencies.length > 0) {
      skipped.push({ bookingNumber: line.bookingNumber, currency: line.currency, reason: 'NO_FX_RATE' });
      continue;
    }
    const allocBase = Math.min(remaining, roundMoney(dueConv.total));
    if (allocBase <= 0.005) continue;
    const rate = await storedRateOrNull(db, pid, base, line.currency);
    if (rate === null) {
      skipped.push({ bookingNumber: line.bookingNumber, currency: line.currency, reason: 'NO_FX_RATE' });
      continue;
    }
    let allocBooking = roundMoney(allocBase * rate);
    if (allocBooking > line.guestDue) allocBooking = roundMoney(line.guestDue);
    if (allocBooking <= 0.005) continue;
    plan.push({ line, allocBase, allocBooking });
    remaining = roundMoney(remaining - allocBase);
  }
  if (plan.length === 0) {
    res.status(409).json({
      error: 'GROUP_PAYMENT_NOT_ALLOCATED',
      message: 'تعذر توزيع الدفعة — لا يوجد سعر صرف محفوظ لعملات الحجوزات المستحقة',
      skipped
    });
    return;
  }
  // Resolve FX for every split BEFORE the transaction (live fetch is async).
  const resolved: Array<{ planItem: (typeof plan)[number]; fx: Awaited<ReturnType<typeof resolvePaymentFx>> }> = [];
  for (const planItem of plan) {
    const fx = await resolvePaymentFx(db, pid, req.user!, {
      currency: planItem.line.currency,
      originalAmount: planItem.allocBooking,
      bookingId: planItem.line.bookingId,
      staleRateConfirmed
    });
    resolved.push({ planItem, fx });
  }
  await runIdempotent(req, res, async (txDb) => {
    const paymentNumber = await nextSequenceNumber(txDb, 'group_payments', 'payment_number', 'GRP-PAY', pid);
    const allocations: Array<{ bookingNumber: string; paymentNumber: string; amountBase: number; amountBookingCurrency: number; bookingCurrency: string }> = [];
    let totalBase = 0;
    const createdPayments: Array<{ paymentId: number; bookingId: number; amountBase: number; amountBookingCurrency: number; bookingCurrency: string }> = [];
    for (const { planItem, fx } of resolved) {
      const guestRow = await txDb.prepare('SELECT primary_guest_id FROM bookings WHERE id = ?').get(planItem.line.bookingId) as { primary_guest_id: number } | undefined;
      const created = await createPaymentRecord(txDb, {
        propertyId: pid,
        user: req.user!,
        body: {
          bookingId: planItem.line.bookingId,
          stayId: planItem.line.rooms[0]?.stayId ?? null,
          guestId: guestRow?.primary_guest_id ?? null,
          containerId,
          paymentMethod: b.paymentMethod || 'CASH',
          gatewayReference: b.gatewayReference || '',
          proofPhotoPath: b.proofPhotoPath || '',
          notes: `دفعة جماعية للمجموعة ${summary.groupCode}${b.notes ? ` — ${String(b.notes)}` : ''}`
        },
        fx
      });
      createdPayments.push({
        paymentId: created.paymentId,
        bookingId: planItem.line.bookingId,
        amountBase: created.accountingAmount,
        amountBookingCurrency: created.bookingAmount,
        bookingCurrency: created.bookingCurrency
      });
      totalBase = roundMoney(totalBase + created.accountingAmount);
      allocations.push({
        bookingNumber: planItem.line.bookingNumber,
        paymentNumber: created.paymentNumber,
        amountBase: created.accountingAmount,
        amountBookingCurrency: created.bookingAmount,
        bookingCurrency: created.bookingCurrency
      });
    }
    const gpId = Number(
      (await txDb
        .prepare(
          `INSERT INTO group_payments (property_id, group_id, payment_number, total_base, currency, container_id, payment_method, gateway_reference, notes, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(pid, groupId, paymentNumber, totalBase, base, containerId, b.paymentMethod || 'CASH', b.gatewayReference || '', b.notes || '', req.user!.id)).lastInsertRowid
    );
    for (const cp of createdPayments) {
      await txDb
        .prepare(
          `INSERT INTO group_payment_allocations (group_payment_id, payment_id, booking_id, amount_base, amount_booking_currency, booking_currency)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(gpId, cp.paymentId, cp.bookingId, cp.amountBase, cp.amountBookingCurrency, cp.bookingCurrency);
    }
    await writeArabicAuditLog(txDb, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'GROUP_PAYMENT_RECORDED',
      entityType: 'GROUP',
      entityId: groupId,
      entityLabel: summary.groupCode,
      messageAr: `تم تسجيل دفعة جماعية ${paymentNumber} بقيمة ${totalBase} ${base} للمجموعة ${summary.groupCode} — موزعة على ${allocations.length} حجوزات — بانتظار الاعتماد`,
      after: { paymentNumber, totalBase, currency: base, allocations }
    });
    const after = await getGroupFinancialSummary(txDb, pid, groupId);
    return {
      statusCode: 201,
      body: {
        ok: true,
        groupPaymentId: gpId,
        paymentNumber,
        totalBase,
        currency: base,
        allocations,
        skipped,
        dueAfter: after.totalsBase.guestDue,
        pendingAfter: after.totalsBase.pending
      }
    };
  });
});

// Quick Group Booking: create the group (or use an existing one) AND its
// rooms in one flow — "6 rooms, 3 nights, one rate". One booking with one
// stay per room, all under the new/existing group, leader as the primary
// guest. Rooms are picked from live availability (first N free rooms of
// the type); if fewer are free the request is refused naming the count.
pmsRouter.post('/reservations/groups/quick-booking', requireAuth, requirePermission('reservations.create'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const roomsCount = Number(b.roomsCount || 0);
  if (!b.leaderGuestId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'leaderGuestId is required' });
    return;
  }
  if (!b.roomTypeId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'roomTypeId is required' });
    return;
  }
  if (!(roomsCount >= 1 && roomsCount <= 20)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'عدد الغرف يجب أن يكون بين 1 و 20.' });
    return;
  }
  const checkInDate = String(b.checkInDate || '');
  const checkOutDate = String(b.checkOutDate || '');
  if (!checkInDate || !checkOutDate) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'حدّد تاريخ الوصول وتاريخ المغادرة أولاً.' });
    return;
  }
  const guest = await db.prepare('SELECT id FROM guests WHERE id = ? AND property_id = ?').get(Number(b.leaderGuestId), pid);
  if (!guest) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'النزيل الرئيسي غير موجود — ابحث عنه أو أنشئ ملف نزيل جديد.' });
    return;
  }
  const available = await getAvailableRooms(db, pid, checkInDate, checkOutDate, Number(b.roomTypeId));
  if (available.length < roomsCount) {
    res.status(409).json({
      error: 'ROOMS_NOT_AVAILABLE',
      message: `المتاح من هذا النوع ${available.length} غرفة فقط من ${checkInDate} إلى ${checkOutDate} — والمطلوب ${roomsCount}. قلّل عدد الغرف أو غيّر التواريخ.`,
      available: available.length,
      requested: roomsCount
    });
    return;
  }
  const fxRate = await resolveBookingFxRate(db, pid, b.currency, Boolean(b.staleRateConfirmed));
  await runIdempotent(req, res, async (txDb) => {
    let groupId = b.groupId ? Number(b.groupId) : null;
    let groupCode = '';
    if (groupId) {
      const g = await txDb.prepare('SELECT group_code FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, pid) as { group_code: string } | undefined;
      if (!g) throw new ReservationError('GROUP_NOT_FOUND', 'Group not found', 404);
      groupCode = g.group_code;
    } else {
      const groupName = String(b.groupName || '').trim();
      if (!groupName) throw new ReservationError('GROUP_NAME_REQUIRED', 'اسم المجموعة مطلوب عند إنشاء مجموعة جديدة.', 400);
      groupCode = await nextSequenceNumber(txDb, 'booking_groups', 'group_code', 'GRP', pid);
      groupId = Number(
        (await txDb
          .prepare(
            `INSERT INTO booking_groups (property_id, group_code, group_name, corporate_account_id, leader_guest_id, contact_phone, contact_email, notes, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(pid, groupCode, groupName, b.corporateAccountId ? Number(b.corporateAccountId) : null, Number(b.leaderGuestId), b.contactPhone || '', b.contactEmail || '', b.notes || '', req.user!.id)).lastInsertRowid
      );
    }
    const rooms = available.slice(0, roomsCount) as Array<{ id: number; room_number: string }>;
    const nightlyRate = b.nightlyRate !== undefined && b.nightlyRate !== null && b.nightlyRate !== '' ? Number(b.nightlyRate) : undefined;
    const currency = (b.currency || await getBaseCurrency(txDb, pid)).toUpperCase();
    // Create-time rate gate (addendum 2, nightly only — quick-booking
    // has no total field): below-standard rooms are created at the
    // standard rate and wait for approval. SYSTEM_ADMIN is direct.
    const quickStays: Array<Record<string, unknown>> = rooms.map((r) => ({
      roomId: r.id,
      checkInDate,
      checkOutDate,
      ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
      adults: Number(b.adults || 2),
      children: Number(b.children || 0),
      nightlyRateOverride: nightlyRate
    }));
    const quickCuts =
      req.user!.roleCode === 'SYSTEM_ADMIN'
        ? []
        : await computeCreateRateCuts(txDb, pid, {
            stays: quickStays,
            ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
            taxExempt: true,
            fxRate,
            channelId: null,
            halfDayMode: 'NONE',
            suiteMode: 'NONE'
          });
    const quickCutIndexes = new Set(quickCuts.map((c) => c.inputIndex));
    const effectiveQuickStays = quickStays.map((s, i) => {
      if (!quickCutIndexes.has(i)) return s;
      const { nightlyRateOverride: _removed, ...rest } = s;
      return rest;
    });
    const out = await createBooking(txDb, {
      propertyId: pid,
      primaryGuestId: Number(b.leaderGuestId),
      bookingGroupId: groupId,
      bookingSourceId: b.bookingSourceId ? Number(b.bookingSourceId) : null,
      corporateAccountId: b.corporateAccountId ? Number(b.corporateAccountId) : null,
      ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
      currency,
      discountType: 'NONE',
      discountValue: 0,
      taxExempt: true,
      status: b.status,
      notes: b.notes || '',
      fxRate,
      stays: effectiveQuickStays as unknown as Parameters<typeof createBooking>[1]['stays'],
      user: req.user!
    });
    const reason = String(b.reason || '').trim() || 'خفض سعر الليلة عند إنشاء الحجز — بانتظار اعتماد المدير';
    const rateApprovals = await createRateApprovalsForCuts(txDb, pid, {
      bookingId: out.bookingId,
      bookingNumber: out.bookingNumber,
      currency,
      fxRate,
      taxExempt: true,
      discountType: 'NONE',
      discountValue: 0,
      reason,
      requestedBy: req.user!.id,
      requesterName: req.user!.fullName || req.user!.username,
      bookingChannelId: null,
      suiteMode: 'NONE',
      cuts: quickCuts,
      createdStays: out.stays as Array<{ id?: number; roomNumber?: string }>
    });
    const financials = await getBookingFinancialSummary(txDb, out.bookingId);
    const balance = await bookingBalanceBlock(txDb, out.bookingId, currency);
    return {
      statusCode: 201,
      body: {
        ok: true,
        groupId,
        groupCode,
        bookingId: out.bookingId,
        bookingNumber: out.bookingNumber,
        rooms: rooms.map((r) => r.room_number),
        financials,
        balance,
        ...(rateApprovals.length > 0
          ? { approvalRequired: true, rateApprovals, message: 'تم إنشاء الحجز بالسعر الأساسي. خفض السعر بانتظار اعتماد المدير — سيُطبَّق على هذا الحجز فقط عند الاعتماد' }
          : {})
      }
    };
  });
});

/**
 * Speed batch B: batched twin of enrichBookingPayload for a page of
 * bookings — channel badges, pending rate requests, settlement lines
 * and daily schedules for the whole page in a few queries (the old
 * list ran ~12 queries per booking). Same payload shape.
 */
async function enrichBookingPayloads(
  db: ReturnType<typeof getDb>,
  pid: number,
  rows: Array<{ booking: Record<string, unknown>; stays: Array<Record<string, unknown>>; financials: Awaited<ReturnType<typeof getBookingFinancialSummary>> }>
) {
  const bookingIds = rows.map((r) => Number(r.booking.id));
  const badges = await getBookingChannelBadges(db, pid, bookingIds);
  const pendingByBooking = new Map<number, Array<Record<string, unknown>>>();
  const receivedByStay = new Map<number, number>();
  if (bookingIds.length > 0) {
    const ph = bookingIds.map(() => '?').join(',');
    const pendingRows = await db
      .prepare(
        `SELECT booking_id, request_number, entity_id AS stay_id, amount, currency, requested_at
         FROM approval_requests
         WHERE property_id = ? AND booking_id IN (${ph}) AND operation_type = 'RATE_OVERRIDE' AND status = 'PENDING_APPROVAL'
         ORDER BY id ASC`
      )
      .all(pid, ...bookingIds) as Array<Record<string, unknown>>;
    for (const r of pendingRows) {
      const { booking_id, ...rest } = r;
      const list = pendingByBooking.get(Number(booking_id)) || [];
      list.push(rest);
      pendingByBooking.set(Number(booking_id), list);
    }
    const stayIds = rows.flatMap((r) => r.stays.map((s) => Number(s.id)));
    if (stayIds.length > 0) {
      const receivedRows = await db
        .prepare(
          `SELECT stay_id, COALESCE(SUM(received), 0) AS received
           FROM channel_settlement_lines WHERE stay_id IN (${stayIds.map(() => '?').join(',')}) GROUP BY stay_id`
        )
        .all(...stayIds) as Array<{ stay_id: number; received: number }>;
      for (const r of receivedRows) receivedByStay.set(Number(r.stay_id), roundMoney(Number(r.received || 0)));
    }
  }
  return rows.map(({ booking, stays, financials: fin }) => {
    const bookingId = Number(booking.id);
    const badge = badges.get(bookingId) || { channel: null, stays: {} };
    const enrichedStays = stays.map((st) => {
      const b = badge.stays[Number(st.id)];
      return {
        ...st,
        capacity: Number(st.max_adults || 0) + Number(st.max_children || 0),
        effective_capacity: effectiveCapacity(Number(st.max_adults || 0), Number(st.max_children || 0), Number(st.extra_beds || 0)),
        channel_nightly_rate: b?.channelNightlyRate ?? null,
        direct_nightly_rate: b?.directNightlyRate ?? null,
        settlement_status: b?.settlementStatus ?? null,
        channel_received: b?.channelReceived ?? 0,
        channel_outstanding: b?.channelOutstanding ?? 0
      };
    });
    const dailySchedule = buildDailySchedule({
      stays: stays
        .filter((s) => s.status !== 'CANCELLED' && s.status !== 'NO_SHOW')
        .slice()
        .sort((a, b) => String(a.check_in_date).localeCompare(String(b.check_in_date)) || Number(a.id) - Number(b.id))
        .map((s) => ({
          stayId: Number(s.id),
          roomNumber: String(s.room_number || ''),
          checkInDate: String(s.check_in_date),
          checkOutDate: String(s.check_out_date),
          totalRoomAmount: Number(s.total_room_amount || 0),
          halfDayAmount: Number(s.half_day_amount || 0),
          extraBedAmount: Number(s.extra_bed_amount || 0),
          halfDayBefore: Boolean(s.half_day_before),
          halfDayAfter: Boolean(s.half_day_after),
          collectionMode: String(s.collection_mode || ''),
          extensionOfStayId: (s.extension_of_stay_id as number | null) ?? null,
          channelId: (booking.channel_id as number | null) ?? null,
          channelCommissionRate: Number(s.channel_commission_rate || 0)
        })),
      paymentSchedule: normalizePaymentSchedule(String(booking.payment_schedule || '')),
      discountAmount: fin.discountAmount,
      discountBase: roundMoney(Math.max(fin.grossTotal - fin.cancellationFeeTotal, 0)),
      currency: String(booking.currency || fin.currency),
      approvedPaid: roundMoney(fin.netCollected + fin.creditSpendApproved),
      pendingPaid: roundMoney(fin.pendingApprovalAmount + fin.creditSpendPending),
      channelReceivedByStay: receivedByStay
    });
    return {
      channel: badge.channel,
      pendingRateRequests: pendingByBooking.get(bookingId) || [],
      dailySchedule,
      stays: enrichedStays
    };
  });
}

pmsRouter.get('/reservations/bookings', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = req.query.status ? String(req.query.status) : '';
  // QA 2026-12-25: escape LIKE wildcards in the bookings search.
  const q = req.query.q ? `%${escapeLike(String(req.query.q).trim())}%` : '';
  // Speed batch B: TRUE server pagination. Default page = 25 enriched
  // bookings (was: limit=200 enriched, page ignored — 416KB). The old
  // `limit` param still works for archive/dropdown callers (cap 200);
  // page/perPage is the reservations list contract. Summary/KPI/
  // channel/payment/quick filters + sort also run server-side now, so
  // a page is never a filtered slice of a bigger download.
  const perPageRaw = req.query.perPage ?? req.query.limit ?? 25;
  const perPage = Math.min(200, Math.max(1, Math.floor(Number(perPageRaw)) || 25));
  const today = formatDateISO();
  const summaryFilter = String(req.query.summary || '').toUpperCase();
  const kpiFilter = String(req.query.kpi || '').toUpperCase();
  const channelFilter = String(req.query.channel || '').toUpperCase();
  const paymentFilter = String(req.query.payment || '').toUpperCase();
  const quickFilter = String(req.query.quick || '').toUpperCase();
  const sortBy = String(req.query.sort || 'created_desc');

  const where: string[] = ['bk.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (status) {
    where.push('bk.status = ?');
    params.push(status);
  }
  if (q) {
    where.push("(lower(bk.booking_number) LIKE lower(?) ESCAPE '\\' OR lower(g.full_name) LIKE lower(?) ESCAPE '\\' OR lower(g.full_name_ar) LIKE lower(?) ESCAPE '\\' OR lower(g.phone) LIKE lower(?) ESCAPE '\\' OR EXISTS (SELECT 1 FROM stays sq JOIN rooms rq ON rq.id = sq.room_id WHERE sq.booking_id = bk.id AND lower(rq.room_number) LIKE lower(?) ESCAPE '\\'))");
    params.push(q, q, q, q, q);
  }
  if (req.query.sourceId) {
    where.push('bk.booking_source_id = ?');
    params.push(Number(req.query.sourceId));
  }
  if (req.query.roomTypeId) {
    where.push('EXISTS (SELECT 1 FROM stays st WHERE st.booking_id = bk.id AND st.room_type_id = ?)');
    params.push(Number(req.query.roomTypeId));
  }
  if (req.query.paymentMethod) {
    where.push('EXISTS (SELECT 1 FROM payments pm WHERE pm.booking_id = bk.id AND pm.payment_method = ?)');
    params.push(String(req.query.paymentMethod));
  }
  if (req.query.dateFrom) {
    where.push('EXISTS (SELECT 1 FROM stays sd WHERE sd.booking_id = bk.id AND sd.check_out_date >= ?)');
    params.push(String(req.query.dateFrom));
  }
  if (req.query.dateTo) {
    where.push('EXISTS (SELECT 1 FROM stays sd2 WHERE sd2.booking_id = bk.id AND sd2.check_in_date <= ?)');
    params.push(String(req.query.dateTo));
  }
  const baseWhere = where.join(' AND ');
  const fromSql = `FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN booking_groups bg ON bg.id = bk.booking_group_id
       LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
       LEFT JOIN channels ch ON ch.id = bk.channel_id`;

  // Summary-card counts + channel options over the base-filtered set
  // (same predicates the client filters used — bookingSummary.ts /
  // reservationFilters.ts), computed in SQL aggregates.
  const summaryCountsRow = await db
    .prepare(
      `SELECT COUNT(*) AS all_count,
         COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN') THEN 1 ELSE 0 END), 0) AS current_count,
         COALESCE(SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN')
                            AND EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CONFIRMED') THEN 1 ELSE 0 END), 0) AS upcoming_count,
         COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id)
                            AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status NOT IN ('CHECKED_OUT','CANCELLED','NO_SHOW')) THEN 1 ELSE 0 END), 0) AS finished_count,
         COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN' AND s.check_out_date = ?) THEN 1 ELSE 0 END), 0) AS checkout_today_count
       ${fromSql} WHERE ${baseWhere}`
    )
    .get(today, ...params) as Record<string, number>;
  const summaryCounts = {
    ALL: Number(summaryCountsRow.all_count || 0),
    CURRENT: Number(summaryCountsRow.current_count || 0),
    UPCOMING: Number(summaryCountsRow.upcoming_count || 0),
    FINISHED: Number(summaryCountsRow.finished_count || 0),
    CHECKOUT_TODAY: Number(summaryCountsRow.checkout_today_count || 0)
  };
  const channelKeyExpr = `(CASE
      WHEN COALESCE(ch.code, '') != '' THEN UPPER(ch.code)
      WHEN lower(COALESCE(ch.name_ar, '') || ' ' || COALESCE(ch.name_en, '') || ' ' || COALESCE(bs.name_ar, '') || ' ' || COALESCE(bs.name_en, '')) LIKE '%booking%'
        OR (COALESCE(ch.name_ar, '') || COALESCE(bs.name_ar, '')) LIKE '%بوكينج%' THEN 'BOOKING_COM'
      WHEN lower(COALESCE(ch.name_ar, '') || ' ' || COALESCE(ch.name_en, '') || ' ' || COALESCE(bs.name_ar, '') || ' ' || COALESCE(bs.name_en, '')) LIKE '%airbnb%'
        OR (COALESCE(ch.name_ar, '') || COALESCE(bs.name_ar, '')) LIKE '%إير بي%' THEN 'AIRBNB'
      WHEN bk.channel_id IS NOT NULL THEN 'OTHER'
      ELSE 'DIRECT' END)`;
  const channelOptionRows = await db
    .prepare(
      `SELECT ${channelKeyExpr} AS channel_key, COUNT(*) AS c,
              MAX(ch.name_ar) AS ch_name_ar, MAX(ch.name_en) AS ch_name_en,
              MAX(bs.name_ar) AS bs_name_ar, MAX(bs.name_en) AS bs_name_en
       ${fromSql} WHERE ${baseWhere} GROUP BY channel_key ORDER BY c DESC`
    )
    .all(...params) as Array<Record<string, unknown>>;
  const channelOptions = channelOptionRows.map((r) => {
    const key = String(r.channel_key);
    return {
      key,
      labelAr: key === 'DIRECT' ? 'مباشر' : key === 'OTHER' ? 'قناة أخرى' : String(r.ch_name_ar || r.bs_name_ar || key),
      labelEn: key === 'DIRECT' ? 'Direct' : key === 'OTHER' ? 'Other channel' : String(r.ch_name_en || r.bs_name_en || key),
      count: Number(r.c || 0)
    };
  });

  // Scope filters (summary / KPI / channel) as SQL predicates.
  const scopeWhere: string[] = [];
  const scopeParams: Array<string | number> = [];
  if (summaryFilter === 'CURRENT') scopeWhere.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN')`);
  else if (summaryFilter === 'UPCOMING') scopeWhere.push(`NOT EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN') AND EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CONFIRMED')`);
  else if (summaryFilter === 'FINISHED') scopeWhere.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id) AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status NOT IN ('CHECKED_OUT','CANCELLED','NO_SHOW'))`);
  else if (summaryFilter === 'CHECKOUT_TODAY') { scopeWhere.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN' AND s.check_out_date = ?)`); scopeParams.push(today); }
  if (kpiFilter === 'ARRIVALS') { scopeWhere.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.check_in_date = ? AND s.status = 'CONFIRMED')`); scopeParams.push(today); }
  else if (kpiFilter === 'DEPARTURES') { scopeWhere.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.check_out_date = ? AND s.status = 'CHECKED_IN')`); scopeParams.push(today); }
  else if (kpiFilter === 'INHOUSE') scopeWhere.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN')`);
  if (channelFilter) { scopeWhere.push(`${channelKeyExpr} = ?`); scopeParams.push(channelFilter); }
  const scopedWhere = baseWhere + (scopeWhere.length ? ` AND ${scopeWhere.join(' AND ')}` : '');
  const scopedParams = [...params, ...scopeParams];

  const firstStayIn = `(SELECT s.check_in_date FROM stays s WHERE s.booking_id = bk.id ORDER BY s.id ASC LIMIT 1)`;
  const firstStayOut = `(SELECT s.check_out_date FROM stays s WHERE s.booking_id = bk.id ORDER BY s.id ASC LIMIT 1)`;
  const orderSql =
    sortBy === 'checkin_asc' ? `COALESCE(${firstStayIn}, '9999') ASC, bk.id DESC`
    : sortBy === 'checkout_asc' ? `COALESCE(${firstStayOut}, '9999') ASC, bk.id DESC`
    : sortBy === 'status' ? `bk.status ASC, bk.id DESC`
    : sortBy === 'smart' ? `(CASE
        WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CONFIRMED' AND s.check_in_date = ?) THEN 0
        WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN') THEN 1
        WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CONFIRMED') THEN 2
        ELSE 3 END) ASC,
        (CASE WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN')
              THEN COALESCE(${firstStayOut}, '9999')
              WHEN EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CONFIRMED')
              THEN COALESCE(${firstStayIn}, '9999') ELSE '' END) ASC,
        COALESCE(${firstStayOut}, '') DESC, bk.id DESC`
    : `bk.id DESC`;
  const orderParams: Array<string | number> = sortBy === 'smart' ? [today] : [];

  // Payment/quick/due-sort need guestDue per candidate: light ids +
  // batched financials (grouped queries), never per-booking loops.
  const needsFinancialFilter = Boolean(paymentFilter || quickFilter || sortBy === 'due_desc');
  let total: number;
  let pageIds: number[];
  const requestedPage = Math.max(1, Math.floor(Number(req.query.page ?? 1)) || 1);
  if (needsFinancialFilter) {
    const candidateRows = await db
      .prepare(`SELECT bk.id, bk.pay_later ${fromSql} WHERE ${scopedWhere} ORDER BY ${orderSql}`)
      .all(...scopedParams, ...orderParams) as Array<{ id: number; pay_later: number }>;
    const fins = await getBookingFinancialSummaries(db, candidateRows.map((r) => Number(r.id)));
    const EPS = 0.01;
    let filtered = candidateRows.filter((r) => {
      const fin = fins.get(Number(r.id));
      const due = fin?.guestDue ?? 0;
      const pending = Math.max(0, fin?.pendingApprovalAmount || 0);
      if (paymentFilter === 'DUE' && !(due > EPS)) return false;
      if (paymentFilter === 'PENDING' && !(due <= EPS && pending > EPS)) return false;
      if (paymentFilter === 'PAID' && !(due <= EPS && pending <= EPS)) return false;
      if (quickFilter === 'DUE' && !(due > EPS)) return false;
      if (quickFilter === 'PENDING' && !(pending > EPS)) return false;
      if (quickFilter === 'ATTENTION' && !(due > EPS || pending > EPS || Number(r.pay_later || 0) === 1)) return false;
      if (quickFilter === 'PAY_LATER' && Number(r.pay_later || 0) !== 1) return false;
      return true;
    });
    if (sortBy === 'due_desc') {
      filtered = filtered.slice().sort((a, b) =>
        ((fins.get(Number(b.id))?.guestDue ?? 0) - (fins.get(Number(a.id))?.guestDue ?? 0)) || (Number(b.id) - Number(a.id)));
    }
    total = filtered.length;
    const totalPagesTmp = Math.max(1, Math.ceil(total / perPage));
    const pageTmp = Math.min(totalPagesTmp, requestedPage);
    pageIds = filtered.slice((pageTmp - 1) * perPage, pageTmp * perPage).map((r) => Number(r.id));
    // Stash the clamped page for the response below.
    (req as unknown as { _bookingsPage?: number })._bookingsPage = pageTmp;
  } else {
    const totalRow = await db
      .prepare(`SELECT COUNT(*) AS c ${fromSql} WHERE ${scopedWhere}`)
      .get(...scopedParams) as { c: number };
    total = Number(totalRow.c || 0);
    const totalPagesTmp = Math.max(1, Math.ceil(total / perPage));
    const pageTmp = Math.min(totalPagesTmp, requestedPage);
    (req as unknown as { _bookingsPage?: number })._bookingsPage = pageTmp;
    const idRows = await db
      .prepare(`SELECT bk.id ${fromSql} WHERE ${scopedWhere} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
      .all(...scopedParams, ...orderParams, perPage, (pageTmp - 1) * perPage) as Array<{ id: number }>;
    pageIds = idRows.map((r) => Number(r.id));
  }
  const page = (req as unknown as { _bookingsPage?: number })._bookingsPage || 1;
  const totalPages = Math.max(1, Math.ceil(total / perPage));

  if (pageIds.length === 0) {
    res.json({ bookings: [], total, page, perPage, totalPages, summaryCounts, channelOptions });
    return;
  }
  const ph = pageIds.map(() => '?').join(',');
  const bookingRows = await db
    .prepare(
      `SELECT bk.id, bk.booking_number, bk.booking_group_id, bk.primary_guest_id, bk.booking_source_id,
              bk.corporate_account_id, bk.rate_plan_id, bk.status, bk.currency, bk.discount_type,
              bk.discount_value, bk.deposit_expected, bk.tax_exempt, bk.notes, bk.created_at,
              bk.half_day_mode, bk.suite_id, bk.suite_mode, bk.channel_id, bk.collection_mode,
              bk.external_reservation_code, bk.payment_schedule, bk.reminder_interval_days,
              bk.pay_later, bk.pay_later_note, bk.tentative_deadline_at, bk.tentative_warned_at,
              g.full_name, g.full_name_ar, g.phone, g.is_blacklisted, g.blacklist_reason,
              g.vip_level, g.vip_reason, bg.group_code, bg.group_name,
              bs.name_ar AS source_name_ar, bs.name_en AS source_name_en
       ${fromSql}
       WHERE bk.id IN (${ph})`
    )
    .all(...pageIds) as Array<{ id: number } & Record<string, unknown>>;
  const bookingById = new Map(bookingRows.map((b) => [Number(b.id), b]));
  const bookings = pageIds.map((id) => bookingById.get(id)).filter((b): b is { id: number } & Record<string, unknown> => Boolean(b));

  const [methodRows, stayRows, financialsById, buffetById] = await Promise.all([
    db.prepare(
      `SELECT booking_id, payment_method FROM payments
       WHERE booking_id IN (${ph}) AND status != 'REJECTED' ORDER BY booking_id, id`
    ).all(...pageIds) as Promise<Array<{ booking_id: number; payment_method: string | null }>>,
    db.prepare(
      `SELECT s.id, s.booking_id, s.stay_number, s.room_id, s.room_type_id, s.rate_plan_id, s.meal_plan,
              s.check_in_date, s.check_out_date, s.adults, s.children, s.nightly_rate,
              s.base_nightly_rate, s.total_room_amount, s.status, s.notes,
              s.half_day_before, s.half_day_after, s.half_day_amount, s.suite_id,
              s.channel_gross, s.channel_commission, s.channel_commission_rate, s.channel_net_receivable,
              s.collection_mode, s.extension_of_stay_id, s.extra_beds, s.extra_bed_amount,
              r.room_number, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.max_adults, rt.max_children,
              COALESCE(r.base_rate_override, rt.base_rate) AS live_base_rate,
              su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN room_types rt ON rt.id = s.room_type_id
       LEFT JOIN suites su ON su.id = s.suite_id
       WHERE s.booking_id IN (${ph}) ORDER BY s.booking_id ASC, s.id ASC`
    ).all(...pageIds) as Promise<Array<Record<string, unknown>>>,
    getBookingFinancialSummaries(db, pageIds),
    getBookingBuffetSummaries(db, pageIds)
  ]);
  const methodsByBooking = new Map<number, string[]>();
  for (const m of methodRows) {
    if (m.payment_method === null || m.payment_method === undefined) continue;
    const list = methodsByBooking.get(Number(m.booking_id)) ?? [];
    if (!list.includes(m.payment_method)) list.push(m.payment_method);
    methodsByBooking.set(Number(m.booking_id), list);
  }
  const staysByBooking = new Map<number, Array<Record<string, unknown>>>();
  for (const s of stayRows) {
    const list = staysByBooking.get(Number(s.booking_id)) || [];
    list.push(s);
    staysByBooking.set(Number(s.booking_id), list);
  }
  const extras = await enrichBookingPayloads(
    db,
    pid,
    bookings.map((b) => ({
      booking: b,
      stays: staysByBooking.get(Number(b.id)) || [],
      financials: financialsById.get(Number(b.id)) as Awaited<ReturnType<typeof getBookingFinancialSummary>>
    }))
  );
  const enriched = bookings.map((b, i) => {
    const list = methodsByBooking.get(Number(b.id));
    return {
      ...b,
      payment_methods: list && list.length > 0 ? list.join(',') : null,
      stays: extras[i].stays,
      financials: financialsById.get(Number(b.id)),
      buffet: buffetById.get(Number(b.id)),
      channel: extras[i].channel,
      pendingRateRequests: extras[i].pendingRateRequests,
      dailySchedule: extras[i].dailySchedule
    };
  });

  res.json({ bookings: enriched, total, page, perPage, totalPages, summaryCounts, channelOptions });
});

pmsRouter.get('/reservations/bookings/:id', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.id);
  const booking = await db
    .prepare(
      `SELECT bk.*, g.full_name, g.full_name_ar, g.phone, g.id_number, g.nationality,
              g.is_blacklisted, g.blacklist_reason, g.vip_level, g.vip_reason,
              bg.group_code, bg.group_name
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN booking_groups bg ON bg.id = bk.booking_group_id
       WHERE bk.id = ? AND bk.property_id = ?`
    )
    .get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }

  const stays = await db
    .prepare(
      `SELECT s.*, r.room_number, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.max_adults, rt.max_children,
              COALESCE(r.base_rate_override, rt.base_rate) AS live_base_rate,
              su.name_ar AS suite_name_ar, su.name_en AS suite_name_en
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN room_types rt ON rt.id = s.room_type_id
       LEFT JOIN suites su ON su.id = s.suite_id
       WHERE s.booking_id = ?`
    )
    .all(bookingId) as Array<{ id: number }>;

  const staysWithGuests = await Promise.all(stays.map(async (st) => ({
    ...st,
    guests: await db
      .prepare(
        `SELECT g.id, g.guest_code, g.full_name, g.full_name_ar, g.phone, sg.is_primary
         FROM stay_guests sg JOIN guests g ON g.id = sg.guest_id WHERE sg.stay_id = ?`
      )
      .all(st.id)
  })));
  const extra = await enrichBookingPayload(db, pid, bookingId, staysWithGuests as Array<Record<string, unknown>>);

  const charges = await db
    .prepare('SELECT * FROM folio_charges WHERE booking_id = ? ORDER BY created_at DESC')
    .all(bookingId);
  const payments = await db
    .prepare(
      `SELECT p.*, cb.name_ar AS cash_box_name_ar, cb.name_en AS cash_box_name_en
       FROM payments p JOIN cash_boxes cb ON cb.id = p.cash_box_id
       WHERE p.booking_id = ? ORDER BY p.created_at DESC`
    )
    .all(bookingId);
  const history = await db
    .prepare(
      `SELECT sh.*, u.full_name AS user_name
       FROM stay_history sh LEFT JOIN users u ON u.id = sh.performed_by
       WHERE sh.booking_id = ? ORDER BY sh.created_at DESC`
    )
    .all(bookingId);
  const financials = await getBookingFinancialSummary(db, bookingId);
  // Guest credit (migration 041): the primary guest's balance, so the
  // booking card / room page can show it next to the folio due.
  const guestCredit = await getGuestCreditBalance(db, pid, (booking as { primary_guest_id: number }).primary_guest_id);
  // Batch A: booking payloads carry the primary guest's national ID —
  // same masking rule as the guest file (full only for guests.manage).
  const bookingOut = { ...(booking as Record<string, unknown>), id_number: maskNationalId((booking as Record<string, unknown>).id_number), national_id_masked: true };

  res.json({ booking: bookingOut, stays: extra.stays, charges, payments, history, financials, guestCredit, channel: extra.channel, pendingRateRequests: extra.pendingRateRequests, dailySchedule: extra.dailySchedule });
});

// ===== STAY DOCUMENTS (print "طباعة وثائق النزلاء") =====
// Per-stay guest documents for the print sheet (V2 parity, improved):
// all guests of a booking, numbered, with their saved ID images.
// Read-only; no migration. PII rule mirrors GET /api/ocr/documents:
// image URLs are returned only to ocr.view_pii holders; everyone else
// still sees whether a document exists (hasFrontDoc/hasBackDoc).

/** Front/back slot of an ocr_documents row, from its stored template
 * (extracted_json.template). MARRIAGE_CERT is a certificate, not a card
 * face, so it never fills a slot. Rows without a stored template
 * default to the front slot (best effort — the back slot is never
 * guessed). */
function classifyOcrDocSide(doc: { document_type: string; extracted_json?: string | null }): 'front' | 'back' | null {
  let template = '';
  try {
    template = String(JSON.parse(doc.extracted_json || '{}').template || '');
  } catch {
    template = '';
  }
  if (template === 'EGY_ID_BACK') return 'back';
  if (template === 'MARRIAGE_CERT') return null;
  return 'front';
}

interface StayDocGuestEntry {
  id: number; guest_code: string; full_name: string; full_name_ar: string;
  document_type: string | null; id_number: string | null; nationality: string | null;
  date_of_birth: string | null; gender: string | null; phone: string | null;
  email: string | null; address: string | null; vip_level: number | null;
  spouse_full_name: string | null; is_primary: number;
  hasFrontDoc: boolean; hasBackDoc: boolean;
  frontImageUrl: string | null; backImageUrl: string | null;
}

/** One guest of a stay, with the front/back slots of their latest
 * APPROVED ID documents. Only APPROVED documents are printed — a
 * pending-review scan is not confirmed data and never appears here. */
async function stayDocGuestEntry(
  db: ReturnType<typeof getDb>,
  pid: number,
  guest: Record<string, unknown>,
  isPrimary: number,
  canViewPii: boolean,
  permissions: string[] = []
): Promise<StayDocGuestEntry> {
  const docs = await db.prepare(
    `SELECT id, document_type, extracted_json FROM ocr_documents
     WHERE guest_id = ? AND property_id = ? AND status = 'APPROVED' ORDER BY created_at DESC`
  ).all(Number(guest.id), pid) as Array<{ id: number; document_type: string; extracted_json: string }>;
  let front: { id: number } | null = null;
  let back: { id: number } | null = null;
  for (const d of docs) {
    const side = classifyOcrDocSide(d);
    if (side === 'front' && !front) front = d;
    if (side === 'back' && !back) back = d;
  }
  return {
    id: guest.id as number,
    guest_code: guest.guest_code as string,
    full_name: guest.full_name as string,
    full_name_ar: guest.full_name_ar as string,
    document_type: (guest.document_type as string | null) ?? null,
    // Batch A masking: full national ID only for guests.manage.
    id_number: canViewFullNationalId(permissions) ? ((guest.id_number as string | null) ?? null) : maskNationalId(guest.id_number),
    nationality: (guest.nationality as string | null) ?? null,
    date_of_birth: (guest.date_of_birth as string | null) ?? null,
    gender: (guest.gender as string | null) ?? null,
    phone: (guest.phone as string | null) ?? null,
    email: (guest.email as string | null) ?? null,
    address: (guest.address as string | null) ?? null,
    vip_level: (guest.vip_level as number | null) ?? null,
    spouse_full_name: (guest.spouse_full_name as string | null) ?? null,
    is_primary: isPrimary,
    hasFrontDoc: !!front,
    hasBackDoc: !!back,
    frontImageUrl: front && canViewPii ? `/api/ocr/image/${front.id}` : null,
    backImageUrl: back && canViewPii ? `/api/ocr/image/${back.id}` : null,
  };
}

pmsRouter.get('/reservations/bookings/:id/stay-documents', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.id);
  const booking = await db.prepare('SELECT id, booking_number, status, notes FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid) as
    | { id: number; booking_number: string; status: string; notes: string }
    | undefined;
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }
  const stays = await db.prepare(
    `SELECT s.*, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id
     WHERE s.booking_id = ? AND s.property_id = ? ORDER BY s.check_in_date ASC`
  ).all(bookingId, pid) as Array<Record<string, unknown>>;
  const canViewPii = req.user!.permissions.includes('ocr.view_pii');
  const staysOut = await Promise.all(stays.map(async (s) => {
    const guests = await db.prepare(
      `SELECT g.*, sg.is_primary FROM stay_guests sg JOIN guests g ON g.id = sg.guest_id
       WHERE sg.stay_id = ? AND g.property_id = ? ORDER BY sg.is_primary DESC, g.id ASC`
    ).all(Number(s.id), pid) as Array<Record<string, unknown>>;
    return { ...s, guests: await Promise.all(guests.map(async (g) => await stayDocGuestEntry(db, pid, g, Number(g.is_primary || 0), canViewPii, req.user!.permissions))) };
  }));
  res.json({ booking, stays: staysOut, canViewPii });
});

pmsRouter.get('/guests/:id/stay-documents', requireAuth, requirePermission('guests.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const gid = Number(req.params.id);
  const guest = await db.prepare('SELECT * FROM guests WHERE id = ? AND property_id = ?').get(gid, pid) as Record<string, unknown> | undefined;
  if (!guest) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'النزيل غير موجود — ابحث عنه أو أنشئ ملف نزيل جديد.' });
    return;
  }
  const stays = await db.prepare(
    `SELECT s.*, r.room_number, bk.booking_number FROM stays s
     JOIN stay_guests sg ON sg.stay_id = s.id
     JOIN rooms r ON r.id = s.room_id
     JOIN bookings bk ON bk.id = s.booking_id
     WHERE sg.guest_id = ? AND s.property_id = ? ORDER BY s.check_in_date DESC`
  ).all(gid, pid) as Array<Record<string, unknown>>;
  const canViewPii = req.user!.permissions.includes('ocr.view_pii');
  // Per-guest sheet: each stay section shows only this guest.
  const staysOut = await Promise.all(stays.map(async (s) => ({ ...s, guests: [await stayDocGuestEntry(db, pid, guest, 1, canViewPii, req.user!.permissions)] })));
  res.json({
    guest: {
      id: guest.id,
      guest_code: guest.guest_code,
      full_name: guest.full_name,
      full_name_ar: guest.full_name_ar,
    },
    stays: staysOut,
    canViewPii,
  });
});

pmsRouter.get('/reservations/bookings/:id/financials', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const bookingId = Number(req.params.id);
  const booking = await db
    .prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, req.user!.propertyId);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }
  res.json({ financials: await getBookingFinancialSummary(db, bookingId), services: await getBookingServicesSummary(db, bookingId) });
});

pmsRouter.get('/reservations/bookings/:id/services', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const bookingId = Number(req.params.id);
  const booking = await db
    .prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, req.user!.propertyId);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }
  res.json(await getBookingServicesSummary(db, bookingId));
});

pmsRouter.get('/reservations/bookings/:id/audit', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.id);
  const booking = await db
    .prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }
  const stayIds = await db
    .prepare('SELECT id FROM stays WHERE booking_id = ?')
    .all(bookingId) as Array<{ id: number }>;
  const paymentIds = await db
    .prepare('SELECT id FROM payments WHERE booking_id = ?')
    .all(bookingId) as Array<{ id: number }>;
  const stayIdStrs = stayIds.map((s) => String(s.id));
  const paymentIdStrs = paymentIds.map((p) => String(p.id));
  // Scope entity_id by entity_type: stay ids, payment ids and booking ids
  // all share one number sequence, so a bare `entity_id IN (...)` pulled
  // in other bookings' rows whenever the numbers collided (e.g. stay 4
  // appearing in the audit of the booking that owns payment 4).
  const stayPlaceholders = stayIdStrs.length > 0 ? stayIdStrs.map(() => '?').join(',') : "''";
  const payPlaceholders = paymentIdStrs.length > 0 ? paymentIdStrs.map(() => '?').join(',') : "''";
  const rows = await db
    .prepare(
      `SELECT id, username, action, message_ar, entity_label, entity_type, entity_id, reason, before_json, after_json, created_at
       FROM audit_logs
       WHERE property_id = ?
         AND ((entity_type = 'BOOKING' AND entity_id = ?)
           OR (entity_type = 'STAY' AND entity_id IN (${stayPlaceholders}))
           OR (entity_type = 'PAYMENT' AND entity_id IN (${payPlaceholders})))
       ORDER BY created_at DESC, id DESC LIMIT 100`
    )
    .all(pid, String(bookingId), ...stayIdStrs, ...paymentIdStrs);
  res.json({ audit: rows });
});

pmsRouter.patch('/reservations/bookings/:id', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.id);
  const b = req.body || {};
  // Price the edit in the (possibly new) booking currency — live rate,
  // resolved before the transaction (see resolveBookingFxRate).
  const bookingRow = await db
    .prepare('SELECT * FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, pid) as
    | {
        id: number;
        booking_number: string;
        currency: string;
        discount_type: string;
        discount_value: number;
        tax_exempt: number;
        suite_id: number | null;
        suite_mode: string;
        channel_id: number | null;
        collection_mode: string;
      }
    | undefined;
  if (!bookingRow) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }
  // Night-audit lock (QA 2026-12-24): editing dates/rates/discount of
  // a stay that already has nights in a closed day — or moving a stay
  // INTO a closed day — rewrites the frozen snapshot. Refused; the
  // manager reopens the day with a reason, or corrects by reversal.
  {
    const moneyEdit = Array.isArray(b.stays) || b.discountType !== undefined || b.discountValue !== undefined || b.currency !== undefined;
    if (moneyEdit) {
      const lock = await latestClose(db, pid);
      if (lock) {
        const existing = await db
          .prepare('SELECT check_in_date FROM stays WHERE booking_id = ? AND property_id = ?')
          .all(bookingId, pid) as Array<{ check_in_date: string }>;
        const touchesClosed = existing.some((st) => String(st.check_in_date).slice(0, 10) <= lock.audit_date);
        const movesIntoClosed = Array.isArray(b.stays) && b.stays.some(
          (st: Record<string, unknown>) => typeof st.checkInDate === 'string' && st.checkInDate.slice(0, 10) <= lock.audit_date
        );
        if (touchesClosed || movesIntoClosed) {
          res.status(409).json({
            error: 'DAY_CLOSED',
            message: `يوم ${lock.audit_date} مقفول (إقفال ليلي) — لا يمكن تعديل تواريخ أو أسعار أو خصم إقامة لها ليالٍ في يوم مقفول. التصحيح بعكس العملية أو إعادة فتح المدير لليوم بسبب موثّق`
          });
          return;
        }
      }
    }
  }
  const fxRate = await resolveBookingFxRate(db, pid, b.currency || bookingRow.currency, Boolean(b.staleRateConfirmed));
  const isSystemAdmin = req.user!.roleCode === 'SYSTEM_ADMIN';
  const currency = (b.currency || bookingRow.currency || 'EGP').toUpperCase();
  const taxExempt = b.taxExempt !== undefined ? Boolean(b.taxExempt) : Boolean(bookingRow.tax_exempt);
  const discountType = b.discountType !== undefined ? b.discountType : bookingRow.discount_type;
  const discountValue =
    b.discountValue !== undefined && b.discountValue !== null ? Number(b.discountValue) : Number(bookingRow.discount_value || 0);

  const staysInput: Array<Record<string, unknown>> | undefined = Array.isArray(b.stays)
    ? b.stays.map((s: Record<string, unknown>) => ({
        id: s.id ? Number(s.id) : undefined,
        roomId: s.roomId ? Number(s.roomId) : undefined,
        checkInDate: s.checkInDate as string | undefined,
        checkOutDate: s.checkOutDate as string | undefined,
        ratePlanId: s.ratePlanId ? Number(s.ratePlanId) : undefined,
        adults: s.adults !== undefined ? Number(s.adults) : undefined,
        children: s.children !== undefined ? Number(s.children) : undefined,
        extraBeds: s.extraBeds !== undefined && s.extraBeds !== null ? Number(s.extraBeds) : undefined,
        nightlyRateOverride: s.nightlyRateOverride !== undefined ? s.nightlyRateOverride : undefined,
        // Reference edit model: nightly ↔ total (either may be sent;
        // the other is derived) + half-day as an independent line.
        totalRoomAmount: s.totalRoomAmount !== undefined && s.totalRoomAmount !== null ? s.totalRoomAmount : undefined,
        halfDayAmount: s.halfDayAmount !== undefined && s.halfDayAmount !== null ? s.halfDayAmount : undefined,
        halfDayBeforeAmount:
          s.halfDayBeforeAmount !== undefined && s.halfDayBeforeAmount !== null ? s.halfDayBeforeAmount : undefined,
        halfDayAfterAmount:
          s.halfDayAfterAmount !== undefined && s.halfDayAfterAmount !== null ? s.halfDayAfterAmount : undefined,
        guestIds: Array.isArray(s.guestIds) ? (s.guestIds as number[]) : undefined,
        notes: s.notes as string | undefined,
        channelId: s.channelId !== undefined && s.channelId !== null ? Number(s.channelId) : undefined,
        collectionMode: s.collectionMode as 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' | undefined,
        extensionOfStayId: s.extensionOfStayId ? Number(s.extensionOfStayId) : undefined,
        halfDayBefore: s.halfDayBefore !== undefined ? Boolean(s.halfDayBefore) : undefined,
        halfDayAfter: s.halfDayAfter !== undefined ? Boolean(s.halfDayAfter) : undefined
      }))
    : undefined;

  // --- Rate gate (design §4.2): validate every explicit rate override
  // BEFORE anything is written. A below-standard cut by a non-admin is
  // stripped from the edit (the rest applies immediately) and becomes a
  // RATE_OVERRIDE request; an admin applies it directly, audited.
  const existingStays = await db
    .prepare(
      `SELECT s.*, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = ? ORDER BY s.id ASC`
    )
    .all(bookingId) as Array<{
    id: number;
    stay_number: string;
    room_id: number;
    room_type_id: number;
    room_number: string;
    rate_plan_id: number | null;
    check_in_date: string;
    check_out_date: string;
    nightly_rate: number;
    base_nightly_rate: number | null;
    total_room_amount: number;
    half_day_amount: number;
    half_day_before: number;
    half_day_after: number;
    status: string;
    suite_id: number | null;
    collection_mode: string;
    extension_of_stay_id: number | null;
  }>;
  const staysById = new Map(existingStays.map((s) => [s.id, s]));
  const preExistingStayIds = new Set(existingStays.map((s) => s.id));
  // Entries that change the stored nightly rate (any direction) — used
  // for the SYSTEM_ADMIN audit rows after the save.
  const directChanges: RateCutEntry[] = [];
  // Below-standard cuts by a non-admin — stripped from the save, turned
  // into approval requests after it.
  const rateCuts: RateCutEntry[] = [];
  if (staysInput) {
    for (const entry of staysInput) {
      const targetTotal = entry.totalRoomAmount as number | undefined;
      const hasExplicitHd =
        entry.halfDayAmount !== undefined ||
        entry.halfDayBeforeAmount !== undefined ||
        entry.halfDayAfterAmount !== undefined;
      if (entry.id) {
        const old = staysById.get(entry.id as number);
        if (!old) throw new ReservationError('STAY_NOT_FOUND', 'Stay not found', 404);
        const targetRoomId = (entry.roomId as number | undefined) ?? old.room_id;
        const targetIn = (entry.checkInDate as string | undefined) ?? old.check_in_date;
        const targetOut = (entry.checkOutDate as string | undefined) ?? old.check_out_date;
        const targetPlanId = (entry.ratePlanId as number | undefined) ?? old.rate_plan_id;
        const nights = Math.max(1, Math.round((Date.parse(targetOut) - Date.parse(targetIn)) / 86400000) || 0);
        const targetHdBefore = (entry.halfDayBefore as boolean | undefined) ?? Boolean(old.half_day_before);
        const targetHdAfter = (entry.halfDayAfter as boolean | undefined) ?? Boolean(old.half_day_after);
        // Rate ↔ total (reference edit model): either may be sent; the
        // nightly is derived from the total, and when both are sent they
        // must agree within a piastre per night (0.01 + 0.01 × nights).
        let requested = entry.nightlyRateOverride as number | undefined;
        if (requested !== undefined && !Number.isFinite(requested)) requested = undefined;
        if (targetTotal !== undefined && Number.isFinite(targetTotal)) {
          const derived = await deriveNightlyFromTotal(db, pid, {
            roomId: targetRoomId,
            ratePlanId: targetPlanId,
            checkInDate: targetIn,
            checkOutDate: targetOut,
            taxExempt,
            fxRate,
            targetTotalRoomAmount: targetTotal
          });
          if (requested !== undefined) {
            const implied = await calculateStayPricing(db, pid, targetRoomId, targetPlanId, targetIn, targetOut, requested, taxExempt, fxRate);
            if (Math.abs(roundMoney(implied.totalRoomAmount) - roundMoney(targetTotal)) > 0.01 + 0.01 * nights) {
              throw new ReservationError(
                'RATE_TOTAL_MISMATCH',
                `سعر الليلة (${requested}) لا يطابق الإجمالي المُرسل (${targetTotal}) — عدّل أحدهما`,
                409
              );
            }
          } else {
            requested = derived;
          }
        }
        // Half-day (reference edit model): the requested total vs the
        // default for the TARGET nightly. A flag toggle alone (derived
        // amounts) is never a cut.
        let requestedHdTotal: number | undefined;
        let hdCut = false;
        if (hasExplicitHd) {
          const targetNightly = requested ?? old.nightly_rate;
          requestedHdTotal = resolveExplicitHalfDayAmount({
            nightlyRate: targetNightly,
            percent: await getHalfDayPercent(db, pid),
            before: targetHdBefore,
            after: targetHdAfter,
            halfDayAmount: entry.halfDayAmount as number | undefined,
            halfDayBeforeAmount: entry.halfDayBeforeAmount as number | undefined,
            halfDayAfterAmount: entry.halfDayAfterAmount as number | undefined
          });
          const defaultHdTotal = halfDayAmount(
            targetNightly,
            await getHalfDayPercent(db, pid),
            (targetHdBefore ? 1 : 0) + (targetHdAfter ? 1 : 0)
          );
          hdCut = roundMoney(requestedHdTotal) < roundMoney(defaultHdTotal) - 0.01;
        }
        const rateChanged = requested !== undefined && roundMoney(requested) !== roundMoney(old.nightly_rate);
        if (!rateChanged && !hdCut) continue;
        if (old.status !== 'CONFIRMED' && old.status !== 'CHECKED_IN') {
          throw new ReservationError('STAY_CLOSED', `Cannot change the rate of a stay in ${old.status} status`, 409);
        }
        if (bookingRow.suite_mode === 'WHOLE' && old.suite_id) {
          throw new ReservationError(
            'SUITE_RATE_CHANGE_NOT_ALLOWED',
            'لا يمكن تغيير سعر غرفة واحدة من حجز سويت كامل — السويت وحدة واحدة وسعره سعر واحد',
            409
          );
        }
        const isChannelStay =
          Boolean(bookingRow.channel_id) && old.collection_mode === 'CHANNEL_COLLECTED' && !old.extension_of_stay_id;
        const base =
          old.base_nightly_rate !== null && old.base_nightly_rate !== undefined
            ? Number(old.base_nightly_rate)
            : await computeStandardNightlyRate(db, pid, {
                roomId: targetRoomId,
                ratePlanId: targetPlanId,
                checkInDate: targetIn,
                checkOutDate: targetOut,
                taxExempt,
                fxRate,
                channelId: isChannelStay ? bookingRow.channel_id : null,
                roomTypeId: old.room_type_id,
                suiteId: old.suite_id,
                suiteMode: bookingRow.suite_mode
              });
        const cut: RateCutEntry = {
          stayId: old.id,
          roomId: targetRoomId,
          roomNumber: old.room_number,
          checkInDate: targetIn,
          checkOutDate: targetOut,
          oldNightlyRate: old.nightly_rate,
          requestedNightlyRate: roundMoney(requested ?? old.nightly_rate),
          baseNightlyRate: base,
          nights,
          halfDayOld: roundMoney(old.half_day_amount || 0),
          halfDayNew: requestedHdTotal !== undefined ? roundMoney(requestedHdTotal) : undefined,
          halfDayBefore: targetHdBefore,
          halfDayAfter: targetHdAfter,
          rateChanged
        };
        directChanges.push(cut);
        const rateCut = rateChanged && requested !== undefined && roundMoney(requested) < roundMoney(base);
        if (!isSystemAdmin && (rateCut || hdCut)) rateCuts.push(cut);
      } else {
        // A brand-new stay added by this edit: its standard is the
        // catalogue standard for its room/dates (channel rate for a
        // channel stay). A below-standard price is gated like a cut.
        if (!entry.roomId || !entry.checkInDate || !entry.checkOutDate) continue; // updateBooking throws STAYS_REQUIRED
        if (bookingRow.suite_mode === 'WHOLE') {
          throw new ReservationError(
            'SUITE_ADD_ROOM_NOT_ALLOWED',
            'لا يمكن إضافة غرفة إلى حجز سويت كامل — غرف السويت ثابتة',
            409
          );
        }
        const room = await db.prepare('SELECT room_number, room_type_id FROM rooms WHERE id = ?').get(entry.roomId as number) as
          | { room_number: string; room_type_id: number }
          | undefined;
        if (!room) throw new ReservationError('ROOM_NOT_FOUND', 'Room not found', 404);
        const stayChannelId = (entry.channelId as number | undefined) ?? bookingRow.channel_id;
        const stayMode = (entry.collectionMode as string | undefined) ?? bookingRow.collection_mode;
        const isChannelStay = Boolean(stayChannelId) && stayMode === 'CHANNEL_COLLECTED' && !entry.extensionOfStayId;
        const base = await computeStandardNightlyRate(db, pid, {
          roomId: entry.roomId as number,
          ratePlanId: entry.ratePlanId as number | undefined,
          checkInDate: entry.checkInDate as string,
          checkOutDate: entry.checkOutDate as string,
          taxExempt,
          fxRate,
          channelId: isChannelStay ? stayChannelId : null,
          roomTypeId: room.room_type_id
        });
        const nights = Math.max(
          1,
          Math.round((Date.parse(entry.checkOutDate as string) - Date.parse(entry.checkInDate as string)) / 86400000) || 0
        );
        // Rate ↔ total, same as for an existing stay.
        let requested = entry.nightlyRateOverride as number | undefined;
        if (requested !== undefined && !Number.isFinite(requested)) requested = undefined;
        if (targetTotal !== undefined && Number.isFinite(targetTotal)) {
          const derived = await deriveNightlyFromTotal(db, pid, {
            roomId: entry.roomId as number,
            ratePlanId: entry.ratePlanId as number | undefined,
            checkInDate: entry.checkInDate as string,
            checkOutDate: entry.checkOutDate as string,
            taxExempt,
            fxRate,
            targetTotalRoomAmount: targetTotal
          });
          if (requested !== undefined) {
            const implied = await calculateStayPricing(
              db,
              pid,
              entry.roomId as number,
              (entry.ratePlanId as number | undefined) ?? null,
              entry.checkInDate as string,
              entry.checkOutDate as string,
              requested,
              taxExempt,
              fxRate
            );
            if (Math.abs(roundMoney(implied.totalRoomAmount) - roundMoney(targetTotal)) > 0.01 + 0.01 * nights) {
              throw new ReservationError(
                'RATE_TOTAL_MISMATCH',
                `سعر الليلة (${requested}) لا يطابق الإجمالي المُرسل (${targetTotal}) — عدّل أحدهما`,
                409
              );
            }
          } else {
            requested = derived;
          }
        }
        const modeFlags = halfDayFlagsFromMode((bookingRow as { half_day_mode?: string }).half_day_mode ?? 'NONE');
        const targetHdBefore = (entry.halfDayBefore as boolean | undefined) ?? modeFlags.before;
        const targetHdAfter = (entry.halfDayAfter as boolean | undefined) ?? modeFlags.after;
        let requestedHdTotal: number | undefined;
        let hdCut = false;
        if (hasExplicitHd) {
          const targetNightly = requested ?? base;
          requestedHdTotal = resolveExplicitHalfDayAmount({
            nightlyRate: targetNightly,
            percent: await getHalfDayPercent(db, pid),
            before: targetHdBefore,
            after: targetHdAfter,
            halfDayAmount: entry.halfDayAmount as number | undefined,
            halfDayBeforeAmount: entry.halfDayBeforeAmount as number | undefined,
            halfDayAfterAmount: entry.halfDayAfterAmount as number | undefined
          });
          const defaultHdTotal = halfDayAmount(
            targetNightly,
            await getHalfDayPercent(db, pid),
            (targetHdBefore ? 1 : 0) + (targetHdAfter ? 1 : 0)
          );
          hdCut = roundMoney(requestedHdTotal) < roundMoney(defaultHdTotal) - 0.01;
        }
        const rateChanged = requested !== undefined && roundMoney(requested) !== roundMoney(base);
        const cut: RateCutEntry = {
          stayId: null,
          roomId: entry.roomId as number,
          roomNumber: room.room_number,
          checkInDate: entry.checkInDate as string,
          checkOutDate: entry.checkOutDate as string,
          oldNightlyRate: base,
          requestedNightlyRate: roundMoney(requested ?? base),
          baseNightlyRate: base,
          nights,
          halfDayOld: 0,
          halfDayNew: requestedHdTotal !== undefined ? roundMoney(requestedHdTotal) : undefined,
          halfDayBefore: targetHdBefore,
          halfDayAfter: targetHdAfter,
          rateChanged
        };
        directChanges.push(cut);
        const rateCut = rateChanged && requested !== undefined && roundMoney(requested) < roundMoney(base);
        if (!isSystemAdmin && (rateCut || hdCut)) rateCuts.push(cut);
      }
    }
  }
  if (rateCuts.length > 0) {
    if (!b.reason || !String(b.reason).trim()) {
      res.status(400).json({ error: 'REASON_REQUIRED', message: 'سبب التعديل مطلوب عند تغيير السعر' });
      return;
    }
    // No second pending request on the same stay (early check; re-checked
    // inside the transaction below, where the request is created).
    for (const cut of rateCuts) {
      if (cut.stayId === null) continue;
      const dup = await pendingRateRequest(db, pid, cut.stayId);
      if (dup) {
        res.status(409).json({
          error: 'DUPLICATE_RATE_REQUEST',
          message: `يوجد طلب اعتماد سعر معلّق على الغرفة ${cut.roomNumber} — الطلب ${dup.request_number}`,
          approvalRequestNumber: dup.request_number
        });
        return;
      }
    }
  }

  // Non-price changes apply immediately; below-standard cuts are
  // stripped from the save and wait for approval (design §4.2). A cut
  // strips the nightly override AND the explicit half-day amounts —
  // the flags stay, so the stay is saved at the standard rate with the
  // derived half-day; the requested amounts live in the request.
  const effectiveStays = staysInput?.map((s) => {
    const cut = rateCuts.find((c) => (c.stayId !== null && c.stayId === s.id) || (c.stayId === null && s.id === undefined && c.roomId === s.roomId));
    if (!cut) return s;
    const { nightlyRateOverride: _removed, halfDayAmount: _hd, halfDayBeforeAmount: _hdb, halfDayAfterAmount: _hda, ...rest } = s;
    return rest;
  });

  const result = await withTransaction(async () => {
    const db = getDb();
    const out = await updateBooking(db, {
      propertyId: pid,
      bookingId,
      user: req.user!,
      reason: b.reason,
      guest: b.guest,
      currency: b.currency,
      discountType: b.discountType,
      discountValue: b.discountValue !== undefined && b.discountValue !== null ? b.discountValue : undefined,
      depositExpected: b.depositExpected !== undefined && b.depositExpected !== null ? b.depositExpected : undefined,
      taxExempt: b.taxExempt !== undefined ? Boolean(b.taxExempt) : undefined,
      notes: b.notes,
      paymentSchedule: b.paymentSchedule,
      reminderIntervalDays: b.reminderIntervalDays !== undefined && b.reminderIntervalDays !== null ? Number(b.reminderIntervalDays) : undefined,
      payLater: b.payLater !== undefined ? Boolean(b.payLater) : undefined,
      payLaterNote: b.payLaterNote !== undefined ? String(b.payLaterNote) : undefined,
      bookingSourceId: b.bookingSourceId !== undefined && b.bookingSourceId !== null ? Number(b.bookingSourceId) : undefined,
      corporateAccountId:
        b.corporateAccountId !== undefined && b.corporateAccountId !== null ? Number(b.corporateAccountId) : undefined,
      bookingGroupId: b.bookingGroupId !== undefined && b.bookingGroupId !== null ? Number(b.bookingGroupId) : undefined,
      ratePlanId: b.ratePlanId !== undefined && b.ratePlanId !== null ? Number(b.ratePlanId) : undefined,
      halfDayMode: b.halfDayMode,
      fxRate,
      commissionTreatment: b.commissionTreatment,
      commissionAmount: b.commissionAmount !== undefined && b.commissionAmount !== null ? Number(b.commissionAmount) : undefined,
      stays: effectiveStays as Parameters<typeof updateBooking>[1]['stays']
    });

    const reason = String(b.reason || '').trim();
    const rateApprovals: Array<Record<string, unknown>> = [];

    if (!isSystemAdmin && rateCuts.length > 0) {
      // The stay's rate AFTER the non-price changes is the "old" rate
      // the request is measured against — so a same-edit room change
      // cannot make the request stale the moment it is created.
      const freshBooking = await db.prepare('SELECT discount_type, discount_value, tax_exempt FROM bookings WHERE id = ?').get(bookingId) as {
        discount_type: string;
        discount_value: number;
        tax_exempt: number;
      };
      for (const cut of rateCuts) {
        let stayId = cut.stayId;
        if (stayId === null) {
          const created = await db
            .prepare(
              `SELECT id FROM stays WHERE booking_id = ? AND room_id = ? AND check_in_date = ? AND check_out_date = ?
               AND status IN ('CONFIRMED','TENTATIVE') ORDER BY id DESC LIMIT 1`
            )
            .get(bookingId, cut.roomId, cut.checkInDate, cut.checkOutDate) as { id: number } | undefined;
          if (!created || preExistingStayIds.has(created.id)) {
            throw new ReservationError('STAY_NOT_FOUND', 'الإقامة الجديدة لم تُنشأ — تعذّر إنشاء طلب الاعتماد', 500);
          }
          stayId = created.id;
        }
        const dup = await pendingRateRequest(db, pid, stayId);
        if (dup) {
          throw new ReservationError(
            'DUPLICATE_RATE_REQUEST',
            `يوجد طلب اعتماد سعر معلّق على الغرفة ${cut.roomNumber} — الطلب ${dup.request_number}`,
            409
          );
        }
        const fresh = await db.prepare('SELECT * FROM stays WHERE id = ?').get(stayId) as {
          id: number;
          room_id: number;
          room_type_id: number;
          rate_plan_id: number | null;
          check_in_date: string;
          check_out_date: string;
          nightly_rate: number;
          total_room_amount: number;
          half_day_amount: number;
          half_day_before: number;
          half_day_after: number;
          suite_id: number | null;
          collection_mode: string;
          extension_of_stay_id: number | null;
        };
        const isChannelStay =
          Boolean(bookingRow.channel_id) && fresh.collection_mode === 'CHANNEL_COLLECTED' && !fresh.extension_of_stay_id;
        const amt = await rateCutAmount(db, pid, {
          roomId: fresh.room_id,
          ratePlanId: fresh.rate_plan_id,
          checkInDate: fresh.check_in_date,
          checkOutDate: fresh.check_out_date,
          taxExempt: Boolean(freshBooking.tax_exempt),
          fxRate,
          channelId: isChannelStay ? bookingRow.channel_id : null,
          roomTypeId: fresh.room_type_id,
          suiteId: fresh.suite_id,
          suiteMode: bookingRow.suite_mode,
          requestedRate: cut.requestedNightlyRate,
          oldTotal: roundMoney(fresh.total_room_amount + (fresh.half_day_amount || 0)),
          halfDayBefore: cut.halfDayBefore ?? Boolean(fresh.half_day_before),
          halfDayAfter: cut.halfDayAfter ?? Boolean(fresh.half_day_after),
          halfDayOverride: cut.halfDayNew,
          discountType: freshBooking.discount_type,
          discountValue: Number(freshBooking.discount_value || 0)
        });
        const approval = await createApprovalRequest(db, {
          propertyId: pid,
          operationType: 'RATE_OVERRIDE',
          entityType: 'STAY',
          entityId: stayId,
          bookingId,
          amount: amt.amount,
          currency,
          reason,
          payload: {
            stayId,
            bookingId,
            roomNumber: cut.roomNumber,
            oldNightlyRate: fresh.nightly_rate,
            requestedNightlyRate: cut.requestedNightlyRate,
            baseNightlyRate: cut.baseNightlyRate,
            nights: amt.nights,
            currency,
            reason,
            halfDayOld: fresh.half_day_amount || 0,
            halfDayNew: amt.halfDayNew,
            halfDayBefore: cut.halfDayBefore ?? Boolean(fresh.half_day_before),
            halfDayAfter: cut.halfDayAfter ?? Boolean(fresh.half_day_after)
          },
          requestedBy: req.user!.id
        });
        // §9 row 3 — the request itself is logged on the BOOKING, in
        // the same transaction that creates it: no request without its row.
        const hdPart =
          cut.halfDayNew !== undefined
            ? ` ونصف اليوم من ${fresh.half_day_amount || 0} إلى ${cut.halfDayNew} ${currency}`
            : '';
        await writeArabicAuditLog(db, {
          propertyId: pid,
          userId: req.user!.id,
          username: req.user!.username,
          action: 'RATE_CHANGE_REQUESTED',
          entityType: 'BOOKING',
          entityId: bookingId,
          entityLabel: bookingRow.booking_number,
          messageAr: `طلب ${req.user!.fullName || req.user!.username} خفض سعر الليلة للغرفة ${cut.roomNumber} من ${fresh.nightly_rate} إلى ${cut.requestedNightlyRate} ${currency}${hdPart} — الطلب ${approval.requestNumber} بانتظار الاعتماد — السبب: ${reason}`,
          reason,
          before: { nightlyRate: fresh.nightly_rate, halfDayAmount: fresh.half_day_amount || 0, totalRoomAmount: roundMoney(fresh.total_room_amount + (fresh.half_day_amount || 0)) },
          after: { requestedNightlyRate: cut.requestedNightlyRate, halfDayAmount: amt.halfDayNew, approvalRequestNumber: approval.requestNumber }
        });
        rateApprovals.push({
          stayId,
          roomNumber: cut.roomNumber,
          approvalRequestId: approval.id,
          approvalRequestNumber: approval.requestNumber,
          oldNightlyRate: fresh.nightly_rate,
          requestedNightlyRate: cut.requestedNightlyRate,
          baseNightlyRate: cut.baseNightlyRate,
          halfDayOld: fresh.half_day_amount || 0,
          halfDayNew: amt.halfDayNew,
          amount: amt.amount,
          currency
        });
      }
    }

    if (isSystemAdmin && directChanges.length > 0) {
      // §9 rows 1+2: updateBooking already wrote STAY_MODIFIED per
      // changed stay; this is the extra declaration row — a direct
      // System Admin change, free but fully recorded, by name.
      for (const ch of directChanges) {
        let stayId = ch.stayId;
        if (stayId === null) {
          const created = await db
            .prepare(
              `SELECT id, nightly_rate, total_room_amount, half_day_amount FROM stays
               WHERE booking_id = ? AND room_id = ? AND check_in_date = ? AND check_out_date = ? AND status IN ('CONFIRMED','TENTATIVE')
               ORDER BY id DESC LIMIT 1`
            )
            .get(bookingId, ch.roomId, ch.checkInDate, ch.checkOutDate) as
            | { id: number; nightly_rate: number; total_room_amount: number; half_day_amount: number }
            | undefined;
          if (!created || preExistingStayIds.has(created.id)) continue;
          stayId = created.id;
          if (roundMoney(created.nightly_rate) !== roundMoney(ch.requestedNightlyRate)) continue;
          const newHdPart =
            ch.halfDayNew !== undefined ? ` ونصف اليوم من ${ch.halfDayOld} إلى ${ch.halfDayNew} ${currency}` : '';
          await writeArabicAuditLog(db, {
            propertyId: pid,
            userId: req.user!.id,
            username: req.user!.username,
            action: 'RATE_CHANGE_BY_SYSTEM_ADMIN',
            entityType: 'BOOKING',
            entityId: bookingId,
            entityLabel: bookingRow.booking_number,
            messageAr: `غيّر مدير النظام سعر الليلة للغرفة ${ch.roomNumber} من ${ch.baseNightlyRate} إلى ${ch.requestedNightlyRate} ${currency}${newHdPart} بلا اعتماد (تغيير مباشر مسجَّل) — السبب: ${reason}`,
            reason,
            before: { nightlyRate: ch.baseNightlyRate, halfDayAmount: ch.halfDayOld ?? null, totalRoomAmount: null, currency },
            after: {
              nightlyRate: ch.requestedNightlyRate,
              halfDayAmount: roundMoney(created.half_day_amount || 0),
              totalRoomAmount: roundMoney(created.total_room_amount + (created.half_day_amount || 0)),
              currency,
              directBySystemAdmin: true
            }
          });
          continue;
        }
        const fresh = await db.prepare('SELECT nightly_rate, total_room_amount, half_day_amount FROM stays WHERE id = ?').get(stayId) as
          | { nightly_rate: number; total_room_amount: number; half_day_amount: number }
          | undefined;
        if (!fresh || roundMoney(fresh.nightly_rate) !== roundMoney(ch.requestedNightlyRate)) continue;
        const hdPart =
          ch.halfDayNew !== undefined ? ` ونصف اليوم من ${ch.halfDayOld} إلى ${ch.halfDayNew} ${currency}` : '';
        await writeArabicAuditLog(db, {
          propertyId: pid,
          userId: req.user!.id,
          username: req.user!.username,
          action: 'RATE_CHANGE_BY_SYSTEM_ADMIN',
          entityType: 'BOOKING',
          entityId: bookingId,
          entityLabel: bookingRow.booking_number,
          messageAr: `غيّر مدير النظام سعر الليلة للغرفة ${ch.roomNumber} من ${ch.oldNightlyRate} إلى ${ch.requestedNightlyRate} ${currency}${hdPart} بلا اعتماد (تغيير مباشر مسجَّل) — السبب: ${reason}`,
          reason,
          before: { nightlyRate: ch.oldNightlyRate, halfDayAmount: ch.halfDayOld, totalRoomAmount: null, currency },
          after: {
            nightlyRate: ch.requestedNightlyRate,
            halfDayAmount: roundMoney(fresh.half_day_amount || 0),
            totalRoomAmount: roundMoney(fresh.total_room_amount + (fresh.half_day_amount || 0)),
            currency,
            directBySystemAdmin: true
          }
        });
      }
    }

    return { out, rateApprovals };
  });

  // Remaining / paid / currency alongside the prices (reference edit
  // model §3): the windows show the remaining next to the new price,
  // computed AFTER the save (and after any requests were created).
  const balance = await bookingBalanceBlock(db, bookingId, currency);

  if (result.rateApprovals.length > 0) {
    res.json({
      ok: true,
      applied: result.out,
      approvalRequired: true,
      rateApprovals: result.rateApprovals,
      balance,
      message: 'تم حفظ باقي التعديلات. خفض السعر بانتظار اعتماد المدير — السعر الحالي لم يتغيّر'
    });
    return;
  }
  res.json({ ...result.out, balance });
});

pmsRouter.post('/reservations/bookings', requireAuth, requirePermission('reservations.create'), async (req: AuthedRequest, res) => {
  // Replay before FX resolution (QA 2026-12-26): an offline booking
  // that already landed must answer from its stored response even
  // if the FX rate went stale while it sat in the queue.
  if (await tryIdempotentReplay(req, res)) return;
  const db = getDb();
  const b = req.body || {};
  // FX is resolved BEFORE the idempotent transaction: the live fetch is
  // async and runIdempotent's callback is synchronous (same pattern as
  // POST /payments). Without this, a foreign-currency booking stored
  // base-currency numbers 1:1 (1,800 EGP saved as 1,800 USD).
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, b.currency, Boolean(b.staleRateConfirmed));
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const isSystemAdmin = req.user!.roleCode === 'SYSTEM_ADMIN';
    const taxExempt = b.taxExempt !== undefined ? Boolean(b.taxExempt) : true;
    const currency = (b.currency || await getBaseCurrency(db, pid)).toUpperCase();
    const discountType = b.discountType || 'NONE';
    const discountValue = b.discountValue === undefined || b.discountValue === null || b.discountValue === '' ? 0 : b.discountValue;
    const suiteMode = b.suiteMode || 'NONE';
    const normalizedStays: Array<Record<string, unknown>> = (b.stays || []).map((s: Record<string, unknown>) => ({
      ...s,
      roomId: Number(s.roomId),
      channelId: s.channelId !== undefined && s.channelId !== null ? Number(s.channelId) : undefined,
      collectionMode: s.collectionMode as 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' | undefined,
      extensionOfStayId: s.extensionOfStayId ? Number(s.extensionOfStayId) : undefined,
      extensionOfStayIndex: s.extensionOfStayIndex !== undefined && s.extensionOfStayIndex !== null ? Number(s.extensionOfStayIndex) : undefined,
      halfDayBefore: s.halfDayBefore !== undefined ? Boolean(s.halfDayBefore) : undefined,
      halfDayAfter: s.halfDayAfter !== undefined ? Boolean(s.halfDayAfter) : undefined,
      extraBeds: s.extraBeds !== undefined && s.extraBeds !== null ? Number(s.extraBeds) : undefined
    }));
    // Create-time rate gate (addendum 2): below-standard cuts by a
    // non-admin are stripped — the booking is created at the standard
    // rate and the cuts wait for approval. SYSTEM_ADMIN creates at the
    // cut rate immediately (createBooking audits it).
    const cuts = isSystemAdmin
      ? []
      : await computeCreateRateCuts(db, pid, {
          stays: normalizedStays,
          ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
          taxExempt,
          fxRate,
          channelId: b.channelId ? Number(b.channelId) : null,
          collectionMode: b.collectionMode,
          halfDayMode: b.halfDayMode,
          suiteMode
        });
    const cutIndexes = new Set(cuts.map((c) => c.inputIndex));
    const effectiveStays = normalizedStays.map((s, i) => {
      if (!cutIndexes.has(i)) return s;
      const { nightlyRateOverride: _removed, totalRoomAmount: _total, halfDayAmount: _hd, halfDayBeforeAmount: _hdb, halfDayAfterAmount: _hda, ...rest } = s;
      return rest;
    });
    const out = await createBooking(db, {
      propertyId: pid,
      primaryGuestId: Number(b.primaryGuestId),
      bookingGroupId: b.bookingGroupId ? Number(b.bookingGroupId) : null,
      bookingSourceId: b.bookingSourceId ? Number(b.bookingSourceId) : null,
      corporateAccountId: b.corporateAccountId ? Number(b.corporateAccountId) : null,
      ratePlanId: b.ratePlanId ? Number(b.ratePlanId) : null,
      currency,
      discountType,
      discountValue,
      // Tax/service are opt-in: absent means no tax (taxExempt=true).
      taxExempt,
      depositExpected: b.depositExpected === undefined || b.depositExpected === null || b.depositExpected === '' ? 0 : b.depositExpected,
      notes: b.notes || '',
      halfDayMode: b.halfDayMode,
      suiteId: b.suiteId ? Number(b.suiteId) : null,
      suiteMode,
      fxRate,
      // Channel identity (migration 028): the booking's channel + how its
      // money is collected. Direct bookings stay PROPERTY_COLLECTED.
      channelId: b.channelId ? Number(b.channelId) : null,
      collectionMode: b.collectionMode,
      externalReservationCode: b.externalReservationCode ? String(b.externalReservationCode) : '',
      // CONFIRMED (default) or TENTATIVE «قيد الانتظار» (migration 053).
      status: b.status,
      // Payment schedule + reminder rhythm + trusted pay-later (034).
      paymentSchedule: b.paymentSchedule,
      reminderIntervalDays: b.reminderIntervalDays !== undefined && b.reminderIntervalDays !== null ? Number(b.reminderIntervalDays) : undefined,
      payLater: b.payLater !== undefined ? Boolean(b.payLater) : undefined,
      payLaterNote: b.payLaterNote ? String(b.payLaterNote) : undefined,
      stays: effectiveStays as unknown as Parameters<typeof createBooking>[1]['stays'],
      user: req.user!
    });
    // The create endpoint has no reason UI — a generic reason is
    // recorded for create-time requests (minor deviation, see report).
    const reason = String(b.reason || '').trim() || 'خفض سعر الليلة عند إنشاء الحجز — بانتظار اعتماد المدير';
    const rateApprovals = await createRateApprovalsForCuts(db, pid, {
      bookingId: out.bookingId,
      bookingNumber: out.bookingNumber,
      currency,
      fxRate,
      taxExempt,
      discountType,
      discountValue,
      reason,
      requestedBy: req.user!.id,
      requesterName: req.user!.fullName || req.user!.username,
      bookingChannelId: b.channelId ? Number(b.channelId) : null,
      suiteMode,
      cuts,
      createdStays: out.stays as Array<{ id?: number; roomNumber?: string }>
    });
    const financials = await getBookingFinancialSummary(db, out.bookingId);
    const balance = await bookingBalanceBlock(db, out.bookingId, currency);
    return {
      statusCode: 201,
      body: {
        ...out,
        financials,
        balance,
        ...(rateApprovals.length > 0
          ? { approvalRequired: true, rateApprovals, message: 'تم إنشاء الحجز بالسعر الأساسي. خفض السعر بانتظار اعتماد المدير — سيُطبَّق على هذا الحجز فقط عند الاعتماد' }
          : {})
      }
    };
  });
});

// NOTE (migration 042): this endpoint moves DATES / ROOM only — it
// must NEVER accept a price parameter (nightlyRateOverride,
// totalRoomAmount, halfDayAmount, …). Any price change goes through
// PATCH /reservations/bookings/:id, the ONLY place the rate-override
// gate lives; a price sent here would bypass approval + audit.
pmsRouter.patch('/reservations/stays/:id', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  const db = getDb();
  // Price the edit in the booking's currency (live rate, resolved before
  // the transaction — see resolveBookingFxRate).
  const stayRow = await db
    .prepare('SELECT b.currency, s.room_id, s.check_in_date, s.check_out_date FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE s.id = ? AND s.property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { currency: string; room_id: number; check_in_date: string; check_out_date: string } | undefined;
  // Night-audit lock (QA 2026-12-24): same rule as booking edit.
  // QA 2026-12-27 exception: a checkout-only change (extend/shorten)
  // whose added/removed nights all fall AFTER the locked day does
  // not rewrite any closed night — the frozen per-night rates stand
  // and the delta journal/folio charge dates today. Blocking it
  // made a Dec 30–Jan 2 guest un-extendable after the Dec 31 close.
  {
    const lock = await latestClose(db, req.user!.propertyId);
    const newIn = typeof req.body?.checkInDate === 'string' ? req.body.checkInDate.slice(0, 10) : null;
    const newOut = typeof req.body?.checkOutDate === 'string' ? req.body.checkOutDate.slice(0, 10) : null;
    const checkoutOnlyAfterLock = Boolean(
      lock && stayRow && newOut &&
      (newIn === null || newIn === String(stayRow.check_in_date).slice(0, 10)) &&
      (!req.body?.roomId || Number(req.body.roomId) === stayRow.room_id) &&
      String(stayRow.check_out_date).slice(0, 10) > lock.audit_date &&
      newOut > lock.audit_date
    );
    if (lock && stayRow && !checkoutOnlyAfterLock && (String(stayRow.check_in_date).slice(0, 10) <= lock.audit_date || (newIn !== null && newIn <= lock.audit_date))) {
      res.status(409).json({
        error: 'DAY_CLOSED',
        message: `يوم ${lock.audit_date} مقفول (إقفال ليلي) — لا يمكن تعديل تواريخ إقامة لها ليالٍ في يوم مقفول. التصحيح بعكس العملية أو إعادة فتح المدير لليوم بسبب موثّق`
      });
      return;
    }
  }
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, stayRow?.currency, Boolean(req.body?.staleRateConfirmed));
  const result = await withTransaction(async () => { const db = getDb(); return await updateStayDatesOrRoom(db, {
      propertyId: req.user!.propertyId,
      stayId: Number(req.params.id),
      newRoomId: req.body?.roomId ? Number(req.body.roomId) : undefined,
      newCheckInDate: req.body?.checkInDate,
      newCheckOutDate: req.body?.checkOutDate,
      reason: req.body?.reason,
      user: req.user!,
      fxRate
    }); }
  );
  res.json(result);
});

pmsRouter.post('/reservations/stays/swap', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  const { stayIdA, stayIdB, reason } = req.body || {};
  if (!stayIdA || !stayIdB || Number(stayIdA) === Number(stayIdB)) {
    res.status(400).json({ error: 'INVALID_SWAP', message: 'اختر إقامتين مختلفتين للتبديل' });
    return;
  }
  const db = getDb();
  const pid = req.user!.propertyId;
  await withTransaction(async () => {
    const db = getDb();
    const a = await db.prepare('SELECT * FROM stays WHERE id = ? AND property_id = ?').get(Number(stayIdA), pid) as
      | { id: number; room_id: number; check_in_date: string; check_out_date: string; status: string }
      | undefined;
    const b = await db.prepare('SELECT * FROM stays WHERE id = ? AND property_id = ?').get(Number(stayIdB), pid) as
      | { id: number; room_id: number; check_in_date: string; check_out_date: string; status: string }
      | undefined;
    if (!a || !b) throw new ReservationError('NOT_FOUND', 'الإقامة غير موجودة', 404);
    // Room swap is only between two ACTIVE (checked-in) stays: swapping
    // a future/cancelled/checked-out stay would rewrite history and
    // corrupt room occupancy. Both must be in-house right now.
    if (a.status !== 'CHECKED_IN' || b.status !== 'CHECKED_IN') {
      throw new ReservationError(
        'SWAP_REQUIRES_ACTIVE_STAYS',
        'تبديل الغرف مسموح فقط بين إقامتين مقيمتين حاليًا (تم تسجيل دخولهما) — إحدى الإقامتين ليست مقيمة الآن',
        409
      );
    }
    if (a.room_id === b.room_id) {
      throw new ReservationError('INVALID_SWAP', 'الإقامتان في نفس الغرفة — لا يوجد تبديل', 409);
    }
    // Neither side may land in a maintenance / out-of-service room
    // (e.g. OOO was confirmed around guest A, then a swap would move
    // guest B into that held room).
    const swapRooms = await db
      .prepare('SELECT id, room_number, status FROM rooms WHERE id IN (?, ?) AND property_id = ?')
      .all(a.room_id, b.room_id, pid) as Array<{ id: number; room_number: string; status: string }>;
    const heldRoom = swapRooms.find((r) => r.status === 'MAINTENANCE' || r.status === 'OUT_OF_SERVICE');
    if (heldRoom) {
      throw new ReservationError(
        'ROOM_NOT_READY',
        `لا يمكن التبديل — غرفة ${heldRoom.room_number} ${heldRoom.status === 'MAINTENANCE' ? 'في الصيانة' : 'خارج الخدمة'} حاليًا`,
        409
      );
    }

    // A swap is atomic — both rooms are vacated at once — so BOTH stays
    // must be excluded from the overlap checks. (The old code only
    // excluded A here, so every same-date swap was rejected as
    // "overlapping" with B itself.)
    const conflictA = await db
      .prepare(
        `SELECT id FROM stays WHERE property_id = ? AND room_id = ? AND id NOT IN (?, ?)
         AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND check_in_date < ? AND check_out_date > ? LIMIT 1`
      )
      .get(pid, b.room_id, a.id, b.id, a.check_out_date, a.check_in_date);
    if (conflictA) {
      throw new ReservationError('OVERLAPPING_BOOKING', 'الغرفة المستهدفة عليها إقامة أخرى متداخلة في نفس التواريخ — اختر غرفة أو تواريخ تانية', 409);
    }
    // Notice: if b also overlaps with another stay on a.room_id (other than a itself), reject
    const otherConflictB = await db
      .prepare(
        `SELECT id FROM stays WHERE property_id = ? AND room_id = ? AND id NOT IN (?, ?)
         AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND check_in_date < ? AND check_out_date > ? LIMIT 1`
      )
      .get(pid, a.room_id, a.id, b.id, b.check_out_date, b.check_in_date);
    if (otherConflictB) {
      throw new ReservationError('OVERLAPPING_BOOKING', 'الغرفة المستهدفة عليها إقامة أخرى متداخلة في نفس التواريخ — اختر غرفة أو تواريخ تانية', 409);
    }

    const swapInfo = await db
      .prepare(
        `SELECT s.id, s.booking_id, s.stay_number, r.room_number, b.booking_number
         FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
         WHERE s.id IN (?, ?)`
      )
      .all(a.id, b.id) as Array<{ id: number; booking_id: number; stay_number: string; room_number: string; booking_number: string }>;
    const infoA = swapInfo.find((r) => r.id === a.id);
    const infoB = swapInfo.find((r) => r.id === b.id);

    // room_type_id follows the room, never left stale after a swap.
    // CAS (QA28): both stays must still be CHECKED_IN at write time;
    // a concurrent check-out of either aborts the whole swap.
    const swapA = await db.prepare("UPDATE stays SET room_id = ?, room_type_id = (SELECT room_type_id FROM rooms WHERE id = ?) WHERE id = ? AND status = 'CHECKED_IN'").run(b.room_id, b.room_id, a.id);
    const swapB = await db.prepare("UPDATE stays SET room_id = ?, room_type_id = (SELECT room_type_id FROM rooms WHERE id = ?) WHERE id = ? AND status = 'CHECKED_IN'").run(a.room_id, a.room_id, b.id);
    if (swapA.changes !== 1 || swapB.changes !== 1) {
      throw new ReservationError('STAY_CHANGED_CONCURRENTLY', 'تغيّرت حالة إحدى الإقامتين أثناء التبديل (ربما سُجّلت مغادرة من جهاز آخر) — حدّث الصفحة وتأكد قبل إعادة المحاولة', 409);
    }
    await db.prepare('INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by) SELECT property_id, booking_id, id, ?, ?, ? FROM stays WHERE id IN (?, ?)').run(
      'ROOM_SWAPPED',
      reason || 'Room swap between two stays',
      req.user!.id,
      a.id,
      b.id
    );

    // Arabic audit on both stays, so the swap shows in each booking's audit view.
    if (infoA && infoB) {
      for (const [info, fromRoom, toRoom] of [
        [infoA, infoA.room_number, infoB.room_number],
        [infoB, infoB.room_number, infoA.room_number]
      ] as const) {
        await writeArabicAuditLog(db, {
          propertyId: pid,
          userId: req.user!.id,
          username: req.user!.username,
          action: 'STAY_ROOM_SWAPPED',
          entityType: 'STAY',
          entityId: info.id,
          entityLabel: info.stay_number,
          messageAr: `تم تبديل غرفة الإقامة من ${fromRoom} إلى ${toRoom} في الحجز ${info.booking_number}${reason ? ` — السبب: ${reason}` : ''}`,
          reason: reason || '',
          before: { room: fromRoom },
          after: { room: toRoom }
        });
      }
    }
  });
  broadcastEvent(pid, 'RESERVATION_CHANGED', { swapped: [stayIdA, stayIdB] });
  res.json({ ok: true });
});

pmsRouter.post('/reservations/stays/:id/guests', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const stayId = Number(req.params.id);
  const { guestId, action } = req.body || {};
  if (action === 'REMOVE') {
    await db.prepare('DELETE FROM stay_guests WHERE stay_id = ? AND guest_id = ?').run(stayId, Number(guestId));
  } else {
    await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, false) ON CONFLICT DO NOTHING').run(stayId, Number(guestId));
  }
  // Arabic audit on the stay, so the guest change shows in the booking's audit view.
  const gInfo = await db
    .prepare(
      `SELECT s.stay_number, s.booking_id, r.room_number, b.booking_number,
              COALESCE(NULLIF(g.full_name_ar, ''), g.full_name) AS guest_name
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
       LEFT JOIN guests g ON g.id = ?
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(Number(guestId), stayId, req.user!.propertyId) as
    | { stay_number: string; booking_id: number; room_number: string; booking_number: string; guest_name: string | null }
    | undefined;
  if (gInfo) {
    await writeArabicAuditLog(db, {
      propertyId: req.user!.propertyId,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'STAY_GUEST_CHANGED',
      entityType: 'STAY',
      entityId: stayId,
      entityLabel: gInfo.stay_number,
      messageAr:
        action === 'REMOVE'
          ? `تم حذف النزيل ${gInfo.guest_name || ''} من إقامة غرفة ${gInfo.room_number} في الحجز ${gInfo.booking_number}`
          : `تمت إضافة النزيل ${gInfo.guest_name || ''} إلى إقامة غرفة ${gInfo.room_number} في الحجز ${gInfo.booking_number}`,
      after: { guestId: Number(guestId), action: action === 'REMOVE' ? 'REMOVE' : 'ADD' }
    });
  }
  res.json({ ok: true });
});

// One-tap convert TENTATIVE («قيد الانتظار») <-> CONFIRMED for a whole
// booking (migration 053). Same permission as booking edit; audited
// in the service. CONFIRMED -> TENTATIVE is refused once payments or
// posted charges exist (see convertBookingStatus).
pmsRouter.post('/reservations/bookings/:id/status', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => ({
    body: await convertBookingStatus(db, {
      propertyId: req.user!.propertyId,
      bookingId: Number(req.params.id),
      status: (req.body || {}).status,
      user: req.user!
    })
  }));
});

// Extend a tentative booking's confirmation deadline (migration
// 054): +hours from the current deadline (or now), warned flag
// reset, audited in the service. Same permission as booking edit.
pmsRouter.post('/reservations/bookings/:id/tentative-extend', requireAuth, requirePermission('reservations.edit'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => ({
    body: await extendTentativeDeadline(db, {
      propertyId: req.user!.propertyId,
      bookingId: Number(req.params.id),
      hours: Number((req.body || {}).hours),
      user: req.user!
    })
  }));
});

pmsRouter.post('/reservations/stays/:id/check-in', requireAuth, requirePermission('frontdesk.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => ({
    body: await checkInStay(db, req.user!.propertyId, Number(req.params.id), req.user!, {
      forceClean: Boolean((req.body || {}).forceClean),
      earlyOverrideReason: (req.body || {}).earlyOverrideReason,
      overrideReason: (req.body || {}).overrideReason
    })
  }));
});

pmsRouter.post('/reservations/stays/:id/check-out', requireAuth, requirePermission('frontdesk.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => ({
    body: await checkOutStay(db, req.user!.propertyId, Number(req.params.id), req.user!, {
      forceWithBalance: Boolean((req.body || {}).forceWithBalance),
      overrideReason: (req.body || {}).overrideReason
    })
  }));
});

// The policy fee for a stay (read-only): the cancel dialog shows it
// before the receptionist types a fee, so a waiver is a visible choice,
// not a silent zero.
pmsRouter.get('/reservations/stays/:id/cancel-policy', requireAuth, requirePermission('reservations.cancel'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pol = await getPolicyCancellationFee(db, req.user!.propertyId, Number(req.params.id));
  res.json({ ok: true, ...pol });
});

pmsRouter.post('/reservations/stays/:id/cancel', requireAuth, requirePermission('reservations.cancel'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const stayId = Number(req.params.id);
  const { reason, cancellationFee, commissionTreatment, commissionAmount } = req.body || {};
  const override = cancellationFee !== undefined && cancellationFee !== null ? Number(cancellationFee) : undefined;

  // P0 (Track 1): waiving/reducing the fee below the policy fee needs a
  // manager approval — it never cancels silently. The stay is NOT
  // cancelled here: a BOOKING_CANCEL_FEE approval request is created
  // (rule: FRONT_DESK_MANAGER, 1 level) and the manager's approval
  // executes the cancellation with the approved fee. Fees at or above
  // the policy fee, and no explicit fee (policy applies), cancel
  // directly exactly as before. A negative fee still falls through to
  // cancelStay, which rejects it.
  if (override !== undefined && !Number.isNaN(override) && override >= 0) {
    const pol = await getPolicyCancellationFee(db, pid, stayId);
    const isChannelCollected = Boolean(pol.channelId) && pol.collectionMode === 'CHANNEL_COLLECTED';
    const commissionOk =
      !isChannelCollected ||
      (commissionTreatment && ['WAIVED', 'CHARGED', 'CHARGED_PARTIAL'].includes(commissionTreatment));
    if (override < pol.policyFee - 0.005 && commissionOk) {
      const waivedAmount = roundMoney(pol.policyFee - override);
      const approval = await withTransaction(async () => { const db = getDb(); return await createApprovalRequest(db, {
          propertyId: pid,
          operationType: 'BOOKING_CANCEL_FEE',
          entityType: 'STAY',
          entityId: stayId,
          bookingId: pol.bookingId,
          amount: waivedAmount,
          currency: pol.currency,
          reason: (reason || 'Cancelled').trim() || 'Cancellation fee waived below policy',
          payload: {
            stayId,
            bookingId: pol.bookingId,
            policyFee: pol.policyFee,
            requestedFee: override,
            waivedAmount,
            reason: (reason || 'Cancelled').trim() || 'Cancelled',
            commissionTreatment,
            commissionAmount: commissionAmount !== undefined && commissionAmount !== null ? Number(commissionAmount) : undefined
          },
          requestedBy: req.user!.id
        }); }
      );
      return res.status(202).json({
        ok: false,
        approvalRequired: true,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        policyFee: pol.policyFee,
        requestedFee: override,
        waivedAmount,
        currency: pol.currency,
        bookingNumber: pol.bookingNumber,
        message: `تخفيض رسوم الإلغاء من ${pol.policyFee} إلى ${override} ${pol.currency} يحتاج اعتماد مدير — أُرسل الطلب ${approval.requestNumber}، ولم تُلغَ الإقامة بعد`
      });
    }
  }

  // QA28 role-tampering: cancelling a stay whose booking already has
  // APPROVED collection above the fee + remaining stays silently
  // stranded the money as overpayment (fake booking, collect, cancel,
  // pocket). Same approval door as a fee waiver — the stay is NOT
  // cancelled until a manager approves; SoD blocks self-approval.
  if (!['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode)) {
    const pol = await getPolicyCancellationFee(db, pid, stayId);
    const feeEff = override !== undefined && !Number.isNaN(override) && override >= 0 ? override : pol.policyFee;
    const coll = await db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'INBOUND' THEN COALESCE(amount_booking_currency, amount)
                                 WHEN direction = 'REFUND' THEN -COALESCE(amount_booking_currency, amount)
                                 ELSE 0 END), 0) AS collected
       FROM payments WHERE booking_id = ? AND property_id = ? AND status = 'APPROVED'`
    ).get(pol.bookingId, pid) as { collected: number };
    const others = await db.prepare(
      `SELECT COALESCE(SUM(total_room_amount), 0) AS t FROM stays
       WHERE booking_id = ? AND property_id = ? AND id <> ?
         AND status IN ('CONFIRMED','TENTATIVE','CHECKED_IN')`
    ).get(pol.bookingId, pid, stayId) as { t: number };
    const excess = roundMoney(Number(coll?.collected || 0) - feeEff - Number(others?.t || 0));
    if (excess > 0.005) {
      const approval = await withTransaction(async () => { const db = getDb(); return await createApprovalRequest(db, {
          propertyId: pid,
          operationType: 'BOOKING_CANCEL_FEE',
          entityType: 'STAY',
          entityId: stayId,
          bookingId: pol.bookingId,
          amount: excess,
          currency: pol.currency,
          reason: (reason || 'Cancelled').trim() || 'Cancel collected booking',
          payload: {
            stayId,
            bookingId: pol.bookingId,
            policyFee: pol.policyFee,
            requestedFee: feeEff,
            waivedAmount: excess,
            collectedExcess: excess,
            reason: (reason || 'Cancelled').trim() || 'Cancelled',
            commissionTreatment,
            commissionAmount: commissionAmount !== undefined && commissionAmount !== null ? Number(commissionAmount) : undefined
          },
          requestedBy: req.user!.id
        }); }
      );
      return res.status(202).json({
        ok: false,
        approvalRequired: true,
        approvalRequestId: approval.id,
        approvalRequestNumber: approval.requestNumber,
        policyFee: pol.policyFee,
        requestedFee: feeEff,
        collectedExcess: excess,
        currency: pol.currency,
        bookingNumber: pol.bookingNumber,
        message: `على الحجز تحصيل معتمد يزيد عن رسوم الإلغاء وباقي الإقامات بمقدار ${excess} ${pol.currency} — الإلغاء يحتاج اعتماد مدير حتى يُسترد المبلغ بمسار معتمد، أُرسل الطلب ${approval.requestNumber} ولم تُلغَ الإقامة بعد`
      });
    }
  }

  const result = await withTransaction(async () => { const db = getDb(); return await cancelStay(
      db,
      pid,
      stayId,
      req.user!,
      reason || 'Cancelled',
      override,
      commissionTreatment,
      commissionAmount !== undefined && commissionAmount !== null ? Number(commissionAmount) : undefined
    ); }
  );
  res.json({ ok: true, ...result });
});

// Mark a stay as no-show (migration 014): the guest never arrived.
// Fee = no_show_fee_nights × nightly rate (Settings, default 1 night),
// charged once as a folio charge with a balanced journal entry.
pmsRouter.post('/reservations/stays/:id/no-show', requireAuth, requirePermission('reservations.cancel'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const stayId = Number(req.params.id);
  const { reason, noShowFee } = req.body || {};
  // QA28: no-show on a booking collected above the no-show fee +
  // remaining stays strands the excess as overpayment — manager only.
  if (!['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode)) {
    const stayRow = await db.prepare(
      'SELECT booking_id, nightly_rate FROM stays WHERE id = ? AND property_id = ?'
    ).get(stayId, pid) as { booking_id: number; nightly_rate: number } | undefined;
    if (stayRow) {
      const feeEff = noShowFee !== undefined && noShowFee !== null ? Number(noShowFee) : Number(stayRow.nightly_rate || 0);
      const coll = await db.prepare(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'INBOUND' THEN COALESCE(amount_booking_currency, amount)
                                   WHEN direction = 'REFUND' THEN -COALESCE(amount_booking_currency, amount)
                                   ELSE 0 END), 0) AS collected
         FROM payments WHERE booking_id = ? AND property_id = ? AND status = 'APPROVED'`
      ).get(stayRow.booking_id, pid) as { collected: number };
      const others = await db.prepare(
        `SELECT COALESCE(SUM(total_room_amount), 0) AS t FROM stays
         WHERE booking_id = ? AND property_id = ? AND id <> ?
           AND status IN ('CONFIRMED','TENTATIVE','CHECKED_IN')`
      ).get(stayRow.booking_id, pid, stayId) as { t: number };
      const excess = roundMoney(Number(coll?.collected || 0) - feeEff - Number(others?.t || 0));
      if (excess > 0.005) {
        return res.status(409).json({
          error: 'COLLECTED_EXCEEDS_NO_SHOW_FEE',
          message: `على الحجز تحصيل معتمد يزيد عن رسوم عدم الحضور وباقي الإقامات بمقدار ${excess} — تسجيل عدم الحضور هنا يحتاج مدير الفندق حتى يُسترد الفائض بمسار معتمد`
        });
      }
    }
  }
  const result = await withTransaction(async () => { const db = getDb(); return await markStayNoShow(
      db,
      pid,
      stayId,
      req.user!,
      reason || 'No-show',
      noShowFee !== undefined && noShowFee !== null ? Number(noShowFee) : undefined
    ); }
  );
  res.json({ ok: true, ...result });
});

pmsRouter.post('/reservations/calculate', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const { roomId, ratePlanId, checkInDate, checkOutDate, nightlyRateOverride, taxExempt, halfDayMode, suiteId, suiteMode, currency, staleRateConfirmed, extraBeds } = req.body || {};
  const db = getDb();
  // The quote is in the booking currency: room/suite rates are base
  // currency and convert at the live rate (see resolveBookingFxRate).
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, currency, Boolean(staleRateConfirmed));
  // Extra-bed quote (migration 053): same resolveExtraBed the create
  // path snapshots, so the wizard's «سرير إضافي» line matches the saved
  // folio to the piastre, FX included. For a whole suite the wizard
  // sends the TOTAL beds across its rooms (per-stay cap is enforced at
  // create), so price is probed with one bed and scaled. When the
  // setting is off (price 0) the quote reports disabled instead of
  // failing the whole preview — create still refuses with
  // EXTRA_BED_DISABLED, and the wizard hides the stepper at price 0.
  const quoteExtraBed = async (bedsRaw: unknown, nights: number) => {
    const beds = Math.max(0, Math.floor(Number(bedsRaw) || 0));
    if (beds === 0) return { extraBeds: 0, extraBedPrice: 0, extraBedAmount: 0, extraBedDisabled: false };
    if (suiteMode !== 'WHOLE') normalizeExtraBeds(beds);
    try {
      const probe = await resolveExtraBed(db, req.user!.propertyId, { beds: 1, nights: 1, fxRate });
      return {
        extraBeds: beds,
        extraBedPrice: probe.price,
        extraBedAmount: roundMoney(beds * probe.price * nights),
        extraBedDisabled: false
      };
    } catch (e) {
      if (e instanceof ReservationError && e.code === 'EXTRA_BED_DISABLED') {
        return { extraBeds: beds, extraBedPrice: 0, extraBedAmount: 0, extraBedDisabled: true };
      }
      throw e;
    }
  };
  // Whole-suite quote: price the suite ONCE on its whole rate (tax/service
  // computed once on the suite total, distributed across the rooms) so the
  // wizard preview matches the saved booking exactly.
  if (suiteMode === 'WHOLE' && suiteId) {
    const suitePricing = await calculateWholeSuitePricing(
      db,
      req.user!.propertyId,
      Number(suiteId),
      String(checkInDate),
      String(checkOutDate),
      // Tax/service are opt-in: absent means no tax (taxExempt=true).
      taxExempt !== undefined ? Boolean(taxExempt) : true,
      fxRate
    );
    const halfDayCount =
      halfDayMode === 'BOTH' ? 2 : halfDayMode === 'BEFORE' || halfDayMode === 'AFTER' ? 1 : 0;
    const halfDayPercent = await getHalfDayPercent(db, req.user!.propertyId);
    const halfDayAmt = halfDayAmount(suitePricing.suiteRate, halfDayPercent, halfDayCount);
    const suiteExtraBed = await quoteExtraBed(extraBeds, suitePricing.nights);
    res.json({
      nights: suitePricing.nights,
      mealPlan: 'RO',
      nightlyRate: suitePricing.suiteRate,
      subtotalRoom: suitePricing.subtotalRoom,
      serviceCharge: suitePricing.serviceChargeAmount,
      taxAmount: suitePricing.taxAmount,
      cityTaxAmount: suitePricing.cityTaxAmount,
      totalRoomAmount: suitePricing.totalRoomAmount,
      suiteMode: 'WHOLE',
      suiteRate: suitePricing.suiteRate,
      perRoom: suitePricing.perRoom,
      halfDayMode: halfDayMode || 'NONE',
      halfDayCount,
      halfDayPercent,
      halfDayAmount: halfDayAmt,
      ...suiteExtraBed
    });
    return;
  }
  const pricing = await calculateStayPricing(
    db,
    req.user!.propertyId,
    Number(roomId),
    ratePlanId ? Number(ratePlanId) : null,
    String(checkInDate),
    String(checkOutDate),
    nightlyRateOverride ? Number(nightlyRateOverride) : undefined,
    // Tax/service are opt-in: absent means no tax (taxExempt=true).
    taxExempt !== undefined ? Boolean(taxExempt) : true,
    fxRate
  );
  const halfDayCount =
    halfDayMode === 'BOTH' ? 2 : halfDayMode === 'BEFORE' || halfDayMode === 'AFTER' ? 1 : 0;
  const halfDayPercent = await getHalfDayPercent(db, req.user!.propertyId);
  const halfDayAmt = halfDayAmount(pricing.nightlyRate, halfDayPercent, halfDayCount);
  const stayExtraBed = await quoteExtraBed(extraBeds, pricing.nights);
  res.json({ ...pricing, halfDayMode: halfDayMode || 'NONE', halfDayCount, halfDayPercent, halfDayAmount: halfDayAmt, ...stayExtraBed });
});

// Live edit preview — same pricing math as the save, read-only.
pmsRouter.post('/reservations/bookings/:id/preview', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const b = req.body || {};
  // Price the preview in the (possibly new) booking currency — live rate,
  // resolved before the read (see resolveBookingFxRate).
  const bookingRow = await db
    .prepare('SELECT currency FROM bookings WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { currency: string } | undefined;
  const fxRate = await resolveBookingFxRate(db, req.user!.propertyId, b.currency || bookingRow?.currency, Boolean(b.staleRateConfirmed));
  const out = await previewBookingEdit(db, {
    propertyId: req.user!.propertyId,
    bookingId: Number(req.params.id),
    currency: b.currency,
    discountType: b.discountType,
    discountValue: b.discountValue !== undefined && b.discountValue !== null ? Number(b.discountValue) : undefined,
    depositExpected: b.depositExpected !== undefined && b.depositExpected !== null ? Number(b.depositExpected) : undefined,
    taxExempt: b.taxExempt !== undefined ? Boolean(b.taxExempt) : undefined,
    ratePlanId: b.ratePlanId !== undefined && b.ratePlanId !== null ? Number(b.ratePlanId) : undefined,
    halfDayMode: b.halfDayMode,
    fxRate,
    stays: Array.isArray(b.stays)
      ? b.stays.map((s: Record<string, unknown>) => ({
          id: s.id ? Number(s.id) : undefined,
          roomId: s.roomId ? Number(s.roomId) : undefined,
          checkInDate: s.checkInDate as string | undefined,
          checkOutDate: s.checkOutDate as string | undefined,
          ratePlanId: s.ratePlanId ? Number(s.ratePlanId) : undefined,
          adults: s.adults !== undefined ? Number(s.adults) : undefined,
          children: s.children !== undefined ? Number(s.children) : undefined,
          extraBeds: s.extraBeds !== undefined && s.extraBeds !== null ? Number(s.extraBeds) : undefined,
          nightlyRateOverride: s.nightlyRateOverride !== undefined ? Number(s.nightlyRateOverride) : undefined,
          halfDayBefore: s.halfDayBefore !== undefined ? Boolean(s.halfDayBefore) : undefined,
          halfDayAfter: s.halfDayAfter !== undefined ? Boolean(s.halfDayAfter) : undefined
        }))
      : undefined
  });
  res.json(out);
});

// ===== FRONT DESK =====
pmsRouter.get('/frontdesk/board', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = formatDateISO();
  const tomorrow = addDaysISO(today, 1);
  const thirtyDaysAgo = addDaysISO(today, -30);
  const baseCurrency = await getBaseCurrency(db, pid);

  // Speed batch B: slim stay columns (was s.* — every stay column on
  // every board list, 181KB) + batched enrichment below.
  const baseQuery = `
    SELECT s.id, s.booking_id, s.stay_number, s.room_id, s.room_type_id, s.rate_plan_id, s.meal_plan,
           s.check_in_date, s.check_out_date, s.adults, s.children, s.nightly_rate,
           s.base_nightly_rate, s.total_room_amount, s.status, s.notes,
           s.half_day_before, s.half_day_after, s.half_day_amount, s.suite_id,
           s.channel_gross, s.channel_commission, s.channel_net_receivable,
           s.collection_mode, s.extension_of_stay_id, s.extra_beds, s.extra_bed_amount,
           s.early_check_in_requested, s.early_check_in_time,
           r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
           COALESCE(r.base_rate_override, rt.base_rate) AS live_base_rate,
           bk.booking_number, bk.currency AS booking_currency, bk.notes AS booking_notes,
           bk.status AS booking_status, bk.tentative_deadline_at,
           EXISTS(SELECT 1 FROM guest_notes gn WHERE gn.guest_id = g.id) AS has_guest_note,
           g.id AS guest_id, g.full_name, g.full_name_ar, g.phone, g.vip_level,
           g.is_blacklisted, g.blacklist_reason, g.vip_reason
    FROM stays s
    JOIN rooms r ON r.id = s.room_id
    JOIN room_types rt ON rt.id = s.room_type_id
    JOIN bookings bk ON bk.id = s.booking_id
    JOIN guests g ON g.id = bk.primary_guest_id
    WHERE s.property_id = ?
  `;

  // Balance still owed per booking — batched financials + channel
  // badges for the whole board (speed batch B; was ~12 queries per
  // stay). Approved payments only — pending never reduces the
  // OFFICIAL due (balance_due); guest_due/pending_* travel alongside
  // so the board shows «معلّق بانتظار التأكيد» instead of «غير مدفوع».
  type BoardFin = { balanceDue: number; guestDue: number; pendingAmount: number; pendingCoveredDue: number };
  const finByBooking = new Map<number, BoardFin>();
  const badgeByBooking = new Map<number, Awaited<ReturnType<typeof getBookingChannelBadge>>>();
  const finFor = (bookingId: number): BoardFin =>
    finByBooking.get(bookingId) || { balanceDue: 0, guestDue: 0, pendingAmount: 0, pendingCoveredDue: 0 };
  const badgeFor = (bookingId: number) =>
    badgeByBooking.get(bookingId) || { channel: null, stays: {} as Record<number, never> };
  const withBalance = (rows: any[]) =>
    rows.map((row) => {
      const { booking_currency, ...rest } = row as Record<string, unknown>;
      const currency = String((booking_currency as string) || baseCurrency);
      const fin = finFor(Number((row as Record<string, unknown>).booking_id));
      const badge = badgeFor(Number((row as Record<string, unknown>).booking_id));
      const stayBadge = (badge.stays as Record<number, { settlementStatus?: string | null; channelNightlyRate?: number | null; directNightlyRate?: number | null; channelReceived?: number; channelOutstanding?: number }>)[Number((row as Record<string, unknown>).id)];
      return {
        ...rest,
        balance_due: fin.balanceDue,
        guest_due: fin.guestDue,
        pending_amount: fin.pendingAmount,
        pending_covered_due: fin.pendingCoveredDue,
        balance_currency: currency,
        channel_code: badge.channel?.code ?? null,
        channel_name_ar: badge.channel?.nameAr ?? null,
        settlement_status: stayBadge?.settlementStatus ?? badge.channel?.settlementStatus ?? null,
        channel_nightly_rate: stayBadge?.channelNightlyRate ?? null,
        direct_nightly_rate: stayBadge?.directNightlyRate ?? null,
        channel_received: stayBadge?.channelReceived ?? 0,
        channel_outstanding: stayBadge?.channelOutstanding ?? 0
      };
    });

  // Track E big-data (2026-12-23): these lists were UNBOUNDED.
  // Forgotten CONFIRMED past arrivals / never-checked-out stays
  // accumulate forever — at ~2,000 stale rows the board was a
  // 2.7 MB payload taking 1.4-3.1s, and it only grows. Cap each
  // list (oldest/most urgent first for overdue); totals ride
  // along in the response so the UI can say «+N more» instead of
  // silently hiding rows. Caps sit far above any real hotel's
  // room count, so a healthy board is byte-identical.
  const [arrivals, departures, inHouse, overdue, tomorrowArrivals, tentativeArrivals, checkedOutRows] = await Promise.all([
    db.prepare(`${baseQuery} AND s.check_in_date = ? AND s.status = 'CONFIRMED' ORDER BY r.room_number LIMIT 500`).all(pid, today),
    db.prepare(`${baseQuery} AND s.check_out_date = ? AND s.status = 'CHECKED_IN' ORDER BY r.room_number LIMIT 500`).all(pid, today),
    db.prepare(`${baseQuery} AND s.status = 'CHECKED_IN' ORDER BY r.room_number LIMIT 500`).all(pid),
    db.prepare(`${baseQuery} AND ((s.check_in_date < ? AND s.status = 'CONFIRMED') OR (s.check_out_date < ? AND s.status = 'CHECKED_IN')) ORDER BY s.check_in_date LIMIT 200`).all(pid, today, today),
    db.prepare(`${baseQuery} AND s.check_in_date = ? AND s.status = 'CONFIRMED' ORDER BY r.room_number`).all(pid, tomorrow),
    // Tentative («قيد الانتظار») arrivals today/tomorrow: visible on
    // the board with their confirmation deadline, but NOT counted as
    // confirmed arrivals — a separate list.
    db.prepare(`${baseQuery} AND s.check_in_date IN (?, ?) AND s.status = 'TENTATIVE' ORDER BY s.check_in_date, r.room_number`).all(pid, today, tomorrow),
    // Checked out in the last 30 days (slim rows; balance filter below).
    db.prepare(
      `SELECT s.id, s.booking_id, s.check_out_date, r.room_number,
              bk.booking_number, bk.currency AS booking_currency,
              g.full_name, g.full_name_ar
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings bk ON bk.id = s.booking_id
       JOIN guests g ON g.id = bk.primary_guest_id
       WHERE s.property_id = ? AND s.status = 'CHECKED_OUT' AND s.check_out_date >= ? AND s.check_out_date <= ?
       ORDER BY s.check_out_date ASC, r.room_number`
    ).all(pid, thirtyDaysAgo, today)
  ]) as [any[], any[], any[], any[], any[], any[], any[]];

  // One batched financials load for every booking on the board +
  // checked-out candidates; badges only for board rows + the first
  // 20 checked-out-with-balance (never for settled history).
  {
    const boardRows = [...arrivals, ...departures, ...inHouse, ...overdue, ...tomorrowArrivals, ...tentativeArrivals];
    const allIds = [...boardRows, ...checkedOutRows].map((r) => Number(r.booking_id));
    const fins = await getBookingFinancialSummaries(db, allIds);
    for (const [id, fin] of fins) {
      finByBooking.set(id, {
        balanceDue: Math.max(0, roundMoney(fin.balanceDue)),
        guestDue: Math.max(0, roundMoney(fin.guestDue)),
        pendingAmount: roundMoney(fin.pendingApprovalAmount),
        pendingCoveredDue: roundMoney(fin.pendingCoveredDue)
      });
    }
    const owingIds: number[] = [];
    for (const row of checkedOutRows) {
      if (finFor(Number(row.booking_id)).balanceDue <= 0) continue;
      owingIds.push(Number(row.booking_id));
      if (owingIds.length >= 20) break;
    }
    const badges = await getBookingChannelBadges(db, pid, [...boardRows.map((r) => Number(r.booking_id)), ...owingIds]);
    for (const [id, badge] of badges) badgeByBooking.set(id, badge);
  }

  // Checked out in the last 30 days, still owing money. Oldest
  // check-out first, max 20. Inclusion stays on the OFFICIAL balance
  // due; guest_due / pending_* ride along for «معلّق» display.
  const checkedOutWithBalance: Array<{
    booking_id: number;
    booking_number: string;
    guest_name: string;
    room_number: string;
    check_out_date: string;
    balance_due: number;
    guest_due: number;
    pending_amount: number;
    pending_covered_due: number;
    currency: string;
    channel_code: string | null;
    channel_name_ar: string | null;
    settlement_status: string | null;
  }> = [];
  for (const row of checkedOutRows) {
    const fin = finFor(Number(row.booking_id));
    if (fin.balanceDue <= 0) continue;
    const badge = badgeFor(Number(row.booking_id));
    const stayBadge = (badge.stays as Record<number, { settlementStatus?: string | null }>)[Number(row.id)];
    checkedOutWithBalance.push({
      booking_id: Number(row.booking_id),
      booking_number: row.booking_number,
      guest_name: row.full_name_ar || row.full_name,
      room_number: row.room_number,
      check_out_date: row.check_out_date,
      balance_due: fin.balanceDue,
      guest_due: fin.guestDue,
      pending_amount: fin.pendingAmount,
      pending_covered_due: fin.pendingCoveredDue,
      currency: String(row.booking_currency || baseCurrency),
      channel_code: badge.channel?.code ?? null,
      channel_name_ar: badge.channel?.nameAr ?? null,
      settlement_status: stayBadge?.settlementStatus ?? badge.channel?.settlementStatus ?? null
    });
    if (checkedOutWithBalance.length >= 20) break;
  }

  // ---- KPIs ----
  const arrivalsDone = (
    await db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_in_date = ? AND status = 'CHECKED_IN'").get(pid, today) as {
      cnt: number;
    }
  ).cnt;
  const departuresDone = (
    await db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_out_date = ? AND status = 'CHECKED_OUT'").get(pid, today) as {
      cnt: number;
    }
  ).cnt;

  // Same roomStats query as /dashboard (active rooms only).
  const roomStats = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available,
         SUM(CASE WHEN status = 'OCCUPIED' THEN 1 ELSE 0 END) AS occupied,
         SUM(CASE WHEN status = 'RESERVED' THEN 1 ELSE 0 END) AS reserved,
         SUM(CASE WHEN status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN status IN ('MAINTENANCE','OUT_OF_SERVICE') THEN 1 ELSE 0 END) AS maintenance
       FROM rooms WHERE property_id = ? AND is_active = true`
    )
    .get(pid) as Record<string, number>;

  // POSTED revenue JE lines today (same query as /dashboard revToday).
  // JE lines are already in the base currency — no FX conversion here.
  const revenueToday = (
    await db
      .prepare(
        `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS amt
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE je.property_id = ? AND je.status = 'POSTED' AND je.entry_date = ? AND coa.account_type = 'REVENUE'`
      )
      .get(pid, today) as { amt: number }
  ).amt;
  // POSTED expense JE lines today (same pattern as /dashboard expMonth).
  const expensesToday = (
    await db
      .prepare(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS amt
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE je.property_id = ? AND je.status = 'POSTED' AND je.entry_date = ? AND coa.account_type = 'EXPENSE'`
      )
      .get(pid, today) as { amt: number }
  ).amt;

  // ---- Payments, FX-safe ----
  // One row per payment with everything needed to convert it and to
  // derive its collection method: the amount in the booking's currency
  // (migration 007), the booking's currency, the payment's own currency
  // and the container kind (migration 016). created_at is
  // datetime('now') — 'YYYY-MM-DD HH:MM:SS' — so a half-open range on
  // created_at is the UTC calendar day, matching formatDateISO (also UTC-based).
  const paymentCols = `
    SELECT p.id, p.amount, p.currency, p.amount_booking_currency, p.payment_method,
           p.container_id, p.created_at,
           bk.currency AS booking_currency, cc.kind AS container_kind
    FROM payments p
    LEFT JOIN bookings bk ON bk.id = p.booking_id
    LEFT JOIN cash_containers cc ON cc.id = p.container_id
  `;
  const approvedToday = await db
    .prepare(`${paymentCols} WHERE p.property_id = ? AND p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.created_at >= ? AND p.created_at < ?`)
    .all(pid, today + ' 00:00:00', addDaysISO(today, 1) + ' 00:00:00') as any[];
  const pendingRows = await db
    .prepare(`${paymentCols} WHERE p.property_id = ? AND p.status = 'PENDING_APPROVAL' AND p.direction = 'INBOUND'`)
    .all(pid) as any[];

  // Express a payment as { amount, currency } for sumInBaseCurrency.
  // Prefer amount_booking_currency + booking currency (migration 007);
  // when it was never backfilled, fall back to the original amount in
  // its own currency — never a 1:1 guess across currencies.
  const paymentBaseItem = (p: any): { amount: number; currency: string } => {
    if (p.amount_booking_currency != null && p.booking_currency) {
      return { amount: Number(p.amount_booking_currency), currency: String(p.booking_currency) };
    }
    return { amount: Number(p.amount), currency: String(p.currency) };
  };

  // Collected today: APPROVED payments created today, converted to base
  // at the latest stored rate. A currency with no stored rate is
  // EXCLUDED (never 1:1) and reported so the UI can warn.
  const collectedConv = await sumInBaseCurrency(db, pid, approvedToday.map(paymentBaseItem));
  const collectedToday = roundMoney(collectedConv.total);
  const collectedFxUnconvertedCurrencies = collectedConv.unconvertedCurrencies;

  // Pending approvals: PENDING_APPROVAL payments, any date, same
  // conversion. Pending never reduces any due balance.
  const pendingConv = await sumInBaseCurrency(db, pid, pendingRows.map(paymentBaseItem));
  const pendingAmount = roundMoney(pendingConv.total);
  const pendingCount = pendingRows.length;
  const pendingFxUnconvertedCurrencies = pendingConv.unconvertedCurrencies;

  // Receivables: ONE SQL aggregate over bookings that still owe
  // (speed batch B — was a per-booking loop over ALL bookings).
  // OFFICIAL (approved-only); tentative excluded; pending reported
  // separately above.
  const receivablesConv = await getReceivablesBase(db, pid);
  const receivablesBase = roundMoney(Math.max(0, receivablesConv.total));
  const receivablesFxUnconvertedCurrencies = receivablesConv.unconvertedCurrencies;

  // Collected by method: APPROVED payments created today, grouped by
  // derived method. Unconverted-currency payments are excluded from
  // both amount and count (already reported above).
  const METHOD_LABELS: Record<string, string> = {
    CASH: 'نقدي',
    INSTAPAY: 'إنستاباي',
    CARD: 'بطاقة',
    BANK: 'تحويل بنكي',
    WALLET: 'محفظة',
    OTHER: 'أخرى'
  };
  const deriveMethod = (p: any): string => {
    const kind = String(p.container_kind || '').toUpperCase();
    if (kind) {
      if (kind === 'INSTAPAY') return 'INSTAPAY';
      if (kind === 'WALLET') return 'WALLET';
      if (kind === 'CASH') return 'CASH';
      if (kind === 'BANK') return 'BANK';
      if (kind === 'FAWRY') return 'OTHER';
      if (kind === 'POS_SETTLEMENT') return 'CARD';
      // POS containers carry kind OTHER — fall back to the recorded
      // payment method so a card payment is not mislabelled 'OTHER'.
      if (kind === 'OTHER') {
        const pm = String(p.payment_method || '').toUpperCase();
        if (pm === 'CARD') return 'CARD';
      }
      return 'OTHER';
    }
    const pm = String(p.payment_method || '').toUpperCase();
    if (pm === 'CASH') return 'CASH';
    if (pm === 'CARD') return 'CARD';
    if (pm === 'WALLET') return 'WALLET';
    if (pm === 'BANK_TRANSFER') return 'BANK';
    return 'OTHER';
  };
  // Group by method first, convert each group once (was one
  // sumInBaseCurrency + stored-rate lookup PER payment).
  const itemsByMethod = new Map<string, Array<{ amount: number; currency: string }>>();
  for (const p of approvedToday) {
    const method = deriveMethod(p);
    const list = itemsByMethod.get(method) || [];
    list.push(paymentBaseItem(p));
    itemsByMethod.set(method, list);
  }
  const byMethod = new Map<string, { amount: number; count: number }>();
  for (const [method, items] of itemsByMethod) {
    // Count only convertible payments, exactly as before: convert
    // per currency bucket so an unconvertible currency drops out of
    // both amount and count.
    const byCurrency = new Map<string, Array<{ amount: number; currency: string }>>();
    for (const it of items) {
      const list = byCurrency.get(it.currency) || [];
      list.push(it);
      byCurrency.set(it.currency, list);
    }
    let amount = 0;
    let count = 0;
    for (const bucket of byCurrency.values()) {
      const conv = await sumInBaseCurrency(db, pid, bucket);
      if (conv.unconvertedCurrencies.length > 0) continue;
      amount = roundMoney(amount + conv.total);
      count += bucket.length;
    }
    if (count > 0) byMethod.set(method, { amount, count });
  }
  const collectedByMethod = [...byMethod.entries()]
    .map(([method, v]) => ({ method, label_ar: METHOD_LABELS[method] || 'أخرى', amount: roundMoney(v.amount), count: v.count }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.amount - a.amount);

  const pendingApprovalsCount = (
    await db.prepare("SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'").get(pid) as { cnt: number }
  ).cnt;

  // ---- Housekeeping summary (migration 029) ----
  // Blocking arrivals = arrival today whose room is not ready (hk DIRTY /
  // CLEANING / INSPECTED). One compact object for the dashboard strip;
  // the full board lives at GET /api/housekeeping/board.
  const hkStats = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN hk_status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN hk_status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN hk_status IN ('CLEAN','READY') THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN hk_status = 'INSPECTED' THEN 1 ELSE 0 END) AS inspected
       FROM rooms WHERE property_id = ? AND is_active = true`
    )
    .get(pid) as Record<string, number>;
  const hkBlocking = await db
    .prepare(
      `SELECT s.id AS stay_id, s.room_id, r.room_number, r.hk_status, g.full_name_ar AS guest_name,
              s.early_check_in_requested, s.early_check_in_time,
              ht.id AS task_id, ht.status AS task_status, u.full_name AS assigned_name, ht.due_at
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN housekeeping_tasks ht ON ht.room_id = s.room_id AND ht.work_date = ?
         AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
       LEFT JOIN users u ON u.id = ht.assigned_to
       WHERE s.property_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED'
         AND r.hk_status IN ('DIRTY','CLEANING','INSPECTED')
       ORDER BY r.room_number LIMIT 5`
    )
    .all(today, pid, today) as Array<Record<string, unknown>>;
  const hkTasksToday = await db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'READY' THEN 1 ELSE 0 END) AS ready
       FROM housekeeping_tasks WHERE property_id = ? AND work_date = ?`
    )
    .get(pid, today) as { total: number; ready: number };
  const hkSlaDue = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM housekeeping_tasks
       WHERE property_id = ? AND work_date = ? AND due_at IS NOT NULL
         AND due_at <= ? AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    )
    .get(pid, today, new Date().toISOString().slice(0, 16).replace('T', ' ')) as { c: number };
  const housekeeping = {
    dirty: hkStats.dirty || 0,
    cleaning: hkStats.cleaning || 0,
    ready: hkStats.ready || 0,
    inspectedPending: hkStats.inspected || 0,
    blockingArrivals: hkBlocking.length,
    blockingList: hkBlocking,
    earlyCheckinsWaiting: 0,
    checkoutsPending: departures.length,
    slaDueNow: hkSlaDue.c || 0,
    todayProgressPct: hkTasksToday.total > 0 ? Math.round(((hkTasksToday.ready || 0) / hkTasksToday.total) * 100) : 100,
    tasksToday: hkTasksToday.total || 0
  };

  const totalRooms = roomStats.total || 1;
  const occupancyPct = roundMoney(((roomStats.occupied || 0) / totalRooms) * 100);

  // Custody handovers today (program item 18, GAP §18): the "تسليم"
  // counter next to arrivals/departures. Same single source as the
  // custody ledger in the Shifts page (custody_handovers, via
  // listHandoversToday) — created today only, completed vs pending
  // distinguished. No money moves: handovers are operational records.
  const handoversToday = await listHandoversToday(db, pid, today);

  // True totals behind the capped lists above (track E): the UI
  // can surface «+N» instead of the cap silently hiding stale rows.
  const overdueTotal = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ?
         AND ((check_in_date < ? AND status = 'CONFIRMED') OR (check_out_date < ? AND status = 'CHECKED_IN'))`
      )
      .get(pid, today, today) as { cnt: number }
  ).cnt;
  const inHouseTotal = (
    await db
      .prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND status = 'CHECKED_IN'")
      .get(pid) as { cnt: number }
  ).cnt;

  res.json({
    today,
    overdueTotal,
    inHouseTotal,
    arrivals: withBalance(arrivals),
    departures: withBalance(departures),
    inHouse: withBalance(inHouse),
    overdue: withBalance(overdue),
    tomorrowArrivals: withBalance(tomorrowArrivals),
    tentativeArrivals: withBalance(tentativeArrivals),
    checkedOutWithBalance,
    kpis: {
      arrivalsTotal: arrivals.length,
      arrivalsDone,
      departuresTotal: departures.length,
      departuresDone,
      inHouse: inHouse.length,
      occupancyPct,
      roomsReady: roomStats.available || 0,
      roomsDirty: (roomStats.dirty || 0) + (roomStats.cleaning || 0),
      roomsOutOfService: roomStats.maintenance || 0,
      // QA28 roles: whole-hotel revenue/expenses are manager money —
      // reception board keeps collected/pending/receivables (its own
      // operational strip) but revenue/expenses are null without
      // accounting/owner-reports, same as the assistant and dashboard.
      revenueToday: (req.user!.permissions.includes('accounting.view') || req.user!.permissions.includes('owner_reports.view')) ? roundMoney(revenueToday) : null,
      collectedToday,
      pendingAmount,
      pendingCount,
      receivablesBase,
      expensesToday: (req.user!.permissions.includes('accounting.view') || req.user!.permissions.includes('owner_reports.view')) ? roundMoney(expensesToday) : null
    },
    collectedByMethod,
    pendingApprovalsCount,
    baseCurrency,
    housekeeping,
    // Custody handovers today (program item 18, GAP §18) — same single
    // source as the custody ledger in the Shifts page.
    handoversToday,
    // Extra fields (not in src/pages/frontdesk/types.ts BoardData):
    // currencies that could not be converted to base because no stored
    // FX rate exists — excluded from the totals, never added 1:1.
    collectedFxUnconvertedCurrencies,
    pendingFxUnconvertedCurrencies,
    receivablesFxUnconvertedCurrencies
  });
});

// GET /api/frontdesk/recent-activities — the reception activity feed:
// the latest audit rows (who did what, when), for the Today board.
// Read-only; the audit log is the single source of truth.
pmsRouter.get('/frontdesk/recent-activities', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const limit = clampPaginationInt(req.query.limit, 15, 1, 30);
  const rows = await db
    .prepare(
      `SELECT id, username, action, message_ar, entity_label, entity_type, entity_id, created_at
       FROM audit_logs WHERE property_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
    )
    .all(pid, limit);
  res.json({ activities: rows });
});

// ===== DAILY COLLECTION REMINDERS (migration 034) =====
// The window is an invitation, never an interruption: it appears only
// while the management-set count for the current day/shift is not yet
// reached (GET /today answers shouldShow), and the client records the
// showing with POST /mark-shown. The badge + openable list stay
// available in between. All amounts come from computeCollections —
// approved payments only, FIFO allocation, capped by the real balance
// due; pending-approval payments never reduce a due.
// GET /api/collections/today — receptionist rows (remindable due-today
// + all overdue, never trusted) + window state + frequency.
// GET /api/collections/monitor — manager monitor: expected today /
// collected today / remaining / overdue with aging + trusted follow-ups.
// POST /api/collections/mark-shown — record one window showing for the
// current period (also stamps last_reminder_at on the shown bookings).
pmsRouter.get('/collections/today', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  // QA29 roles: same scoping as /collections/monitor — a receptionist
  // reminder window carries only bookings he created; manager/admin/
  // front-desk-manager see the whole desk.
  const canSeeAllCollections = ['HOTEL_MANAGER', 'SYSTEM_ADMIN', 'FRONT_DESK_MANAGER'].includes(req.user!.roleCode);
  const result = await computeCollections(db, pid, today, canSeeAllCollections ? undefined : { createdBy: req.user!.id });
  const window = await getWindowState(db, pid, result.rows.filter((r) => r.dueToday > 0.005).length, today);
  res.json({
    date: result.date,
    baseCurrency: result.baseCurrency,
    rows: result.rows,
    overdueRows: result.overdueRows,
    pendingRows: result.pendingRows,
    dueTodayCount: result.monitor.dueTodayCount,
    overdueCount: result.monitor.overdueCount,
    expectedTodayBase: result.monitor.expectedToday,
    overdueTotalBase: result.monitor.overdueTotal,
    unconvertedCurrencies: result.monitor.unconvertedCurrencies,
    window,
    frequency: result.frequency,
    frequencyOptions: COLLECTION_FREQUENCY_OPTIONS,
    frequencyLabelAr: collectionFrequencyLabel(result.frequency.raw, 'ar'),
    frequencyLabelEn: collectionFrequencyLabel(result.frequency.raw, 'en')
  });
});

pmsRouter.get('/collections/monitor', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const roleCode = req.user!.roleCode;
  const canSeeMonitor = roleCode === 'HOTEL_MANAGER' || roleCode === 'SYSTEM_ADMIN' || roleCode === 'FRONT_DESK_MANAGER';
  // QA28 roles: canSeeMonitor:false still shipped every row + monitor
  // total. A receptionist now gets only bookings HE created (rows and
  // totals scoped together in computeCollections).
  const result = await computeCollections(db, pid, undefined, canSeeMonitor ? undefined : { createdBy: req.user!.id });
  res.json({
    date: result.date,
    baseCurrency: result.baseCurrency,
    canSeeMonitor,
    rows: result.rows,
    overdueRows: result.overdueRows,
    pendingRows: result.pendingRows,
    followUpRows: result.followUpRows,
    monitor: result.monitor,
    frequency: result.frequency,
    frequencyOptions: COLLECTION_FREQUENCY_OPTIONS,
    frequencyLabelAr: collectionFrequencyLabel(result.frequency.raw, 'ar'),
    frequencyLabelEn: collectionFrequencyLabel(result.frequency.raw, 'en')
  });
});

pmsRouter.post('/collections/mark-shown', requireAuth, requirePermission('frontdesk.operate', 'reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const bookingIds = Array.isArray(b.bookingIds) ? b.bookingIds.map((n: unknown) => Number(n)).filter((n: number) => Number.isFinite(n)) : [];
  const window = await recordWindowShown(db, pid, bookingIds);
  res.json({ ok: true, window, frequency: await getCollectionReminderFrequency(db, pid) });
});

// ===== GUEST CURRENCY EXCHANGE (الصرافة) — front desk =====
// The guest hands the receptionist foreign cash and receives the
// base-currency equivalent from the FD drawer at the STORED rate
// (or the reverse). Money never leaves the drawer: it is a container
// transfer inside CB-FD at the FROZEN quoted amounts. SYSTEM =
// through the Approvals Center; PHONE = manager approved by phone,
// executed immediately, recorder attesting the manager by name.

// GET /api/frontdesk/exchange/options — base currency, FD box, and
// the foreign cash currencies that can be exchanged.
pmsRouter.get('/frontdesk/exchange/options', requireAuth, requirePermission('frontdesk.operate', 'cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const fdBoxId = await getBoxIdByDepartment(db, pid, 'FRONT_DESK');
  const fdBox = fdBoxId
    ? (await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(fdBoxId, pid) as
        | { name_ar: string }
        | undefined)
    : undefined;
  const rows = await db
    .prepare(
      `SELECT id, currency, name_ar FROM cash_containers
       WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) != ? AND is_active = true
       ORDER BY currency ASC`
    )
    .all(pid, base) as Array<{ id: number; currency: string; name_ar: string }>;
  res.json({
    baseCurrency: base,
    fdBoxId,
    fdBoxName: fdBox?.name_ar || '',
    foreignCurrencies: rows.map((r) => ({ code: r.currency, nameAr: r.name_ar, containerId: r.id }))
  });
});

// GET /api/frontdesk/exchange/quote — read-only: validates a planned
// exchange and shows its exact effect without changing any data.
// Problems are reported in `issues` (same codes as the transfer
// preview); `canExecute` is false while any error issue exists.
pmsRouter.get('/frontdesk/exchange/quote', requireAuth, requirePermission('frontdesk.operate', 'cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const direction = String(req.query.direction || 'FOREIGN_TO_BASE').toUpperCase();
  const foreignCurrency = String(req.query.foreignCurrency || '').toUpperCase();
  const foreignAmount = parseStrictMoney(req.query.foreignAmount) ?? 0;
  const base = await getBaseCurrency(db, pid);
  const issues: Array<{ code: string; message: string; maxAvailable?: number }> = [];

  if (!['FOREIGN_TO_BASE', 'BASE_TO_FOREIGN'].includes(direction)) {
    issues.push({ code: 'DIRECTION_INVALID', message: 'اتجاه الصرافة غير صحيح' });
  }
  if (!foreignCurrency || foreignCurrency === base || !(ACTIVE_CURRENCIES as readonly string[]).includes(foreignCurrency)) {
    issues.push({ code: 'CURRENCY_INVALID', message: `عملة الصرافة غير صحيحة — اختر عملة أجنبية من العملات النشطة وليست العملة الأساسية (${base})` });
  }
  if (foreignAmount <= 0) {
    issues.push({ code: 'AMOUNT_INVALID', message: 'مبلغ الصرافة يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط' });
  }

  // Containers resolve nullable here (a quote must report problems,
  // not throw) — the POST path resolves them strictly instead.
  const baseContainer = await db
    .prepare(
      `SELECT * FROM cash_containers
       WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) = ? AND is_shared = true AND is_active = true
       ORDER BY id ASC LIMIT 1`
    )
    .get(pid, base) as { id: number; name_ar: string; currency: string } | undefined;
  if (!baseContainer) {
    throw new AccountingError('CONTAINER_NOT_FOUND', `لا توجد حاوية نقدية مشتركة بالعملة الأساسية (${base})`, 404);
  }
  const foreignContainer = foreignCurrency
    ? (await db
        .prepare(
          `SELECT * FROM cash_containers
           WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) = ? AND is_active = true
           ORDER BY id ASC LIMIT 1`
        )
        .get(pid, foreignCurrency) as { id: number; name_ar: string; currency: string } | undefined)
    : undefined;
  const fdBoxId = await getBoxIdByDepartment(db, pid, 'FRONT_DESK');
  if (!fdBoxId) {
    throw new AccountingError('CASH_BOX_NOT_FOUND', 'لا توجد خزنة استقبال (FRONT_DESK) لتنفيذ الصرافة منها', 404);
  }
  const fdBox = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(fdBoxId, pid) as
    | { name_ar: string }
    | undefined;

  const stored = foreignCurrency && foreignCurrency !== base ? await getStoredRate(db, pid, foreignCurrency, base) : null;
  if (foreignCurrency && foreignCurrency !== base && !stored) {
    issues.push({
      code: 'FX_RATE_UNKNOWN',
      message: `لا يوجد سعر صرف معروف من ${foreignCurrency} إلى ${base} — حدّث أسعار الصرف قبل الصرافة`
    });
  }
  if (foreignCurrency && foreignCurrency !== base && stored && !foreignContainer) {
    issues.push({
      code: 'CONTAINER_NOT_FOUND',
      message: `لا توجد حاوية نقدية بعملة ${foreignCurrency} — لا يمكن صرف هذه العملة`
    });
  }

  const fxRate = stored?.rate ?? null;
  const baseAmount = fxRate !== null && foreignAmount > 0 ? roundMoney(foreignAmount * fxRate) : null;

  const dir = direction as 'FOREIGN_TO_BASE' | 'BASE_TO_FOREIGN';
  const fromContainer = dir === 'FOREIGN_TO_BASE' ? baseContainer : foreignContainer ?? null;
  const toContainer = dir === 'FOREIGN_TO_BASE' ? foreignContainer ?? null : baseContainer;
  const fromAmount =
    baseAmount !== null ? (dir === 'FOREIGN_TO_BASE' ? baseAmount : foreignAmount) : null;

  let sourcePortion: number | null = null;
  if (fromContainer) {
    sourcePortion = await getPortionBalance(db, pid, fromContainer.id, fdBoxId);
    if (fromAmount !== null && sourcePortion < fromAmount) {
      issues.push({
        code: 'INSUFFICIENT_PORTION',
        message: `الحصة المتاحة من حاوية ${fromContainer.name_ar} في خزنة ${fdBox?.name_ar || ''} ${sourcePortion} ${fromContainer.currency} والمبلغ المطلوب ${fromAmount} ${fromContainer.currency}`,
        maxAvailable: sourcePortion
      });
    }
  }

  const canExecute = issues.length === 0;
  const sourcePortionAfter =
    sourcePortion !== null && canExecute && fromAmount !== null ? roundMoney(sourcePortion - fromAmount) : sourcePortion;

  res.json({
    direction,
    foreignCurrency,
    foreignAmount,
    baseCurrency: base,
    baseAmount,
    fxRate,
    fxSource: stored?.source ?? null,
    fxRateAt: stored?.fetchedAt ?? null,
    fromContainerId: fromContainer?.id ?? null,
    fromContainerNameAr: fromContainer?.name_ar ?? null,
    fromContainerCurrency: fromContainer?.currency ?? null,
    toContainerId: toContainer?.id ?? null,
    toContainerNameAr: toContainer?.name_ar ?? null,
    toContainerCurrency: toContainer?.currency ?? null,
    boxId: fdBoxId,
    boxNameAr: fdBox?.name_ar || '',
    sourcePortion,
    sourcePortionAfter,
    issues,
    canExecute
  });
});

// POST /api/frontdesk/exchange — record an exchange. SYSTEM creates
// the exchange PENDING + an approval request (nothing moves until
// the manager approves in the Approvals Center). PHONE executes
// immediately (the recorder attests the manager's phone approval).
pmsRouter.post('/frontdesk/exchange', requireAuth, requirePermission('frontdesk.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db): Promise<{ statusCode?: number; body: Record<string, unknown> }> => {
    const pid = req.user!.propertyId;
    const b = (req.body || {}) as Record<string, unknown>;
    const guestName = String(b.guestName || '').trim();
    const direction = String(b.direction || '').toUpperCase();
    const foreignCurrency = String(b.foreignCurrency || '').toUpperCase();
    const foreignAmount = parseStrictMoney(b.foreignAmount) ?? 0;
    const approvalMethod = String(b.approvalMethod || '').toUpperCase();
    const approverName = String(b.approverName || '').trim();
    const notes = String(b.notes || '').trim() || null;
    const base = await getBaseCurrency(db, pid);

    if (!guestName) throw new AccountingError('VALIDATION', 'اسم الضيف مطلوب', 400);
    if (!['FOREIGN_TO_BASE', 'BASE_TO_FOREIGN'].includes(direction)) {
      throw new AccountingError('INVALID_DIRECTION', 'اتجاه الصرافة غير صحيح', 400);
    }
    if (!foreignCurrency || foreignCurrency === base || !(ACTIVE_CURRENCIES as readonly string[]).includes(foreignCurrency)) {
      throw new AccountingError('CURRENCY_INVALID', `عملة الصرافة غير صحيحة — اختر عملة أجنبية من العملات النشطة وليست العملة الأساسية (${base})`, 400);
    }
    if (foreignAmount <= 0) {
      throw new AccountingError('AMOUNT_INVALID', 'مبلغ الصرافة يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط', 400);
    }
    if (!['SYSTEM', 'PHONE'].includes(approvalMethod)) {
      throw new AccountingError('APPROVAL_METHOD_INVALID', 'طريقة الاعتماد غير صحيحة — SYSTEM أو PHONE', 400);
    }
    if (approvalMethod === 'PHONE' && !approverName) {
      throw new AccountingError('VALIDATION', 'اسم المدير المعتمِد هاتفيًا مطلوب عند الاعتماد بالهاتف', 400);
    }

    const dir = direction as 'FOREIGN_TO_BASE' | 'BASE_TO_FOREIGN';
    // Quote first: an unknown rate refuses 400 here, before any
    // container lookup (a currency with neither a rate nor a
    // container is a rate problem first).
    const quote = await computeExchangeQuote(db, pid, dir, foreignCurrency, foreignAmount);
    const { baseContainer, foreignContainer, fdBoxId } = await resolveExchangeContainers(db, pid, foreignCurrency);

    // Sufficiency dry-run against the FD portion (no auto-cover).
    const { from, to } = exchangeSides(dir, baseContainer, foreignContainer);
    const fromAmount = dir === 'FOREIGN_TO_BASE' ? quote.baseAmount : foreignAmount;
    const sourcePortion = await getPortionBalance(db, pid, from.id, fdBoxId);
    if (sourcePortion < fromAmount) {
      throw new AccountingError(
        'INSUFFICIENT_CASH',
        `الحصة المتاحة من حاوية ${from.name_ar} في خزنة الاستقبال ${sourcePortion} ${from.currency} والمبلغ المطلوب ${fromAmount} ${from.currency}`,
        409
      );
    }

    const exchangeNumber = await nextExchangeNumber(db, pid);
    const ins = await db
      .prepare(
        `INSERT INTO currency_exchanges (
          property_id, exchange_number, guest_name, guest_id, booking_id, stay_id, room_number,
          direction, foreign_currency, foreign_amount, base_currency, base_amount,
          fx_rate, fx_source, fx_rate_at,
          from_container_id, to_container_id, cash_box_id,
          status, approval_method, approver_name, notes, requested_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?, ?)`
      )
      .run(
        pid,
        exchangeNumber,
        guestName,
        b.guestId ? Number(b.guestId) : null,
        b.bookingId ? Number(b.bookingId) : null,
        b.stayId ? Number(b.stayId) : null,
        b.roomNumber ? String(b.roomNumber) : null,
        dir,
        foreignCurrency,
        foreignAmount,
        quote.baseCurrency,
        quote.baseAmount,
        quote.fxRate,
        quote.fxSource,
        quote.fxRateAt,
        from.id,
        to.id,
        fdBoxId,
        approvalMethod,
        approvalMethod === 'PHONE' ? approverName : null,
        notes,
        req.user!.id
      );
    const exchangeId = Number(ins.lastInsertRowid);
    let exchange = await getExchangeOrThrow(db, pid, exchangeId);

    if (approvalMethod === 'SYSTEM') {
      const approval = await createApprovalRequest(db, {
        propertyId: pid,
        operationType: 'CURRENCY_EXCHANGE',
        entityType: 'CURRENCY_EXCHANGE',
        entityId: exchangeId,
        amount: quote.baseAmount,
        currency: base,
        reason: `صرافة: ${guestName} — ${foreignAmount} ${foreignCurrency} = ${quote.baseAmount} ${base} بسعر ${quote.fxRate}`,
        payload: {
          exchangeId,
          direction: dir,
          foreignCurrency,
          foreignAmount,
          baseAmount: quote.baseAmount,
          fxRate: quote.fxRate
        },
        requestedBy: req.user!.id
      });
      await db.prepare('UPDATE currency_exchanges SET approval_request_id = ? WHERE id = ?').run(approval.id, exchangeId);
      exchange = await getExchangeOrThrow(db, pid, exchangeId);
      return {
        statusCode: 201,
        body: {
          ok: true,
          executed: false,
          exchange: serializeExchange(exchange, { approvalRequestNumber: approval.requestNumber }),
          approvalRequestId: approval.id,
          requestNumber: approval.requestNumber,
          voucherNumber: null as string | null,
          journalEntryId: null as number | null,
          journalNumber: null as string | null
        }
      };
    }

    // PHONE: manager approved by phone — execute immediately. The
    // recorder (req.user) attests the approval; the manager's name
    // and the time are recorded in the audit log below.
    const exec = await executeExchangeTransfer(db, pid, exchange, req.user!);
    await db.prepare(
      `UPDATE currency_exchanges
       SET status = 'APPROVED', approval_method = 'PHONE', approver_name = ?,
           journal_entry_id = ?, approved_by = ?,
           approved_at = ?, executed_at = ?, voucher_number = ?
       WHERE id = ?`
    ).run(approverName, exec.journalEntryId, req.user!.id, nowSql(), nowSql(), exchangeNumber, exchangeId);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CURRENCY_EXCHANGE_APPROVED',
      entityType: 'CURRENCY_EXCHANGE',
      entityId: exchangeId,
      entityLabel: exchangeNumber,
      messageAr: `تم تنفيذ صرف عملة بموافقة هاتفية من ${approverName} للضيف ${guestName}: ${foreignAmount} ${foreignCurrency} = ${quote.baseAmount} ${base} بسعر ${quote.fxRate} — سند الصرف ${exchangeNumber} — قيد ${exec.journalNumber}`,
      after: {
        exchangeId,
        voucherNumber: exchangeNumber,
        journalEntryId: exec.journalEntryId,
        approvalMethod: 'PHONE',
        approverName,
        foreignAmount,
        foreignCurrency,
        baseAmount: quote.baseAmount,
        baseCurrency: base,
        fxRate: quote.fxRate
      }
    });
    exchange = await getExchangeOrThrow(db, pid, exchangeId);
    return {
      statusCode: 201,
      body: {
        ok: true,
        executed: true,
        exchange: serializeExchange(exchange, { journalNumber: exec.journalNumber }),
        approvalRequestId: null as number | null,
        requestNumber: null as string | null,
        voucherNumber: exchangeNumber,
        journalEntryId: exec.journalEntryId,
        journalNumber: exec.journalNumber
      }
    };
  });
});

// GET /api/frontdesk/exchange/:id — one exchange with requester /
// approver names, for the receipt modal. Serialized camelCase (see
// serializeExchange) — the raw snake_case row would render every
// field undefined in the modal.
pmsRouter.get('/frontdesk/exchange/:id', requireAuth, requirePermission('frontdesk.operate', 'cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const row = await db
    .prepare(
      `SELECT ce.*, u1.full_name AS requesterName, u2.full_name AS approverUserName,
              ar.request_number AS approvalRequestNumber, je.entry_number AS journalNumber,
              cb.name_ar AS boxNameAr
       FROM currency_exchanges ce
       LEFT JOIN users u1 ON u1.id = ce.requested_by
       LEFT JOIN users u2 ON u2.id = ce.approved_by
       LEFT JOIN approval_requests ar ON ar.id = ce.approval_request_id
       LEFT JOIN journal_entries je ON je.id = ce.journal_entry_id
       LEFT JOIN cash_boxes cb ON cb.id = ce.cash_box_id
       WHERE ce.id = ? AND ce.property_id = ?`
    )
    .get(Number(req.params.id), req.user!.propertyId) as
    | (Record<string, unknown> & {
        requesterName: string | null;
        approverUserName: string | null;
        approvalRequestNumber: string | null;
        journalNumber: string | null;
        boxNameAr: string | null;
      })
    | undefined;
  if (!row) throw new AccountingError('NOT_FOUND', 'عملية الصرافة غير موجودة', 404);
  res.json({
    exchange: serializeExchange(row as unknown as Parameters<typeof serializeExchange>[0], {
      approvalRequestNumber: row.approvalRequestNumber,
      journalNumber: row.journalNumber,
      requesterName: row.requesterName,
      approverUserName: row.approverUserName,
      boxNameAr: row.boxNameAr
    })
  });
});

pmsRouter.get('/frontdesk/handovers', requireAuth, requirePermission('frontdesk.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT sh.*, u1.full_name AS outgoing_name, u2.full_name AS incoming_name, cb.name_ar AS cash_box_name_ar
       FROM shift_handovers sh
       JOIN users u1 ON u1.id = sh.outgoing_user_id
       LEFT JOIN users u2 ON u2.id = sh.incoming_user_id
       LEFT JOIN cash_boxes cb ON cb.id = sh.cash_box_id
       WHERE sh.property_id = ? ORDER BY sh.created_at DESC LIMIT 30`
    )
    .all(req.user!.propertyId);
  res.json({ handovers: rows });
});

pmsRouter.post('/frontdesk/handovers', requireAuth, requirePermission('frontdesk.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { shiftName, cashBoxId, countedCash, openIssues, notes } = req.body || {};
  const cb = cashBoxId
    ? (await db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(cashBoxId), pid) as { current_balance: number } | undefined)
    : undefined;
  const expected = cb ? cb.current_balance : 0;
  const counted = countedCash === undefined || countedCash === null || countedCash === '' ? 0 : parseStrictMoney(countedCash, { allowZero: true });
  if (counted === null) { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'النقدية المعدودة يجب أن تكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط' }); return; }
  const variance = Math.round((counted - expected) * 100) / 100;

  const r = await db
    .prepare(
      `INSERT INTO shift_handovers (property_id, outgoing_user_id, shift_name, shift_date, cash_box_id, expected_cash, counted_cash, variance, open_issues, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(pid, req.user!.id, shiftName || 'MORNING', formatDateISO(), cashBoxId ? Number(cashBoxId) : null, expected, counted, variance, openIssues || '', notes || '');
  const handoverId = Number(r.lastInsertRowid);

  // Shift handover submitted: the manager must receive it (one row per
  // handover). A non-zero variance is also a cash shortage (error).
  // Amounts are in the hotel base currency — the cash box balance is.
  const baseCurrency = await getBaseCurrency(db, pid);
  await emitNotification(db, {
    propertyId: pid,
    type: 'SHIFT_HANDOVER_SUBMITTED',
    audience: { roleCode: 'HOTEL_MANAGER' },
    titleAr: `تسليم وردية — ${shiftName || 'MORNING'}`,
    titleEn: `Shift handover submitted — ${shiftName || 'MORNING'}`,
    bodyAr: `سلّم ${req.user!.fullName} الوردية ${shiftName || 'MORNING'} — المتوقع ${expected} ${baseCurrency} — المعدود ${counted} ${baseCurrency} — الفرق ${variance} ${baseCurrency}${openIssues ? ` — ملاحظات مفتوحة: ${openIssues}` : ''}`,
    bodyEn: `${req.user!.fullName} submitted shift handover ${shiftName || 'MORNING'} — expected ${expected} ${baseCurrency} — counted ${counted} ${baseCurrency} — variance ${variance} ${baseCurrency}`,
    linkRoute: '/frontdesk',
    entityType: 'SHIFT_HANDOVER',
    entityId: handoverId,
    data: { handoverId, shiftName: shiftName || 'MORNING', expectedCash: expected, countedCash: counted, variance, currency: baseCurrency },
    dedupKey: `SHIFT_HANDOVER:${handoverId}`
  });
  if (variance !== 0) {
    await emitNotification(db, {
      propertyId: pid,
      type: 'CASH_SHORTAGE',
      severity: 'error',
      audience: { roleCodes: ['HOTEL_MANAGER', 'TREASURER', 'ACCOUNTING_MANAGER'] },
      titleAr: variance < 0 ? `عجز نقدية تسليم وردية — ${roundMoney(-variance)} ${baseCurrency}` : `زيادة نقدية تسليم وردية — ${roundMoney(variance)} ${baseCurrency}`,
      titleEn: variance < 0 ? `Shift handover cash shortage — ${roundMoney(-variance)} ${baseCurrency}` : `Shift handover cash overage — ${roundMoney(variance)} ${baseCurrency}`,
      bodyAr: `تسليم وردية ${shiftName || 'MORNING'} (${req.user!.fullName}): المتوقع ${expected} ${baseCurrency} — المعدود ${counted} ${baseCurrency} — الفرق ${variance} ${baseCurrency}`,
      bodyEn: `Shift handover ${shiftName || 'MORNING'} (${req.user!.fullName}): expected ${expected} ${baseCurrency} — counted ${counted} ${baseCurrency} — variance ${variance} ${baseCurrency}`,
      linkRoute: '/cash',
      entityType: 'SHIFT_HANDOVER',
      entityId: handoverId,
      data: { handoverId, expectedCash: expected, countedCash: counted, difference: variance, currency: baseCurrency },
      dedupKey: `CASH_SHORTAGE:HANDOVER:${handoverId}`
    });
  }

  res.status(201).json({ id: handoverId, expectedCash: expected, countedCash: counted, variance });
});
