/**
 * Guest documents — AI assistant (wave-3 item 6).
 *
 * READ-ONLY. The assistant never asks for a document, never changes
 * a document's state, never approves or rejects a scan: it reads the
 * same live sources as the Guests page / OCR page and answers which
 * current guests are missing documents, what one guest/room is
 * missing, and which scans are waiting for review.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `ocr_documents` (migration 002): one row per scan — guest_id
 *   (nullable: an unlinked draft), booking_id, document_type
 *   (NATIONAL_ID / PASSPORT / OTHER), extracted_json.template
 *   (EGY_ID_FRONT / EGY_ID_BACK / PASSPORT_MRZ / PASSPORT_VISUAL /
 *   GENERIC / MARRIAGE_CERT), status PENDING_REVIEW / APPROVED /
 *   REJECTED, scanned_by, created_at. Scanned images are stored
 *   without an extension and served as images — the assistant reads
 *   STATUS ONLY, never the images themselves.
 * - The guests directory rule (src/lib/guestDocStatus.ts, mirrored in
 *   SQL in GET /api/guests): NEEDS_REVIEW wins over HAS_DOC; only
 *   APPROVED counts as a document on file; REJECTED-only (or
 *   nothing) is NO_DOC; a hand-typed id_number is NOT a document.
 * - The pending-drafts queue (GET /api/guests/pending-documents):
 *   PENDING_REVIEW rows, oldest first, unlinked drafts included.
 * - Per-stay documents (GET /api/reservations/bookings/:id/
 *   stay-documents): only APPROVED scans count; the front/back
 *   slots come from classifyOcrDocSide — EGY_ID_BACK is the back,
 *   MARRIAGE_CERT is a certificate (never a card face), everything
 *   else is the front (best effort).
 * - The scan modal (OcrScanModal.tsx) offers EGY_ID_FRONT /
 *   EGY_ID_BACK / PASSPORT / MARRIAGE_CERT / GENERIC_ID.
 *
 * Slot model (this service, same classification as
 * stayDocGuestEntry + document_type):
 * - A guest whose declared document_type is PASSPORT needs one
 *   approved passport scan (document_type PASSPORT or a PASSPORT_*
 *   template). A passport scan never fills an ID-card slot.
 * - Any other guest (NATIONAL_ID / unset) needs an approved ID
 *   front + an approved ID back. The front slot is any approved
 *   scan that is not a back, not a marriage certificate and not a
 *   passport — exactly the stay-documents rule.
 * - A guest with a spouse name on file (guests.spouse_full_name,
 *   migration 036) additionally needs an approved marriage
 *   certificate (MARRIAGE_CERT template). The certificate is filed
 *   per guest; a certificate filed under the other spouse's file
 *   does not count for this guest — the answer says so.
 * - PENDING_REVIEW is shown on its own line, never counted as on
 *   file; REJECTED is still missing.
 *
 * Scope of «current guests»: stays with status CHECKED_IN (in the
 * hotel now, whatever the checkout date — an overstay is still
 * in-house) or CONFIRMED with check_out_date >= today (arriving
 * today or later). A guest with no active stay is not in the
 * missing list, but a NAME lookup still answers from the directory
 * and says he has no current stay.
 *
 * Rules (from the user's standing decisions):
 * - Gate `guests.view` — the same gate as GET /api/guests and the
 *   Guests page: SYSTEM_ADMIN, HOTEL_MANAGER, FRONT_DESK_MANAGER,
 *   RECEPTIONIST, ACCOUNTING_MANAGER, BUFFET_STAFF, LAUNDRY_STAFF
 *   and TOURS_STAFF hold it (verified from the seed roles). The
 *   receptionist sees her guests' documents — that is her job
 *   (she scans them: ocr.scan). ACCOUNTANT, TREASURER,
 *   STOREKEEPER, RESTAURANT_MANAGER, MAINTENANCE_STAFF and
 *   HOUSEKEEPING_STAFF do NOT — they get the standard refusal
 *   with NO figures, exactly as the Guests page refuses them.
 * - NO national ID numbers and NO names read off real cards are
 *   ever shown: only the guest names already visible in the
 *   directory, the document types, and counts. Nothing in this
 *   service reads guests.id_number or any card-extracted name.
 * - No salaries ever: nothing in this service reads a salary
 *   column.
 * - The assistant never requests, scans, approves, rejects or
 *   changes any document — scanning/review/approval happen on
 *   the OCR page and the Guests page.
 *
 * Detection lives here too (detectDocIntent): the assistant's
 * detectIntent calls it from block 0c18, AFTER partner shares
 * (0c17) and BEFORE availability (0d) — and the same result is
 * computed early as `docWord` so the housekeeping room-status /
 * ready-rooms branches (0c2), the folio block (0c9), the search
 * block (0c11) and the generic pending / low-stock rules (12 /
 * 15) never steal a documents question: «إيه حالة مستندات غرفة
 * 101؟» is a documents question, not a housekeeping room status,
 * and «فيه مستندات معلّقة للمراجعة؟» is a documents question,
 * not the approvals-pending list.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';


/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type DocSection = 'missing' | 'guest' | 'pending';

export type DocSlot = 'front' | 'back' | 'passport' | 'marriage';

export const DOC_SLOT_LABEL: Record<DocSlot, string> = {
  front: 'بطاقة — الوجه',
  back: 'بطاقة — الظهر',
  passport: 'جواز السفر',
  marriage: 'قسيمة زواج'
};

export type GuestDocStatus = 'HAS_DOC' | 'NO_DOC' | 'NEEDS_REVIEW';

export interface DocDetected {
  intent: 'docs_missing' | 'docs_guest' | 'docs_pending';
  /** Guest name the question names (guest intent only). */
  query?: string;
  /** Room number the question names (guest intent only). */
  roomNumber?: string;
  /** Booking number the question names (guest intent only). */
  bookingNumber?: string;
}

export interface DocGuestRow {
  id: number;
  nameAr: string;
  nameEn: string;
  guestCode: string;
  documentType: string;
  /** Same rule as src/lib/guestDocStatus.ts. */
  docStatus: GuestDocStatus;
  /** Rooms of the guest's active stay(s), if any. */
  roomNumbers: string[];
  bookingNumbers: string[];
  /** 'مقيم' / 'وصول اليوم' / 'وصول قادم' / '' (no active stay). */
  stayStatus: string;
  /** Required slots with no APPROVED scan on file. */
  missing: DocSlot[];
  /** Slots with a PENDING_REVIEW scan (shown separately — a
   * pending scan is not a document on file). */
  pending: DocSlot[];
  hasFront: boolean;
  hasBack: boolean;
  hasPassport: boolean;
  hasMarriage: boolean;
  /** A spouse name is on file, so a marriage certificate is required. */
  spouseOnFile: boolean;
}

export interface DocPendingRow {
  id: number;
  docTypeLabel: string;
  guestId: number | null;
  guestName: string | null;
  scannedByName: string;
  createdAt: string;
  confidence: number;
}

export interface DocRich {
  kind: 'doc';
  section: DocSection;
  guest: DocGuestRow | null;
  /** Missing list (section 'missing'), or the other guests of the
   * same stay (section 'guest'), or [] otherwise. */
  guests: DocGuestRow[];
  pending: DocPendingRow[];
  pendingTotal: number;
  pendingLinked: number;
  pendingUnlinked: number;
  totalActiveGuests: number;
  totalMissing: number;
  totalComplete: number;
  totalNeedsReview: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface DocAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: DocRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Guest documents — same gate as the Guests page
 * (`GET /api/guests` requires `guests.view`): SYSTEM_ADMIN,
 * HOTEL_MANAGER, FRONT_DESK_MANAGER, RECEPTIONIST,
 * ACCOUNTING_MANAGER, BUFFET_STAFF, LAUNDRY_STAFF and TOURS_STAFF
 * hold it. ACCOUNTANT, TREASURER, STOREKEEPER, RESTAURANT_MANAGER,
 * MAINTENANCE_STAFF and HOUSEKEEPING_STAFF do NOT (verified from
 * the seed roles) — they get the standard refusal with no figures,
 * exactly as the page refuses them. */
export function canSeeDocs(user: AuthUser): boolean {
  return user.permissions.includes('guests.view');
}

/* ------------------------------------------------------------------ */
/* Arabic normalisation + name extraction (local copy — this service
 * must not import assistantService.ts, which imports this file).    */
/* ------------------------------------------------------------------ */

function normAr(s: string): string {
  return String(s || '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokensOf(normalized: string): string[] {
  return normalized.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
}

const DOC_STOP_WORDS = new Set([
  'مستند', 'مستندات', 'المستند', 'المستندات', 'وثيقه', 'وثائق', 'الوثيقه', 'الوثائق',
  'بطاقه', 'البطاقه', 'بطاقات', 'البطاقات', 'جواز', 'الجواز', 'جوازات', 'الجوازات',
  'قسيمه', 'القسيمه', 'قسايم', 'هويه', 'الهويه', 'اوراق', 'الاوراق', 'ورق', 'الورق',
  'مسوده', 'المسوده', 'مسودات', 'المسودات',
  'ضيف', 'الضيف', 'ضيوف', 'الضيوف', 'نزيل', 'النزيل', 'نزلاء', 'النزلاء',
  'عميل', 'العميل', 'عملاء', 'العملاء',
  'ناقص', 'الناقص', 'ناقصه', 'الناقصه', 'ناقصين', 'الناقصين', 'ناقصهم', 'الناقصهم',
  'مفقود', 'المفقود', 'مفقوده', 'المفقوده', 'مفقودين',
  'معلق', 'المعلق', 'معلقه', 'المعلقه', 'معلقات', 'المعلقات',
  'بانتظار', 'مراجعه', 'المراجعه', 'مراجعة', 'المراجعة', 'للمراجعه', 'للمراجعة',
  'عند', 'عنده', 'عندها', 'عندهم',
  'غرفه', 'الغرفه', 'غرف', 'الغرف', 'حجز', 'الحجز',
  'ايه', 'مين', 'فين', 'كام', 'كم', 'هل', 'ليه', 'ازاي', 'عليه', 'عليها',
  'عنده', 'عندها', 'عندهم', 'فيه', 'في', 'فى', 'من', 'الي', 'إلى', 'على',
  'ده', 'دي', 'دا', 'دول', 'اللي', 'لسه', 'باقي', 'باقى', 'موجود', 'موجوده',
  'موجودين', 'كامل', 'كامله', 'مكتمل', 'مكتمله', 'ايه', 'هو', 'هي', 'كان',
  'كانت', 'اسمه', 'اسم', 'بتاع', 'بتاعت', 'ل', 'لل', 'و', 'يا', 'لو',
  'دفع', 'دفعه', 'دفعة', 'فلوس', 'رصيد', 'مستحق', 'فاتوره', 'الفاتوره',
  'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول',
  'دور', 'ابحث', 'بحث', 'لاقي', 'اوجد', 'فتش', 'تدور', 'تبحث',
  'حاله', 'الحاله', 'جاهزه', 'جاهز', 'جاهزين', 'وضع', 'اخبار',
  'سكان', 'سكانر', 'تصوير', 'صوره', 'صور', 'مسح', 'المسح'
]);

/** Guest name out of the question — the document / missing /
 * pending / guest / room words are stripped, the rest is the name
 * («خالد ناقصه إيه من الورق؟» → «خالد»). A room or BK number is
 * kept whole by the caller. */
export function extractDocQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (DOC_STOP_WORDS.has(t)) return false;
      // «للمراجعة» / «للمستند» — the «لل» prefix must be stripped
      // before the stop check, or «للمراجعه» survives and poisons
      // the name lookup (same ؟ lesson as the other services).
      const stripped = t.replace(/^لل/, '').replace(/^[لب]/, '');
      if (stripped !== t && DOC_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t)) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const BK_RE = /BK-\d{4}-\d{4}/i;

export function detectDocIntent(q: string, rawQuestion: string): DocDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectShareIntent / detectCorpIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(w));
  const has = (...ws: string[]) => ws.some((w) => q.includes(w));

  // An approvals question («إيه الموافقات المعلقة؟») is triage
  // territory, never a documents question — and a bare «معلقة»
  // with an approval word never reaches here.
  if (has('موافقه', 'موافقة', 'اعتماد') || /APR-\d{4}-\d{4}/i.test(rawQuestion)) return null;

  const strongDocWord = has(
    'مستند', 'وثيق', 'وثائق', 'هويه', 'اوراق', 'ورق', 'قسيمه', 'مسوده', 'مسودات'
  );
  const cardWord = has('بطاقه', 'جواز');
  const guestWord = has('ضيف', 'نزيل', 'عميل');
  const guestPluralWord = has('ضيوف', 'نزلاء', 'عملاء');
  const missingWord =
    has('ناقص', 'مفقود') ||
    hasTok('لسه', 'باقي');
  const pendingWord =
    hasTok(
      'معلق', 'المعلق', 'معلقه', 'المعلقه', 'معلقات', 'المعلقات',
      'بانتظار', 'مراجعه', 'المراجعه', 'مسوده', 'مسودات', 'المسودات'
    );
  const moneyWord = has(
    'عليه', 'عليها', 'كام', 'كم', 'رصيد', 'مستحق', 'فاتوره', 'دفع', 'فلوس'
  );
  const buffetWord = has('بوفيه');
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const bkMatch = rawQuestion.match(BK_RE);
  // A card/passport word alone is a payment card until a missing,
  // pending, room or booking context says otherwise («دفع
  // بالبطاقة» is not a documents question — a bare guest word is
  // NOT enough context: «الضيف دفع بالبطاقة» names no document).
  const docWord =
    strongDocWord ||
    (cardWord && (missingWord || pendingWord || !!roomMatch || !!bkMatch));
  const query = extractDocQuery(rawQuestion);
  const searchVerb =
    /(?:^|[\s؟?و])(?:ت|ي)?(دور|ابحث|بحث|لاقي|اوجد|فتش)(?:\s+(علي|عن|لي|لل|ضيف|نزيل|عميل|الضيف|النزيل|العميل|مستند|وثيقه|بطاقه))/.test(q);

  // 1. PENDING — «فيه مستندات معلّقة للمراجعة؟» / «إيه المسودات
  //    المعلقة؟» / «كم مستند بانتظار المراجعة؟». A pending word
  //    WITH a room/booking/name is a per-guest question (branch 2)
  //    — «الضيف في غرفة 101 عنده مستند معلق؟» asks about that
  //    guest's pending drafts, not the whole queue.
  if (docWord && pendingWord && !roomMatch && !bkMatch && !query) {
    return { intent: 'docs_pending' };
  }
  if (docWord && pendingWord && !roomMatch && !bkMatch && guestPluralWord) {
    return { intent: 'docs_pending' };
  }
  // 2. GUEST — «الضيف في غرفة 101 ناقصه إيه؟» / «غرفة 201
  //    مستنداتها إيه؟» / «خالد ناقصه إيه من الورق؟» / «دوّر على
  //    خالد ناقصه مستندات». A room or booking number names the
  //    guest even with no document word; a name does too.
  if (roomMatch || bkMatch) {
    if (docWord || missingWord || pendingWord) {
      return {
        intent: 'docs_guest',
        query,
        roomNumber: roomMatch?.[1],
        bookingNumber: bkMatch?.[0].toUpperCase()
      };
    }
    if (searchVerb && docWord) {
      return {
        intent: 'docs_guest',
        query,
        roomNumber: roomMatch?.[1],
        bookingNumber: bkMatch?.[0].toUpperCase()
      };
    }
  }
  if (query && (docWord || (guestWord && missingWord && !moneyWord && !buffetWord))) {
    // The plural («الضيوف الناقصين مستندات») is a list question,
    // not a single guest — branch 3 owns it.
    if (!guestPluralWord) {
      return { intent: 'docs_guest', query };
    }
  }
  if (searchVerb && docWord && query && !guestPluralWord) {
    return { intent: 'docs_guest', query };
  }
  // 3. MISSING LIST — «مين من الضيوف ناقصه مستندات؟» / «إيه
  //    الضيوف الناقصين مستندات؟» / «مين ناقصه بطاقة؟» / «إيه
  //    المستندات الناقصة؟». A bare guest + missing question with
  //    no money word is a documents question too («الضيف ناقصه
  //    إيه؟» with no room/name asks about the missing list's
  //    guests — the service lists them as candidates).
  if (docWord && (missingWord || guestWord || pendingWord)) {
    return { intent: 'docs_missing' };
  }
  if (docWord && searchVerb) {
    return { intent: 'docs_missing' };
  }
  if (guestWord && missingWord && !moneyWord && !buffetWord) {
    return { intent: 'docs_missing' };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* live data — same sources as the Guests page / OCR page              */
/* ------------------------------------------------------------------ */

function templateOf(extractedJson: string | null): string {
  try {
    return String(JSON.parse(extractedJson || '{}').template || '');
  } catch {
    return '';
  }
}

/** Slot of one ocr_documents row — the stay-documents rule
 * (classifyOcrDocSide) plus document_type: a passport scan never
 * fills an ID-card slot, a marriage certificate never fills a card
 * face, and any other approved scan is the front (best effort). */
function classifyDoc(documentType: string, extractedJson: string | null): DocSlot {
  const template = templateOf(extractedJson);
  if (template === 'MARRIAGE_CERT') return 'marriage';
  if (template === 'EGY_ID_BACK') return 'back';
  if (documentType === 'PASSPORT' || template.startsWith('PASSPORT')) return 'passport';
  return 'front';
}

function docTypeLabel(documentType: string, extractedJson: string | null): string {
  const template = templateOf(extractedJson);
  if (template === 'MARRIAGE_CERT') return 'قسيمة زواج';
  if (template === 'EGY_ID_BACK') return 'بطاقة قومية — الظهر';
  if (documentType === 'PASSPORT' || template.startsWith('PASSPORT')) return 'جواز سفر';
  if (documentType === 'NATIONAL_ID') return 'بطاقة قومية — الوجه';
  return 'مستند آخر';
}

/** Required slots for a guest: passport guests need the passport;
 * everyone else needs ID front + back; a spouse name on file adds
 * the marriage certificate. */
function requiredSlots(guest: { document_type: string | null; spouse_full_name: string | null }): DocSlot[] {
  const slots: DocSlot[] = guest.document_type === 'PASSPORT' ? ['passport'] : ['front', 'back'];
  if (String(guest.spouse_full_name || '').trim()) slots.push('marriage');
  return slots;
}

interface GuestRow {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  document_type: string | null;
  spouse_full_name: string | null;
}

async function guestSlots(
  db: Db,
  propertyId: number,
  guestId: number
): Promise<{ approved: Set<DocSlot>; pending: Set<DocSlot>; docStatus: GuestDocStatus }> {
  const docs = await db.prepare(
    `SELECT document_type, extracted_json, status FROM ocr_documents
     WHERE guest_id = ? AND property_id = ?`
  ).all(guestId, propertyId) as Array<{ document_type: string; extracted_json: string | null; status: string }>;
  const approved = new Set<DocSlot>();
  const pending = new Set<DocSlot>();
  let hasApproved = false;
  let hasPending = false;
  for (const d of docs) {
    const slot = classifyDoc(String(d.document_type || ''), d.extracted_json);
    if (d.status === 'APPROVED') {
      approved.add(slot);
      hasApproved = true;
    } else if (d.status === 'PENDING_REVIEW') {
      pending.add(slot);
      hasPending = true;
    }
    // REJECTED is not a document on file — it stays missing.
  }
  // Same precedence as src/lib/guestDocStatus.ts: a pending scan
  // always wins over an approved one.
  const docStatus: GuestDocStatus = hasPending ? 'NEEDS_REVIEW' : hasApproved ? 'HAS_DOC' : 'NO_DOC';
  return { approved, pending, docStatus };
}

/** Missing + pending document slots for one guest — the same slot
 * model as (await guestRow (APPROVED only counts; PENDING shown
 * separately; REJECTED still missing)). Exported for the pre-arrival
 * track (wave-3 item 7), which reuses it for the arrival checklist
 * instead of duplicating the classification. */
export async function getGuestDocSlots(
  db: Db,
  propertyId: number,
  guestId: number
): Promise<{ missing: DocSlot[]; pending: DocSlot[]; docStatus: GuestDocStatus }> {
  const guest = await db.prepare(
    'SELECT document_type, spouse_full_name FROM guests WHERE id = ?'
  ).get(guestId) as { document_type: string | null; spouse_full_name: string | null } | undefined;
  if (!guest) return { missing: [], pending: [], docStatus: 'NO_DOC' };
  const { approved, pending, docStatus } = await guestSlots(db, propertyId, guestId);
  const required = requiredSlots(guest);
  return {
    missing: required.filter((s) => !approved.has(s)),
    pending: required.filter((s) => pending.has(s)),
    docStatus
  };
}

async function guestRow(
  db: Db,
  propertyId: number,
  guest: GuestRow,
  stayInfo: { roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string }
): Promise<DocGuestRow> {
  const { approved, pending, docStatus } = await guestSlots(db, propertyId, guest.id);
  const required = requiredSlots(guest);
  const missing = required.filter((s) => !approved.has(s));
  return {
    id: guest.id,
    nameAr: String(guest.full_name_ar || ''),
    nameEn: String(guest.full_name || ''),
    guestCode: String(guest.guest_code || ''),
    documentType: String(guest.document_type || 'NATIONAL_ID'),
    docStatus,
    roomNumbers: stayInfo.roomNumbers,
    bookingNumbers: stayInfo.bookingNumbers,
    stayStatus: stayInfo.stayStatus,
    missing,
    pending: required.filter((s) => pending.has(s)),
    hasFront: approved.has('front'),
    hasBack: approved.has('back'),
    hasPassport: approved.has('passport'),
    hasMarriage: approved.has('marriage'),
    spouseOnFile: String(guest.spouse_full_name || '').trim().length > 0
  };
}

function stayStatusLabel(stayStatus: string, checkInDate: string, today: string): string {
  if (stayStatus === 'CHECKED_IN') return 'مقيم';
  if (checkInDate <= today) return 'وصول اليوم';
  return 'وصول قادم';
}

/** Current guests: one row per guest with an active stay —
 * CHECKED_IN (in-house whatever the checkout date) or CONFIRMED
 * with check_out_date >= today. */
async function activeGuests(
  db: Db,
  propertyId: number,
  today: string
): Promise<Array<{ guest: GuestRow; roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string }>> {
  const rows = await db.prepare(
    `SELECT g.id, g.guest_code, g.full_name, g.full_name_ar, g.document_type, g.spouse_full_name,
            r.room_number, bk.booking_number, s.status AS stay_status, s.check_in_date
     FROM stay_guests sg
     JOIN stays s ON s.id = sg.stay_id
     JOIN guests g ON g.id = sg.guest_id
     JOIN rooms r ON r.id = s.room_id
     JOIN bookings bk ON bk.id = s.booking_id
     WHERE s.property_id = ? AND g.merged_into_guest_id IS NULL
       AND ((s.status = 'CHECKED_IN') OR (s.status = 'CONFIRMED' AND s.check_out_date >= ?))
     ORDER BY s.check_in_date ASC, g.id ASC`
  ).all(propertyId, today) as Array<{
    id: number; guest_code: string; full_name: string; full_name_ar: string;
    document_type: string | null; spouse_full_name: string | null;
    room_number: string; booking_number: string; stay_status: string; check_in_date: string;
  }>;
  const byGuest = new Map<number, { guest: GuestRow; roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string; checkIn: string }>();
  for (const r of rows) {
    const label = stayStatusLabel(r.stay_status, r.check_in_date, today);
    const existing = byGuest.get(r.id);
    if (!existing) {
      byGuest.set(r.id, {
        guest: {
          id: r.id, guest_code: r.guest_code, full_name: r.full_name,
          full_name_ar: r.full_name_ar, document_type: r.document_type,
          spouse_full_name: r.spouse_full_name
        },
        roomNumbers: [String(r.room_number)],
        bookingNumbers: [String(r.booking_number)],
        stayStatus: label,
        checkIn: r.check_in_date
      });
    } else {
      if (!existing.roomNumbers.includes(String(r.room_number))) existing.roomNumbers.push(String(r.room_number));
      if (!existing.bookingNumbers.includes(String(r.booking_number))) existing.bookingNumbers.push(String(r.booking_number));
      // CHECKED_IN beats an arrival label for the same guest.
      if (label === 'مقيم') existing.stayStatus = label;
    }
  }
  return [...byGuest.values()].map(({ guest, roomNumbers, bookingNumbers, stayStatus }) => ({
    guest, roomNumbers, bookingNumbers, stayStatus
  }));
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`مستندات الضيوف • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: DocSection): DocRich {
  return {
    kind: 'doc',
    section,
    guest: null,
    guests: [],
    pending: [],
    pendingTotal: 0,
    pendingLinked: 0,
    pendingUnlinked: 0,
    totalActiveGuests: 0,
    totalMissing: 0,
    totalComplete: 0,
    totalNeedsReview: 0,
    notFound: null,
    candidates: [],
    knownGuests: [],
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيطلبش مستند ولا بيغيّر حالة أي مستند؛ المسح والمراجعة والاعتماد من صفحة المسح (OCR) وصفحة الضيوف.';
const DEFINITION_NOTE =
  '«موجود» يعني مسح معتمد على الملف — المسح المعلق لسه مش مستند مؤكد، والمرفوض لا يُحتسب، والرقم القومي المكتوب يدويًا مش مستند.';
const MARRIAGE_NOTE =
  'قسيمة الزواج مطلوبة لأن اسم الزوج/الزوجة مسجل على ملف الضيف، وهي تُحفظ على ملف أحد الزوجين — إن كانت محفوظة على ملف الزوج/الزوجة الآخر فهي موجودة هناك مش هنا.';

function slotList(slots: DocSlot[]): string {
  return slots.map((s) => DOC_SLOT_LABEL[s]).join('، ');
}

function guestLine(r: DocGuestRow): string {
  const where = r.roomNumbers.length > 0
    ? ` — غرفة ${r.roomNumbers.join('، ')} (${r.stayStatus})`
    : ' — بلا إقامة حالية';
  const missing = r.missing.length > 0
    ? `ناقصه: ${slotList(r.missing)}`
    : 'مستنداته كاملة ✓';
  const pending = r.pending.length > 0 ? ` — بانتظار المراجعة: ${slotList(r.pending)}` : '';
  return `• ${r.nameAr}${where} — ${missing}${pending}`;
}

async function listAllGuests(db: Db, propertyId: number): Promise<GuestRow[]> {
  return await db.prepare(
    `SELECT id, guest_code, full_name, full_name_ar, document_type, spouse_full_name
     FROM guests WHERE property_id = ? AND merged_into_guest_id IS NULL ORDER BY id ASC`
  ).all(propertyId) as unknown as GuestRow[];
}

/** Resolve the guest the question names: exact name → name
 * contains the whole query → any query token (≥ 2 chars) in the
 * name. Exactly one match wins; several → candidates; none →
 * notFound. No match is ever invented. */
function resolveGuest(
  all: GuestRow[],
  query?: string
): {
  guest?: GuestRow;
  candidates: GuestRow[];
  notFound: string | null;
} {
  if (!query) return { candidates: [], notFound: null };
  const qNorm = normAr(query);
  const exact = all.find((a) => normAr(a.full_name_ar) === qNorm || (a.full_name && a.full_name.toLowerCase() === String(query).toLowerCase()));
  if (exact) return { guest: exact, candidates: [], notFound: null };
  const contains = all.filter((a) => normAr(a.full_name_ar).includes(qNorm) || (a.full_name && a.full_name.toLowerCase().includes(String(query).toLowerCase())));
  if (contains.length === 1) return { guest: contains[0], candidates: [], notFound: null };
  if (contains.length > 1) return { candidates: contains, notFound: null };
  const qTokens = tokensOf(qNorm).filter((t) => t.length >= 2);
  const tokenHits = all.filter((a) => {
    const nameNorm = normAr(a.full_name_ar);
    const nameEn = String(a.full_name || '').toLowerCase();
    return qTokens.some((t) => nameNorm.includes(t) || nameEn.includes(t));
  });
  if (tokenHits.length === 1) return { guest: tokenHits[0], candidates: [], notFound: null };
  if (tokenHits.length > 1) return { candidates: tokenHits, notFound: null };
  return { candidates: [], notFound: query };
}

function activeStayInfoFor(
  active: Array<{ guest: GuestRow; roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string }>,
  guestId: number
): { roomNumbers: string[]; bookingNumbers: string[]; stayStatus: string } {
  const found = active.find((a) => a.guest.id === guestId);
  if (!found) return { roomNumbers: [], bookingNumbers: [], stayStatus: '' };
  return { roomNumbers: found.roomNumbers, bookingNumbers: found.bookingNumbers, stayStatus: found.stayStatus };
}

/* ------------------------------------------------------------------ */
/* 1. «مين من الضيوف ناقصه مستندات؟» — current guests missing docs  */
/* ------------------------------------------------------------------ */

export async function getDocsMissingAnswer(db: Db, user: AuthUser): Promise<DocAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('missing');
  const active = await activeGuests(db, pid, today);
  const rows = await Promise.all(active.map(async (a) => await guestRow(db, pid, a.guest, {
    roomNumbers: a.roomNumbers, bookingNumbers: a.bookingNumbers, stayStatus: a.stayStatus
  })));
  const missing = rows.filter((r) => r.missing.length > 0);
  // Most missing first, then by room.
  missing.sort((a, b) => b.missing.length - a.missing.length || String(a.roomNumbers[0] || '').localeCompare(String(b.roomNumbers[0] || '')));
  common.guests = missing;
  common.totalActiveGuests = rows.length;
  common.totalMissing = missing.length;
  common.totalComplete = rows.length - missing.length;
  common.totalNeedsReview = rows.filter((r) => r.docStatus === 'NEEDS_REVIEW').length;
  common.knownGuests = rows.map((r) => ({ id: r.id, name: r.nameAr }));
  const notes = [READONLY_NOTE, DEFINITION_NOTE];
  if (missing.some((r) => r.spouseOnFile && r.missing.includes('marriage'))) notes.push(MARRIAGE_NOTE);
  common.notes = notes;

  if (rows.length === 0) {
    return {
      answer: 'مفيش نزلاء حاليين في الفندق دلوقتي — لا مقيمين ولا وصولات — فمفيش مستندات ناقصة أراجعها.',
      sources,
      refused: false,
      rich: common
    };
  }
  if (missing.length === 0) {
    return {
      answer: `كل النزلاء الحاليين (${rows.length}) مستنداتهم كاملة ✓ — مفيش حد ناقصه مستند.\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `النزلاء الحاليون الناقصهم مستندات: ${missing.length} من ${rows.length} (${common.totalComplete} مستنداته كاملة${common.totalNeedsReview > 0 ? `، ${common.totalNeedsReview} عنده مسح بانتظار المراجعة` : ''})`,
    ...missing.map((r) => guestLine(r)),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «الضيف في غرفة 101 ناقصه إيه؟» — one guest / room / booking    */
/* ------------------------------------------------------------------ */

export async function getDocsGuestAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<DocAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('guest');
  const active = await activeGuests(db, pid, today);
  const allGuests = await listAllGuests(db, pid);
  common.knownGuests = active.map((a) => ({ id: a.guest.id, name: a.guest.full_name_ar }));
  const notes = [READONLY_NOTE, DEFINITION_NOTE];
  common.notes = notes;

  // --- Room lookup: the guest staying in that room now. ---
  if (opts.roomNumber) {
    const room = String(opts.roomNumber);
    const roomExists = await db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, room) !== undefined;
    if (!roomExists) {
      return {
        answer: `مفيش غرفة برقم ${room} في الفندق — اتأكد من الرقم.`,
        sources,
        refused: false,
        rich: { ...common, notFound: room }
      };
    }
    const inRoom = active.filter((a) => a.roomNumbers.includes(room));
    if (inRoom.length === 0) {
      return {
        answer: `الغرفة ${room} مفيش فيها نزيل حالي — لا مقيم ولا وصول — فمفيش مستندات ناقصة أراجعها لها.`,
        sources,
        refused: false,
        rich: { ...common, notFound: `room-${room}` }
      };
    }
    // Primary guest first (activeGuests preserves stay order).
    const primary = inRoom[0];
    const row = await guestRow(db, pid, primary.guest, {
      roomNumbers: primary.roomNumbers, bookingNumbers: primary.bookingNumbers, stayStatus: primary.stayStatus
    });
    common.guest = row;
    common.guests = await Promise.all(inRoom.map(async (a) =>
      await guestRow(db, pid, a.guest, { roomNumbers: a.roomNumbers, bookingNumbers: a.bookingNumbers, stayStatus: a.stayStatus })
    ));
    if (row.spouseOnFile) notes.push(MARRIAGE_NOTE);
    const lines = [
      row.missing.length > 0
        ? `${row.nameAr} — غرفة ${room} (${row.stayStatus}) — ناقصه: ${slotList(row.missing)}`
        : `${row.nameAr} — غرفة ${room} (${row.stayStatus}) — مستنداته كاملة ✓`,
      row.pending.length > 0 ? `بانتظار المراجعة: ${slotList(row.pending)} — المسح المعلق لسه مش مستند مؤكد.` : null,
      row.docStatus === 'NEEDS_REVIEW' ? 'حالته في صفحة الضيوف: يحتاج مراجعة.' : null,
      ...common.guests.slice(1).map((r) => guestLine(r)),
      ...notes
    ].filter((l): l is string => l !== null);
    return { answer: lines.join('\n'), sources, refused: false, rich: common };
  }

  // --- Booking lookup: the booking's primary guest. ---
  if (opts.bookingNumber) {
    const bk = opts.bookingNumber.toUpperCase();
    const booking = await db.prepare(
      'SELECT id, booking_number, primary_guest_id FROM bookings WHERE property_id = ? AND UPPER(booking_number) = ?'
    ).get(pid, bk) as { id: number; booking_number: string; primary_guest_id: number } | undefined;
    if (!booking) {
      return {
        answer: `مفيش حجز بالرقم ${bk} في النظام.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    const guest = allGuests.find((g) => g.id === Number(booking.primary_guest_id));
    if (!guest) {
      return {
        answer: `الحجز ${bk} موجود بس ملوش ضيف أساسي مسجل — راجع الحجز من صفحة الحجوزات.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    const row = await guestRow(db, pid, guest, activeStayInfoFor(active, guest.id));
    common.guest = row;
    if (row.spouseOnFile) notes.push(MARRIAGE_NOTE);
    const where = row.roomNumbers.length > 0 ? ` — غرفة ${row.roomNumbers.join('، ')} (${row.stayStatus})` : ' — بلا إقامة حالية';
    const lines = [
      row.missing.length > 0
        ? `${row.nameAr}${where} — حجز ${bk} — ناقصه: ${slotList(row.missing)}`
        : `${row.nameAr}${where} — حجز ${bk} — مستنداته كاملة ✓`,
      row.pending.length > 0 ? `بانتظار المراجعة: ${slotList(row.pending)} — المسح المعلق لسه مش مستند مؤكد.` : null,
      ...notes
    ].filter((l): l is string => l !== null);
    return { answer: lines.join('\n'), sources, refused: false, rich: common };
  }

  // --- Name lookup (or no target at all). ---
  if (!opts.query) {
    const missing = (await Promise.all(active
      .map(async (a) => await guestRow(db, pid, a.guest, { roomNumbers: a.roomNumbers, bookingNumbers: a.bookingNumbers, stayStatus: a.stayStatus }))))
      .filter((r) => r.missing.length > 0);
    common.guests = missing;
    common.totalActiveGuests = active.length;
    common.totalMissing = missing.length;
    return {
      answer: missing.length > 0
        ? `أنهي ضيف؟ قولي الغرفة أو الاسم — والنزلاء الحاليون الناقصهم مستندات دلوقتي:\n${missing.map((r) => guestLine(r)).join('\n')}`
        : 'أنهي ضيف؟ قولي الغرفة أو الاسم — مثال: «الضيف في غرفة 101 ناقصه إيه؟».',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }
  const resolved = resolveGuest(allGuests, opts.query);
  if (resolved.candidates.length > 1) {
    return {
      answer: `الاسم «${opts.query}» بيشاور على أكتر من ضيف — أنهِي واحد؟\n${resolved.candidates.map((g) => `• ${g.full_name_ar}`).join('\n')}`,
      sources,
      refused: false,
      rich: { ...common, candidates: resolved.candidates.map((g) => ({ id: g.id, name: g.full_name_ar })), notFound: opts.query }
    };
  }
  if (!resolved.guest) {
    return {
      answer: `مفيش ضيف بالاسم «${opts.query}» في النظام.`,
      sources,
      refused: false,
      rich: { ...common, notFound: opts.query }
    };
  }
  const row = await guestRow(db, pid, resolved.guest, activeStayInfoFor(active, resolved.guest.id));
  common.guest = row;
  if (row.spouseOnFile) notes.push(MARRIAGE_NOTE);
  const where = row.roomNumbers.length > 0 ? ` — غرفة ${row.roomNumbers.join('، ')} (${row.stayStatus})` : ' — بلا إقامة حالية';
  const lines = [
    row.missing.length > 0
      ? `${row.nameAr}${where} — ناقصه: ${slotList(row.missing)}`
      : `${row.nameAr}${where} — مستنداته كاملة ✓`,
    row.pending.length > 0 ? `بانتظار المراجعة: ${slotList(row.pending)} — المسح المعلق لسه مش مستند مؤكد.` : null,
    ...notes
  ].filter((l): l is string => l !== null);
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 3. «فيه مستندات معلّقة للمراجعة؟» — pending OCR drafts            */
/* ------------------------------------------------------------------ */

export async function getDocsPendingAnswer(db: Db, user: AuthUser): Promise<DocAnswer> {
  const pid = user.propertyId;
  const sources = await sourcesFor(db, pid);
  const common = baseRich('pending');
  const rows = await db.prepare(
    `SELECT o.id, o.document_type, o.extracted_json, o.overall_confidence, o.status, o.created_at,
            o.guest_id, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name,
            u.full_name AS scanned_by_name
     FROM ocr_documents o
     LEFT JOIN guests g ON g.id = o.guest_id
     JOIN users u ON u.id = o.scanned_by
     WHERE o.property_id = ? AND o.status = 'PENDING_REVIEW'
     ORDER BY o.created_at ASC, o.id ASC`
  ).all(pid) as Array<{
    id: number; document_type: string; extracted_json: string | null; overall_confidence: number;
    status: string; created_at: string; guest_id: number | null;
    guest_name_ar: string | null; guest_name: string | null; scanned_by_name: string;
  }>;
  const totalRow = await db.prepare(
    `SELECT COUNT(*) AS c FROM ocr_documents WHERE property_id = ? AND status = 'PENDING_REVIEW'`
  ).get(pid) as { c: number };
  const pending: DocPendingRow[] = rows.slice(0, 20).map((d) => ({
    id: Number(d.id),
    docTypeLabel: docTypeLabel(String(d.document_type || ''), d.extracted_json),
    guestId: d.guest_id === null ? null : Number(d.guest_id),
    guestName: (d.guest_name_ar as string) || (d.guest_name as string) || null,
    scannedByName: String(d.scanned_by_name || ''),
    createdAt: String(d.created_at || ''),
    confidence: Number(d.overall_confidence || 0)
  }));
  common.pending = pending;
  common.pendingTotal = Number(totalRow.c);
  common.pendingLinked = rows.filter((d) => d.guest_id !== null).length;
  common.pendingUnlinked = rows.filter((d) => d.guest_id === null).length;
  const notes = [
    READONLY_NOTE,
    'المراجعة والاعتماد من صفحة المسح (OCR) — افتح المسودة من صفحة الضيوف («مسودات معلقة») وراجعها قبل الاعتماد.'
  ];
  common.notes = notes;

  if (rows.length === 0) {
    return {
      answer: 'مفيش مستندات معلّقة للمراجعة دلوقتي — كل المسحات إما معتمدة أو مرفوضة.',
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `مستندات معلّقة للمراجعة: ${rows.length} (${common.pendingLinked} مربوطة بضيف، ${common.pendingUnlinked} غير مربوطة بضيف بعد) — الأقدم أولًا${rows.length > pending.length ? ` (أقدم ${pending.length} معروضين)` : ''}`,
    ...pending.map((d) =>
      `• #${d.id} — ${d.docTypeLabel} — ${d.guestName ? `ضيف: ${d.guestName}` : 'غير مربوط بضيف'} — مسحها ${d.scannedByName} — ${d.createdAt}${d.confidence > 0 ? ` — ثقة ${Math.round(d.confidence)}٪` : ''}`
    ),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
