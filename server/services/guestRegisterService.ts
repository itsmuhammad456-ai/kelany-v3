import type { Db } from '../db/database.ts';
import { maskNationalId } from './guestMergeService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';

/**
 * Official daily guest register (كشف نزلاء رسمي).
 *
 * One row per stay (room) for a chosen hotel date, in three scopes:
 *  - arrivals:   check_in_date = date
 *  - departures: check_out_date = date
 *  - in_house:   check_in_date <= date < check_out_date (sleeping that night)
 *  - all:        the union of the three (a guest arriving today is also
 *                in-house tonight; the row is listed once and its
 *                `movement` flags say which scopes it belongs to).
 *
 * Cancelled / no-show / draft stays never appear — an official register
 * lists people who are (or were) actually expected in the house.
 * Tentative («قيد الانتظار») stays are included but flagged, so reception
 * never mistakes a hold for a confirmed arrival on paper.
 *
 * PRIVACY: the route is gated to `guests.manage` (manager/reception —
 * the same line the national-ID masking rule draws). As defence in
 * depth this service ALSO applies the existing masking rule: without
 * `guests.manage` every document number leaves masked to its last 4,
 * so no future caller can leak a full ID by reusing the service.
 */

export type RegisterScope = 'all' | 'arrivals' | 'departures' | 'in_house';

export interface GuestRegisterRow {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  guestName: string;
  nationality: string;
  documentType: string;
  documentTypeAr: string;
  documentNumber: string;
  documentMasked: boolean;
  roomNumber: string;
  roomTypeAr: string;
  arrivalDate: string;
  departureDate: string;
  nights: number;
  adults: number;
  children: number;
  companionsCount: number;
  companionNames: string[];
  status: string;
  statusAr: string;
  isTentative: boolean;
  movement: { arrival: boolean; departure: boolean; inHouse: boolean };
}

export interface GuestRegisterResult {
  date: string;
  scope: RegisterScope;
  hotelNameAr: string;
  hotelNameEn: string;
  generatedAt: string;
  counts: { arrivals: number; departures: number; inHouse: number; total: number; companions: number; persons: number };
  rows: GuestRegisterRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export class GuestRegisterError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

const SCOPES: RegisterScope[] = ['all', 'arrivals', 'departures', 'in_house'];

/** Strict YYYY-MM-DD that is a real calendar date (2026-02-31 is refused). */
export function parseRegisterDate(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new GuestRegisterError('INVALID_DATE', 'اختر تاريخ الكشف بصيغة صحيحة (يوم/شهر/سنة).');
  }
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new GuestRegisterError('INVALID_DATE', 'التاريخ ده مش موجود في التقويم — راجع اليوم والشهر.');
  }
  return s;
}

export function parseRegisterScope(raw: unknown): RegisterScope {
  const s = String(raw ?? 'all').trim() || 'all';
  if (!(SCOPES as string[]).includes(s)) {
    throw new GuestRegisterError('INVALID_SCOPE', 'اختر نوع الكشف: الكل، وصول، مغادرة، أو المقيمون.');
  }
  return s as RegisterScope;
}

const STATUS_AR: Record<string, string> = {
  CONFIRMED: 'مؤكد',
  TENTATIVE: 'قيد الانتظار',
  CHECKED_IN: 'مقيم الآن',
  CHECKED_OUT: 'غادر',
  PARTIAL_IN: 'وصول جزئي',
  PARTIAL_OUT: 'مغادرة جزئية',
};

const DOCUMENT_AR: Record<string, string> = {
  NATIONAL_ID: 'رقم قومي',
  PASSPORT: 'جواز سفر',
  ID_CARD: 'بطاقة',
  DRIVING_LICENSE: 'رخصة قيادة',
  OTHER: 'مستند آخر',
};

function nightsBetween(a: string, b: string): number {
  const ms = Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 86_400_000)) : 0;
}

export interface RegisterFilters {
  date?: unknown;
  scope?: unknown;
  q?: unknown;
  nationality?: unknown;
  page?: unknown;
  pageSize?: unknown;
  /** Export/print: every filtered row, no pagination (capped). */
  allRows?: boolean;
}

const MAX_EXPORT_ROWS = 5000;

export async function getGuestRegister(
  db: Db,
  propertyId: number,
  permissions: string[] | undefined | null,
  filters: RegisterFilters
): Promise<GuestRegisterResult> {
  const date = filters.date ? parseRegisterDate(filters.date) : await todayInPropertyTimezone(db, propertyId);
  const scope = parseRegisterScope(filters.scope);
  const q = String(filters.q ?? '').trim().slice(0, 80);
  const nationality = String(filters.nationality ?? '').trim().slice(0, 60);

  const prop = (await db
    .prepare('SELECT name_ar, name_en FROM properties WHERE id = ?')
    .get(propertyId)) as { name_ar?: string; name_en?: string } | undefined;

  // Scope condition over stay dates. `all` is the union; the per-row
  // movement flags are computed in JS from the same dates.
  const scopeSql =
    scope === 'arrivals'
      ? 's.check_in_date = ?'
      : scope === 'departures'
        ? 's.check_out_date = ?'
        : scope === 'in_house'
          ? '(s.check_in_date <= ? AND s.check_out_date > ?)'
          : '(s.check_in_date = ? OR s.check_out_date = ? OR (s.check_in_date <= ? AND s.check_out_date > ?))';
  const scopeParams =
    scope === 'arrivals' || scope === 'departures'
      ? [date]
      : scope === 'in_house'
        ? [date, date]
        : [date, date, date, date];

  const where: string[] = [
    's.property_id = ?',
    // Official register: real stays only. TENTATIVE holds are shown
    // flagged; cancelled/no-show/draft never reach paper.
    "s.status IN ('CONFIRMED','TENTATIVE','CHECKED_IN','CHECKED_OUT')",
    "b.status NOT IN ('CANCELLED','NO_SHOW','DRAFT')",
    scopeSql,
  ];
  const params: unknown[] = [propertyId, ...scopeParams];

  // QA 2026-12-24: LIKE wildcards in q/nationality (% _) matched
  // every guest — escape them so search is literal text.
  const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);
  if (q) {
    where.push(
      `(lower(g.full_name) LIKE lower(?) ESCAPE '\\' OR lower(g.full_name_ar) LIKE lower(?) ESCAPE '\\'
        OR lower(r.room_number) LIKE lower(?) ESCAPE '\\' OR lower(b.booking_number) LIKE lower(?) ESCAPE '\\')`
    );
    const like = `%${escapeLike(q)}%`;
    params.push(like, like, like, like);
  }
  if (nationality) {
    where.push("lower(g.nationality) LIKE lower(?) ESCAPE '\\'");
    params.push(`%${escapeLike(nationality)}%`);
  }

  const fromSql = `
    FROM stays s
    JOIN bookings b ON b.id = s.booking_id
    JOIN guests g ON g.id = b.primary_guest_id
    JOIN rooms r ON r.id = s.room_id
    LEFT JOIN room_types rt ON rt.id = s.room_type_id
    WHERE ${where.join(' AND ')}`;

  const countRow = (await db
    .prepare(`SELECT COUNT(*) AS c ${fromSql}`)
    .get(...params)) as { c: number } | undefined;
  const total = Number(countRow?.c || 0);
  // An official export must never silently truncate: above the cap
  // the caller narrows the filter instead of filing a partial sheet.
  if (filters.allRows && total > MAX_EXPORT_ROWS) {
    throw new GuestRegisterError(
      'REGISTER_TOO_LARGE',
      `عدد صفوف الكشف (${total}) أكبر من حد التصدير (${MAX_EXPORT_ROWS}) — ضيّق البحث أو الجنسية ثم صدّر`,
      409
    );
  }

  const pageSizeRaw = Number(filters.pageSize);
  const pageSize = filters.allRows
    ? MAX_EXPORT_ROWS
    : Number.isFinite(pageSizeRaw) && pageSizeRaw > 0
      ? Math.min(100, Math.max(5, Math.floor(pageSizeRaw)))
      : 25;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const pageRaw = Number(filters.page);
  const page = filters.allRows
    ? 1
    : Math.min(totalPages, Math.max(1, Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1));
  const offset = (page - 1) * pageSize;

  const rawRows = (await db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, b.booking_number,
              g.full_name, g.full_name_ar, g.nationality, g.document_type, g.id_number,
              r.room_number, rt.name_ar AS room_type_ar,
              s.check_in_date, s.check_out_date, s.adults, s.children, s.status
       ${fromSql}
       ORDER BY r.room_number, s.check_in_date, s.id
       LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, offset)) as Array<Record<string, unknown>>;

  // Registered companions (stay_guests beyond the primary) for exactly
  // the rows on this page/export — one batched query, never N+1.
  const stayIds = rawRows.map((r) => Number(r.stay_id));
  const companionsByStay = new Map<number, string[]>();
  if (stayIds.length > 0) {
    const placeholders = stayIds.map(() => '?').join(',');
    const compRows = (await db
      .prepare(
        `SELECT sg.stay_id, cg.full_name, cg.full_name_ar
         FROM stay_guests sg
         JOIN stays s ON s.id = sg.stay_id
         JOIN bookings b ON b.id = s.booking_id
         JOIN guests cg ON cg.id = sg.guest_id
         WHERE sg.stay_id IN (${placeholders}) AND sg.guest_id <> b.primary_guest_id
         ORDER BY sg.stay_id, sg.id`
      )
      .all(...stayIds)) as Array<Record<string, unknown>>;
    for (const c of compRows) {
      const key = Number(c.stay_id);
      const name = String(c.full_name_ar || c.full_name || '').trim();
      if (!name) continue;
      const list = companionsByStay.get(key) || [];
      list.push(name);
      companionsByStay.set(key, list);
    }
  }

  // Official register: full document number for guests.manage holders
  // (manager/reception — the route gate). The stricter ocr.view_pii
  // masking rule governs guest files/search, not this paper register.
  const fullId = Array.isArray(permissions) && permissions.includes('guests.manage');
  const rows: GuestRegisterRow[] = rawRows.map((r) => {
    const adults = Number(r.adults || 1);
    const children = Number(r.children || 0);
    const companionNames = companionsByStay.get(Number(r.stay_id)) || [];
    // Companions = everyone beyond the primary guest. Registered
    // companion files and the booked party size can disagree (a child
    // with no file, a companion added later); the register shows the
    // larger honest number, never less than either source says.
    const companionsCount = Math.max(companionNames.length, adults + children - 1, 0);
    const arrivalDate = String(r.check_in_date || '');
    const departureDate = String(r.check_out_date || '');
    const documentType = String(r.document_type || 'NATIONAL_ID');
    const rawDoc = String(r.id_number || '').trim();
    return {
      stayId: Number(r.stay_id),
      bookingId: Number(r.booking_id),
      bookingNumber: String(r.booking_number || ''),
      guestName: String(r.full_name_ar || r.full_name || '').trim(),
      nationality: String(r.nationality || '').trim(),
      documentType,
      documentTypeAr: DOCUMENT_AR[documentType] || 'مستند',
      documentNumber: fullId ? rawDoc : maskNationalId(rawDoc),
      documentMasked: !fullId,
      roomNumber: String(r.room_number || ''),
      roomTypeAr: String(r.room_type_ar || ''),
      arrivalDate,
      departureDate,
      nights: nightsBetween(arrivalDate, departureDate),
      adults,
      children,
      companionsCount,
      companionNames,
      status: String(r.status || ''),
      statusAr: STATUS_AR[String(r.status || '')] || String(r.status || ''),
      isTentative: String(r.status || '') === 'TENTATIVE',
      movement: {
        arrival: arrivalDate === date,
        departure: departureDate === date,
        inHouse: arrivalDate <= date && departureDate > date,
      },
    };
  });

  // Day counts are for the whole day (not the filtered page), so the
  // header numbers stay true while reception filters the list.
  const dayCounts = (await db
    .prepare(
      `SELECT
         SUM(CASE WHEN s.check_in_date = ? THEN 1 ELSE 0 END) AS arrivals,
         SUM(CASE WHEN s.check_out_date = ? THEN 1 ELSE 0 END) AS departures,
         SUM(CASE WHEN s.check_in_date <= ? AND s.check_out_date > ? THEN 1 ELSE 0 END) AS in_house
       FROM stays s JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ?
         AND s.status IN ('CONFIRMED','TENTATIVE','CHECKED_IN','CHECKED_OUT')
         AND b.status NOT IN ('CANCELLED','NO_SHOW','DRAFT')
         AND (s.check_in_date = ? OR s.check_out_date = ? OR (s.check_in_date <= ? AND s.check_out_date > ?))`
    )
    .get(date, date, date, date, propertyId, date, date, date, date)) as
    | { arrivals: number | null; departures: number | null; in_house: number | null }
    | undefined;

  return {
    date,
    scope,
    hotelNameAr: String(prop?.name_ar || '').trim() || 'الفندق',
    hotelNameEn: String(prop?.name_en || '').trim(),
    generatedAt: new Date().toISOString(),
    counts: {
      arrivals: Number(dayCounts?.arrivals || 0),
      departures: Number(dayCounts?.departures || 0),
      inHouse: Number(dayCounts?.in_house || 0),
      total,
      companions: rows.reduce((sum, r) => sum + r.companionsCount, 0),
      persons: rows.reduce((sum, r) => sum + 1 + r.companionsCount, 0),
    },
    rows,
    total,
    page,
    pageSize: filters.allRows ? total : pageSize,
    totalPages: filters.allRows ? 1 : totalPages,
  };
}

export const REGISTER_COLUMNS_AR = [
  'م',
  'اسم النزيل',
  'الجنسية',
  'نوع المستند',
  'رقم المستند',
  'الغرفة',
  'تاريخ الوصول',
  'تاريخ المغادرة',
  'الليالي',
  'عدد المرافقين',
  'أسماء المرافقين المسجلين',
  'الحالة',
  'رقم الحجز',
] as const;

export function registerRowCells(row: GuestRegisterRow, index: number): string[] {
  return [
    String(index + 1),
    row.guestName,
    row.nationality || '—',
    row.documentTypeAr,
    row.documentNumber || '—',
    row.roomNumber,
    row.arrivalDate,
    row.departureDate,
    String(row.nights),
    String(row.companionsCount),
    row.companionNames.join('، '),
    row.statusAr,
    row.bookingNumber,
  ];
}

/** CSV cell: quote when needed; neutralise spreadsheet formula injection. */
export function csvCell(value: string): string {
  let v = String(value ?? '');
  // Leading spaces do not save a formula in Excel, and | starts DDE.
  if (/^[ \t]*[=+\-@|]/.test(v) || /^[\t\r]/.test(v)) v = `'${v}`;
  if (/[",\n\r]/.test(v)) v = `"${v.replace(/"/g, '""')}"`;
  return v;
}

export function buildRegisterCsv(result: GuestRegisterResult): string {
  const lines: string[] = [];
  lines.push(csvCell(`${result.hotelNameAr} — كشف نزلاء رسمي — ${result.date}`));
  lines.push(REGISTER_COLUMNS_AR.map(csvCell).join(','));
  result.rows.forEach((row, i) => lines.push(registerRowCells(row, i).map(csvCell).join(',')));
  // BOM so Excel opens Arabic correctly on Windows.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** Plain-object rows for the Excel sheet (Arabic headers, text IDs). */
export function buildRegisterExcelRows(result: GuestRegisterResult): Array<Record<string, string>> {
  return result.rows.map((row, i) => {
    const cells = registerRowCells(row, i);
    const obj: Record<string, string> = {};
    REGISTER_COLUMNS_AR.forEach((col, idx) => {
      obj[col] = cells[idx];
    });
    return obj;
  });
}
