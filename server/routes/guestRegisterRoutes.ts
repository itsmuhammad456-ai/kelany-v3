import { Router } from 'express';
import * as XLSX from 'xlsx';
import { getDb } from '../db/database.ts';
import { requireAuth, requirePermission, writeArabicAuditLog, type AuthedRequest } from '../middleware/auth.ts';
import {
  buildRegisterCsv,
  buildRegisterExcelRows,
  getGuestRegister,
  GuestRegisterError,
} from '../services/guestRegisterService.ts';

/**
 * Official daily guest register (كشف نزلاء رسمي).
 *
 * Gate: `guests.manage` — in the seeded RBAC exactly SYSTEM_ADMIN,
 * HOTEL_MANAGER, FRONT_DESK_MANAGER and RECEPTIONIST (manager/reception
 * only, per Muhammad's rule). Buffet/laundry/tours hold only
 * `guests.view`, so they are refused here entirely; the service also
 * masks document numbers for any caller without `guests.manage` as
 * defence in depth (same rule as guest files).
 *
 * Exports carry full document numbers for the official paper, so every
 * CSV/Excel export is audit-logged (who, which date/scope, how many
 * rows) — never the numbers themselves.
 */
export const guestRegisterRouter = Router();

const gate = [requireAuth, requirePermission('guests.manage')];

function filtersFromQuery(req: AuthedRequest) {
  return {
    date: req.query.date,
    scope: req.query.scope,
    q: req.query.q,
    nationality: req.query.nationality,
    page: req.query.page,
    pageSize: req.query.pageSize,
    allRows: String(req.query.all || '') === '1',
  };
}

async function handle(res: AuthedRequest['res'], fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof GuestRegisterError) {
      res!.status(e.statusCode).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
}

guestRegisterRouter.get('/guest-register', ...gate, async (req: AuthedRequest, res) => {
  await handle(res, async () => {
    const filters = filtersFromQuery(req);
    const data = await getGuestRegister(getDb(), req.user!.propertyId, req.user!.permissions, filters);
    // QA 2026-12-24: print-all (?all=1) returns every full-ID row for
    // the day — same exposure as a CSV export, so it is audit-logged
    // the same way (it previously left no trace at all).
    if (filters.allRows) await auditExport(req, 'PRINT', data.date, data.scope, data.rows.length);
    res.json(data);
  });
});

async function auditExport(req: AuthedRequest, format: string, date: string, scope: string, rows: number): Promise<void> {
  await writeArabicAuditLog(getDb(), {
    propertyId: req.user!.propertyId,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'GUEST_REGISTER_EXPORT',
    entityType: 'guest_register',
    entityId: date,
    entityLabel: `كشف نزلاء ${date}`,
    messageAr: `صدّر كشف النزلاء الرسمي (${format}) ليوم ${date} — ${rows} صف`,
    after: { format, date, scope, rows },
    ipAddress: req.ip || '',
  });
}

guestRegisterRouter.get('/guest-register/export.csv', ...gate, async (req: AuthedRequest, res) => {
  await handle(res, async () => {
    const data = await getGuestRegister(getDb(), req.user!.propertyId, req.user!.permissions, {
      ...filtersFromQuery(req),
      allRows: true,
    });
    await auditExport(req, 'CSV', data.date, data.scope, data.rows.length);
    const fileName = `guest-register-${data.date}-${data.scope}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(`كشف-نزلاء-${data.date}.csv`)}`
    );
    res.send(buildRegisterCsv(data));
  });
});

guestRegisterRouter.get('/guest-register/export.xlsx', ...gate, async (req: AuthedRequest, res) => {
  await handle(res, async () => {
    const data = await getGuestRegister(getDb(), req.user!.propertyId, req.user!.permissions, {
      ...filtersFromQuery(req),
      allRows: true,
    });
    await auditExport(req, 'Excel', data.date, data.scope, data.rows.length);
    const wb = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet(buildRegisterExcelRows(data));
    // Document numbers are long digit strings: keep every cell text so
    // Excel never turns an ID into scientific notation or drops zeros.
    for (const key of Object.keys(sheet)) {
      if (key.startsWith('!')) continue;
      const cell = sheet[key] as { t?: string; v?: unknown; z?: string };
      cell.t = 's';
      cell.v = String(cell.v ?? '');
      cell.z = '@';
    }
    sheet['!cols'] = [
      { wch: 5 }, { wch: 28 }, { wch: 14 }, { wch: 14 }, { wch: 20 },
      { wch: 9 }, { wch: 13 }, { wch: 13 }, { wch: 8 }, { wch: 13 },
      { wch: 30 }, { wch: 14 }, { wch: 14 },
    ];
    XLSX.utils.book_append_sheet(wb, sheet, 'كشف النزلاء');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const fileName = `guest-register-${data.date}-${data.scope}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(`كشف-نزلاء-${data.date}.xlsx`)}`
    );
    res.send(buf);
  });
});
