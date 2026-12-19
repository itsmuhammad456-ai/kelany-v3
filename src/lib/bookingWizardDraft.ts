// Booking-wizard draft auto-save (Muhammad, 2026-12-19): a receptionist
// interrupted mid-booking (guest at the desk, phone ringing) must not
// lose the half-typed booking. The wizard state is persisted to
// localStorage on THIS device only, offered back as resume/discard on
// reopen, and cleared on successful creation or explicit discard.
//
// Privacy: only what the wizard already holds is stored — guest
// id/name/phone snapshots for display, never ID numbers or secrets.
// Drafts older than 24h are ignored (and removed) on load.

export const BOOKING_WIZARD_DRAFT_KEY = 'kelany.bookingWizardDraft.v1';
export const BOOKING_WIZARD_DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface DraftGuestSnapshot {
  id: number;
  name: string;
  phone: string;
}

export interface DraftStay {
  roomId: number;
  roomNumber: string;
  roomTypeName: string;
  checkInDate: string;
  checkOutDate: string;
  adults: number;
  children: number;
  nightlyRateOverride?: number;
  halfDayOverride?: { before?: number; after?: number };
  guestIds: number[];
  extraBeds?: number;
}

export type DraftBookingStatus = 'CONFIRMED' | 'TENTATIVE';

export interface BookingWizardDraft {
  version: 1;
  savedAt: number;
  step: number;
  checkIn: string;
  checkOut: string;
  guestCount: number;
  stays: DraftStay[];
  suiteChoice: { suiteId: number } | null;
  suiteId: number | null;
  suiteMode: 'NONE' | 'WHOLE' | 'ROOMS';
  primaryGuestId: number | null;
  primaryGuest: DraftGuestSnapshot | null;
  companionGuests: DraftGuestSnapshot[];
  ratePlanId: number | null;
  halfDayMode: 'NONE' | 'BEFORE' | 'AFTER' | 'BOTH';
  bookingSourceId: number | null;
  corpId: number | null;
  groupId: number | null;
  currency: string;
  discountType: 'NONE' | 'PERCENT' | 'FIXED';
  discountValue: number;
  applyTax: boolean;
  collectionMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';
  externalCode: string;
  notes: string;
  reminderIntervalDays: number;
  payLater: boolean;
  payLaterNote: string;
  bookingStatus: DraftBookingStatus;
  rateReason: string;
}

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function numOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function snapshot(v: unknown): DraftGuestSnapshot | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const id = numOrNull(o.id);
  if (!id) return null;
  return { id, name: String(o.name || ''), phone: String(o.phone || '') };
}

function draftStay(v: unknown): DraftStay | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const roomId = numOrNull(o.roomId);
  if (!roomId) return null;
  if (!ISO_DATE.test(String(o.checkInDate || '')) || !ISO_DATE.test(String(o.checkOutDate || ''))) return null;
  const hd = o.halfDayOverride && typeof o.halfDayOverride === 'object'
    ? (o.halfDayOverride as Record<string, unknown>)
    : null;
  return {
    roomId,
    roomNumber: String(o.roomNumber || ''),
    roomTypeName: String(o.roomTypeName || ''),
    checkInDate: String(o.checkInDate),
    checkOutDate: String(o.checkOutDate),
    adults: Math.min(20, Math.max(1, Math.floor(Number(o.adults) || 1))),
    children: Math.min(20, Math.max(0, Math.floor(Number(o.children) || 0))),
    nightlyRateOverride: o.nightlyRateOverride === undefined || o.nightlyRateOverride === null
      ? undefined
      : Math.max(0, Number(o.nightlyRateOverride) || 0),
    halfDayOverride: hd
      ? {
          before: hd.before === undefined ? undefined : Math.max(0, Number(hd.before) || 0),
          after: hd.after === undefined ? undefined : Math.max(0, Number(hd.after) || 0),
        }
      : undefined,
    guestIds: Array.isArray(o.guestIds)
      ? o.guestIds.map((g) => Number(g)).filter((g) => Number.isFinite(g) && g > 0)
      : [],
    extraBeds: Math.min(10, Math.max(0, Math.floor(Number(o.extraBeds) || 0))),
  };
}

/** Parse + validate a stored draft. Anything corrupt, from another
 *  version, or older than 24h is rejected (null) — never half-applied. */
export function parseBookingWizardDraft(raw: string | null, now: number = Date.now()): BookingWizardDraft | null {
  if (!raw) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || o.version !== 1) return null;
  const savedAt = Number(o.savedAt);
  if (!Number.isFinite(savedAt) || savedAt <= 0) return null;
  if (now - savedAt > BOOKING_WIZARD_DRAFT_MAX_AGE_MS) return null;
  if (!ISO_DATE.test(String(o.checkIn || '')) || !ISO_DATE.test(String(o.checkOut || ''))) return null;
  const stays = Array.isArray(o.stays)
    ? o.stays.map(draftStay).filter((s): s is DraftStay => s !== null)
    : [];
  const suiteMode = o.suiteMode === 'WHOLE' || o.suiteMode === 'ROOMS' ? o.suiteMode : 'NONE';
  return {
    version: 1,
    savedAt,
    step: Math.min(3, Math.max(1, Math.floor(Number(o.step) || 1))),
    checkIn: String(o.checkIn),
    checkOut: String(o.checkOut),
    guestCount: Math.min(50, Math.max(1, Math.floor(Number(o.guestCount) || 2))),
    stays,
    suiteChoice: o.suiteChoice && typeof o.suiteChoice === 'object' && numOrNull((o.suiteChoice as Record<string, unknown>).suiteId)
      ? { suiteId: numOrNull((o.suiteChoice as Record<string, unknown>).suiteId)! }
      : null,
    suiteId: numOrNull(o.suiteId),
    suiteMode,
    primaryGuestId: numOrNull(o.primaryGuestId),
    primaryGuest: snapshot(o.primaryGuest),
    companionGuests: Array.isArray(o.companionGuests)
      ? o.companionGuests.map(snapshot).filter((g): g is DraftGuestSnapshot => g !== null)
      : [],
    ratePlanId: numOrNull(o.ratePlanId),
    halfDayMode: o.halfDayMode === 'BEFORE' || o.halfDayMode === 'AFTER' || o.halfDayMode === 'BOTH' ? o.halfDayMode : 'NONE',
    bookingSourceId: numOrNull(o.bookingSourceId),
    corpId: numOrNull(o.corpId),
    groupId: numOrNull(o.groupId),
    currency: String(o.currency || ''),
    discountType: o.discountType === 'PERCENT' || o.discountType === 'FIXED' ? o.discountType : 'NONE',
    discountValue: Math.max(0, Number(o.discountValue) || 0),
    applyTax: Boolean(o.applyTax),
    collectionMode: o.collectionMode === 'PROPERTY_COLLECTED' ? 'PROPERTY_COLLECTED' : 'CHANNEL_COLLECTED',
    externalCode: String(o.externalCode || ''),
    notes: String(o.notes || ''),
    reminderIntervalDays: Math.min(30, Math.max(1, Math.floor(Number(o.reminderIntervalDays) || 1))),
    payLater: Boolean(o.payLater),
    payLaterNote: String(o.payLaterNote || ''),
    bookingStatus: o.bookingStatus === 'TENTATIVE' ? 'TENTATIVE' : 'CONFIRMED',
    rateReason: String(o.rateReason || ''),
  };
}

/** A draft is only worth offering back when real work went into it —
 *  an untouched wizard (dates only) must not nag on every open. */
export function draftHasContent(d: Pick<BookingWizardDraft, 'stays' | 'primaryGuestId' | 'notes' | 'discountValue'>): boolean {
  return d.stays.length > 0 || d.primaryGuestId !== null || d.notes.trim() !== '' || d.discountValue > 0;
}

export function saveBookingWizardDraft(storage: DraftStorage, draft: BookingWizardDraft): void {
  try {
    storage.setItem(BOOKING_WIZARD_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Storage full/blocked (private mode): the wizard keeps working,
    // the draft simply does not survive a close.
  }
}

/** Load the stored draft; stale/corrupt drafts are removed so they are
 *  not offered again. Returns null when there is nothing to resume. */
export function loadBookingWizardDraft(storage: DraftStorage, now: number = Date.now()): BookingWizardDraft | null {
  let raw: string | null = null;
  try {
    raw = storage.getItem(BOOKING_WIZARD_DRAFT_KEY);
  } catch {
    return null;
  }
  const draft = parseBookingWizardDraft(raw, now);
  if (!draft) {
    if (raw) clearBookingWizardDraft(storage);
    return null;
  }
  if (!draftHasContent(draft)) {
    clearBookingWizardDraft(storage);
    return null;
  }
  return draft;
}

export function clearBookingWizardDraft(storage: DraftStorage): void {
  try {
    storage.removeItem(BOOKING_WIZARD_DRAFT_KEY);
  } catch {
    // Nothing to do — a blocked storage cannot hold a draft either.
  }
}

/** The device-local storage, or null where localStorage is unavailable. */
export function bookingWizardDraftStorage(): DraftStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}
