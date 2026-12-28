/**
 * WhatsApp draft messages for guests — AI assistant (wave-1 item 9).
 *
 * DRAFTS ONLY. The assistant never sends any message: it composes a
 * ready-to-copy WhatsApp draft in Astro's warm voice from the guest's
 * LIVE data (name, room, dates, balance) and hands it to the user with
 * a copy button and a wa.me link. Sending is the user's job, in
 * WhatsApp itself.
 *
 * Templates: welcome, payment reminder, pre-arrival, thank-you after
 * departure, birthday, and an English version for foreign guests.
 *
 * Rules (from the user's standing decisions):
 * - Amounts come from the LIVE balance — the same source as the
 *   bookings page (`getBookingFinancialSummary`): guestDue is what
 *   the guest still owes AFTER pending payments are counted as paid
 *   on his account, so a payment reminder NEVER demands a pending
 *   amount as if it were unpaid. A pending amount is noted to the
 *   USER (in the answer text, never inside the guest-facing draft).
 * - A blacklisted guest gets a warning FIRST (in the answer text and
 *   in the rich card) — never a quiet welcome draft.
 * - Phone numbers and wa.me links reach only users who pass the
 *   guests.view gate, with reception scoped to her own bookings
 *   (see-all requires approvals.view, the same rule as guest CRM).
 * - Salaries never appear here; the service never touches money.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { getBaseCurrency } from './fxService.ts';
import { findGuestCandidates, vipLabel, type GuestCandidate } from './guestCrmAssistantService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';

export type WaDraftTemplate = 'welcome' | 'payment' | 'pre_arrival' | 'thankyou' | 'birthday';
export type WaLanguage = 'ar' | 'en';

export interface WhatsAppRich {
  kind: 'whatsapp';
  template: WaDraftTemplate;
  language: WaLanguage;
  guestId: number;
  guestCode: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  waLink: string | null;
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
  amountDue: number;
  pendingAmount: number;
  currency: string;
  baseCurrency: string;
  hasDue: boolean;
  missingDocs: boolean;
  docsPendingReview: boolean;
  birthdayToday: boolean;
  birthdayDate: string;
  ownOnly: boolean;
}

export interface WaDraftAnswer {
  answer: string;
  rich: WhatsAppRich | null;
  sources: string[];
}

/* ------------------------------------------------------------------ */
/* gates                                                               */
/* ------------------------------------------------------------------ */

/** Same gate as guest CRM: who may see a guest's file at all. */
export function canSeeWhatsApp(user: AuthUser): boolean {
  return user.permissions.includes('guests.view');
}

/** See-all (manager/admin): the approvals.view rule, as in guest CRM. */
export function waSeeAll(user: AuthUser): boolean {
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

function fmtMoney(n: number): string {
  return Number(n || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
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

/** wa.me needs digits only, with the country code — a leading Egyptian 0 becomes 20. */
function digitsOf(phone: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  if (digits.startsWith('0')) return `20${digits.slice(1)}`;
  return digits;
}

function waLinkFor(phone: string, draft: string): string | null {
  const digits = digitsOf(phone);
  if (!digits) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(draft)}`;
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

/** Most recent stay in a room (CHECKED_OUT first — for the thank-you draft). */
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
  amount?: number;
  currency?: string;
};

/** Guests with a live balance due (for the payment reminder's «لمين؟»). */
async function listDebtors(db: Db, propertyId: number, user: AuthUser, seeAll: boolean): Promise<Suggestion[]> {
  const scope = seeAll ? '' : 'AND b.created_by = ?';
  const params: Array<string | number> = [propertyId];
  if (!seeAll) params.push(user.id);
  const rows = await db
    .prepare(
      `SELECT b.id AS booking_id, COALESCE(NULLIF(g.full_name_ar, ''), g.full_name) AS guest_name,
              MIN(r.room_number) AS room_number
       FROM bookings b
       JOIN guests g ON g.id = b.primary_guest_id
       JOIN stays s ON s.booking_id = b.id
       JOIN rooms r ON r.id = s.room_id
       WHERE b.property_id = ? AND b.status NOT IN ('CANCELLED', 'NO_SHOW') ${scope}
       GROUP BY b.id, g.full_name_ar, g.full_name
       ORDER BY MAX(s.check_in_date) DESC`
    )
    .all(...params) as Array<{ booking_id: number; guest_name: string; room_number: string }>;
  const out: Suggestion[] = [];
  for (const row of rows) {
    const fin = await getBookingFinancialSummary(db, row.booking_id);
    if (fin.guestDue > 0.01) {
      out.push({
        guestName: row.guest_name,
        roomNumber: row.room_number,
        checkIn: '',
        checkOut: '',
        amount: fin.guestDue,
        currency: fin.currency,
      });
    }
  }
  out.sort((a, b) => (b.amount || 0) - (a.amount || 0));
  return out.slice(0, 5);
}

async function listSuggestionStays(
  db: Db,
  propertyId: number,
  user: AuthUser,
  seeAll: boolean,
  kind: 'arrivals_today' | 'upcoming' | 'recent_checkouts'
): Promise<Suggestion[]> {
  const scope = seeAll ? '' : 'AND b.created_by = ?';
  const params: Array<string | number> = [propertyId];
  let where = '';
  if (kind === 'arrivals_today') {
    where = `AND s.status = 'CONFIRMED' AND s.check_in_date = ?`;
    params.push(await todayInPropertyTimezone(db, propertyId));
  } else if (kind === 'upcoming') {
    where = `AND s.status = 'CONFIRMED' AND s.check_in_date >= ?`;
    params.push(await todayInPropertyTimezone(db, propertyId));
  } else {
    where = `AND s.status = 'CHECKED_OUT' AND s.check_out_date <= ?`;
    params.push(await todayInPropertyTimezone(db, propertyId));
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

async function listBirthdaysToday(db: Db, propertyId: number, user: AuthUser, seeAll: boolean): Promise<Suggestion[]> {
  const today = await todayInPropertyTimezone(db, propertyId);
  const mmdd = today.slice(5);
  const scope = seeAll ? '' : 'AND EXISTS (SELECT 1 FROM bookings b WHERE b.property_id = g.property_id AND b.primary_guest_id = g.id AND b.created_by = ?)';
  const params: Array<string | number> = [propertyId, '%-' + mmdd];
  if (!seeAll) params.push(user.id);
  const rows = await db
    .prepare(
      `SELECT COALESCE(NULLIF(g.full_name_ar, ''), g.full_name) AS guest_name, g.date_of_birth
       FROM guests g
       WHERE g.property_id = ? AND g.date_of_birth IS NOT NULL AND g.date_of_birth != ''
         AND g.date_of_birth LIKE ? ${scope}
       ORDER BY g.full_name_ar LIMIT 5`
    )
    .all(...params) as Array<{ guest_name: string; date_of_birth: string }>;
  return rows.map((r) => ({
    guestName: r.guest_name,
    roomNumber: '',
    checkIn: r.date_of_birth,
    checkOut: '',
  }));
}

function formatSuggestions(list: Suggestion[], kind: 'arrivals_today' | 'upcoming' | 'recent_checkouts' | 'birthdays' | 'debtors'): string {
  if (list.length === 0) return '';
  const label =
    kind === 'arrivals_today'
      ? 'اللي واصلين النهاردة:'
      : kind === 'upcoming'
        ? 'اللي جايين قريب:'
        : kind === 'recent_checkouts'
          ? 'اللي غادروا قريب:'
          : kind === 'debtors'
            ? 'اللي عليهم فلوس:'
            : 'أعياد ميلاد النهاردة:';
  const lines = list.map((s) => {
    if (kind === 'birthdays') return `• ${s.guestName} (${formatDateAr(s.checkIn)})`;
    if (kind === 'debtors') return `• ${s.guestName} — غرفة ${s.roomNumber}: ${fmtMoney(s.amount || 0)} ${s.currency || ''}`;
    return `• ${s.guestName} — غرفة ${s.roomNumber} (${formatDateAr(s.checkIn)} → ${formatDateAr(s.checkOut)})`;
  });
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
  amountDue: string;
  currency: string;
  missingDocs: boolean;
};

function buildDraft(template: WaDraftTemplate, language: WaLanguage, ctx: DraftCtx): string {
  const { name, hotelAr, hotelEn, room, checkInLabel, checkOutLabel, amountDue, currency, missingDocs } = ctx;
  if (language === 'en') {
    switch (template) {
      case 'payment':
        return [
          `Good evening, ${name} 🌹`,
          `A gentle reminder that the remaining balance on your booking (room ${room}) is ${amountDue} ${currency}.`,
          'You can settle it at the reception in any way that suits you. Thank you!',
        ].join('\n');
      case 'pre_arrival':
        return [
          `Hello ${name}! 🌹`,
          `We're looking forward to welcoming you at ${hotelEn} on ${checkInLabel} — room ${room}, check-out ${checkOutLabel}.`,
          ...(missingDocs
            ? ["Please have your ID or passport ready on arrival — we haven't received a copy of your document yet."]
            : []),
          'Feel free to reach out if you need anything before you arrive!',
        ].join('\n');
      case 'thankyou':
        return [
          `Thank you, ${name}, for staying with us at ${hotelEn}! 🌹`,
          `We hope you enjoyed room ${room}.`,
          "Your feedback means a lot — we'd love it if you could share a review.",
          'We hope to see you again soon!',
        ].join('\n');
      case 'birthday':
        return [
          `Happy birthday, ${name}! 🎉🎂`,
          `${hotelEn} wishes you a wonderful year full of joy and health.`,
          "If you'd like to celebrate with us today, our reception is ready!",
        ].join('\n');
      case 'welcome':
      default:
        return [
          `Welcome to ${hotelEn}, ${name}! 🌹`,
          `We're delighted to have you in room ${room}, staying from ${checkInLabel} to ${checkOutLabel}.`,
          'If you need anything — buffet, laundry, or any help — our reception is always here for you.',
          'Enjoy your stay!',
        ].join('\n');
    }
  }
  switch (template) {
    case 'payment':
      return [
        `مساء الخير يا ${name} 🌹`,
        `بنفكّرك بلطف إن المتبقي على حجزك (غرفة ${room}) هو ${amountDue} ${currency}.`,
        'تقدر تسدد في الاستقبال بأي طريقة تناسبك — شكرًا ليك!',
      ].join('\n');
    case 'pre_arrival':
      return [
        `أهلاً بيك يا ${name} 🌹`,
        `بنستناك في ${hotelAr} يوم ${checkInLabel} — غرفة ${room}، والمغادرة ${checkOutLabel}.`,
        ...(missingDocs
          ? ['يا ريت تجهز بطاقة الهوية أو جواز السفر عند الوصول — لسه مستلمّناش صورة المستند.']
          : []),
        'لو محتاج أي حاجة قبل ما توصل، كلمنا في أي وقت!',
      ].join('\n');
    case 'thankyou':
      return [
        `شكرًا يا ${name} على إقامتك معانا في ${hotelAr} 🌹`,
        `نتمنى تكون انبسطت في غرفة ${room}.`,
        'رأيك يهمنا — لو تحب تقيّم إقامتك، يسعدنا جدًا.',
        'ونتمنى نشوفك تاني قريب!',
      ].join('\n');
    case 'birthday':
      return [
        `كل سنة وانت طيب يا ${name} 🎉🎂`,
        `${hotelAr} بيتمنى لك سنة سعيدة مليانة فرح وصحة — وعقبال 100 سنة!`,
        'لو تحب نحتفل معاك النهاردة، الاستقبال جاهز.',
      ].join('\n');
    case 'welcome':
    default:
      return [
        `أهلاً بيك يا ${name} في ${hotelAr} 🌹`,
        `نورت غرفة ${room}، وإقامتك من ${checkInLabel} لحد ${checkOutLabel}.`,
        'لو احتجت أي حاجة — بوفيه، غسيل، أو أي استفسار — الاستقبال موجود على طول.',
        'إقامة سعيدة إن شاء الله!',
      ].join('\n');
  }
}

const TEMPLATE_AR: Record<WaDraftTemplate, string> = {
  welcome: 'رسالة ترحيب',
  payment: 'تذكير بالدفع',
  pre_arrival: 'رسالة قبل الوصول',
  thankyou: 'رسالة شكر بعد المغادرة',
  birthday: 'تهنئة عيد ميلاد',
};

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

export async function getWhatsAppDraftAnswer(
  db: Db,
  user: AuthUser,
  opts: {
    template: WaDraftTemplate;
    language: WaLanguage;
    guestQuery?: string;
    roomNumber?: string;
  }
): Promise<WaDraftAnswer> {
  // Defense in depth (the dispatch gates too): no guests.view, no draft.
  if (!canSeeWhatsApp(user)) {
    return {
      answer: 'مش قادر أساعدك في النقطة دي — اسألني عن حاجة من شغلك اليومي وأنا أجاوبك من البيانات الحية.',
      rich: null,
      sources: [],
    };
  }
  const propertyId = user.propertyId;
  const today = await todayInPropertyTimezone(db, propertyId);
  const seeAll = waSeeAll(user);
  const ownOnly = !seeAll;
  const sources = ['guests', 'stays', 'bookings', 'payments', 'ocr_documents'];

  const hotel = await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(propertyId) as { name_ar: string; name_en: string } | undefined;
  const hotelAr = hotel?.name_ar || 'فندق كيلاني';
  const hotelEn = hotel?.name_en || 'Kelany Hotel';

  const suggestionsKind: 'arrivals_today' | 'upcoming' | 'recent_checkouts' | 'birthdays' | 'debtors' =
    opts.template === 'thankyou'
      ? 'recent_checkouts'
      : opts.template === 'birthday'
        ? 'birthdays'
        : opts.template === 'pre_arrival'
          ? 'upcoming'
          : opts.template === 'payment'
            ? 'debtors'
            : 'arrivals_today';

  const suggestionBlock = async (): Promise<string> => {
    if (suggestionsKind === 'birthdays') {
      return formatSuggestions(await listBirthdaysToday(db, propertyId, user, seeAll), 'birthdays');
    }
    if (suggestionsKind === 'debtors') {
      return formatSuggestions(await listDebtors(db, propertyId, user, seeAll), 'debtors');
    }
    return formatSuggestions(
      await listSuggestionStays(db, propertyId, user, seeAll, suggestionsKind),
      suggestionsKind
    );
  };

  /* ---- resolve the guest ---- */
  let guest: GuestRow | null = null;
  let stay: StayRow | null = null;

  if (opts.roomNumber) {
    const found =
      opts.template === 'thankyou'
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
          `لقيت أكتر من ضيف بالاسم ده:\n${list}\nقولي الاسم كامل أو رقم الغرفة عشان أجهز المسودة الصح.`,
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
      answer: `لمين أجهز ${TEMPLATE_AR[opts.template]}؟${await suggestionBlock()}\nقولي اسم الضيف أو رقم الغرفة.`,
      rich: null,
      sources,
    };
  }

  if (!guest) {
    return { answer: 'لم أجد الضيف. قولي اسم الضيف أو رقم الغرفة.', rich: null, sources };
  }

  /* ---- stays, balance, documents, birthday ---- */
  const stays = await getGuestStays(db, propertyId, guest.id);
  const currentStay = stays.find((s) => s.status === 'CHECKED_IN');
  const upcomingStay = stays.find((s) => s.status === 'CONFIRMED' && s.check_in_date >= today);
  const lastCheckout = stays.find((s) => s.status === 'CHECKED_OUT' && s.check_out_date <= today);
  if (!stay) {
    stay =
      opts.template === 'thankyou'
        ? lastCheckout || currentStay || upcomingStay || null
        : currentStay || upcomingStay || lastCheckout || null;
  }

  // Balance: the booking of the resolved stay first; otherwise the
  // guest's open booking with the largest guestDue. guestDue is the
  // live figure from the bookings page — pending payments already
  // count as paid on the guest's account, so they are never demanded.
  const openBookings = await db
    .prepare(
      `SELECT b.id, MIN(r.room_number) AS room_number
       FROM bookings b
       JOIN stays s ON s.booking_id = b.id
       JOIN rooms r ON r.id = s.room_id
       WHERE b.property_id = ? AND b.primary_guest_id = ? AND b.status NOT IN ('CANCELLED', 'NO_SHOW')
       GROUP BY b.id
       ORDER BY MAX(s.check_in_date) DESC`
    )
    .all(propertyId, guest.id) as Array<{ id: number; room_number: string }>;
  const dues = (await Promise.all(openBookings.map(async (ob) => ({ id: ob.id, roomNumber: ob.room_number, fin: await getBookingFinancialSummary(db, ob.id) })))).filter((d) => d.fin.guestDue > 0.01);
  const primary =
    (stay ? dues.find((d) => d.id === stay.booking_id) : undefined) ||
    [...dues].sort((a, b) => b.fin.guestDue - a.fin.guestDue)[0];
  const bookingId = primary?.id ?? stay?.booking_id;
  const fin = primary?.fin ?? (bookingId !== undefined ? await getBookingFinancialSummary(db, bookingId) : null);
  const otherDues = dues
    .filter((d) => d.id !== bookingId)
    .map((d) => ({ roomNumber: d.roomNumber, amount: d.fin.guestDue, currency: d.fin.currency }));
  const amountDue = fin ? fin.guestDue : 0;
  const pendingAmount = fin ? fin.pendingApprovalAmount : 0;
  const currency = fin ? fin.currency : await getBaseCurrency(db, propertyId);
  const baseCurrency = await getBaseCurrency(db, propertyId);
  const hasDue = amountDue > 0.01;

  // A payment reminder with nothing due is an honest non-answer, not
  // a draft demanding 0.
  if (opts.template === 'payment' && !hasDue) {
    const roomTxt = stay ? ` (غرفة ${stay.room_number})` : '';
    return {
      answer: `${guest.full_name_ar || guest.full_name}${roomTxt} مفيش عليه مبلغ مستحق حاليًا — مفيش تذكير يتبعت.`,
      rich: null,
      sources,
    };
  }

  const docs = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END), 0) AS approved,
         COALESCE(SUM(CASE WHEN status = 'PENDING_REVIEW' THEN 1 ELSE 0 END), 0) AS pending_review
       FROM ocr_documents WHERE guest_id = ?`
    )
    .get(guest.id) as { approved: number; pending_review: number };
  const missingDocs = docs.approved === 0;
  const docsPendingReview = docs.pending_review > 0;

  const dob = guest.date_of_birth || '';
  const birthdayToday = dob !== '' && dob.slice(5) === today.slice(5);
  const birthdayDate = dob !== '' ? formatDateAr(dob) : '';

  const vip = vipLabel(guest.vip_level);
  const vipLabelText = guest.vip_reason ? `${vip} — ${guest.vip_reason}` : vip;
  const displayName = guest.full_name_ar || guest.full_name;
  const isForeign =
    guest.document_type === 'PASSPORT' ||
    (guest.nationality !== '' && guest.nationality !== 'Egyptian' && guest.nationality !== 'مصري');
  const draftName = opts.language === 'en' ? guest.full_name || displayName : displayName;
  const roomNumber = stay?.room_number || '';
  const bookingNumber = stay?.booking_number || '';
  const checkIn = stay?.check_in_date || '';
  const checkOut = stay?.check_out_date || '';
  const checkInLabel = checkIn ? (opts.language === 'en' ? formatDateEn(checkIn) : formatDateAr(checkIn)) : '';
  const checkOutLabel = checkOut ? (opts.language === 'en' ? formatDateEn(checkOut) : formatDateAr(checkOut)) : '';

  const draft = buildDraft(opts.template, opts.language, {
    name: draftName,
    hotelAr,
    hotelEn,
    room: roomNumber,
    checkInLabel,
    checkOutLabel,
    amountDue: fmtMoney(amountDue),
    currency,
    missingDocs,
  });

  const rich: WhatsAppRich = {
    kind: 'whatsapp',
    template: opts.template,
    language: opts.language,
    guestId: guest.id,
    guestCode: guest.guest_code,
    guestName: guest.full_name,
    guestNameAr: guest.full_name_ar,
    phone: guest.phone || '',
    waLink: waLinkFor(guest.phone || '', draft),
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
    amountDue,
    pendingAmount,
    currency,
    baseCurrency,
    hasDue,
    missingDocs,
    docsPendingReview,
    birthdayToday,
    birthdayDate,
    ownOnly,
  };

  /* ---- answer text (user-facing; the draft itself is guest-facing) ---- */
  const lines: string[] = [];
  if (rich.isBlacklisted) {
    lines.push(
      `⚠️ تنبيه: الضيف ده في القائمة السوداء (${rich.blacklistReason || 'بدون سبب مسجل'}) — راجع مع المدير قبل ما تبعت أي رسالة ترحيب.`
    );
  }
  const stayTxt =
    stay && checkIn && checkOut
      ? ` (غرفة ${roomNumber} — من ${opts.language === 'en' ? formatDateEn(checkIn) : formatDateAr(checkIn)} لحد ${opts.language === 'en' ? formatDateEn(checkOut) : formatDateAr(checkOut)})`
      : roomNumber
        ? ` (غرفة ${roomNumber})`
        : '';
  let intro = `دي مسودة ${TEMPLATE_AR[opts.template]} لـ ${displayName}${stayTxt}:`;
  if (opts.template === 'payment') {
    intro = `دي مسودة ${TEMPLATE_AR[opts.template]} لـ ${displayName}${stayTxt} — المتبقي ${fmtMoney(amountDue)} ${currency}:`;
  } else if (opts.template === 'birthday') {
    intro = birthdayToday
      ? `دي مسودة ${TEMPLATE_AR[opts.template]} لـ ${displayName} — عيد ميلاده النهاردة 🎉:`
      : dob !== ''
        ? `دي مسودة ${TEMPLATE_AR[opts.template]} لـ ${displayName} — عيد ميلاده ${birthdayDate}:`
        : `دي مسودة ${TEMPLATE_AR[opts.template]} لـ ${displayName}:`;
  } else if (opts.template === 'pre_arrival' && !upcomingStay && !currentStay) {
    intro = `دي مسودة ${TEMPLATE_AR[opts.template]} لـ ${displayName}${stayTxt} — مفيش له حجز قادم مسجل، فالرسالة عامة:`;
  }
  if (opts.language === 'en') {
    intro += ' (بالإنجليزي)';
  }
  lines.push(intro);
  lines.push(draft);
  if (rich.vipLabel) {
    lines.push(`ملحوظة: الضيف ${rich.vipLabel}.`);
  }
  if (opts.template === 'payment' && pendingAmount > 0.01) {
    lines.push(
      `ملحوظة: فيه ${fmtMoney(pendingAmount)} ${currency} بانتظار الاعتماد — مش محسوب في المبلغ اللي في الرسالة، ومش مطلوب من الضيف.`
    );
  }
  if (otherDues.length > 0) {
    const others = otherDues
      .map((d) => `غرفة ${d.roomNumber}: ${fmtMoney(d.amount)} ${d.currency}`)
      .join('، ');
    lines.push(`ملحوظة: الضيف عليه مستحقات في أكتر من حجز — ${others}. الرسالة دي عن الحجز الأكبر.`);
  }
  if (opts.template === 'pre_arrival') {
    if (missingDocs) {
      lines.push('ملحوظة: لسه مفيش مستند معتمد للضيف — الرسالة بتطلب منه يجهز البطاقة/الجواز.');
    } else if (docsPendingReview) {
      lines.push('ملحوظة: مستند الضيف قيد المراجعة — لسه مش معتمد.');
    }
  }
  if (opts.template === 'birthday') {
    if (dob === '') {
      lines.push('ملحوظة: تاريخ ميلاده مش مسجل عندنا — تأكد إنه فعلاً عيد ميلاده قبل ما تبعت.');
    } else if (!birthdayToday) {
      lines.push(`ملحوظة: عيد ميلاده ${birthdayDate} — مش النهاردة.`);
    }
  }
  if (!guest.phone) {
    lines.push('ملحوظة: مفيش رقم تليفون مسجل للضيف — مفيش رابط واتساب.');
  }
  if (ownOnly) {
    lines.push('دي حجوزاتك فقط.');
  }
  lines.push('مسودة جاهزة للنسخ — الإرسال من واتساب نفسه؛ أنا مببعتش رسايل أبدًا.');

  return { answer: lines.join('\n'), rich, sources };
}
