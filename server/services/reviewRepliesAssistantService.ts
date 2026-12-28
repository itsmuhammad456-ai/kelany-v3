/**
 * Foreign-guest + review reply drafts — AI assistant (wave-2 item 6).
 *
 * DRAFTS ONLY. The assistant never sends or publishes any reply: it
 * composes a ready-to-copy draft in Astro's warm voice from the
 * guest's LIVE data (name, room, dates) and hands it to the user with
 * a copy button. Sending / publishing is the user's job, on the
 * channel itself (WhatsApp, Booking.com, Google…).
 *
 * There are NO review records in the system (no `reviews` table) —
 * so a review reply takes the review text and rating FROM THE
 * QUESTION ITSELF («رد على تقييم سلبي: الغرفة كانت وسخة» / «تقييم
 * نجمتين»), quoted back in the rich card. Nothing is invented: a
 * reply with no review text says so and drafts from the sentiment
 * only.
 *
 * Rules (from the user's standing decisions):
 * - Guest-message replies + farewell follow the WhatsApp-draft
 *   scoping exactly: gate `guests.view`, reception sees her own
 *   bookings (see-all requires `approvals.view`); a guest outside
 *   her scope is simply «not found» — no name, no totals leak.
 * - Review replies are MANAGER-ONLY (they are the hotel's public
 *   face): gate `approvals.view`. Reception gets the standard
 *   permission refusal — no draft, no review text.
 * - A blacklisted guest gets a warning FIRST (in the answer text and
 *   in the rich card) — never a quiet draft.
 * - Drafts never mention money: no amount, no due, no pending. A
 *   pending amount is never demanded and never counted paid — it
 *   simply never appears here.
 * - Salaries never appear here; the service never touches money.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { findGuestCandidates, vipLabel, type GuestCandidate } from './guestCrmAssistantService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';

export type ReviewReplyKind =
  | 'foreign_reply'
  | 'farewell'
  | 'review_negative'
  | 'review_positive'
  | 'review_ask';
export type ReviewReplyLanguage = 'ar' | 'en' | 'fr';

export interface ReviewReplyRich {
  kind: 'review_reply';
  section: ReviewReplyKind;
  language: ReviewReplyLanguage;
  guestId: number;
  guestCode: string;
  guestName: string;
  guestNameAr: string;
  roomNumber: string;
  bookingNumber: string;
  checkIn: string;
  checkOut: string;
  checkInLabel: string;
  checkOutLabel: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  vipLabel: string;
  isForeign: boolean;
  draft: string;
  /** The quoted review / guest message the draft replies to (from the question). */
  reviewText: string;
  /** Rating 1–5 parsed from the question, or null. */
  reviewRating: number | null;
  sentiment: 'positive' | 'negative' | null;
  ownOnly: boolean;
}

export interface ReviewReplyAnswer {
  answer: string;
  rich: ReviewReplyRich | null;
  sources: string[];
}

/* ------------------------------------------------------------------ */
/* gates                                                               */
/* ------------------------------------------------------------------ */

/** Guest-message replies + farewell — same gate as WhatsApp drafts. */
export function canSeeReviewReplies(user: AuthUser): boolean {
  return user.permissions.includes('guests.view');
}

/** Review replies (the hotel's public face) — manager only. */
export function canSeeReviewReplyManager(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

/** See-all (manager/admin): the approvals.view rule, as in guest CRM. */
export function rrSeeAll(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function normalizeAr(s: string): string {
  return (s || '')
    .normalize('NFKC')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[\u064B-\u0652\u0670]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const MONTH_NAMES_EN = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function formatDateEn(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return `${d} ${MONTH_NAMES_EN[m - 1]} ${y}`;
}

const MONTH_NAMES_FR = [
  'janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin',
  'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.',
];

function formatDateFr(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return `${d} ${MONTH_NAMES_FR[m - 1]} ${y}`;
}

function fmtDateLabel(iso: string, language: ReviewReplyLanguage): string {
  if (!iso) return '';
  if (language === 'en') return formatDateEn(iso);
  if (language === 'fr') return formatDateFr(iso);
  return formatDateAr(iso);
}

/* ------------------------------------------------------------------ */
/* review text / rating extraction (from the question itself)          */
/* ------------------------------------------------------------------ */

/**
 * The quoted review / message text: «…» / "…" first, else the text
 * after the first ':' («رد على تقييم سلبي: الغرفة كانت وسخة»).
 * Returns '' when the question carries no quoted text.
 */
export function extractReviewText(rawQuestion: string): string {
  const quoted = rawQuestion.match(/«([^»]+)»/) || rawQuestion.match(/"([^"]+)"/);
  if (quoted) return quoted[1].trim();
  const colon = rawQuestion.indexOf(':');
  if (colon >= 0) {
    const after = rawQuestion.slice(colon + 1).replace(/[؟?]+$/g, '').trim();
    if (after.length > 0) return after;
  }
  return '';
}

const RATING_WORDS: Array<[RegExp, number]> = [
  [/نجم[ةه]?\s*واحد[ةه]?/, 1],
  [/نجمتين/, 2],
  [/ثلاث[ةه]?\s*نجوم/, 3],
  [/تلات\s*نجوم/, 3],
  [/أربع[ةه]?\s*نجوم/, 4],
  [/اربع\s*نجوم/, 4],
  [/خمس[ةه]?\s*نجوم/, 5],
];

/**
 * A 1–5 rating parsed from the question («نجمتين»، «تقييم 2»،
 * «2 من 5») or null. Clamped to 1..5; a stray digit is never a
 * rating unless it sits next to a rating word.
 */
export function extractReviewRating(rawQuestion: string): number | null {
  const q = normalizeAr(rawQuestion);
  for (const [re, v] of RATING_WORDS) {
    if (re.test(q)) return v;
  }
  // «نجوم» is ن-ج-و-م (a و between ج and م) — plain «نجم» never
  // matches the plural, so the plural form must come first.
  const digit = q.match(/(\d)\s*(?:نجوم|نجم[ةه]?|من\s*5|من\s*خمس|\s*\/\s*5)/) || q.match(/تقييم\s*(\d)/);
  if (digit) {
    const n = Number(digit[1]);
    if (n >= 1 && n <= 5) return n;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* guest + stay rows                                                   */
/* ------------------------------------------------------------------ */

type GuestRow = {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  document_type: string;
  nationality: string;
  phone: string;
  date_of_birth: string;
  vip_level: string;
  vip_reason: string;
  is_blacklisted: number;
  blacklist_reason: string;
};

type StayRow = {
  id: number;
  booking_id: number;
  booking_number: string;
  room_number: string;
  check_in_date: string;
  check_out_date: string;
  status: string;
  created_by: number;
};

/** Current or upcoming stay in a room (CHECKED_IN first, then CONFIRMED). */
async function findGuestByRoomCurrent(db: Db, propertyId: number, roomNumber: string): Promise<{ guest: GuestRow; stay: StayRow } | null> {
  const row = await db
    .prepare(
      `SELECT g.*, s.id AS stay_id, s.booking_id, b.booking_number, r.room_number,
              s.check_in_date, s.check_out_date, s.status AS stay_status, b.created_by
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND r.room_number = ? AND s.status IN ('CHECKED_IN', 'CONFIRMED')
       ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0 ELSE 1 END, s.check_in_date ASC
       LIMIT 1`
    )
    .get(propertyId, roomNumber) as
    | (GuestRow & {
        stay_id: number;
        booking_id: number;
        booking_number: string;
        room_number: string;
        check_in_date: string;
        check_out_date: string;
        stay_status: string;
        created_by: number;
      })
    | undefined;
  if (!row) return null;
  return {
    guest: row,
    stay: {
      id: row.stay_id,
      booking_id: row.booking_id,
      booking_number: row.booking_number,
      room_number: row.room_number,
      check_in_date: row.check_in_date,
      check_out_date: row.check_out_date,
      status: row.stay_status,
      created_by: row.created_by,
    },
  };
}

/** Most recent stay in a room (CHECKED_OUT first — for the farewell draft). */
async function findGuestByRoomRecent(db: Db, propertyId: number, roomNumber: string): Promise<{ guest: GuestRow; stay: StayRow } | null> {
  const row = await db
    .prepare(
      `SELECT g.*, s.id AS stay_id, s.booking_id, b.booking_number, r.room_number,
              s.check_in_date, s.check_out_date, s.status AS stay_status, b.created_by
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND r.room_number = ? AND s.status IN ('CHECKED_IN', 'CHECKED_OUT', 'CONFIRMED')
       ORDER BY CASE WHEN s.status = 'CHECKED_OUT' THEN 0 WHEN s.status = 'CHECKED_IN' THEN 1 ELSE 2 END,
                s.check_out_date DESC
       LIMIT 1`
    )
    .get(propertyId, roomNumber) as
    | (GuestRow & {
        stay_id: number;
        booking_id: number;
        booking_number: string;
        room_number: string;
        check_in_date: string;
        check_out_date: string;
        stay_status: string;
        created_by: number;
      })
    | undefined;
  if (!row) return null;
  return {
    guest: row,
    stay: {
      id: row.stay_id,
      booking_id: row.booking_id,
      booking_number: row.booking_number,
      room_number: row.room_number,
      check_in_date: row.check_in_date,
      check_out_date: row.check_out_date,
      status: row.stay_status,
      created_by: row.created_by,
    },
  };
}

async function getGuestStays(db: Db, propertyId: number, guestId: number): Promise<StayRow[]> {
  return await db
    .prepare(
      `SELECT s.id, s.booking_id, b.booking_number, r.room_number,
              s.check_in_date, s.check_out_date, s.status, b.created_by
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       WHERE s.property_id = ? AND b.primary_guest_id = ? AND s.status IN ('CHECKED_IN', 'CONFIRMED', 'CHECKED_OUT')
       ORDER BY s.check_in_date DESC`
    )
    .all(propertyId, guestId) as StayRow[];
}

/* ------------------------------------------------------------------ */
/* suggestion lists (when no guest was named)                          */
/* ------------------------------------------------------------------ */

type Suggestion = {
  guestName: string;
  roomNumber: string;
  checkIn: string;
  checkOut: string;
};

async function listSuggestionStays(
  db: Db,
  propertyId: number,
  user: AuthUser,
  seeAll: boolean,
  kind: 'arrivals_today' | 'recent_checkouts'
): Promise<Suggestion[]> {
  const today = await todayInPropertyTimezone(db, propertyId);
  const scope = seeAll ? '' : 'AND b.created_by = ?';
  const params: Array<string | number> = [propertyId];
  let where = '';
  if (kind === 'arrivals_today') {
    where = `AND s.status = 'CONFIRMED' AND s.check_in_date = ?`;
    params.push(today);
  } else {
    where = `AND s.status = 'CHECKED_OUT' AND s.check_out_date <= ?`;
    params.push(today);
  }
  const order =
    kind === 'recent_checkouts' ? 's.check_out_date DESC' : 's.check_in_date ASC';
  if (!seeAll) params.push(user.id);
  const rows = await db
    .prepare(
      `SELECT COALESCE(NULLIF(g.full_name_ar, ''), g.full_name) AS guest_name,
              r.room_number, s.check_in_date, s.check_out_date
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? ${where} ${scope}
       ORDER BY ${order} LIMIT 5`
    )
    .all(...params) as Array<{ guest_name: string; room_number: string; check_in_date: string; check_out_date: string }>;
  return rows.map((r) => ({
    guestName: r.guest_name,
    roomNumber: r.room_number,
    checkIn: r.check_in_date,
    checkOut: r.check_out_date,
  }));
}

function formatSuggestions(list: Suggestion[], kind: 'arrivals_today' | 'recent_checkouts'): string {
  if (list.length === 0) return '';
  const label = kind === 'arrivals_today' ? 'اللي واصلين النهاردة:' : 'اللي غادروا قريب:';
  const lines = list.map(
    (s) => `• ${s.guestName} — غرفة ${s.roomNumber} (${formatDateAr(s.checkIn)} → ${formatDateAr(s.checkOut)})`
  );
  return `\n${label}\n${lines.join('\n')}`;
}

/* ------------------------------------------------------------------ */
/* drafts                                                              */
/* ------------------------------------------------------------------ */

type DraftCtx = {
  name: string;
  hotelAr: string;
  hotelEn: string;
  room: string;
  checkInLabel: string;
  checkOutLabel: string;
  reviewText: string;
};

function shortQuote(text: string, maxLen = 60): string {
  const t = (text || '').trim();
  if (t.length <= maxLen) return t;
  return `${t.slice(0, maxLen).trim()}…`;
}

function buildDraft(kind: ReviewReplyKind, language: ReviewReplyLanguage, ctx: DraftCtx): string {
  const { name, hotelAr, hotelEn, room, checkInLabel, checkOutLabel, reviewText } = ctx;
  const roomTxt = room ? ` (room ${room})` : '';
  const roomTxtAr = room ? ` (غرفة ${room})` : '';
  if (language === 'en') {
    switch (kind) {
      case 'farewell':
        return [
          `Dear ${name}, as you check out today, thank you for staying with us at ${hotelEn}! 🌹`,
          `We hope you enjoyed room ${room}${checkInLabel && checkOutLabel ? `, from ${checkInLabel} to ${checkOutLabel}` : ''}.`,
          'Wishing you a safe trip — and we would love to welcome you back anytime. If you have a moment, a review would mean a lot to us!',
        ].join('\n');
      case 'review_negative':
        return [
          'Dear guest, thank you for your review and your time 🌹',
          reviewText
            ? `We're truly sorry about "${shortQuote(reviewText)}" — that's not the experience we want for our guests.`
            : "We're truly sorry your stay did not meet your expectations — that's not the experience we want for our guests.",
          "We've spoken with the team involved to make sure it doesn't happen again, and we'd love to welcome you back and make it up to you.",
        ].join('\n');
      case 'review_positive':
        return [
          `Thank you so much for your kind review${name ? `, ${name}` : ''}! 🌹`,
          reviewText
            ? `We're delighted that "${shortQuote(reviewText)}" — it means the world to our team.`
            : "We're delighted you enjoyed your stay — it means the world to our team.",
          'We hope to welcome you back soon — Kelany is always your second home!',
        ].join('\n');
      case 'foreign_reply':
      default:
        return [
          `Hello ${name}! 🌹`,
          `Thank you for your message — we're here for you${roomTxt}.`,
          'If you need anything during your stay — buffet, laundry, or any help — just let us know at the reception.',
          `Enjoy your stay at ${hotelEn}!`,
        ].join('\n');
    }
  }
  if (language === 'fr') {
    switch (kind) {
      case 'farewell':
        return [
          `Cher/Chère ${name}, merci d'avoir séjourné chez nous au ${hotelEn} ! 🌹`,
          `Nous espérons que vous avez apprécié la chambre ${room}${checkInLabel && checkOutLabel ? `, du ${checkInLabel} au ${checkOutLabel}` : ''}.`,
          'Bon voyage, et au plaisir de vous revoir ! Si vous avez un moment, un avis nous ferait très plaisir.',
        ].join('\n');
      case 'review_negative':
        return [
          'Cher client, merci pour votre avis et votre temps 🌹',
          reviewText
            ? `Nous sommes vraiment désolés pour « ${shortQuote(reviewText)} » — ce n'est pas l'expérience que nous souhaitons pour nos clients.`
            : "Nous sommes vraiment désolés que votre séjour n'ait pas répondu à vos attentes.",
          "Nous en avons parlé avec l'équipe concernée pour que cela ne se reproduise pas, et nous serions ravis de vous accueillir de nouveau.",
        ].join('\n');
      case 'review_positive':
        return [
          `Merci beaucoup pour votre bel avis${name ? `, ${name}` : ''} ! 🌹`,
          reviewText
            ? `Nous sommes ravis que « ${shortQuote(reviewText)} » — cela compte énormément pour notre équipe.`
            : 'Nous sommes ravis que votre séjour vous ait plu — cela compte énormément pour notre équipe.',
          'Nous espérons vous revoir bientôt !',
        ].join('\n');
      case 'foreign_reply':
      default:
        return [
          `Bonjour ${name} ! 🌹`,
          `Merci pour votre message — nous sommes là pour vous aider${room ? ` (chambre ${room})` : ''}.`,
          "N'hésitez pas à nous dire si vous avez besoin de quoi que ce soit pendant votre séjour.",
          `Bon séjour au ${hotelEn} !`,
        ].join('\n');
    }
  }
  // Arabic.
  switch (kind) {
    case 'farewell':
      return [
        `شكرًا يا ${name} على إقامتك معانا في ${hotelAr} 🌹`,
        `نتمنى تكون انبسطت في غرفة ${room}${checkInLabel && checkOutLabel ? `، من ${checkInLabel} لحد ${checkOutLabel}` : ''}.`,
        'رحلة سعيدة إن شاء الله — ونتمنى نشوفك تاني قريب! ولو عندك دقيقة، تقييمك يسعدنا جدًا.',
      ].join('\n');
    case 'review_negative':
      return [
        'عزيزي ضيفنا، شكرًا على تقييمك ووقتك 🌹',
        reviewText
          ? `نعتذر بشدة عن «${shortQuote(reviewText)}» — التجربة دي مش اللي بنتمناها لضيوفنا أبدًا.`
          : 'نعتذر بشدة إن إقامتك مكنتش على مستوى توقعاتك — التجربة دي مش اللي بنتمناها لضيوفنا أبدًا.',
        'تواصلنا مع الفريق المعني عشان نتأكد إن ده ميتكررش، ويسعدنا نستقبلك تاني ونعوّضك عن التجربة دي.',
      ].join('\n');
    case 'review_positive':
      return [
        `شكرًا جزيلًا على تقييمك الجميل${name ? ` يا ${name}` : ''} 🌹`,
        reviewText
          ? `سعداء جدًا إن «${shortQuote(reviewText)}» — كلامك ده بيعني لنا كتير.`
          : 'سعداء جدًا إن إقامتك عجبتك — كلامك ده بيعني لنا كتير.',
        'ونتمنى نشوفك تاني قريب — كيلاني بيتك التاني دايمًا!',
      ].join('\n');
    case 'foreign_reply':
    default:
      return [
        `أهلاً بيك يا ${name} 🌹`,
        `شكرًا على رسالتك — احنا موجودين لأي مساعدة${roomTxtAr}.`,
        'لو احتجت أي حاجة أثناء إقامتك — بوفيه، غسيل، أو أي استفسار — كلمنا في الاستقبال في أي وقت.',
        `إقامة سعيدة في ${hotelAr} إن شاء الله!`,
      ].join('\n');
  }
}

const KIND_AR: Record<ReviewReplyKind, string> = {
  foreign_reply: 'رد على رسالة ضيف',
  farewell: 'رسالة وداع',
  review_negative: 'رد على تقييم سلبي',
  review_positive: 'رد على تقييم إيجابي',
  review_ask: 'رد على تقييم',
};

const LANG_AR: Record<ReviewReplyLanguage, string> = {
  ar: 'بالعربي',
  en: 'بالإنجليزي',
  fr: 'بالفرنسي',
};

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

export async function getReviewReplyAnswer(
  db: Db,
  user: AuthUser,
  opts: {
    kind: ReviewReplyKind;
    language?: ReviewReplyLanguage;
    guestQuery?: string;
    roomNumber?: string;
    reviewText?: string;
    reviewRating?: number | null;
  }
): Promise<ReviewReplyAnswer> {
  const isReview = opts.kind === 'review_negative' || opts.kind === 'review_positive' || opts.kind === 'review_ask';
  // Defense in depth (the dispatch gates too): review replies are
  // manager-only; guest-message replies need guests.view.
  if (isReview) {
    if (!canSeeReviewReplyManager(user)) {
      return {
        answer: 'مش قادر أساعدك في النقطة دي — اسألني عن حاجة من شغلك اليومي وأنا أجاوبك من البيانات الحية.',
        rich: null,
        sources: [],
      };
    }
  } else if (!canSeeReviewReplies(user)) {
    return {
      answer: 'مش قادر أساعدك في النقطة دي — اسألني عن حاجة من شغلك اليومي وأنا أجاوبك من البيانات الحية.',
      rich: null,
      sources: [],
    };
  }
  const propertyId = user.propertyId;
  const today = await todayInPropertyTimezone(db, propertyId);
  const seeAll = rrSeeAll(user);
  const ownOnly = !seeAll;
  const sources = ['guests', 'stays', 'bookings'];
  const reviewText = (opts.reviewText || '').trim();
  const reviewRating = opts.reviewRating ?? null;
  const sentiment: 'positive' | 'negative' | null =
    opts.kind === 'review_negative' ? 'negative' : opts.kind === 'review_positive' ? 'positive' : null;

  const hotel = await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(propertyId) as { name_ar: string; name_en: string } | undefined;
  const hotelAr = hotel?.name_ar || 'فندق كيلاني';
  const hotelEn = hotel?.name_en || 'Kelany Hotel';

  /* ---- review intents: no guest needed, draft from the question ---- */
  if (isReview) {
    // A review question with no sentiment cannot be drafted
    // honestly — positive and negative replies are opposites. Ask
    // for the sentiment (echoing the text/rating when given).
    if (opts.kind === 'review_ask') {
      const about = reviewText ? ` عن «${reviewText}»` : '';
      const ratingTxt = reviewRating !== null ? ` (${reviewRating} من 5)` : '';
      return {
        answer: `التقييم${about}${ratingTxt} إيجابي ولا سلبي؟ قولي «سلبي» أو «إيجابي» وأنا أجهز الرد — مثلًا: «رد على تقييم سلبي: الغرفة كانت وسخة».`,
        rich: null,
        sources,
      };
    }
    // A named guest on a review reply is optional context (the
    // review is public) — resolve it when given, but never block the
    // draft on it.
    let guest: GuestRow | null = null;
    if (opts.guestQuery) {
      const candidates = await findGuestCandidates(db, propertyId, opts.guestQuery, true, user.id);
      const qn = normalizeAr(opts.guestQuery);
      const exact = candidates.find(
        (c) => normalizeAr(c.nameAr) === qn || normalizeAr(c.name) === qn
      );
      const picked = exact || (candidates.length === 1 ? candidates[0] : undefined);
      if (picked) {
        guest = await db.prepare('SELECT * FROM guests WHERE id = ?').get(picked.id) as GuestRow;
      }
    }
    const language: ReviewReplyLanguage = opts.language || 'ar';
    // review_ask returns early above — only negative/positive reach here.
    const kind = opts.kind as 'review_negative' | 'review_positive';
    const draft = buildDraft(kind, language, {
      name: guest ? guest.full_name_ar || guest.full_name : '',
      hotelAr,
      hotelEn,
      room: '',
      checkInLabel: '',
      checkOutLabel: '',
      reviewText,
    });
    const stars = reviewRating !== null ? ` (${'⭐'.repeat(reviewRating)} ${reviewRating}/5)` : '';
    const lines: string[] = [];
    if (guest && guest.is_blacklisted) {
      lines.push(
        `⚠️ تنبيه: الضيف ده في القائمة السوداء (${guest.blacklist_reason || 'بدون سبب مسجل'}) — راجع مع المدير قبل ما تنشر أي رد.`
      );
    }
    lines.push(
      `دي مسودة ${KIND_AR[kind]}${guest ? ` — عن ${guest.full_name_ar || guest.full_name}` : ''}${stars}:`
    );
    if (reviewText) lines.push(`نص التقييم: «${reviewText}»`);
    lines.push(draft);
    if (!reviewText) {
      lines.push('ملحوظة: مفيش نص تقييم في سؤالك — الرد عام. ابعتلي النص عشان الرد يرد على النقطة نفسها.');
    }
    lines.push('مسودة جاهزة للنسخ — النشر من حساب الفندق نفسه؛ أنا مبنشرش حاجة أبدًا.');
    return {
      answer: lines.join('\n'),
      rich: {
        kind: 'review_reply',
        section: kind,
        language,
        guestId: guest ? guest.id : 0,
        guestCode: guest ? guest.guest_code : '',
        guestName: guest ? guest.full_name : '',
        guestNameAr: guest ? guest.full_name_ar : '',
        roomNumber: '',
        bookingNumber: '',
        checkIn: '',
        checkOut: '',
        checkInLabel: '',
        checkOutLabel: '',
        isBlacklisted: guest ? Boolean(guest.is_blacklisted) : false,
        blacklistReason: guest ? guest.blacklist_reason || '' : '',
        vipLabel: guest ? vipLabel(guest.vip_level) : '',
        isForeign: guest
          ? guest.document_type === 'PASSPORT' ||
            (guest.nationality !== '' && guest.nationality !== 'Egyptian' && guest.nationality !== 'مصري')
          : false,
        draft,
        reviewText,
        reviewRating,
        sentiment,
        ownOnly: false,
      },
      sources,
    };
  }

  /* ---- guest-message replies + farewell: a guest is required ---- */
  const suggestionsKind: 'arrivals_today' | 'recent_checkouts' =
    opts.kind === 'farewell' ? 'recent_checkouts' : 'arrivals_today';
  const suggestionBlock = async (): Promise<string> =>
    formatSuggestions(await listSuggestionStays(db, propertyId, user, seeAll, suggestionsKind), suggestionsKind);

  let guest: GuestRow | null = null;
  let stay: StayRow | null = null;

  if (opts.roomNumber) {
    const found =
      opts.kind === 'farewell'
        ? await findGuestByRoomRecent(db, propertyId, opts.roomNumber)
        : await findGuestByRoomCurrent(db, propertyId, opts.roomNumber);
    if (found) {
      // Reception scope: a room whose booking she did not create is
      // simply «not found» — no name, no totals leak.
      if (seeAll || found.stay.created_by === user.id) {
        guest = found.guest;
        stay = found.stay;
      }
    }
    if (!guest) {
      const answer =
        `لم أجد ضيفًا في غرفة ${opts.roomNumber} حاليًا.` +
        `${await suggestionBlock()}\nقولي اسم الضيف أو رقم غرفة تانية.`;
      return { answer, rich: null, sources };
    }
  } else if (opts.guestQuery) {
    let candidates = await findGuestCandidates(db, propertyId, opts.guestQuery, seeAll, user.id);
    let effectiveQuery = opts.guestQuery;
    if (candidates.length === 0) {
      // The Arabic dative «لـ» attaches to the name («لخالد»، «لإيلينا»):
      // retry with the leading ل stripped from each word. Only a
      // fallback — if the raw query matched, it wins untouched, so a
      // real name starting with ل is never corrupted.
      const dePrefixed = opts.guestQuery
        .split(' ')
        .map((w) => {
          const stripped = w.replace(/^ل+/, '');
          return stripped.length >= 2 ? stripped : w;
        })
        .join(' ');
      if (dePrefixed !== opts.guestQuery) {
        candidates = await findGuestCandidates(db, propertyId, dePrefixed, seeAll, user.id);
        effectiveQuery = dePrefixed;
      }
    }
    const qn = normalizeAr(effectiveQuery);
    const exact = candidates.find(
      (c) => normalizeAr(c.nameAr) === qn || normalizeAr(c.name) === qn
    );
    if (exact) {
      guest = await db.prepare('SELECT * FROM guests WHERE id = ?').get(exact.id) as GuestRow;
    } else if (candidates.length === 1) {
      guest = await db.prepare('SELECT * FROM guests WHERE id = ?').get(candidates[0].id) as GuestRow;
    } else if (candidates.length > 1) {
      const list = candidates
        .map((c: GuestCandidate) => `• ${c.nameAr || c.name} (${c.code})`)
        .join('\n');
      return {
        answer:
          `لقيت أكتر من ضيف بالاسم ده:\n${list}\nقولي الاسم كامل أو رقم الغرفة عشان أجهز الرد الصح.`,
        rich: null,
        sources,
      };
    } else {
      return {
        answer:
          `لم أجد ضيفًا باسم «${opts.guestQuery}».${await suggestionBlock()}\nقولي الاسم كامل أو رقم الغرفة.`,
        rich: null,
        sources,
      };
    }
  } else {
    return {
      answer: `لمين أجهز ${KIND_AR[opts.kind]}؟${await suggestionBlock()}\nقولي اسم الضيف أو رقم الغرفة.`,
      rich: null,
      sources,
    };
  }

  if (!guest) {
    return { answer: 'لم أجد الضيف. قولي اسم الضيف أو رقم الغرفة.', rich: null, sources };
  }

  /* ---- stays ---- */
  const stays = await getGuestStays(db, propertyId, guest.id);
  const currentStay = stays.find((s) => s.status === 'CHECKED_IN');
  const upcomingStay = stays.find((s) => s.status === 'CONFIRMED' && s.check_in_date >= today);
  const lastCheckout = stays.find((s) => s.status === 'CHECKED_OUT' && s.check_out_date <= today);
  if (!stay) {
    stay =
      opts.kind === 'farewell'
        ? lastCheckout || currentStay || upcomingStay || null
        : currentStay || upcomingStay || lastCheckout || null;
  }

  const isForeign =
    guest.document_type === 'PASSPORT' ||
    (guest.nationality !== '' && guest.nationality !== 'Egyptian' && guest.nationality !== 'مصري');
  // Explicit language wins; otherwise the guest's language: foreign
  // guests get English, Egyptian guests Arabic.
  const language: ReviewReplyLanguage = opts.language || (isForeign ? 'en' : 'ar');
  const roomNumber = stay?.room_number || '';
  const bookingNumber = stay?.booking_number || '';
  const checkIn = stay?.check_in_date || '';
  const checkOut = stay?.check_out_date || '';
  const checkInLabel = fmtDateLabel(checkIn, language);
  const checkOutLabel = fmtDateLabel(checkOut, language);
  const displayName = guest.full_name_ar || guest.full_name;
  const draftName = language === 'ar' ? displayName : guest.full_name || displayName;

  const draft = buildDraft(opts.kind, language, {
    name: draftName,
    hotelAr,
    hotelEn,
    room: roomNumber,
    checkInLabel,
    checkOutLabel,
    reviewText,
  });

  const vip = vipLabel(guest.vip_level);
  const vipLabelText = guest.vip_reason ? `${vip} — ${guest.vip_reason}` : vip;

  const rich: ReviewReplyRich = {
    kind: 'review_reply',
    section: opts.kind,
    language,
    guestId: guest.id,
    guestCode: guest.guest_code,
    guestName: guest.full_name,
    guestNameAr: guest.full_name_ar,
    roomNumber,
    bookingNumber,
    checkIn,
    checkOut,
    checkInLabel,
    checkOutLabel,
    isBlacklisted: Boolean(guest.is_blacklisted),
    blacklistReason: guest.blacklist_reason || '',
    vipLabel: vipLabelText,
    isForeign,
    draft,
    reviewText,
    reviewRating,
    sentiment: null,
    ownOnly,
  };

  /* ---- answer text (user-facing; the draft itself is guest-facing) ---- */
  const lines: string[] = [];
  if (rich.isBlacklisted) {
    lines.push(
      `⚠️ تنبيه: الضيف ده في القائمة السوداء (${rich.blacklistReason || 'بدون سبب مسجل'}) — راجع مع المدير قبل ما تبعت أي رد.`
    );
  }
  const stayTxt =
    stay && checkIn && checkOut
      ? ` (غرفة ${roomNumber} — من ${checkInLabel} لحد ${checkOutLabel})`
      : roomNumber
        ? ` (غرفة ${roomNumber})`
        : '';
  let intro = `دي مسودة ${KIND_AR[opts.kind]} لـ ${displayName}${stayTxt}:`;
  if (opts.kind === 'farewell' && !stay) {
    intro = `دي مسودة ${KIND_AR[opts.kind]} لـ ${displayName} — مفيش له حجز حالي مسجل، فالرسالة عامة:`;
  }
  lines.push(`${intro} (${LANG_AR[language]})`);
  if (reviewText) lines.push(`رسالة الضيف: «${reviewText}»`);
  lines.push(draft);
  if (rich.vipLabel) {
    lines.push(`ملحوظة: الضيف ${rich.vipLabel}.`);
  }
  if (!guest.phone && opts.kind === 'foreign_reply') {
    lines.push('ملحوظة: مفيش رقم تليفون مسجل للضيف.');
  }
  if (ownOnly) {
    lines.push('دي حجوزاتك فقط.');
  }
  lines.push('مسودة جاهزة للنسخ — الإرسال/النشر من حساب الفندق نفسه؛ أنا مبنشرش حاجة أبدًا.');

  return { answer: lines.join('\n'), rich, sources };
}
