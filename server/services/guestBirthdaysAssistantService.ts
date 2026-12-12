/**
 * Guest birthdays — AI assistant (wave-3 item 8).
 *
 * READ-ONLY. The assistant never changes a date of birth, never
 * sends a greeting and never touches HR data: it reads the live
 * guest files (`guests.date_of_birth`) joined to the live stays
 * and answers whose birthday it is today / this week, and when
 * one guest's birthday is.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `guests.date_of_birth` is a TEXT 'YYYY-MM-DD' column
 *   (migration 002); the seed stores it for all three seed
 *   guests (خالد 1990-05-14, إيلينا 1988-09-22, طارق
 *   1985-11-02). A guest may have no DOB on file (NULL/empty)
 *   — the answer says so, never invents one.
 * - «Who is here» is the same stay scope as the board / prep
 *   track: stays with status CONFIRMED or CHECKED_IN whose
 *   [check_in, check_out] overlaps the window. A past guest with
 *   no stay is NOT a birthday today — the question is about the
 *   guests who are here, not the whole directory.
 * - The WhatsApp birthday DRAFT already exists (wave-1 item 9,
 *   0c0 — templates `birthday`, `wa_birthday`). This track does
 *   NOT build a second draft system: a draft question («ابعت
 *   تهنئة عيد ميلاد…») still routes to `wa_birthday`. The only
 *   draft change here is the guard: «عيد ميلاد» is a strong
 *   draft word in 0c0, so without it «مين عيد ميلاده النهاردة؟»
 *   would draft a greeting instead of answering the question.
 *
 * Rules (from the user's standing decisions):
 * - Gate `guests.view` — the same gate as the Guests page /
 *   guest documents: SYSTEM_ADMIN, HOTEL_MANAGER,
 *   FRONT_DESK_MANAGER, RECEPTIONIST, ACCOUNTING_MANAGER,
 *   BUFFET_STAFF, LAUNDRY_STAFF and TOURS_STAFF hold it
 *   (verified from the seed roles). ACCOUNTANT, TREASURER,
 *   STOREKEEPER, RESTAURANT_MANAGER, MAINTENANCE_STAFF and
 *   HOUSEKEEPING_STAFF do NOT — they get the standard refusal
 *   with NO figures and NO guest names, exactly as the page
 *   refuses them. The receptionist SEES her guests' birthdays,
 *   unlike the money tracks.
 * - PRIVACY (binding): day + month ONLY — e.g. «14 مايو». The
 *   birth YEAR is never shown, never sent to the client in the
 *   rich payload, and never appears in an answer string. No
 *   national ID number ever: the service never selects
 *   `id_number`, and the rich payload carries no identity
 *   number of any kind. Employee birthdays are out of scope
 *   (HR data) — a «موظف» word means this is not a guest
 *   birthday question.
 * - No salaries ever: nothing in this service reads a salary
 *   column.
 * - The assistant never asks for a document, never changes a
 *   document's state, never sends a message, never changes a
 *   booking — birthdays are looked up on the Guests page.
 *
 * Detection lives here too (detectBirthdayIntent): the
 * assistant's detectIntent calls it from block 0c20, AFTER
 * pre-arrival (0c19) and BEFORE availability (0d) — and the
 * same result is computed early as `birthdayWord` so the 0c0
 * WhatsApp block and the 0c11 search block never steal a
 * birthday lookup: «دوّر على خالد عيد ميلاده امتى؟» is a
 * birthday question, not a guest search, and «حجز BK-2026-0001
 * عيد ميلاده امتى؟» is a birthday question, not a search card.
 * A draft verb («ابعت» / «رسالة» / «تهنئة»…) means DRAFT, not
 * lookup — detectBirthdayIntent returns null and 0c0 owns it.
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

export type BirthdaySection = 'today' | 'yesterday' | 'week' | 'guest';

export interface BirthdayDetected {
  intent: 'birthdays_today' | 'birthdays_yesterday' | 'birthdays_week' | 'birthday_guest';
  /** Guest name the question names (birthday_guest only). */
  query?: string;
  /** Room number the question names (birthday_guest only). */
  roomNumber?: string;
  /** Booking number the question names (birthday_guest only). */
  bookingNumber?: string;
  /** birthdays_week only: true = «الأسبوع الجاي» (today+7..today+13). */
  nextWeek?: boolean;
}

export interface BirthdayRow {
  guestId: number;
  guestName: string;
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  /** Day + month only, e.g. '14 مايو' — the birth YEAR is never
   * sent to the client, so even a UI bug cannot leak it. */
  birthdayLabel: string;
  /** 'MM-DD' — ordering only, never rendered. */
  monthDay: string;
  /** Days from today to this occurrence (0 = today, -1 = yesterday). */
  daysUntil: number;
  /** 'النهاردة' / 'بكره' / 'بعد 3 أيام' … */
  whenLabel: string;
}

export interface BirthdayGuestDetail {
  guestId: number;
  guestName: string;
  /** '' when the guest has no current/upcoming stay. */
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  stayStatus: string;
  hasDob: boolean;
  /** Day + month only, e.g. '14 مايو' — '' when no DOB on file. */
  birthdayLabel: string;
  /** 'MM-DD' or ''. */
  monthDay: string;
  /** Days to the NEXT occurrence (0 = today); null when no DOB. */
  daysUntil: number | null;
  /** 'النهاردة' / 'بكره' / 'بعد 3 أيام' … or '' when no DOB. */
  whenLabel: string;
}

export interface BirthdayRich {
  kind: 'birthday';
  section: BirthdaySection;
  /** Today (property date, ISO) — the reference date, not a birth date. */
  date: string;
  dateLabel: string;
  /** Week window labels, day + month only (e.g. '9 ديسمبر'). */
  weekStartLabel: string;
  weekEndLabel: string;
  guest: BirthdayGuestDetail | null;
  birthdays: BirthdayRow[];
  total: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface BirthdayAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: BirthdayRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Guest birthdays — same gate as the Guests page / guest
 * documents (`guests.view`). ACCOUNTANT, TREASURER, STOREKEEPER,
 * RESTAURANT_MANAGER, MAINTENANCE_STAFF and HOUSEKEEPING_STAFF
 * do NOT hold it — they get the standard refusal with no figures
 * and no guest names. */
export function canSeeBirthdays(user: AuthUser): boolean {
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

const BIRTHDAY_STOP_WORDS = new Set([
  'عيد', 'العيد', 'ميلاد', 'الميلاد', 'ميلاده', 'الميلاده', 'ميلادها', 'الميلادها',
  'ميلادهم', 'الميلادهم', 'ميلادي', 'الميلادي', 'تاريخ', 'التاريخ',
  'النهارده', 'اليوم', 'امبارح', 'امس', 'البارح', 'بكره', 'البكره', 'بكرا', 'البكرا',
  'اسبوع', 'الاسبوع', 'الجاي', 'القادم', 'المقبل', 'الجايه', 'القادمه', 'الحالي', 'الحاليه',
  'امتي', 'متي', 'انهي', 'سعيد', 'سعيده', 'سنه', 'السنه', 'كل',
  'مين', 'ايه', 'فين', 'كام', 'كم', 'هل', 'ليه', 'ازاي',
  'ضيف', 'الضيف', 'ضيوف', 'الضيوف', 'نزيل', 'النزيل', 'نزلاء', 'النزلاء',
  'عميل', 'العميل', 'عملاء', 'العملاء',
  'غرفه', 'الغرفه', 'غرف', 'الغرف', 'حجز', 'الحجز', 'حجوزات', 'الحجوزات',
  'ده', 'دي', 'دا', 'دول', 'اللي', 'لسه', 'باقي', 'موجود', 'موجوده',
  'عنده', 'عندها', 'عندهم', 'فيه', 'في', 'من', 'الي', 'علي',
  'هو', 'هي', 'كان', 'كانت', 'اسمه', 'اسم', 'بتاع', 'بتاعت', 'ل', 'لل', 'و', 'يا', 'لو', 'ما',
  'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول', 'دور', 'ابحث', 'بحث',
  'موظف', 'الموظف', 'موظفين', 'الموظفين', 'مدير', 'المدير',
  'يوم', 'السبت', 'الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعه',
  'يناير', 'فبراير', 'مارس', 'ابريل', 'مايو', 'يونيو', 'يوليو', 'اغسطس', 'سبتمبر', 'اكتوبر', 'نوفمبر', 'ديسمبر'
]);

/** Guest name out of the question — the birthday / date / room /
 * booking words are stripped, the rest is the name («خالد عيد
 * ميلاده امتى؟» → «خالد»). A room or BK number is kept whole
 * by the caller. */
export function extractBirthdayQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (BIRTHDAY_STOP_WORDS.has(t)) return false;
      const stripped = t.replace(/^لل/, '').replace(/^[لب]/, '');
      if (stripped !== t && BIRTHDAY_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t)) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const BK_RE = /BK-\d{4}-\d{4}/i;

export function detectBirthdayIntent(q: string, rawQuestion: string): BirthdayDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectDocIntent / detectPrepIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const has = (...ws: string[]) => ws.some((w) => q.includes(normAr(w)));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(normAr(w)));

  // A draft is NOT a lookup: «ابعت تهنئة عيد ميلاد…» / «جهّز
  // رسالة عيد ميلاد…» / «قول لخالد عيد ميلاد سعيد» is a message
  // to send (0c0 owns it, wa_birthday). A draft verb only counts
  // when there is NO question word: «قولي عيد ميلاد خالد امتى؟»
  // is a lookup («قولي» = tell me), not a draft.
  const questionWord = hasTok('مين', 'امتى', 'متى', 'ايه', 'فين', 'كام', 'كم', 'هل', 'انهي', 'انهى');
  const draftVerb = has(
    'ابعت', 'ارسل', 'رساله', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات',
    'تهنئه', 'هني', 'هنئ', 'بارك', 'قول', 'قولي', 'بلغ', 'بلغه', 'بلغها',
    'وصل', 'وصلها', 'ابعث'
  );
  if (draftVerb && !questionWord) return null;
  // Employee birthdays are HR data — out of scope («عيد ميلاد
  // الموظف مصطفى امتى؟» is not a guest question). A shift
  // question is never a birthday question either.
  if (has('موظف', 'موظفين', 'موظفه', 'مدير', 'مديره')) return null;
  if (has('ورديه', 'ورديات', 'شيفت', 'شيفتات')) return null;

  // Words are matched against the NORMALISED question (q) — write
  // them normalised (ة→ه, أ→ا, ى→ي), or they never match.
  // 'ميلاد' catches 'عيد ميلاد' / 'عيد ميلاده' / 'تاريخ الميلاد'.
  const birthdayWord = has('عيد ميلاد', 'ميلاد');
  if (!birthdayWord) return null;

  // 'امس' is token-matched — the substring also occurs inside
  // «الخامس» (the briefing lesson, rule 19b).
  const yesterdayWord = hasTok('امس', 'امبارح', 'البارح');
  const weekWord = has('اسبوع');
  const nextWeekWord = weekWord && has('الجاي', 'القادم', 'المقبل', 'الجايه', 'القادمه');
  const guestWord = has('ضيف', 'نزيل', 'عميل');
  const guestPluralWord = has('ضيوف', 'نزلاء', 'عملاء');
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const bkMatch = rawQuestion.match(BK_RE);
  const query = extractBirthdayQuery(rawQuestion);

  // 1. ONE GUEST by room / booking — «الضيف في غرفة 101 عيد
  //    ميلاده امتى؟» / «حجز BK-2026-0001 عيد ميلاده امتى؟».
  if ((roomMatch || bkMatch) && !guestPluralWord) {
    return {
      intent: 'birthday_guest',
      query,
      roomNumber: roomMatch?.[1],
      bookingNumber: bkMatch?.[0].toUpperCase()
    };
  }
  // 2. ONE GUEST by name — «خالد عيد ميلاده امتى؟» / «عيد ميلاد
  //    خالد الأسبوع ده» (the guest answer says whether it is
  //    this week, so both readings are answered).
  if (query && !guestPluralWord) {
    return { intent: 'birthday_guest', query };
  }
  // 3. WEEK — «مين عيد ميلاده الأسبوع ده؟» / «…الأسبوع الجاي؟».
  if (weekWord) {
    return { intent: 'birthdays_week', nextWeek: nextWeekWord || undefined };
  }
  // 4. YESTERDAY — «مين عيد ميلاده امبارح؟».
  if (yesterdayWord) {
    return { intent: 'birthdays_yesterday' };
  }
  // 5. ONE GUEST, no target — «الضيف ده عيد ميلاده امتى؟» /
  //    «عيد ميلاده امتى؟»: the service asks which guest and
  //    lists today's birthdays as candidates.
  if (guestWord || hasTok('امتى', 'متى')) {
    return { intent: 'birthday_guest', query };
  }
  // 6. TODAY — «مين عيد ميلاده النهاردة؟» / bare «مين عيد
  //    ميلاده؟» (no date named defaults to today, the most
  //    useful reading — every branch above already returned).
  return { intent: 'birthdays_today' };
}

/* ------------------------------------------------------------------ */
/* date helpers — day + month only, the year never leaves here      */
/* ------------------------------------------------------------------ */

const WEEKDAY_NAMES_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function isLeapYear(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

/** 'MM-DD' of a 'YYYY-MM-DD' date, or '' when it is not one. */
function monthDayOf(dob: string): string {
  const m = String(dob || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
  return m ? `${m[1]}-${m[2]}` : '';
}

/** «14 مايو» — day + month only, never the year. */
function monthDayLabel(monthDay: string): string {
  const m = monthDay.match(/^(\d{2})-(\d{2})$/);
  if (!m) return '';
  return `${Number(m[2])} ${MONTH_NAMES_AR[Number(m[1])] || ''}`.trim();
}

/** «الثلاثاء 9 ديسمبر» — weekday + day + month, never the year. */
function dayMonthLabel(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return `${WEEKDAY_NAMES_AR[weekdayOfISO(iso)]} ${d} ${MONTH_NAMES_AR[m]}`;
}

/** Days from `fromISO` to `toISO` (UTC-noon arithmetic, the
 * same convention as the booking wizard). */
function daysBetween(fromISO: string, toISO: string): number {
  const ms = new Date(`${toISO}T12:00:00`).getTime() - new Date(`${fromISO}T12:00:00`).getTime();
  return Math.round(ms / 86400000);
}

/** The next occurrence of a month-day on or after `fromISO`,
 * as ISO. A 29 February birthday falls on 28 February in a
 * non-leap year (documented, never silent — the label is the
 * same «29 فبراير» either way). */
function nextOccurrenceISO(monthDay: string, fromISO: string): string {
  const year = Number(fromISO.slice(0, 4));
  const cand = (y: number): string => {
    if (monthDay === '02-29' && !isLeapYear(y)) return `${y}-02-28`;
    return `${y}-${monthDay}`;
  };
  const thisYear = cand(year);
  return thisYear >= fromISO ? thisYear : cand(year + 1);
}

/** 'النهاردة' / 'بكره' / 'بعد بكره' / 'بعد N أيام' / 'امبارح'. */
function whenLabelFor(daysUntil: number): string {
  if (daysUntil === 0) return 'النهاردة';
  if (daysUntil === -1) return 'امبارح';
  if (daysUntil === 1) return 'بكره';
  if (daysUntil === 2) return 'بعد بكره';
  if (daysUntil > 2) return `بعد ${daysUntil} أيام`;
  return `منذ ${-daysUntil} ${-daysUntil === 1 ? 'يوم' : 'أيام'}`;
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`أعياد ميلاد الضيوف • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: BirthdaySection): BirthdayRich {
  return {
    kind: 'birthday',
    section,
    date: '',
    dateLabel: '',
    weekStartLabel: '',
    weekEndLabel: '',
    guest: null,
    birthdays: [],
    total: 0,
    notFound: null,
    candidates: [],
    knownGuests: [],
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيغيّرش تاريخ ميلاد ولا بيبعت تهنئة؛ التهنئة مسودة من واتساب («ابعت تهنئة عيد ميلاد…») للمراجعة بس.';
const PRIVACY_NOTE =
  'اليوم والشهر بس — سنة الميلاد والرقم القومي لا يظهران أبدًا.';
const SCOPE_NOTE =
  'القائمة للضيوف الموجودين (مقيمين وواصلين) — ضيف قديم بلا إقامة مش في القائمة، وأعياد ميلاد الموظفين مش هنا.';

/* ------------------------------------------------------------------ */
/* live data — same sources as the Guests page / board               */
/* ------------------------------------------------------------------ */

interface StayGuestRow {
  stay_id: number;
  booking_id: number;
  booking_number: string;
  room_id: number;
  room_number: string;
  room_type_name_ar: string;
  check_in_date: string;
  check_out_date: string;
  stay_status: string;
  guest_id: number;
  guest_name_ar: string;
  guest_name: string;
  date_of_birth: string;
}

const STAY_GUEST_SELECT = `
  SELECT s.id AS stay_id, s.booking_id, bk.booking_number,
         s.room_id, r.room_number, rt.name_ar AS room_type_name_ar,
         s.check_in_date, s.check_out_date, s.status AS stay_status,
         g.id AS guest_id, g.full_name_ar AS guest_name_ar,
         g.full_name AS guest_name, g.date_of_birth
  FROM stays s
  JOIN rooms r ON r.id = s.room_id
  JOIN room_types rt ON rt.id = s.room_type_id
  JOIN bookings bk ON bk.id = s.booking_id
  JOIN guests g ON g.id = bk.primary_guest_id`;

/** Stays overlapping [startISO, endISO] whose guest has a DOB
 * on file. The DOB itself is filtered in JS (month-day window,
 * year-boundary safe) — SQL only narrows to guests with a DOB. */
async function stayRowsInWindow(
  db: Db,
  propertyId: number,
  startISO: string,
  endISO: string
): Promise<StayGuestRow[]> {
  return await db.prepare(
    `${STAY_GUEST_SELECT}
     WHERE s.property_id = ? AND s.status IN ('CONFIRMED', 'CHECKED_IN')
       AND g.date_of_birth IS NOT NULL AND g.date_of_birth != ''
       AND s.check_in_date <= ? AND s.check_out_date >= ?
     ORDER BY s.check_in_date ASC, r.room_number ASC, s.id ASC`
  ).all(propertyId, endISO, startISO) as unknown as StayGuestRow[];
}

/** One BirthdayRow per guest: the occurrence of his birthday
 * inside [startISO, endISO], or nothing when his birthday
 * falls outside the window. A guest with two stays in the
 * window appears once (earliest stay wins). */
async function buildBirthdayList(
  db: Db,
  propertyId: number,
  startISO: string,
  endISO: string,
  today: string
): Promise<BirthdayRow[]> {
  const rows = await stayRowsInWindow(db, propertyId, startISO, endISO);
  const byGuest = new Map<number, StayGuestRow>();
  for (const r of rows) {
    if (!byGuest.has(Number(r.guest_id))) byGuest.set(Number(r.guest_id), r);
  }
  const out: BirthdayRow[] = [];
  for (const r of byGuest.values()) {
    const monthDay = monthDayOf(String(r.date_of_birth || ''));
    if (!monthDay) continue;
    // This year's occurrence, or next year's when the window
    // crosses New Year — whichever lands inside the window.
    const year = Number(startISO.slice(0, 4));
    const occurrence = [year, year + 1]
      .map((y) => (monthDay === '02-29' && !isLeapYear(y) ? `${y}-02-28` : `${y}-${monthDay}`))
      .find((iso) => iso >= startISO && iso <= endISO);
    if (!occurrence) continue;
    const daysUntil = daysBetween(today, occurrence);
    out.push({
      guestId: Number(r.guest_id),
      guestName: String(r.guest_name_ar || r.guest_name || ''),
      roomNumber: String(r.room_number),
      roomTypeNameAr: String(r.room_type_name_ar || ''),
      checkIn: String(r.check_in_date),
      checkOut: String(r.check_out_date),
      birthdayLabel: monthDayLabel(monthDay),
      monthDay,
      daysUntil,
      whenLabel: whenLabelFor(daysUntil)
    });
  }
  out.sort((a, b) => a.daysUntil - b.daysUntil || a.roomNumber.localeCompare(b.roomNumber));
  return out;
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

async function guestRow(db: Db, propertyId: number, guestId: number): Promise<{ id: number; full_name_ar: string; full_name: string; date_of_birth: string } | null> {
  return (await db.prepare(
    `SELECT id, full_name_ar, full_name, date_of_birth FROM guests
     WHERE property_id = ? AND id = ?`
  ).get(propertyId, guestId) as
    | { id: number; full_name_ar: string; full_name: string; date_of_birth: string }
    | undefined) || null;
}

/** The guest's current or next stay (CONFIRMED future first,
 * then CHECKED_IN current) — the same ordering as the prep
 * track, so «الضيف في غرفة 101» names the stay the user means. */
async function stayForGuest(db: Db, propertyId: number, guestId: number, today: string): Promise<StayGuestRow | null> {
  const rows = await db.prepare(
    `${STAY_GUEST_SELECT}
     WHERE s.property_id = ? AND bk.primary_guest_id = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 0
                   WHEN s.status = 'CONFIRMED' THEN 1 ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, guestId, today) as unknown as StayGuestRow[];
  return rows[0] || null;
}

async function stayForRoom(db: Db, propertyId: number, roomNumber: string, today: string): Promise<StayGuestRow | null> {
  const rows = await db.prepare(
    `${STAY_GUEST_SELECT}
     WHERE s.property_id = ? AND r.room_number = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 0
                   WHEN s.status = 'CONFIRMED' THEN 1 ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, roomNumber, today) as unknown as StayGuestRow[];
  return rows[0] || null;
}

async function stayForBooking(db: Db, propertyId: number, bookingNumber: string, today: string): Promise<StayGuestRow | null> {
  const rows = await db.prepare(
    `${STAY_GUEST_SELECT}
     WHERE s.property_id = ? AND UPPER(bk.booking_number) = ?
       AND s.status IN ('CONFIRMED', 'CHECKED_IN')
     ORDER BY CASE WHEN s.status = 'CONFIRMED' AND s.check_in_date >= ? THEN 0
                   WHEN s.status = 'CONFIRMED' THEN 1 ELSE 2 END,
              s.check_in_date ASC, s.id ASC
     LIMIT 1`
  ).all(propertyId, bookingNumber.toUpperCase(), today) as unknown as StayGuestRow[];
  return rows[0] || null;
}

function stayLine(r: StayGuestRow): string {
  const fmt = (iso: string) => {
    const [, m, d] = iso.split('-').map(Number);
    return `${d} ${MONTH_NAMES_AR[m] || ''}`.trim();
  };
  return `غرفة ${r.room_number} (${r.room_type_name_ar}، ${r.stay_status === 'CHECKED_IN' ? 'مقيم' : 'وصول'} ${fmt(String(r.check_in_date))} → ${fmt(String(r.check_out_date))})`;
}

function rowLine(r: BirthdayRow): string {
  const when = r.daysUntil === 0 ? 'النهاردة' : r.daysUntil === 1 ? 'بكره' : `بعد ${r.daysUntil} أيام`;
  return `• ${r.guestName} — ${r.birthdayLabel} (${when}) — غرفة ${r.roomNumber} (${r.roomTypeNameAr})`;
}

/* ------------------------------------------------------------------ */
/* 1. «مين عيد ميلاده النهاردة؟» / «…امبارح؟» — one day's list    */
/* ------------------------------------------------------------------ */

async function getBirthdaysDayAnswer(
  db: Db,
  user: AuthUser,
  dateISO: string,
  label: 'today' | 'yesterday'
): Promise<BirthdayAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich(label);
  const dateLabel = dayMonthLabel(dateISO);
  common.date = today;
  common.dateLabel = dateLabel;
  const notes = [READONLY_NOTE, PRIVACY_NOTE, SCOPE_NOTE];
  common.notes = notes;

  const rows = await buildBirthdayList(db, pid, dateISO, dateISO, today);
  common.birthdays = rows;
  common.total = rows.length;
  common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));

  const dayWord = label === 'today' ? 'النهاردة' : 'امبارح';
  if (rows.length === 0) {
    return {
      answer: `مفيش ضيف عيد ميلاده ${dayWord} (${dateLabel}) من المقيمين والواصلين.\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `عيد ميلاد ${dayWord} (${dateLabel}): ${rows.length} ${rows.length === 1 ? 'ضيف' : 'ضيوف'} —`,
    ...rows.map((r) => rowLine(r)),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

export async function getBirthdaysTodayAnswer(db: Db, user: AuthUser): Promise<BirthdayAnswer> {
  const today = await todayInPropertyTimezone(db, user.propertyId);
  return await getBirthdaysDayAnswer(db, user, today, 'today');
}

export async function getBirthdaysYesterdayAnswer(db: Db, user: AuthUser): Promise<BirthdayAnswer> {
  const today = await todayInPropertyTimezone(db, user.propertyId);
  return await getBirthdaysDayAnswer(db, user, addDaysISO(today, -1), 'yesterday');
}

/* ------------------------------------------------------------------ */
/* 2. «مين عيد ميلاده الأسبوع ده؟» — the week's birthdays          */
/* ------------------------------------------------------------------ */

export async function getBirthdaysWeekAnswer(db: Db, user: AuthUser, nextWeek = false): Promise<BirthdayAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('week');
  const startISO = nextWeek ? addDaysISO(today, 7) : today;
  const endISO = nextWeek ? addDaysISO(today, 13) : addDaysISO(today, 6);
  common.date = today;
  common.dateLabel = dayMonthLabel(today);
  common.weekStartLabel = dayMonthLabel(startISO).replace(/^[^\s]+ /, '');
  common.weekEndLabel = dayMonthLabel(endISO).replace(/^[^\s]+ /, '');
  const notes = [READONLY_NOTE, PRIVACY_NOTE, SCOPE_NOTE];
  common.notes = notes;

  const rows = await buildBirthdayList(db, pid, startISO, endISO, today);
  common.birthdays = rows;
  common.total = rows.length;
  common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));

  const weekWord = nextWeek ? 'الأسبوع الجاي' : 'الأسبوع ده';
  const rangeLabel = `${common.weekStartLabel} – ${common.weekEndLabel}`;
  if (rows.length === 0) {
    return {
      answer: `مفيش ضيف عيد ميلاده ${weekWord} (${rangeLabel}) من المقيمين والقادمين.\n${notes.join('\n')}`,
      sources,
      refused: false,
      rich: common
    };
  }
  // Group by birthday day (same label = same day).
  const groups = new Map<string, BirthdayRow[]>();
  for (const r of rows) {
    const list = groups.get(r.birthdayLabel) || [];
    list.push(r);
    groups.set(r.birthdayLabel, list);
  }
  const lines = [
    `أعياد ميلاد ${weekWord} (${rangeLabel}): ${rows.length} ${rows.length === 1 ? 'ضيف' : 'ضيوف'} —`,
    ...[...groups.entries()].map(([label, list]) => {
      const first = list[0];
      const when = first.daysUntil === 0 ? 'النهاردة' : first.daysUntil === 1 ? 'بكره' : `بعد ${first.daysUntil} أيام`;
      return `• ${label} (${when}): ${list.map((r) => `${r.guestName} — غرفة ${r.roomNumber}`).join('، ')}`;
    }),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 3. «الضيف في غرفة 101 عيد ميلاده امتى؟» — one guest            */
/* ------------------------------------------------------------------ */

export async function getBirthdayGuestAnswer(
  db: Db,
  user: AuthUser,
  opts: { query?: string; roomNumber?: string; bookingNumber?: string }
): Promise<BirthdayAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('guest');
  const notes = [READONLY_NOTE, PRIVACY_NOTE, SCOPE_NOTE];
  common.notes = notes;
  common.date = today;
  common.dateLabel = dayMonthLabel(today);

  // --- No target: ask which guest, with today's birthdays as
  //     candidates (the prep track's no-name pattern). ---
  if (!opts.query && !opts.roomNumber && !opts.bookingNumber) {
    const rows = await buildBirthdayList(db, pid, today, today, today);
    common.birthdays = rows;
    common.total = rows.length;
    common.knownGuests = rows.map((r) => ({ id: r.guestId, name: r.guestName }));
    const lines = [
      'أنهي ضيف؟ قولي الغرفة أو الاسم أو رقم الحجز — مثال: «الضيف في غرفة 101 عيد ميلاده امتى؟».',
      ...(rows.length > 0
        ? [`عيد ميلاد النهاردة (${dayMonthLabel(today)}):`, ...rows.map((r) => rowLine(r))]
        : ['ومفيش ضيف عيد ميلاده النهاردة من المقيمين والواصلين.']),
      ...notes
    ];
    return { answer: lines.join('\n'), sources, refused: false, rich: { ...common, notFound: 'no-name' } };
  }

  const allGuests = await listAllGuests(db, pid);
  let guestId: number | null = null;
  let guestName = '';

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
    const stay = await stayForRoom(db, pid, room, today);
    if (!stay) {
      return {
        answer: `الغرفة ${room} مفيش فيها وصول قادم ولا نزيل حالي — فمفيش ضيف أسأل عن عيد ميلاده لها.`,
        sources,
        refused: false,
        rich: { ...common, notFound: `room-${room}` }
      };
    }
    guestId = Number(stay.guest_id);
    guestName = String(stay.guest_name_ar || stay.guest_name || '');
  }

  // --- Booking lookup. ---
  if (guestId === null && opts.bookingNumber) {
    const bk = opts.bookingNumber.toUpperCase();
    const booking = await db.prepare(
      'SELECT id FROM bookings WHERE property_id = ? AND UPPER(booking_number) = ?'
    ).get(pid, bk) as { id: number } | undefined;
    if (!booking) {
      return {
        answer: `مفيش حجز بالرقم ${bk} في النظام.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    const stay = await stayForBooking(db, pid, bk, today);
    if (!stay) {
      return {
        answer: `الحجز ${bk} موجود بس مفيش فيه إقامة قادمة ولا مقيم حالي — راجع الحجز من صفحة الحجوزات.`,
        sources,
        refused: false,
        rich: { ...common, notFound: bk }
      };
    }
    guestId = Number(stay.guest_id);
    guestName = String(stay.guest_name_ar || stay.guest_name || '');
  }

  // --- Name lookup. ---
  if (guestId === null && opts.query) {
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
    guestId = Number(resolved.guest.id);
    guestName = String(resolved.guest.full_name_ar || '');
  }

  // guestId is set here (every branch above either returns or sets it).
  const guest = await guestRow(db, pid, guestId!);
  const stay = await stayForGuest(db, pid, guestId!, today);
  const name = guestName || String(guest?.full_name_ar || '');
  const dob = String(guest?.date_of_birth || '');
  const monthDay = monthDayOf(dob);
  const detail: BirthdayGuestDetail = {
    guestId: guestId!,
    guestName: name,
    roomNumber: stay ? String(stay.room_number) : '',
    roomTypeNameAr: stay ? String(stay.room_type_name_ar || '') : '',
    checkIn: stay ? String(stay.check_in_date) : '',
    checkOut: stay ? String(stay.check_out_date) : '',
    stayStatus: stay ? String(stay.stay_status) : '',
    hasDob: monthDay.length > 0,
    birthdayLabel: monthDay ? monthDayLabel(monthDay) : '',
    monthDay,
    daysUntil: null,
    whenLabel: ''
  };
  common.guest = detail;

  if (!monthDay) {
    const lines = [
      `${name} — مفيش تاريخ ميلاد مسجل له في النظام.${stay ? ` (${stayLine(stay)})` : ' (ومفيش له إقامة حالية أو قادمة.)'}`,
      'ضيف تاريخ ميلاده من صفحة الضيوف لو تعرفه.',
      ...notes
    ];
    return { answer: lines.join('\n'), sources, refused: false, rich: common };
  }

  const occurrence = nextOccurrenceISO(monthDay, today);
  const daysUntil = daysBetween(today, occurrence);
  detail.daysUntil = daysUntil;
  detail.whenLabel = whenLabelFor(daysUntil);
  const when =
    daysUntil === 0
      ? 'عيد ميلاده النهاردة!'
      : daysUntil <= 6
        ? `عيد ميلاده ${detail.whenLabel} — الأسبوع ده`
        : `عيد ميلاده بعد ${daysUntil} يوم`;
  const lines = [
    `${name} — عيد ميلاده ${detail.birthdayLabel} — ${when}`,
    ...(stay ? [`• ${stayLine(stay)}`] : ['• مفيش له إقامة حالية أو قادمة.']),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
