/**
 * Open complaints — AI assistant (wave-3 item 9).
 *
 * READ-ONLY. The assistant never opens, closes, resolves or edits
 * a complaint: it reads the live guest notes and answers which
 * complaints are open, who complained today, and what one guest
 * complained about.
 *
 * What EXISTS (verified from the code, not assumed):
 * - There is NO standalone complaints system — no complaints
 *   table, page or service. A complaint IS a guest note:
 *   `guest_notes.note_type = 'COMPLAINT'` with status OPEN /
 *   IN_PROGRESS / RESOLVED (migration 002). The Guests page
 *   records them (note-type COMPLAINT option) and the guest CRM
 *   already shows a guest's open complaints («فيه مشكلة؟») from
 *   the same table. This track is the hotel-wide list + detail
 *   on top of that live source — nothing is invented.
 * - `maintenance_requests` (migration 005) is a DIFFERENT thing
 *   (work orders — wave-3 item 13 owns them): a complaint never
 *   becomes a maintenance request here, and the two are never
 *   conflated.
 * - A complaint belongs to a guest (`guest_notes.guest_id`); it
 *   has no room of its own. The room shown is the guest's current
 *   or next stay (CHECKED_IN first, then the next CONFIRMED stay
 *   — same ordering as the prep / birthdays tracks). A guest with
 *   no stay still appears, with no room.
 * - There is no seed complaint (the seed plants no guest_notes
 *   at all), so a seed-only open list is honestly empty.
 *
 * Rules (from the user's standing decisions):
 * - Gate `guests.view` — the same gate as the Guests page / guest
 *   documents / birthdays: SYSTEM_ADMIN, HOTEL_MANAGER,
 *   FRONT_DESK_MANAGER, RECEPTIONIST, ACCOUNTING_MANAGER,
 *   BUFFET_STAFF, LAUNDRY_STAFF and TOURS_STAFF hold it
 *   (verified from the seed roles). ACCOUNTANT, TREASURER,
 *   STOREKEEPER, RESTAURANT_MANAGER, MAINTENANCE_STAFF and
 *   HOUSEKEEPING_STAFF do NOT — they get the standard refusal
 *   with NO figures and NO guest names, exactly as the page
 *   refuses them. The receptionist SEES her guests' complaints,
 *   unlike the money tracks.
 * - No salaries ever: nothing in this service reads a salary
 *   column. No national ID number ever: the service never selects
 *   `id_number`, and any 14-digit run inside a note's free text
 *   is scrubbed before it is shown (a receptionist may have
 *   pasted an ID into a note — it must never come back out).
 * - Dates are property dates (Africa/Cairo): a complaint counts
 *   as «today» when its `created_at` (stored UTC) falls on the
 *   property's today. Ages are counted in whole days from the
 *   property date.
 * - The assistant never asks for a document, never changes a
 *   document's state, never sends a message, never changes a
 *   booking — complaints are recorded and closed from the guest
 *   file on the Guests page.
 *
 * Detection lives here too (detectComplaintIntent): the
 * assistant's detectIntent calls it from block 0c21, AFTER
 * birthdays (0c20) and BEFORE availability (0d) — and the same
 * result is computed early as `complaintWord` so the 0c2
 * housekeeping room-status / ready-rooms branches, the 0c6
 * buffet open-invoices / sales / low-stock branches, the 0c7
 * price block, the 0c9 folio block, the 0c11 search block, the
 * 0c12 lost-found branch, the 0c18 documents block, the 0d2
 * guest-CRM block and the generic pending / low-stock rules never
 * steal a complaint question: «فيه شكاوى مفتوحة في البوفيه؟» is
 * a complaints question, not a buffet open-invoices question, and
 * «شكوى الغرفة 101 دي إيه؟» is a complaints question, not a
 * housekeeping room status. A draft / reply («ابعت رسالة اعتذار
 * للضيف اللي اشتكى» / «رد على شكوى خالد») returns null — the
 * WhatsApp / review-reply drafts own it, same as the birthday
 * draft guard. A keyword search («دوّر على كلمة شكوى في ملاحظات
 * الضيوف») also returns null — the 0c11 notes search owns it.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import {
  MONTH_NAMES_AR,
  weekdayOfISO
} from './availabilityAssistantService.ts';
import { addDaysISO } from '../utils/crypto.ts';


/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type ComplaintSection = 'open' | 'today' | 'yesterday' | 'guest';

export interface ComplaintDetected {
  intent: 'complaints_open' | 'complaints_today' | 'complaints_yesterday' | 'complaint_guest';
  /** Guest name the question names (complaint_guest only). */
  query?: string;
  /** Room number the question names (complaint_guest only). */
  roomNumber?: string;
  /** Booking number the question names (complaint_guest only). */
  bookingNumber?: string;
}

export interface ComplaintRow {
  noteId: number;
  guestId: number;
  guestName: string;
  /** '' when the guest has no current / next stay. */
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  stayStatus: string;
  title: string;
  /** Scrubbed (no 14-digit runs) and truncated to 120 chars. */
  details: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  statusAr: string;
  /** Property (Cairo) date the complaint was filed, ISO. */
  createdDate: string;
  /** '7 ديسمبر' — day + month only, never the year. */
  createdLabel: string;
  /** Whole days from the filed date to today (0 = today). */
  ageDays: number;
  /** 'النهاردة' / 'امبارح' / 'منذ 3 أيام'. */
  ageLabel: string;
}

export interface ComplaintGuestDetail {
  guestId: number;
  guestName: string;
  /** '' when the guest has no current / next stay. */
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  stayStatus: string;
  openCount: number;
  resolvedCount: number;
}

export interface ComplaintRich {
  kind: 'complaint';
  section: ComplaintSection;
  /** Today (property date, ISO). */
  date: string;
  dateLabel: string;
  guest: ComplaintGuestDetail | null;
  complaints: ComplaintRow[];
  total: number;
  /** Open complaints hotel-wide (context for the guest view). */
  openTotal: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface ComplaintAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: ComplaintRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Open complaints — same gate as the Guests page / guest
 * documents / birthdays (`guests.view`). ACCOUNTANT, TREASURER,
 * STOREKEEPER, RESTAURANT_MANAGER, MAINTENANCE_STAFF and
 * HOUSEKEEPING_STAFF do NOT hold it — they get the standard
 * refusal with no figures and no guest names. */
export function canSeeComplaints(user: AuthUser): boolean {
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

const COMPLAINT_STOP_WORDS = new Set([
  'شكوي', 'الشكوي', 'شكاوي', 'الشكاوي', 'شكوه', 'الشكوه', 'شكايه', 'الشكايه',
  'اشتكي', 'اشتكت', 'يشتكي', 'تشتكي', 'اشتكوا', 'يشتكوا', 'بيشتكي', 'بيشتكوا',
  'شاكي', 'الشاكي', 'شاكيه', 'الشاكيه',
  'مفتوح', 'المفتوح', 'مفتوحه', 'المفتوحه', 'مفتوحين', 'المفتوحين',
  'معلق', 'المعلق', 'معلقه', 'المعلقه', 'معلقات', 'المعلقات',
  'جاري', 'الجاري', 'جاريه', 'الجاريه', 'قيد', 'التنفيذ', 'تم', 'حل', 'محلول',
  'مغلق', 'المغلق', 'مغلقه', 'المغلقه', 'اتحلت', 'اتقفلت',
  'النهارده', 'اليوم', 'امبارح', 'امس', 'البارح', 'بكره', 'البكره', 'بكرا', 'البكرا',
  'اسبوع', 'الاسبوع', 'الشهر',
  'مين', 'ايه', 'فين', 'كام', 'كم', 'هل', 'ليه', 'ازاي', 'انهي', 'امتي', 'متي',
  'ضيف', 'الضيف', 'ضيوف', 'الضيوف', 'نزيل', 'النزيل', 'نزلاء', 'النزلاء',
  'عميل', 'العميل', 'عملاء', 'العملاء',
  'غرفه', 'الغرفه', 'غرف', 'الغرف', 'حجز', 'الحجز', 'حجوزات', 'الحجوزات',
  'ده', 'دي', 'دا', 'دول', 'اللي', 'لسه', 'باقي', 'موجود', 'موجوده',
  'عنده', 'عندها', 'عندهم', 'فيه', 'في', 'من', 'الي', 'علي', 'عليه', 'عليها',
  'هو', 'هي', 'كان', 'كانت', 'اسمه', 'اسم', 'بتاع', 'بتاعت', 'ل', 'لل', 'و', 'يا', 'لو', 'ما',
  'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول', 'دور', 'ابحث', 'بحث',
  'صفحه', 'الصفحه', 'تبويب', 'التبويب',
  'بوفيه', 'البوفيه', 'سعر', 'السعر', 'اسعار', 'الاسعار', 'حاله', 'الحاله', 'وضع', 'الوضع',
  'جاهز', 'جاهزه', 'الجاهزه'
]);

/** Guest name out of the question — the complaint / room / booking
 * words are stripped, the rest is the name («خالد اشتكى من إيه؟»
 * → «خالد»). A room or BK number is kept whole by the caller. */
export function extractComplaintQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (COMPLAINT_STOP_WORDS.has(t)) return false;
      const stripped = t.replace(/^لل/, '').replace(/^[لب]/, '');
      if (stripped !== t && COMPLAINT_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t)) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const BK_RE = /BK-\d{4}-\d{4}/i;

/** A draft / reply verb as a whole word («رد على شكوى…» is a reply
 * to write, not a lookup — the review-reply drafts own it). */
const REPLY_WORD_RE = /(?:^|[\s؟?و])(رد|الرد|ردود|أجب|اجب)(?:[\s؟?]|$)/;

export function detectComplaintIntent(q: string, rawQuestion: string): ComplaintDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectDocIntent / detectPrepIntent /
  // detectBirthdayIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const has = (...ws: string[]) => ws.some((w) => q.includes(normAr(w)));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(normAr(w)));

  // A draft is NOT a lookup: «ابعت رسالة اعتذار للضيف اللي
  // اشتكى» / «رد على شكوى خالد» is a message to send (0c0 /
  // 0c13 own it). «قولي شكوى خالد إيه؟» is a lookup («قولي» =
  // tell me), so «قول» on its own never blocks — only telling
  // the GUEST does («قول للضيف اللي اشتكى…»).
  const draftWord = has(
    'رساله', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات',
    'ابعت', 'ارسل', 'ابعث', 'اعتذار', 'اعتذر', 'تهنئه', 'هني', 'هنئ', 'بارك'
  );
  const tellGuest = has('بلغه', 'بلغها', 'بلغهم') ||
    (hasTok('قول', 'قولي') && has('للضيف', 'للنزيل', 'للعميل'));
  if (draftWord || tellGuest || REPLY_WORD_RE.test(q)) return null;

  // A keyword search in the notes («دوّر على كلمة شكوى في ملاحظات
  // الضيوف») is a notes search (0c11 owns it), not a complaint
  // list — the «كلمة» + «ملاحظات» phrasing is the search syntax.
  const searchVerb = /(?:^|[\s؟?و])(?:ت|ي)?(دور|ابحث|بحث|لاقي|اوجد|فتش)/.test(q);
  if (searchVerb && has('كلمه') && has('ملاحظات', 'ملاحظه')) return null;

  // Words are matched against the NORMALISED question (q) — write
  // them normalised (ة→ه, أ→ا, ى→ي), or they never match. The noun
  // is TOKEN-matched: plain has('شكا') would also match «أشكال»
  // («إيه أشكال الغرف؟» is an availability question, not a
  // complaint). The verb roots are substring-safe («اشتك» occurs
  // in no other common word — «مشكلة» does not contain it).
  const complaintWord =
    hasTok('شكوي', 'الشكوي', 'شكاوي', 'الشكاوي', 'شكوه', 'الشكوه', 'شكايه', 'الشكايه') ||
    has('اشتك', 'يشتك', 'تشتك', 'شاكي', 'شاكيه');
  if (!complaintWord) return null;

  // 'امس' is token-matched — the substring also occurs inside
  // «الخامس» (the briefing lesson, rule 19b).
  const todayWord = hasTok('النهارده', 'اليوم');
  const yesterdayWord = hasTok('امس', 'امبارح', 'البارح');
  const guestPluralWord = has('ضيوف', 'نزلاء', 'عملاء');
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const bkMatch = rawQuestion.match(BK_RE);
  const query = extractComplaintQuery(rawQuestion);

  // 1. TODAY / YESTERDAY — «مين اشتكى النهاردة؟» / «…امبارح؟».
  if (todayWord) {
    return { intent: 'complaints_today' };
  }
  if (yesterdayWord) {
    return { intent: 'complaints_yesterday' };
  }
  // 2. ONE GUEST by room / booking — «شكوى الغرفة 101 دي إيه؟» /
  //    «شكوى حجز BK-2026-0001».
  if ((roomMatch || bkMatch) && !guestPluralWord) {
    return {
      intent: 'complaint_guest',
      query,
      roomNumber: roomMatch?.[1],
      bookingNumber: bkMatch?.[0].toUpperCase()
    };
  }
  // 3. ONE GUEST by name — «خالد اشتكى من إيه؟» / «شكوى خالد».
  if (query && !guestPluralWord) {
    return { intent: 'complaint_guest', query };
  }
  // 4. ONE GUEST, no target — «الضيف ده اشتكى من إيه؟»: the
  //    service asks which guest and lists the open complaints as
  //    candidates.
  if (has('ضيف', 'نزيل', 'عميل')) {
    return { intent: 'complaint_guest', query };
  }
  // 5. OPEN LIST — «فيه شكاوى مفتوحة؟» / bare «فيه شكاوى؟».
  return { intent: 'complaints_open' };
}

/* ------------------------------------------------------------------ */
/* date helpers — day + month only in labels, never the year         */
/* ------------------------------------------------------------------ */

const WEEKDAY_NAMES_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/** «الثلاثاء 9 ديسمبر» — weekday + day + month, never the year. */
function dayMonthLabel(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return `${WEEKDAY_NAMES_AR[weekdayOfISO(iso)]} ${d} ${MONTH_NAMES_AR[m]}`;
}

/** '7 ديسمبر' — day + month only, never the year. */
function dayMonthShortLabel(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  if (!m || !d) return iso;
  return `${d} ${MONTH_NAMES_AR[m] || ''}`.trim();
}

/** Days from `fromISO` to `toISO` (UTC-noon arithmetic, the
 * same convention as the booking wizard). */
function daysBetween(fromISO: string, toISO: string): number {
  const ms = new Date(`${toISO}T12:00:00`).getTime() - new Date(`${fromISO}T12:00:00`).getTime();
  return Math.round(ms / 86400000);
}

/** Property (Cairo) date of a UTC `created_at` ('YYYY-MM-DD
 * HH:MM:SS'). A complaint filed at 23:30 UTC is filed «today»
 * in Cairo (01:30 next day) — the stored UTC date would lie. */
function cairoDateOf(utcText: string): string {
  const t = String(utcText || '').trim().replace(' ', 'T');
  const d = new Date(`${t}Z`);
  if (Number.isNaN(d.getTime())) return String(utcText || '').slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(d);
}

/** 'النهاردة' / 'امبارح' / 'منذ 3 أيام'. */
function ageLabelFor(ageDays: number): string {
  if (ageDays <= 0) return 'النهاردة';
  if (ageDays === 1) return 'امبارح';
  return `منذ ${ageDays} أيام`;
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`الشكاوى المفتوحة • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: ComplaintSection): ComplaintRich {
  return {
    kind: 'complaint',
    section,
    date: '',
    dateLabel: '',
    guest: null,
    complaints: [],
    total: 0,
    openTotal: 0,
    notFound: null,
    candidates: [],
    knownGuests: [],
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيفتحش ولا بيقفل ولا بيعدّل شكوى؛ الشكاوى بتتسجل وتتقفل من ملف الضيف في صفحة الضيوف.';
const SCOPE_NOTE =
  'مفيش صفحة شكاوى مستقلة في النظام — الشكوى ملاحظة من نوع «شكوى» في ملف الضيف، والمفتوحة هي اللي حالتها مفتوحة أو قيد التنفيذ.';

const STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة',
  IN_PROGRESS: 'قيد التنفيذ',
  RESOLVED: 'تم حلها'
};

/** A 14-digit run inside a note's free text is scrubbed before
 * it is shown — a receptionist may have pasted a national ID
 * into a note, and it must never come back out of the assistant. */
function scrubText(s: string): string {
  return String(s || '').replace(/\d{14}/g, '••••••••••••••');
}

/* ------------------------------------------------------------------ */
/* live data — the same source as the Guests page / guest CRM        */
/* (guest_notes note_type='COMPLAINT')                               */
/* ------------------------------------------------------------------ */

interface ComplaintNoteRow {
  note_id: number;
  guest_id: number;
  guest_name_ar: string;
  guest_name: string;
  title: string;
  details: string;
  status: string;
  created_at: string;
}

const COMPLAINT_SELECT = `
  SELECT n.id AS note_id, n.guest_id, g.full_name_ar AS guest_name_ar,
         g.full_name AS guest_name, n.title, n.details, n.status, n.created_at
  FROM guest_notes n
  JOIN guests g ON g.id = n.guest_id`;

async function openComplaintRows(db: Db, propertyId: number): Promise<ComplaintNoteRow[]> {
  return await db.prepare(
    `${COMPLAINT_SELECT}
     WHERE n.property_id = ? AND n.note_type = 'COMPLAINT'
       AND n.status IN ('OPEN', 'IN_PROGRESS')
     ORDER BY n.created_at ASC, n.id ASC`
  ).all(propertyId) as unknown as ComplaintNoteRow[];
}

async function allComplaintRows(db: Db, propertyId: number): Promise<ComplaintNoteRow[]> {
  return await db.prepare(
    `${COMPLAINT_SELECT}
     WHERE n.property_id = ? AND n.note_type = 'COMPLAINT'
     ORDER BY n.created_at DESC, n.id DESC`
  ).all(propertyId) as unknown as ComplaintNoteRow[];
}

async function complaintsForGuest(db: Db, propertyId: number, guestId: number): Promise<ComplaintNoteRow[]> {
  return await db.prepare(
    `${COMPLAINT_SELECT}
     WHERE n.property_id = ? AND n.guest_id = ? AND n.note_type = 'COMPLAINT'
     ORDER BY CASE WHEN n.status IN ('OPEN', 'IN_PROGRESS') THEN 0 ELSE 1 END,
              n.created_at ASC, n.id ASC`
  ).all(propertyId, guestId) as unknown as ComplaintNoteRow[];
}

async function countAllComplaints(db: Db, propertyId: number): Promise<number> {
  return Number(
    (
      await db.prepare(
        `SELECT COUNT(*) AS n FROM guest_notes
         WHERE property_id = ? AND note_type = 'COMPLAINT'`
      ).get(propertyId) as { n: number }
    ).n || 0
  );
}

interface StayInfo {
  room_number: string;
  room_type_name_ar: string;
  check_in_date: string;
  check_out_date: string;
  stay_status: string;
}

/** The guest's current stay (CHECKED_IN first), else the next
 * CONFIRMED stay — the same ordering as the prep / birthdays
 * tracks, so «الضيف في غرفة 101» names the stay the user means.
 * Primary guest only (a complaint belongs to the guest file, and
 * the room question names the booking's primary guest). */
async function stayForGuest(db: Db, propertyId: number, guestId: number, today: string): Promise<StayInfo | null> {
  const rows = await db.prepare(
    `SELECT r.room_number, rt.name_ar AS room_type_name_ar,
            s.check_in_date, s.check_out_date, s.status AS stay_status
     FROM stays s
     JOIN rooms r ON r.id = s.room_id
     JOIN room_types rt ON rt.id = s.room_type_id
     JOIN bookings bk ON bk.id = s.booking_id
     WHERE s.property_id = ? AND bk.primary_guest_id = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0
                   WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 1
                   ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, guestId, today) as unknown as StayInfo[];
  return rows[0] || null;
}

async function stayForRoom(db: Db, propertyId: number, roomNumber: string, today: string): Promise<{ guest_id: number; guest_name_ar: string; guest_name: string } & StayInfo | null> {
  const rows = await db.prepare(
    `SELECT bk.primary_guest_id AS guest_id, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name,
            r.room_number, rt.name_ar AS room_type_name_ar,
            s.check_in_date, s.check_out_date, s.status AS stay_status
     FROM stays s
     JOIN rooms r ON r.id = s.room_id
     JOIN room_types rt ON rt.id = s.room_type_id
     JOIN bookings bk ON bk.id = s.booking_id
     JOIN guests g ON g.id = bk.primary_guest_id
     WHERE s.property_id = ? AND r.room_number = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0
                   WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 1
                   ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, roomNumber, today) as unknown as Array<{ guest_id: number; guest_name_ar: string; guest_name: string } & StayInfo>;
  return rows[0] || null;
}

async function stayForBooking(db: Db, propertyId: number, bookingNumber: string, today: string): Promise<{ guest_id: number; guest_name_ar: string; guest_name: string } & StayInfo | null> {
  const rows = await db.prepare(
    `SELECT bk.primary_guest_id AS guest_id, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name,
            r.room_number, rt.name_ar AS room_type_name_ar,
            s.check_in_date, s.check_out_date, s.status AS stay_status
     FROM stays s
     JOIN rooms r ON r.id = s.room_id
     JOIN room_types rt ON rt.id = s.room_type_id
     JOIN bookings bk ON bk.id = s.booking_id
     JOIN guests g ON g.id = bk.primary_guest_id
     WHERE s.property_id = ? AND UPPER(bk.booking_number) = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0
                   WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 1
                   ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, bookingNumber.toUpperCase(), today) as unknown as Array<{ guest_id: number; guest_name_ar: string; guest_name: string } & StayInfo>;
  return rows[0] || null;
}

async function listAllGuests(db: Db, propertyId: number): Promise<Array<{ id: number; full_name: string; full_name_ar: string }>> {
  return await db.prepare(
    `SELECT id, full_name, full_name_ar FROM guests
     WHERE property_id = ? AND merged_into_guest_id IS NULL ORDER BY id ASC`
  ).all(propertyId) as unknown as Array<{ id: number; full_name: string; full_name_ar: string }>;
}

/** Resolve the guest the question names: exact name → name
 * contains the whole query → any query token (≥ 2 chars) in the
 * name. Exactly one match wins; several → candidates; none →
 * notFound. No match is ever invented. */
function resolveGuest(
  all: Array<{ id: number; full_name: string; full_name_ar: string }>,
  query?: string
): {
  guest?: { id: number; full_name: string; full_name_ar: string };
  candidates: Array<{ id: number; full_name: string; full_name_ar: string }>;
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

/** One rich row per complaint note, enriched with the guest's
 * current / next stay (room may be '' — a guest with no stay
 * still appears). */
async function buildRows(
  db: Db,
  propertyId: number,
  notes: ComplaintNoteRow[],
  today: string
): Promise<ComplaintRow[]> {
  const stayCache = new Map<number, StayInfo | null>();
  const stayFor = async (guestId: number): Promise<StayInfo | null> => {
    if (!stayCache.has(guestId)) stayCache.set(guestId, await stayForGuest(db, propertyId, guestId, today));
    return stayCache.get(guestId) || null;
  };
  return await Promise.all(notes.map(async (n) => {
    const stay = await stayFor(Number(n.guest_id));
    const createdDate = cairoDateOf(String(n.created_at || ''));
    const ageDays = Math.max(0, daysBetween(createdDate, today));
    const details = scrubText(String(n.details || '')).trim();
    return {
      noteId: Number(n.note_id),
      guestId: Number(n.guest_id),
      guestName: String(n.guest_name_ar || n.guest_name || ''),
      roomNumber: stay ? String(stay.room_number) : '',
      roomTypeNameAr: stay ? String(stay.room_type_name_ar || '') : '',
      checkIn: stay ? String(stay.check_in_date) : '',
      checkOut: stay ? String(stay.check_out_date) : '',
      stayStatus: stay ? String(stay.stay_status) : '',
      title: scrubText(String(n.title || '')),
      details: details.length > 120 ? `${details.slice(0, 120)}…` : details,
      status: (String(n.status) === 'IN_PROGRESS' ? 'IN_PROGRESS' : String(n.status) === 'RESOLVED' ? 'RESOLVED' : 'OPEN') as ComplaintRow['status'],
      statusAr: STATUS_AR[String(n.status)] || String(n.status),
      createdDate,
      createdLabel: dayMonthShortLabel(createdDate),
      ageDays,
      ageLabel: ageLabelFor(ageDays)
    };
  }));
}

function rowLine(r: ComplaintRow): string {
  const room = r.roomNumber ? `غرفة ${r.roomNumber}` : 'بلا إقامة حالية';
  const detail = r.details ? ` — ${r.details}` : '';
  return `• ${r.guestName} — ${room} — «${r.title}» (${r.statusAr}، ${r.ageLabel}، ${r.createdLabel})${detail}`;
}

/* ------------------------------------------------------------------ */
/* 1. «فيه شكاوى مفتوحة؟» — the open list, oldest first           */
/* ------------------------------------------------------------------ */

export async function getComplaintsOpenAnswer(db: Db, user: AuthUser): Promise<ComplaintAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('open');
  const notes = [READONLY_NOTE, SCOPE_NOTE];
  common.notes = notes;
  common.date = today;
  common.dateLabel = dayMonthLabel(today);

  const rows = await buildRows(db, pid, await openComplaintRows(db, pid), today);
  common.complaints = rows;
  common.total = rows.length;
  common.openTotal = rows.length;
  common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));

  if (rows.length === 0) {
    const anyEver = await countAllComplaints(db, pid);
    const line = anyEver === 0
      ? 'مفيش أي شكاوى مسجلة في النظام.'
      : 'مفيش شكاوى مفتوحة حاليًا — كل الشكاوى المسجلة تم حلها.';
    return {
      answer: `${line}\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `شكاوى مفتوحة: ${rows.length} — الأقدم أولًا:`,
    ...rows.map((r) => rowLine(r)),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «مين اشتكى النهاردة؟» / «…امبارح؟» — one day's complaints  */
/* ------------------------------------------------------------------ */

async function getComplaintsDayAnswer(
  db: Db,
  user: AuthUser,
  dateISO: string,
  label: 'today' | 'yesterday'
): Promise<ComplaintAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich(label);
  const notes = [READONLY_NOTE, SCOPE_NOTE];
  common.notes = notes;
  common.date = today;
  common.dateLabel = dayMonthLabel(dateISO);

  const dayNotes = (await allComplaintRows(db, pid)).filter(
    (n) => cairoDateOf(String(n.created_at || '')) === dateISO
  );
  const rows = await buildRows(db, pid, dayNotes, today);
  common.complaints = rows;
  common.total = rows.length;
  common.openTotal = (await openComplaintRows(db, pid)).length;
  common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));

  const dayWord = label === 'today' ? 'النهاردة' : 'امبارح';
  if (rows.length === 0) {
    return {
      answer: `محدش اشتكى ${dayWord} (${dayMonthLabel(dateISO)}).\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `اللي اشتكوا ${dayWord} (${dayMonthLabel(dateISO)}): ${rows.length} ${rows.length === 1 ? 'ضيف' : 'ضيوف'} —`,
    ...rows.map((r) => rowLine(r)),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

export async function getComplaintsTodayAnswer(db: Db, user: AuthUser): Promise<ComplaintAnswer> {
  const today = await todayInPropertyTimezone(db, user.propertyId);
  return await getComplaintsDayAnswer(db, user, today, 'today');
}

export async function getComplaintsYesterdayAnswer(db: Db, user: AuthUser): Promise<ComplaintAnswer> {
  const today = await todayInPropertyTimezone(db, user.propertyId);
  return await getComplaintsDayAnswer(db, user, addDaysISO(today, -1), 'yesterday');
}

/* ------------------------------------------------------------------ */
/* 3. «شكوى الغرفة 101 دي إيه؟» — one guest's complaints          */
/* ------------------------------------------------------------------ */

export async function getComplaintGuestAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<ComplaintAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('guest');
  const notes = [READONLY_NOTE, SCOPE_NOTE];
  common.notes = notes;
  common.date = today;
  common.dateLabel = dayMonthLabel(today);
  common.openTotal = (await openComplaintRows(db, pid)).length;

  // --- No target: ask which guest, with the open list as
  //     candidates (the prep / birthdays no-name pattern). ---
  if (!opts.query && !opts.roomNumber && !opts.bookingNumber) {
    const rows = await buildRows(db, pid, await openComplaintRows(db, pid), today);
    common.complaints = rows;
    common.total = rows.length;
    common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));
    const lines = [
      'أنهي ضيف؟ قولي الغرفة أو الاسم أو رقم الحجز — مثال: «شكوى الغرفة 101 دي إيه؟».',
      ...(rows.length > 0
        ? ['الشكاوى المفتوحة حاليًا:', ...rows.map((r) => rowLine(r))]
        : ['ومفيش شكاوى مفتوحة حاليًا.']),
      ...notes
    ];
    return { answer: lines.join('\n'), sources, refused: false, rich: { ...common, notFound: 'no-name' } };
  }

  const allGuests = await listAllGuests(db, pid);
  let guestId: number | null = null;
  let guestName = '';
  let stay: StayInfo | null = null;

  // --- Room lookup: the guest in that room. ---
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
    const roomStay = await stayForRoom(db, pid, room, today);
    if (!roomStay) {
      return {
        answer: `الغرفة ${room} مفيش فيها وصول قادم ولا نزيل حالي — فمفيش ضيف أسأل عن شكواه لها.`,
        sources,
        refused: false,
        rich: { ...common, notFound: `room-${room}` }
      };
    }
    guestId = Number(roomStay.guest_id);
    guestName = String(roomStay.guest_name_ar || roomStay.guest_name || '');
    stay = {
      room_number: String(roomStay.room_number),
      room_type_name_ar: String(roomStay.room_type_name_ar || ''),
      check_in_date: String(roomStay.check_in_date),
      check_out_date: String(roomStay.check_out_date),
      stay_status: String(roomStay.stay_status)
    };
  }

  // --- Booking lookup: the booking's primary guest. ---
  if (guestId === null && opts.bookingNumber) {
    const bk = String(opts.bookingNumber).toUpperCase();
    const bkStay = await stayForBooking(db, pid, bk, today);
    if (!bkStay) {
      return {
        answer: `مفيش حجز برقم ${bk} بإقامة حالية أو قادمة — اتأكد من الرقم.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    guestId = Number(bkStay.guest_id);
    guestName = String(bkStay.guest_name_ar || bkStay.guest_name || '');
    stay = {
      room_number: String(bkStay.room_number),
      room_type_name_ar: String(bkStay.room_type_name_ar || ''),
      check_in_date: String(bkStay.check_in_date),
      check_out_date: String(bkStay.check_out_date),
      stay_status: String(bkStay.stay_status)
    };
  }

  // --- Name lookup. ---
  if (guestId === null && opts.query) {
    const { guest, candidates, notFound } = resolveGuest(allGuests, opts.query);
    if (notFound) {
      return {
        answer: `مفيش ضيف بالاسم «${opts.query}» في النظام.`,
        sources,
        refused: false,
        rich: { ...common, notFound: opts.query }
      };
    }
    if (candidates.length > 0) {
      return {
        answer: `فيه أكتر من ضيف بالاسم «${opts.query}»: ${candidates.map((c) => String(c.full_name_ar || c.full_name)).join('، ')} — حدّد واحد فيهم.`,
        sources,
        refused: false,
        rich: { ...common, candidates: candidates.map((c) => ({ id: Number(c.id), name: String(c.full_name_ar || c.full_name) })) }
      };
    }
    guestId = Number(guest!.id);
    guestName = String(guest!.full_name_ar || guest!.full_name || '');
    stay = await stayForGuest(db, pid, guestId, today);
  }

  if (guestId === null) {
    return {
      answer: 'أنهي ضيف؟ قولي الغرفة أو الاسم أو رقم الحجز.',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }

  const notes2 = await complaintsForGuest(db, pid, guestId);
  const rows = await buildRows(db, pid, notes2, today);
  const openRows = rows.filter((r) => r.status !== 'RESOLVED');
  const resolvedRows = rows.filter((r) => r.status === 'RESOLVED');
  common.complaints = rows;
  common.total = rows.length;
  common.guest = {
    guestId,
    guestName,
    roomNumber: stay ? String(stay.room_number) : '',
    roomTypeNameAr: stay ? String(stay.room_type_name_ar || '') : '',
    checkIn: stay ? String(stay.check_in_date) : '',
    checkOut: stay ? String(stay.check_out_date) : '',
    stayStatus: stay ? String(stay.stay_status) : '',
    openCount: openRows.length,
    resolvedCount: resolvedRows.length
  };
  common.knownGuests = [{ id: guestId, name: guestName }];

  if (rows.length === 0) {
    const roomBit = stay ? ` (غرفة ${stay.room_number})` : '';
    return {
      answer: `مفيش شكاوى مسجلة لـ ${guestName}${roomBit}.\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `شكاوى ${guestName}${stay ? ` — غرفة ${stay.room_number} (${stay.room_type_name_ar}، ${stay.stay_status === 'CHECKED_IN' ? 'مقيم' : 'وصول'} ${dayMonthShortLabel(String(stay.check_in_date))} → ${dayMonthShortLabel(String(stay.check_out_date))})` : ' (بلا إقامة حالية)'}:`,
    ...(openRows.length > 0
      ? [`المفتوحة (${openRows.length}):`, ...openRows.map((r) => rowLine(r))]
      : ['مفيش شكاوى مفتوحة له حاليًا.']),
    ...(resolvedRows.length > 0
      ? [`تم حلها قبل كده (${resolvedRows.length}):`, ...resolvedRows.map((r) => rowLine(r))]
      : []),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
