/**
 * Open work orders — AI assistant (wave-3 item 13).
 *
 * READ-ONLY. The assistant never opens, closes, resolves or edits
 * a work order: it reads the live maintenance requests
 * (`maintenance_requests`) and answers which work orders are open
 * (oldest first, with age / priority / assignee / stop-sale), what
 * the oldest open order is, what one room's orders are, and what
 * one ticket is.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `maintenance_requests` (migration 005): ticket_number
 *   `MNT-YYYY-NNNN` (nextSequenceNumber, prefix 'MNT'), room_id
 *   (NULL = general facility, `location_text` names it),
 *   category (default 'GENERAL' — the create form never sends
 *   one; the seed uses 'PLUMBING'), priority LOW / MEDIUM / HIGH
 *   / URGENT, title, description, assigned_to (users), reported_by
 *   (users), stop_sale_room (1 = the room is blocked from sale
 *   until the ticket completes), is_preventive, scheduled_date,
 *   parts_cost, labor_cost, status OPEN / IN_PROGRESS / COMPLETED
 *   / CANCELLED, completed_at, created_at (UTC).
 * - GET /api/maintenance/tickets (operationsRoutes) requires
 *   `maintenance.view` and returns the tickets (id DESC, LIMIT
 *   100) with room_number + assigned_name. The Maintenance tab
 *   of the Housekeeping page («النظافة وتجهيز الغرف» — تبويب
 *   «الصيانة») is the live view: ticket number + room + priority,
 *   title + stop-sale flag, status select. Costs are stored on
 *   the ticket (parts + labor) but the page list does not show
 *   them — the assistant shows them only in the single-ticket
 *   detail, labelled as recorded costs.
 * - The night-audit ops service (wave-2 item 5) already answers
 *   the preventive-maintenance summary («إيه الصيانة المتكررة
 *   المستحقة؟» / «إيه طلبات الصيانة؟» / «صيانة غرفة 302») from
 *   the same table — this track is the TRIAGE layer on top of it:
 *   the full open list oldest-first with age, priority and
 *   assignee, the single oldest order, per-room orders, one
 *   ticket by number, and the stop-sale / overdue / priority
 *   slices. A bare «صيانة» question stays with ops (0c12 owns
 *   it); only work-order phrasing («أوامر الشغل» / «تذكرة
 *   صيانة» / «طلبات الصيانة المفتوحة» / «أقدم» + صيانة / MNT
 *   number) routes here.
 * - A complaint is NOT a work order: complaints are guest notes
 *   (`guest_notes.note_type = 'COMPLAINT'`, wave-3 item 9) and
 *   the two are never conflated.
 *
 * Rules (from the user's standing decisions):
 * - Gate `maintenance.view` — the same gate as GET
 *   /api/maintenance/tickets and the Housekeeping page route
 *   map (`housekeeping: ['housekeeping.view',
 *   'maintenance.view']`): SYSTEM_ADMIN, HOTEL_MANAGER,
 *   FRONT_DESK_MANAGER, RECEPTIONIST, STOREKEEPER and
 *   MAINTENANCE_STAFF hold it (verified from the seed roles).
 *   ACCOUNTING_MANAGER, ACCOUNTANT, TREASURER,
 *   RESTAURANT_MANAGER, BUFFET_STAFF, LAUNDRY_STAFF,
 *   TOURS_STAFF and HOUSEKEEPING_STAFF do NOT — they get the
 *   standard refusal with NO figures and NO ticket numbers,
 *   exactly as the endpoint refuses them. (Note: housekeeping
 *   staff hold `maintenance.operate` but not `maintenance.view`,
 *   so the tickets endpoint refuses them too — the assistant
 *   mirrors the endpoint, it does not invent a wider gate.)
 * - No salaries ever: nothing in this service reads a salary
 *   column. No national ID numbers ever: the service never
 *   selects `id_number`, and any 14-digit run inside a ticket's
 *   free-text description is scrubbed before it is shown.
 * - Dates are property dates (Africa/Cairo): ages are whole
 *   days from the property date; labels are day + month only,
 *   never the year.
 * - The assistant never asks for a document, never changes a
 *   ticket's state, never sends a message — work orders are
 *   recorded and closed from the Maintenance tab of the
 *   Housekeeping page.
 *
 * Detection lives here too (detectWorkOrderIntent): the
 * assistant's detectIntent calls it from block 0c25, AFTER tour
 * manifests (0c24) and BEFORE availability (0d) — and the same
 * result is computed early as `workWord` so the 0c2 housekeeping
 * room-status / ready-rooms branches, the 0c6 buffet branches,
 * the 0c7 price block, the 0c9 folio block, the 0c11 search
 * block, the 0c12 lost-found branch and the 0c12 ops-maintenance
 * branch, the 0c18 documents block, the 0c19 pre-arrival block,
 * the 0d2 guest-CRM block and the generic pending / low-stock
 * rules never steal a work-order question: «إيه حالة أمر الشغل
 * في غرفة 101؟» is a work-order question, not a housekeeping
 * room status, and «إيه طلبات الصيانة المفتوحة؟» is a triage
 * list, not the ops summary. A money question about a work
 * order («أمر الشغل كلف كام؟») is answered from the ticket's
 * own recorded costs — never from the guest folio.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { getBaseCurrency } from './fxService.ts';

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type WorkOrderSection = 'open' | 'oldest' | 'room' | 'ticket';

export type WorkOrderStatus = 'OPEN' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';

export const WO_PRIORITY_LABEL: Record<string, string> = {
  LOW: 'منخفضة',
  MEDIUM: 'متوسطة',
  HIGH: 'عالية',
  URGENT: 'عاجلة'
};

export const WO_STATUS_LABEL: Record<WorkOrderStatus, string> = {
  OPEN: 'مفتوح',
  IN_PROGRESS: 'قيد التنفيذ',
  COMPLETED: 'مكتمل',
  CANCELLED: 'ملغي'
};

/** Only the categories the code itself shows get an Arabic
 * label — anything else is shown as its stored code, never
 * invented. */
export const WO_CATEGORY_LABEL: Record<string, string> = {
  PLUMBING: 'سباكة',
  ELECTRICAL: 'كهرباء',
  GENERAL: 'عام'
};

export interface WorkOrderDetected {
  intent: 'wo_open' | 'wo_oldest' | 'wo_room' | 'wo_ticket';
  /** wo_room only: the room number the question names. */
  roomNumber?: string;
  /** wo_room only: the booking number the question names. */
  bookingNumber?: string;
  /** wo_ticket only: the ticket number the question names. */
  ticketNumber?: string;
  /** wo_open only: priority filter (URGENT / HIGH / MEDIUM / LOW). */
  priority?: string;
  /** wo_open only: only tickets that block their room from sale. */
  stopSaleOnly?: boolean;
  /** wo_open only: only tickets whose scheduled date has passed. */
  overdueOnly?: boolean;
  /** wo_open only: the question asks about recorded costs. */
  costWord?: boolean;
}

export interface WorkOrderRow {
  id: number;
  /** 'MNT-2026-0001'. */
  ticketNumber: string;
  /** '' when the ticket is a general facility (no room). */
  roomNumber: string;
  /** 'المصعد الرئيسي' — the named place for a general ticket. */
  locationText: string;
  category: string;
  categoryLabel: string;
  priority: string;
  priorityLabel: string;
  title: string;
  /** Scrubbed (no 14-digit runs) and truncated to 120 chars. */
  description: string;
  assignedName: string;
  reportedByName: string;
  stopSale: boolean;
  isPreventive: boolean;
  scheduledDate: string;
  /** '10 ديسمبر' — day + month only, never the year. */
  scheduledLabel: string;
  partsCost: number;
  laborCost: number;
  /** parts + labor, as recorded on the ticket. */
  totalCost: number;
  status: WorkOrderStatus;
  statusLabel: string;
  /** Property (Cairo) date the ticket was filed, ISO. */
  createdDate: string;
  /** '7 ديسمبر' — day + month only, never the year. */
  createdLabel: string;
  /** Whole days from the filed date to today (0 = today). */
  ageDays: number;
  /** 'النهاردة' / 'امبارح' / 'منذ 3 أيام'. */
  ageLabel: string;
  /** Scheduled date passed and the ticket is still open. */
  overdue: boolean;
  completedDate: string;
  completedLabel: string;
}

export interface WorkOrderRich {
  kind: 'workorder';
  section: WorkOrderSection;
  /** Today (property date, ISO). */
  date: string;
  /** '10 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  baseCurrency: string;
  /** Oldest / ticket sections: the one ticket. */
  ticket: WorkOrderRow | null;
  /** Open / room sections: the tickets (open first). */
  tickets: WorkOrderRow[];
  roomNumber: string;
  bookingNumber: string;
  openCount: number;
  inProgressCount: number;
  urgentCount: number;
  stopSaleCount: number;
  overdueCount: number;
  totalOpen: number;
  /** Recorded costs on the shown open list (only when the
   * question asks about costs — otherwise 0 and unshown). */
  totalCost: number;
  /** The slice the question asked for, e.g. 'عاجلة فقط'. */
  filterLabel: string | null;
  notFound: string | null;
  notes: string[];
}

export interface WorkOrderAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: WorkOrderRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Open work orders — same gate as GET /api/maintenance/tickets
 * and the Housekeeping page route map (`housekeeping:
 * ['housekeeping.view', 'maintenance.view']`).
 * ACCOUNTING_MANAGER, ACCOUNTANT, TREASURER,
 * RESTAURANT_MANAGER, BUFFET_STAFF, LAUNDRY_STAFF, TOURS_STAFF
 * and HOUSEKEEPING_STAFF do NOT hold it — they get the standard
 * refusal with no figures and no ticket numbers. */
export function canSeeWorkOrders(user: AuthUser): boolean {
  return user.permissions.includes('maintenance.view');
}

/* ------------------------------------------------------------------ */
/* Arabic normalisation (local copy — this service must not import
 * assistantService.ts, which imports this file).                    */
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

function fmt(n: number): string {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const MNT_RE = /MNT-\d{4}-\d{3,4}/i;
const BK_RE = /BK-\d{4}-\d{4}/i;

/** Work-order words as phrases — used by 0c0c (the ops-action
 * refusal) as well as by detectWorkOrderIntent: «اعمل أمر شغل»
 * is a create command, not a question. Phrases are matched on
 * the NORMALISED question (ة→ه, أ→ا, ى→ي). */
const WORK_ORDER_PHRASES = [
  'امر شغل', 'اوامر شغل',
  'امر الشغل', 'اوامر الشغل',
  'امر عمل', 'اوامر عمل',
  'امر العمل', 'اوامر العمل',
  'امر الصيانه', 'اوامر الصيانه',
  'تذكره صيانه', 'تذاكر صيانه',
  'تذكره الصيانه', 'تذاكر الصيانه',
  'طلبات الصيانه', 'طلب صيانه', 'طلب الصيانه',
  'اعطال'
];

/** List-only phrases: «طلبات الصيانة» / «الأعطال» count as a
 * work-order question ONLY with a triage word (open / oldest /
 * urgent / overdue / a room / a cost) — a bare «إيه طلبات
 * الصيانة؟» stays the ops summary (0c12 owns it). */
const LIST_ONLY_PHRASES = ['طلبات الصيانه', 'طلب صيانه', 'طلب الصيانه', 'اعطال'];

export function hasWorkOrderPhrase(q: string): boolean {
  if (MNT_RE.test(q)) return true;
  const nq = normAr(q);
  return WORK_ORDER_PHRASES.some((p) => nq.includes(p));
}

/** A work-order phrase other than a bare list-only phrase. */
export function hasStrongWorkOrderPhrase(q: string): boolean {
  if (MNT_RE.test(q)) return true;
  const nq = normAr(q);
  return WORK_ORDER_PHRASES.some((p) => !LIST_ONLY_PHRASES.includes(p) && nq.includes(p));
}

/** A draft / reply verb as a whole word («ابعت رسالة لفني
 * الصيانة» is a WhatsApp draft, not a lookup — 0c0 owns it). */
const REPLY_WORD_RE = /(?:^|[\s؟?و])(رد|الرد|ردود|أجب|اجب)(?:[\s؟?]|$)/;

/** Bare imperative verbs — a question word ANYWHERE or a
 * trailing ؟ makes the question a question, not a command
 * (same rule as 0c0c). */
const CREATE_VERB_RE = /(?:^|[\s؟?و])(اعمل|اعملي|سجل|سجلي|انشئ|انشئي|صلح|اصلح|أصلح|افتح|افتحي)(?:[\s؟?]|$)/;

export function detectWorkOrderIntent(q: string, rawQuestion: string): WorkOrderDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectTourIntent / detectLaundryIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const has = (...ws: string[]) => ws.some((w) => q.includes(normAr(w)));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(normAr(w)));

  const mntMatch = rawQuestion.match(MNT_RE);
  const bkMatch = rawQuestion.match(BK_RE);
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const endsWithQuestion = /[؟?]\s*$/.test(rawQuestion.trim());
  const anyQuestionWord = /(مين|كم|كام|ايه|فين|هل|ليه|ازاي|كيف|انهي)/.test(q);

  // A draft is NOT a lookup: «ابعت رسالة لفني الصيانة» is a
  // message to write (0c0 / 0c13 own it).
  const draftWord = has(
    'رساله', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات',
    'ابعت', 'ارسل', 'ابعث', 'اعتذار', 'اعتذر', 'تهنئه', 'هني', 'هنئ', 'بارك'
  );
  const tellGuest = has('بلغه', 'بلغها', 'بلغهم') ||
    (hasTok('قول', 'قولي') && has('للضيف', 'للنزيل', 'للعميل'));
  if (draftWord || tellGuest || REPLY_WORD_RE.test(q)) return null;

  // A birthday question is never a work-order question (0c20
  // owns it). A review-reply question is never one either (0c13).
  if (has('عيد ميلاد')) return null;
  if (has('تقييم', 'تقييمات', 'ريفيو', 'review', 'وداع', 'توديع')) return null;
  // A complaint question is never a work-order question — a
  // complaint ABOUT maintenance stays a complaint (0c21 owns it).
  if (hasTok('شكوي', 'شكوى', 'شكاوي', 'اشتكي', 'اشتكى')) return null;
  // A documents question is never a work-order question (0c18).
  if (has('مستند', 'مستندات', 'وثيقه', 'وثائق', 'جواز', 'باسبور')) return null;
  // An approvals question is never a work-order question (0c14).
  if (has('موافقه', 'موافقات')) return null;
  // «مين غيّر سعر…؟» is an audit question (0c15 owns it).
  if (hasTok('غير', 'غيّر') && has('سعر', 'اسعار')) return null;
  // A notes keyword search («دوّر على كلمة صيانة في ملاحظات
  // الضيوف») is a search question (0c11 owns it).
  if (has('ملاحظات', 'ملاحظه')) return null;
  // «موظف الصيانة مين؟» is an employee search (0c11 owns it) —
  // it names no work order, no ticket and no room.
  if (hasTok('موظف', 'موظفين', 'موظفه', 'فني', 'الفني') && !mntMatch && !roomMatch && !bkMatch) return null;

  const workPhrase = hasWorkOrderPhrase(q);
  const strongWorkPhrase = hasStrongWorkOrderPhrase(q);
  const maintWord = has('صيانه', 'صيانة');
  const oldestWord = hasTok('اقدم', 'الأقدم');
  const stopSaleWord = has('ايقاف بيع', 'ايقاف البيع', 'موقوف بيع', 'موقوفه بيع', 'خارج الخدمه', 'خارج الخدمة');
  const costWord = has('تكلفه', 'تكلفة', 'كلف', 'كلفت', 'تكلفت');
  const priority =
    has('عاجل') ? 'URGENT'
    : has('عالي') ? 'HIGH'
    : has('متوسط') ? 'MEDIUM'
    : has('منخفض') ? 'LOW'
    : undefined;
  const overdueWord = has('متاخر');
  // «طلبات الصيانة» / «الأعطال» only count as a work-order
  // question with a triage word — a bare «إيه طلبات الصيانة؟»
  // stays the ops summary (0c12 owns it).
  const listWord =
    has('طلبات الصيانه', 'طلب صيانه', 'طلب الصيانه') || hasTok('اعطال', 'الأعطال');
  const triageWord =
    has('مفتوح', 'مفتوحه', 'معلق', 'معلقه', 'اقدم', 'الأقدم', 'عاجل', 'عاجله', 'متاخر', 'متأخر', 'متأخره') ||
    roomMatch !== null || bkMatch !== null ||
    stopSaleWord || costWord || priority !== undefined || overdueWord;
  const maintListWord = listWord && triageWord;

  // A bare imperative is a CREATE command, not a question —
  // 0c0c (ops_action) refuses it; detection returns null so
  // the guard never turns a command into an answer.
  if (!endsWithQuestion && !anyQuestionWord && CREATE_VERB_RE.test(q) && (workPhrase || maintListWord)) {
    return null;
  }

  // 1. ONE TICKET by number — «تذكرة MNT-2026-0001 دي إيه؟».
  if (mntMatch) {
    return { intent: 'wo_ticket', ticketNumber: mntMatch[0].toUpperCase() };
  }
  // 2. OLDEST open order — «أقدم أمر شغل إيه؟» / «أقدم طلب
  //    صيانة؟». Needs a work-order word: a bare «أقدم حاجة؟»
  //    is not a work-order question.
  if (oldestWord && (strongWorkPhrase || maintListWord || (maintWord && (has('طلبات') || roomMatch !== null)))) {
    return { intent: 'wo_oldest' };
  }
  // 3. ONE ROOM's orders — «أمر الشغل في الغرفة 101 إيه؟» /
  //    «حجز BK-2026-0001 فيه أمر شغل؟». A bare «صيانة غرفة
  //    302» (no work word) stays the ops summary (0c12).
  if ((strongWorkPhrase || maintListWord) && (roomMatch || bkMatch)) {
    return {
      intent: 'wo_room',
      roomNumber: roomMatch ? roomMatch[1] : undefined,
      bookingNumber: bkMatch ? bkMatch[0].toUpperCase() : undefined,
      costWord: costWord || undefined
    };
  }
  // 4. OPEN LIST — «إيه أوامر الشغل المفتوحة؟» / «إيه طلبات
  //    الصيانة المفتوحة؟» / «إيه الأعطال المفتوحة؟» / «إيه
  //    الغرف الموقوف بيعها للصيانة؟». A bare «إيه أوامر
  //    الشغل؟» is the open list too — but a bare «إيه طلبات
  //    الصيانة؟» is NOT (it stays the ops summary).
  if (strongWorkPhrase || maintListWord || (maintWord && stopSaleWord)) {
    return {
      intent: 'wo_open',
      priority,
      stopSaleOnly: stopSaleWord || undefined,
      overdueOnly: overdueWord || undefined,
      costWord: costWord || undefined
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* date helpers — day + month only in labels, never the year         */
/* ------------------------------------------------------------------ */

const MONTH_NAMES_AR = [
  '', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
];

/** '10 ديسمبر' — day + month only, never the year. */
function dayMonthLabel(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  if (!m || !d) return iso;
  return `${d} ${MONTH_NAMES_AR[m]}`;
}

function daysBetween(fromISO: string, toISO: string): number {
  const a = Date.UTC(Number(fromISO.slice(0, 4)), Number(fromISO.slice(5, 7)) - 1, Number(fromISO.slice(8, 10)));
  const b = Date.UTC(Number(toISO.slice(0, 4)), Number(toISO.slice(5, 7)) - 1, Number(toISO.slice(8, 10)));
  return Math.round((b - a) / 86400000);
}

/** The property (Cairo) date of a UTC timestamp text. */
function cairoDateOf(utcText: string): string {
  const d = new Date(`${String(utcText || '').slice(0, 19).replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return String(utcText || '').slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(d);
}

function ageLabelFor(ageDays: number): string {
  if (ageDays <= 0) return 'النهاردة';
  if (ageDays === 1) return 'امبارح';
  return `منذ ${ageDays} أيام`;
}

/** Scrub any 14-digit run (a pasted national ID) out of free
 * text, then truncate — the same rule as the complaints track. */
function scrubFreeText(s: string): string {
  const clean = String(s || '').replace(/\d{14}/g, '••••');
  return clean.length > 120 ? `${clean.slice(0, 120)}…` : clean;
}

/* ------------------------------------------------------------------ */
/* live data — same source as the Maintenance tab of the
 * Housekeeping page (GET /api/maintenance/tickets).               */
/* ------------------------------------------------------------------ */

interface TicketDbRow {
  id: number;
  ticket_number: string;
  room_id: number | null;
  room_number: string | null;
  location_text: string;
  category: string;
  priority: string;
  title: string;
  description: string;
  assigned_to: number | null;
  assigned_name: string | null;
  reported_by: number | null;
  reported_name: string | null;
  stop_sale_room: number;
  is_preventive: number;
  scheduled_date: string | null;
  parts_cost: number;
  labor_cost: number;
  status: string;
  completed_at: string | null;
  created_at: string;
}

async function loadTicketRows(
  db: Db,
  propertyId: number,
  where: string,
  params: Array<string | number>,
  orderBy: string
): Promise<TicketDbRow[]> {
  return await db.prepare(
    `SELECT mr.*, r.room_number,
            u.full_name AS assigned_name, rb.full_name AS reported_name
     FROM maintenance_requests mr
     LEFT JOIN rooms r ON r.id = mr.room_id
     LEFT JOIN users u ON u.id = mr.assigned_to
     LEFT JOIN users rb ON rb.id = mr.reported_by
     WHERE mr.property_id = ? ${where}
     ${orderBy}`
  ).all(propertyId, ...params) as unknown as TicketDbRow[];
}

function ticketRow(db: Db, propertyId: number, r: TicketDbRow, today: string): WorkOrderRow {
  const status = String(r.status || 'OPEN') as WorkOrderStatus;
  const createdDate = cairoDateOf(String(r.created_at || ''));
  const ageDays = Math.max(0, daysBetween(createdDate, today));
  const scheduledDate = r.scheduled_date ? String(r.scheduled_date).slice(0, 10) : '';
  const partsCost = Number(r.parts_cost || 0);
  const laborCost = Number(r.labor_cost || 0);
  const completedDate = r.completed_at ? cairoDateOf(String(r.completed_at)) : '';
  return {
    id: Number(r.id),
    ticketNumber: String(r.ticket_number || ''),
    roomNumber: r.room_number ? String(r.room_number) : '',
    locationText: String(r.location_text || ''),
    category: String(r.category || 'GENERAL'),
    categoryLabel: WO_CATEGORY_LABEL[String(r.category || 'GENERAL')] || String(r.category || 'GENERAL'),
    priority: String(r.priority || 'MEDIUM'),
    priorityLabel: WO_PRIORITY_LABEL[String(r.priority || 'MEDIUM')] || String(r.priority || ''),
    title: String(r.title || ''),
    description: scrubFreeText(String(r.description || '')),
    assignedName: r.assigned_name ? String(r.assigned_name) : '',
    reportedByName: r.reported_name ? String(r.reported_name) : '',
    stopSale: Boolean(r.stop_sale_room),
    isPreventive: Boolean(r.is_preventive),
    scheduledDate,
    scheduledLabel: scheduledDate ? dayMonthLabel(scheduledDate) : '',
    partsCost,
    laborCost,
    totalCost: partsCost + laborCost,
    status,
    statusLabel: WO_STATUS_LABEL[status] || status,
    createdDate,
    createdLabel: dayMonthLabel(createdDate),
    ageDays,
    ageLabel: ageLabelFor(ageDays),
    overdue: scheduledDate !== '' && scheduledDate < today && (status === 'OPEN' || status === 'IN_PROGRESS'),
    completedDate,
    completedLabel: completedDate ? dayMonthLabel(completedDate) : ''
  };
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`أوامر الشغل المفتوحة • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(section: WorkOrderSection, date: string, baseCurrency: string): WorkOrderRich {
  return {
    kind: 'workorder',
    section,
    date,
    dateLabel: dayMonthLabel(date),
    baseCurrency,
    ticket: null,
    tickets: [],
    roomNumber: '',
    bookingNumber: '',
    openCount: 0,
    inProgressCount: 0,
    urgentCount: 0,
    stopSaleCount: 0,
    overdueCount: 0,
    totalOpen: 0,
    totalCost: 0,
    filterLabel: null,
    notFound: null,
    notes: []
  };
}

const READONLY_NOTE =
  'قراءة فقط — المساعد ما بيفتحش ولا بيقفل ولا بيعدّل أي أمر شغل؛ تسجيل الصيانة وتغيير حالتها من صفحة النظافة وتجهيز الغرف (تبويب «الصيانة»).';
const OPEN_NOTE = 'المفتوحة هنا هي OPEN و IN_PROGRESS — المكتملة والملغاة تظهر كتاريخ فقط في إجابة الغرفة.';

function ticketLine(t: WorkOrderRow, baseCurrency: string): string {
  const where = t.roomNumber ? `غرفة ${t.roomNumber}` : (t.locationText ? t.locationText : 'مرافق عامة');
  const flags = [
    t.stopSale ? 'إيقاف بيع' : null,
    t.overdue ? `متأخرة — كان المفروض ${t.scheduledLabel}` : null,
    t.isPreventive ? 'دورية' : null
  ].filter((f): f is string => f !== null);
  return `• ${t.ticketNumber} — ${where} — ${t.title} (${t.categoryLabel}، أولوية ${t.priorityLabel}، ${t.statusLabel}) — ${t.ageLabel}${t.assignedName ? ` — المكلَّف: ${t.assignedName}` : ''}${flags.length > 0 ? ` — ${flags.join('، ')}` : ''}`;
}

function ticketDetailLines(t: WorkOrderRow, baseCurrency: string): string[] {
  const where = t.roomNumber ? `غرفة ${t.roomNumber}` : (t.locationText ? t.locationText : 'مرافق عامة');
  const lines = [
    `${t.ticketNumber} — ${where} — ${t.title}`,
    `التصنيف: ${t.categoryLabel} — الأولوية: ${t.priorityLabel} — الحالة: ${t.statusLabel}${t.isPreventive ? ' — صيانة دورية' : ''}`,
    `أُبلغت ${t.createdLabel} (${t.ageLabel})${t.reportedByName ? ` — بلَّغ عنها: ${t.reportedByName}` : ''}${t.assignedName ? ` — المكلَّف بها: ${t.assignedName}` : ' — لم يُكلَّف بها أحد بعد'}`,
    t.scheduledDate ? `الموعد المجدول: ${t.scheduledLabel}${t.overdue ? ' — متأخرة' : ''}.` : null,
    t.stopSale ? 'الغرفة موقوف بيعها لحين إتمام الصيانة.' : null,
    t.description ? `التفاصيل: ${t.description}` : null,
    t.totalCost > 0
      ? `التكلفة المسجلة على التذكرة: ${fmt(t.totalCost)} ${baseCurrency} (قطع غيار ${fmt(t.partsCost)} + عمالة ${fmt(t.laborCost)}).`
      : 'لا توجد تكلفة مسجلة على التذكرة بعد.',
    t.status === 'COMPLETED' && t.completedDate ? `اكتملت ${t.completedLabel}.` : null
  ].filter((l): l is string => l !== null);
  return lines;
}

/** Hotel-wide open counts (context for every answer). */
async function openCounts(db: Db, propertyId: number, today: string): Promise<{
  open: number; inProgress: number; urgent: number; stopSale: number; overdue: number;
}> {
  const rows = await db.prepare(
    `SELECT status, priority, stop_sale_room, scheduled_date
     FROM maintenance_requests
     WHERE property_id = ? AND status IN ('OPEN','IN_PROGRESS')`
  ).all(propertyId) as Array<{ status: string; priority: string; stop_sale_room: number; scheduled_date: string | null }>;
  return {
    open: rows.filter((r) => r.status === 'OPEN').length,
    inProgress: rows.filter((r) => r.status === 'IN_PROGRESS').length,
    urgent: rows.filter((r) => r.priority === 'URGENT').length,
    stopSale: rows.filter((r) => Number(r.stop_sale_room || 0) === 1).length,
    overdue: rows.filter((r) => r.scheduled_date && String(r.scheduled_date).slice(0, 10) < today).length
  };
}

/* ------------------------------------------------------------------ */
/* 1. «إيه أوامر الشغل المفتوحة؟» — the open list, oldest first  */
/* ------------------------------------------------------------------ */

export async function getWorkOpenAnswer(
  db: Db,
  user: AuthUser,
  opts: { priority?: string; stopSaleOnly?: boolean; overdueOnly?: boolean; costWord?: boolean } = {}
): Promise<WorkOrderAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('open', today, base);
  const counts = await openCounts(db, pid, today);
  common.openCount = counts.open;
  common.inProgressCount = counts.inProgress;
  common.urgentCount = counts.urgent;
  common.stopSaleCount = counts.stopSale;
  common.overdueCount = counts.overdue;
  common.totalOpen = counts.open + counts.inProgress;

  let rows = (await loadTicketRows(
    db, pid,
    `AND mr.status IN ('OPEN','IN_PROGRESS')`,
    [],
    `ORDER BY mr.created_at ASC, mr.id ASC LIMIT 50`
  )).map((r) => ticketRow(db, pid, r, today));

  const filterParts: string[] = [];
  if (opts.priority) {
    rows = rows.filter((t) => t.priority === opts.priority);
    filterParts.push(opts.priority === 'URGENT' ? 'عاجلة فقط' : opts.priority === 'HIGH' ? 'عالية الأولوية فقط' : opts.priority === 'MEDIUM' ? 'متوسطة الأولوية فقط' : 'منخفضة الأولوية فقط');
  }
  if (opts.stopSaleOnly) {
    rows = rows.filter((t) => t.stopSale);
    filterParts.push('إيقاف بيع فقط');
  }
  if (opts.overdueOnly) {
    rows = rows.filter((t) => t.overdue);
    filterParts.push('متأخرة فقط');
  }
  const filterLabel = filterParts.length > 0 ? filterParts.join(' + ') : null;
  common.filterLabel = filterLabel;
  common.tickets = rows;
  common.totalCost = opts.costWord ? rows.reduce((sum, t) => sum + t.totalCost, 0) : 0;
  common.notes = [READONLY_NOTE, OPEN_NOTE];

  if (rows.length === 0) {
    const what = filterLabel ? `مفيش أوامر شغل مفتوحة (${filterLabel})` : 'مفيش أوامر شغل مفتوحة — كل الطلبات مكتملة أو ملغاة';
    return {
      answer: `${what}.`,
      sources,
      refused: false,
      rich: common
    };
  }
  const shown = rows.slice(0, 20);
  const lines = [
    `أوامر الشغل المفتوحة${filterLabel ? ` (${filterLabel})` : ''} (${rows.length}${counts.open + counts.inProgress !== rows.length ? ` من إجمالي ${counts.open + counts.inProgress}` : ''} — ${counts.open} مفتوحة، ${counts.inProgress} قيد التنفيذ، ${counts.urgent} عاجلة، ${counts.stopSale} موقوف بيعها، ${counts.overdue} متأخرة — بالأقدم أولًا):`,
    ...shown.map((t) => ticketLine(t, base)),
    ...(rows.length > shown.length ? [`و${rows.length - shown.length} طلبات أخرى — شوف البطاقة.`] : []),
    ...(opts.costWord
      ? [`التكلفة المسجلة على الطلبات المفتوحة حتى الآن: ${fmt(common.totalCost)} ${base} (قطع غيار + عمالة كما هي مسجلة على التذاكر).`]
      : []),
    ...common.notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «أقدم أمر شغل إيه؟» — the single oldest open order         */
/* ------------------------------------------------------------------ */

export async function getWorkOldestAnswer(db: Db, user: AuthUser): Promise<WorkOrderAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('oldest', today, base);
  const counts = await openCounts(db, pid, today);
  common.openCount = counts.open;
  common.inProgressCount = counts.inProgress;
  common.urgentCount = counts.urgent;
  common.stopSaleCount = counts.stopSale;
  common.overdueCount = counts.overdue;
  common.totalOpen = counts.open + counts.inProgress;
  common.notes = [READONLY_NOTE, OPEN_NOTE];

  const rows = (await loadTicketRows(
    db, pid,
    `AND mr.status IN ('OPEN','IN_PROGRESS')`,
    [],
    `ORDER BY mr.created_at ASC, mr.id ASC LIMIT 1`
  )).map((r) => ticketRow(db, pid, r, today));
  if (rows.length === 0) {
    return {
      answer: 'مفيش أوامر شغل مفتوحة — كل الطلبات مكتملة أو ملغاة.',
      sources,
      refused: false,
      rich: common
    };
  }
  const t = rows[0];
  common.ticket = t;
  common.tickets = [t];
  const lines = [
    `أقدم أمر شغل مفتوح:`,
    ...ticketDetailLines(t, base),
    ...common.notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 3. «أمر الشغل في الغرفة 101 إيه؟» — one room's orders         */
/* ------------------------------------------------------------------ */

export async function getWorkRoomAnswer(
  db: Db,
  user: AuthUser,
  opts: { roomNumber?: string; bookingNumber?: string; costWord?: boolean }
): Promise<WorkOrderAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('room', today, base);
  const counts = await openCounts(db, pid, today);
  common.openCount = counts.open;
  common.inProgressCount = counts.inProgress;
  common.urgentCount = counts.urgent;
  common.stopSaleCount = counts.stopSale;
  common.overdueCount = counts.overdue;
  common.totalOpen = counts.open + counts.inProgress;
  common.notes = [READONLY_NOTE];

  let roomId: number | null = null;
  let roomNumber = opts.roomNumber || '';
  if (opts.bookingNumber) {
    common.bookingNumber = opts.bookingNumber;
    const stay = await db.prepare(
      `SELECT s.room_id AS room_id, r.room_number AS room_number
       FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = (SELECT id FROM bookings WHERE property_id = ? AND booking_number = ?)
       ORDER BY s.id ASC LIMIT 1`
    ).get(pid, opts.bookingNumber) as { room_id: number; room_number: string } | undefined;
    if (!stay) {
      return {
        answer: `الحجز ${opts.bookingNumber} مفيهوش غرفة مسجلة — مفيش أوامر شغل عليه.`,
        sources,
        refused: false,
        rich: { ...common, notFound: opts.bookingNumber }
      };
    }
    roomId = Number(stay.room_id);
    roomNumber = String(stay.room_number);
  } else if (roomNumber) {
    const room = await db.prepare(
      'SELECT id FROM rooms WHERE property_id = ? AND room_number = ?'
    ).get(pid, roomNumber) as { id: number } | undefined;
    if (!room) {
      return {
        answer: `مفيش غرفة بالرقم ${roomNumber} في النظام.`,
        sources,
        refused: false,
        rich: { ...common, notFound: roomNumber }
      };
    }
    roomId = Number(room.id);
  } else {
    return {
      answer: 'أنهي غرفة؟ قولي رقمها — مثال: «أمر الشغل في الغرفة 101 إيه؟».',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-room' }
    };
  }
  common.roomNumber = roomNumber;

  const open = (await loadTicketRows(
    db, pid,
    `AND mr.room_id = ? AND mr.status IN ('OPEN','IN_PROGRESS')`,
    [roomId],
    `ORDER BY mr.created_at ASC, mr.id ASC`
  )).map((r) => ticketRow(db, pid, r, today));
  const history = (await loadTicketRows(
    db, pid,
    `AND mr.room_id = ? AND mr.status IN ('COMPLETED','CANCELLED')`,
    [roomId],
    `ORDER BY mr.created_at DESC, mr.id DESC LIMIT 5`
  )).map((r) => ticketRow(db, pid, r, today));
  common.tickets = [...open, ...history];
  common.totalCost = opts.costWord ? open.reduce((sum, t) => sum + t.totalCost, 0) : 0;

  if (open.length === 0 && history.length === 0) {
    return {
      answer: `مفيش أوامر شغل على غرفة ${roomNumber} — لا مفتوحة ولا سابقة.`,
      sources,
      refused: false,
      rich: common
    };
  }
  const lines = [
    `أوامر الشغل — غرفة ${roomNumber} (${open.length} مفتوحة${history.length > 0 ? `، و${history.length} سابقة` : ''}):`,
    ...open.map((t) => ticketLine(t, base)),
    ...(history.length > 0
      ? [`السابقة: ${history.map((t) => `${t.ticketNumber} — ${t.title} (${t.statusLabel}${t.completedDate ? `، ${t.completedLabel}` : ''})`).join('، ')}.`]
      : []),
    ...(opts.costWord
      ? [`التكلفة المسجلة على أوامر الغرفة المفتوحة حتى الآن: ${fmt(common.totalCost)} ${base} (قطع غيار + عمالة كما هي مسجلة على التذاكر).`]
      : []),
    ...common.notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 4. «تذكرة MNT-2026-0001 دي إيه؟» — one ticket by number       */
/* ------------------------------------------------------------------ */

export async function getWorkTicketAnswer(
  db: Db,
  user: AuthUser,
  ticketNumber: string
): Promise<WorkOrderAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = baseRich('ticket', today, base);
  const counts = await openCounts(db, pid, today);
  common.openCount = counts.open;
  common.inProgressCount = counts.inProgress;
  common.urgentCount = counts.urgent;
  common.stopSaleCount = counts.stopSale;
  common.overdueCount = counts.overdue;
  common.totalOpen = counts.open + counts.inProgress;
  common.notes = [READONLY_NOTE];
  const num = ticketNumber.toUpperCase();
  // The seed stores 3-digit sequences (MNT-2026-001) while the
  // sequence helper produces 4-digit ones — try both spellings so
  // «MNT-2026-0002» finds the stored «MNT-2026-002» and back.
  const [prefix, year, seq] = num.split('-');
  const seqNum = Number(seq);
  const variants = [...new Set([
    num,
    `${prefix}-${year}-${String(seqNum)}`,
    `${prefix}-${year}-${String(seqNum).padStart(4, '0')}`
  ])];
  const rows = (await loadTicketRows(
    db, pid,
    `AND UPPER(mr.ticket_number) IN (${variants.map(() => '?').join(',')})`,
    variants,
    ''
  )).map((r) => ticketRow(db, pid, r, today));
  if (rows.length === 0) {
    return {
      answer: `مفيش تذكرة صيانة بالرقم ${num} في النظام.`,
      sources,
      refused: false,
      rich: { ...common, notFound: num }
    };
  }
  const t = rows[0];
  common.ticket = t;
  common.tickets = [t];
  const lines = [
    ...ticketDetailLines(t, base),
    ...common.notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
