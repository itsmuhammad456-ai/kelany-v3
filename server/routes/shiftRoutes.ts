import { Router, type Response } from 'express';
import type { Db } from '../db/database.ts';
import crypto from 'node:crypto';
import path from 'node:path';
import multer from 'multer';
import { getDb, withTransaction } from '../db/database.ts';
import { STORAGE_BUCKETS, StorageError, getObject, putObject } from '../db/storage.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, writeArabicAuditLog } from '../middleware/auth.ts';
import { sanitizeImageUpload, sniffUpload } from '../utils/uploadMagic.ts';
import { formatDateISO } from '../utils/crypto.ts';
import {
  assertCountedCash,
  closeShift,
  correctPaymentMethod,
  dailyReconciliation,
  getCurrentShift,
  getEnvelope,
  listShifts,
  openShift,
  receiveShift,
  setLedgerMatched
} from '../services/shiftService.ts';
import {
  acceptHandover,
  createHandover,
  listHandovers,
  listShiftEmployees
} from '../services/custodyService.ts';
import {
  buildHandoverPreview,
  createShiftHandover,
  getShiftHandover,
  listShiftHandovers
} from '../services/shiftHandoverService.ts';

export const shiftRouter = Router();

// ------------------------------------------------------------------ files
// Payment-proof photos (migration 033) + expense receipts: durable
// storage (Vercel batch 2) — Supabase Storage buckets `payment-proofs`
// / `expense-receipts` when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
// are set, local disk (data/uploads/<bucket>/) otherwise. The DB
// stores only the storage key `<bucket>/<name>`.
//
// There is NO static route serving uploads (server/index.ts serves
// only dist/) and no public/signed storage URLs: these GETs are the
// auth-gated proxy that streams the bytes from whichever backend
// holds them, permission checks unchanged.
const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 5, parts: 10, fieldSize: 1024 },
  // No mimetype filter: the declared type is untrusted either way —
  // sniffUpload (magic bytes) in the handler is the real gate.
  fileFilter: (_req, _file, cb) => cb(null, true)
});

function uploadProof(req: AuthedRequest, res: Response, next: () => void): void {
  proofUpload.single('file')(req, res, (err: unknown) => {
    if (!err) { next(); return; }
    if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'FILE_TOO_LARGE', message: 'صورة الإثبات أكبر من الحد المسموح (10 ميجا) — صغّر الصورة وحاول تاني' });
      return;
    }
    res.status(400).json({ error: 'UPLOAD_INVALID', message: 'تعذّرت قراءة صورة الإثبات المرفوعة — اختر الصورة تاني وحاول مرة أخرى' });
  });
}

shiftRouter.post(
  '/payments/proofs',
  requireAuth,
  requirePermission('payments.record'),
  uploadProof,
  async (req: AuthedRequest & { file?: Express.Multer.File }, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'ملف الصورة مطلوب (حقل file)' });
      return;
    }
    // Magic bytes decide, not the declared mimetype/filename: an
    // SVG/HTML disguised as a photo is rejected here. QA 2026-12-26:
    // decode (pixel-capped) + re-encode — fake headers, dimension
    // bombs, polyglot tails and EXIF never reach storage.
    const sniffed = sniffUpload(req.file.buffer);
    const clean = sniffed && sniffed.kind !== 'pdf'
      ? await sanitizeImageUpload(req.file.buffer, sniffed.kind)
      : null;
    if (!sniffed || !clean) {
      res.status(400).json({ error: 'INVALID_FILE_TYPE', message: 'صورة إثبات التحويل يجب أن تكون صورة حقيقية سليمة بصيغة JPG أو PNG أو WebP — الصورة دي مش سليمة، اختر صورة تانية' });
      return;
    }
    const name = `pay-p${req.user!.propertyId}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${sniffed.ext}`;
    try {
      const key = await putObject(
        STORAGE_BUCKETS.paymentProofs,
        name,
        clean,
        sniffed.contentType
      );
      res.status(201).json({ path: key });
    } catch (err) {
      if (err instanceof StorageError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
  }
);

function serveUploadFile(bucket: string, allowedExts: string[]) {
  return async (req: AuthedRequest, res: Response) => {
    const name = String(req.params.name || '');
    // Bare filename only: reject traversal, absolute paths and
    // unexpected extensions before touching storage.
    // QA 2026-12-25: quotes/control chars would break out of the
    // Content-Disposition filename (header injection attempt).
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || /["\u0000-\u001f\u007f]/.test(name)) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'File not found' });
      return;
    }
    const ext = path.extname(name).toLowerCase();
    if (!allowedExts.includes(ext)) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'File not found' });
      return;
    }
    // QA 2026-12-26 — property isolation: a permission in ANOTHER
    // hotel must not fetch this hotel's receipt/proof by name.
    // New uploads carry the property in the server-generated name
    // (exp-p<pid>-… / pay-p<pid>-…); legacy names resolve only when
    // a row in the caller's property references the key.
    const pid = req.user!.propertyId;
    const scoped = /^(?:exp|pay)-p(\d+)-/.exec(name);
    if (scoped) {
      if (Number(scoped[1]) !== pid) {
        res.status(404).json({ error: 'NOT_FOUND', message: 'File not found' });
        return;
      }
    } else {
      const key = `${bucket}/${name}`;
      const legacy = `data/uploads/${bucket}/${name}`;
      const db = getDb();
      const ref = bucket === STORAGE_BUCKETS.expenseReceipts
        ? await db.prepare('SELECT id FROM expenses WHERE property_id = ? AND receipt_path IN (?, ?, ?) LIMIT 1').get(pid, key, legacy, name)
        : await db.prepare('SELECT id FROM payments WHERE property_id = ? AND proof_photo_path IN (?, ?, ?) LIMIT 1').get(pid, key, legacy, name);
      if (!ref) {
        res.status(404).json({ error: 'NOT_FOUND', message: 'File not found' });
        return;
      }
    }
    let obj;
    try {
      obj = await getObject(bucket, name);
    } catch (err) {
      if (err instanceof StorageError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
    if (!obj) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'File not found' });
      return;
    }
    // Content-Type from the BYTES, never the name/storage metadata:
    // a legacy planted HTML file under a .jpg name is a 404, and a
    // PDF is an attachment (its viewer/script surface never runs
    // inline on our origin).
    const sniffed = sniffUpload(obj.buffer, { allowPdf: allowedExts.includes('.pdf') });
    if (!sniffed || !allowedExts.includes(sniffed.ext)) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'File not found' });
      return;
    }
    res.set('Content-Type', sniffed.contentType);
    res.set('X-Content-Type-Options', 'nosniff');
    // Polyglot defence: even if bytes render as a document, no script.
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', `${sniffed.kind === 'pdf' ? 'attachment' : 'inline'}; filename="${name}"`);
    res.send(obj.buffer);
  };
}

shiftRouter.get(
  '/files/payment-proofs/:name',
  requireAuth,
  requirePermission('payments.view', 'shifts.view'),
  serveUploadFile(STORAGE_BUCKETS.paymentProofs, ['.jpg', '.jpeg', '.png', '.webp'])
);

shiftRouter.get(
  '/files/expense-receipts/:name',
  requireAuth,
  requirePermission('expenses.view'),
  serveUploadFile(STORAGE_BUCKETS.expenseReceipts, ['.jpg', '.jpeg', '.png', '.webp', '.pdf'])
);

// ------------------------------------------------------------------ shifts

shiftRouter.post('/shifts/open', requireAuth, requirePermission('shifts.open'), async (req: AuthedRequest, res) => {
  // QA 2026-12-26: the client already sends a stable idempotency
  // key for shift open; the server ignored it, so a lost response
  // retried into SHIFT_ALREADY_OPEN and the receptionist could not
  // tell whether HER open had landed. runIdempotent replays it.
  const b = (req.body || {}) as { shiftName?: string; openingCashCounted?: unknown };
  await runIdempotent(req, res, async (db) => {
    const out = await openShift(db, req.user!.propertyId, req.user!, {
      shiftName: String(b.shiftName || ''),
      openingCashCounted: b.openingCashCounted
    });
    return { statusCode: 201, body: { shift: out } };
  });
});

// ------------------------------------------------------- close old shifts
// (program item 20, GAP §20): close OPEN shifts from earlier days.
// Yesterday's shift left open blocks opening a new one (openShift
// refuses while ANY shift is OPEN), and the manager needs one button
// to clear it. Each shift goes through the SAME closeShift path as
// the single close button (counted drawer cash, envelope snapshot,
// expected vs counted variance, audit + notification) — never a
// silent close. Today's OPEN shift is never touched here (409
// SHIFT_NOT_OLD). Registered BEFORE /shifts/:id/close so Express
// does not read 'close-old' as an :id.
shiftRouter.post('/shifts/close-old', requireAuth, requirePermission('shifts.open'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = formatDateISO(); // Cairo hotel date (QA 2026-12-27), was UTC
  const closes = (req.body || {}).closes as unknown;
  if (!Array.isArray(closes) || closes.length === 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'closes مطلوب — حدّد وردية قديمة واحدة على الأقل' });
    return;
  }
  if (closes.length > 50) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'closes بحد أقصى 50 وردية' });
    return;
  }
  // Validate EVERY shift first: any failure rejects the whole batch.
  // Duplicate ids would close the same shift twice in parallel
  // (QA 2026-12-24) — refuse the batch outright.
  const seenIds = new Set<number>();
  for (const c of closes) {
    const id = Number((c as { shiftId?: unknown }).shiftId);
    if (seenIds.has(id)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'نفس الوردية مكررة في طلب إغلاق الورديات القديمة — كل وردية مرة واحدة فقط' });
      return;
    }
    seenIds.add(id);
  }
  const parsed: Array<{ shiftId: number; countedCash: number; ledgerNotes?: string }> = [];
  for (const c of closes) {
    const row = c as { shiftId?: unknown; countedCash?: unknown; ledgerNotes?: unknown };
    const shiftId = Number(row.shiftId);
    if (!Number.isInteger(shiftId) || shiftId <= 0) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'shiftId غير صالح' });
      return;
    }
    let countedCash: number;
    try {
      countedCash = assertCountedCash(row.countedCash, 'عدّ الدرج عند الإغلاق');
    } catch (err) {
      const e = err as { code?: string; message?: string };
      res.status(400).json({ error: e.code || 'VALIDATION_ERROR', message: e.message || 'عدّ الدرج غير صالح' });
      return;
    }
    const shift = await db
      .prepare('SELECT id, shift_number, shift_date, status FROM fd_shifts WHERE id = ? AND property_id = ?')
      .get(shiftId, pid) as { id: number; shift_number: string; shift_date: string; status: string } | undefined;
    if (!shift) {
      res.status(404).json({ error: 'SHIFT_NOT_FOUND', message: 'الوردية غير موجودة', shiftId });
      return;
    }
    if (shift.status !== 'OPEN') {
      res.status(409).json({ error: 'SHIFT_NOT_OPEN', message: 'هذه الوردية ليست مفتوحة', shiftId, shiftNumber: shift.shift_number });
      return;
    }
    if (shift.shift_date >= today) {
      res.status(409).json({ error: 'SHIFT_NOT_OLD', message: 'وردية اليوم لا تُغلق من هنا — استخدم زر إغلاق الوردية', shiftId, shiftNumber: shift.shift_number });
      return;
    }
    parsed.push({
      shiftId,
      countedCash,
      ledgerNotes: typeof row.ledgerNotes === 'string' ? row.ledgerNotes : undefined
    });
  }
  const closed = await withTransaction(async () => { const db = getDb(); return await Promise.all(parsed.map(async (p) => {
      const out = await closeShift(db, pid, req.user!, p.shiftId, { countedCash: p.countedCash, ledgerNotes: p.ledgerNotes });
      return {
        shiftId: out.shift.id,
        shiftNumber: out.shift.shift_number,
        shiftDate: out.shift.shift_date,
        expectedCash: out.shift.expected_cash,
        countedCash: out.shift.counted_cash,
        variance: out.shift.variance
      };
    })); }
  );
  res.json({ ok: true, closed });
});

shiftRouter.post('/shifts/:id/close', requireAuth, requirePermission('shifts.open'), async (req: AuthedRequest, res) => {
  const b = (req.body || {}) as { countedCash?: unknown; ledgerNotes?: string };
  await runIdempotent(req, res, async (db) => {
    const out = await closeShift(db, req.user!.propertyId, req.user!, Number(req.params.id), {
      countedCash: b.countedCash,
      ledgerNotes: b.ledgerNotes ? String(b.ledgerNotes) : undefined
    });
    return { body: out };
  });
});

shiftRouter.get('/shifts', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const q = req.query as Record<string, string>;
  res.json(
    await listShifts(db, req.user!.propertyId, {
      status: q.status,
      date: q.date,
      shiftName: q.shiftName,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined
    })
  );
});

shiftRouter.get('/shifts/current', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ shift: await getCurrentShift(db, req.user!.propertyId) });
});

shiftRouter.get('/shifts/reconciliation', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const date = String((req.query as Record<string, string>).date || formatDateISO());
  const out = await dailyReconciliation(db, req.user!.propertyId, date);
  // QA28: shifts.view alone (reception, accountant) received the
  // MAIN treasury portion of every container — a cash balance the
  // receptionist has no cash.view for. Strip it without a money view.
  const perms = req.user!.permissions || [];
  const canMoney = perms.some((p) => ['cash.view', 'accounting.view', 'reports.view'].includes(p))
    || ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
  if (!canMoney) {
    for (const b of out.buckets) (b as Record<string, unknown>).containerPortionMain = null;
  }
  res.json(out);
});

// ------------------------------------------------------- custody handover
// (migration 045, program item 4): explicit handover to a NAMED
// employee — container + amount + custody ledger. Operational record
// only: no journal, no balance change (see custodyService.ts).
// GETs are registered BEFORE GET /shifts/:id so 'handovers' and
// 'employees' are never read as a shift id.

shiftRouter.get('/shifts/handovers', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const q = req.query as Record<string, string>;
  res.json(
    await listHandovers(db, req.user!.propertyId, {
      shiftId: q.shiftId ? Number(q.shiftId) : undefined,
      status: q.status,
      toUserId: q.toUserId ? Number(q.toUserId) : undefined,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined
    })
  );
});

shiftRouter.get('/shifts/employees', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ employees: await listShiftEmployees(db, req.user!.propertyId) });
});


// ------------------------------------------------- full shift handover
// (migration 067, تسليم الورديات): end-of-shift receptionist→
// receptionist record — per-container counted vs expected, pending
// drawer payments, arrivals/departures, dues, rooms, open items,
// two-sided password sign-off (or manager approval). Immutable
// snapshot, one per shift. Registered BEFORE GET /shifts/:id so
// 'full-handovers' is never read as a shift id. Permissions:
// preview/create = shifts.open (own handover), history/detail =
// shifts.view scoped in the service (own only; shifts.receive sees
// all), enforced server-side with Arabic 403s.

shiftRouter.get('/shifts/full-handovers', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const q = req.query as Record<string, string>;
  res.json(
    await listShiftHandovers(db, req.user!.propertyId, req.user!, {
      date: q.date || undefined,
      userId: q.userId ? Number(q.userId) : undefined,
      onlyDiscrepancy: q.onlyDiscrepancy === '1' || q.onlyDiscrepancy === 'true',
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined
    })
  );
});

shiftRouter.get('/shifts/full-handovers/:handoverId', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getShiftHandover(db, req.user!.propertyId, req.user!, Number(req.params.handoverId)));
});

shiftRouter.get('/shifts/:id/handover-preview', requireAuth, requirePermission('shifts.open'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await buildHandoverPreview(db, req.user!.propertyId, Number(req.params.id), req.user!));
});

shiftRouter.post('/shifts/:id/full-handover', requireAuth, requirePermission('shifts.open'), async (req: AuthedRequest, res) => {
  const b = (req.body || {}) as Record<string, unknown>;
  try {
    // QA 2026-12-26: keyed retry after a lost response replays the
    // original 201 snapshot instead of HANDOVER_ALREADY_DONE; the
    // unique-per-shift guard remains for keyless/different-key tries.
    await runIdempotent(req, res, async (db) => {
    const out = await createShiftHandover(db, req.user!.propertyId, req.user!, Number(req.params.id), {
      counts: Array.isArray(b.counts)
        ? (b.counts as Array<Record<string, unknown>>).map((c) => ({
            containerId: Number(c.containerId),
            // Raw value: the service rejects type-confused counts
            // (null/string/bool/array) instead of Number() coercion.
            counted: c.counted as number
          }))
        : [],
      discrepancyReason: b.discrepancyReason ? String(b.discrepancyReason) : undefined,
      notes: b.notes ? String(b.notes) : undefined,
      openItems: Array.isArray(b.openItems) ? (b.openItems as unknown[]).map((x) => String(x)) : undefined,
      outgoingPassword: String(b.outgoingPassword || ''),
      incomingUserId: b.incomingUserId ? Number(b.incomingUserId) : null,
      incomingPassword: b.incomingPassword ? String(b.incomingPassword) : undefined,
      managerUserId: b.managerUserId ? Number(b.managerUserId) : null,
      managerPassword: b.managerPassword ? String(b.managerPassword) : undefined
    });
    return { statusCode: 201, body: out };
    });
  } catch (err) {
    // Failed sign-off passwords are audited OUTSIDE the rolled-back
    // transaction (QA 2026-12-24): unlimited silent guessing at the
    // incoming/manager password left no trace before.
    const code = String((err as { code?: string })?.code || '');
    if (['OUTGOING_PASSWORD_WRONG', 'INCOMING_PASSWORD_WRONG', 'MANAGER_PASSWORD_WRONG'].includes(code)) {
      try {
        await writeArabicAuditLog(getDb(), {
          propertyId: req.user!.propertyId,
          userId: req.user!.id,
          username: req.user!.username,
          action: 'SHIFT_HANDOVER_PASSWORD_FAILED',
          entityType: 'FD_SHIFT',
          entityId: Number(req.params.id),
          entityLabel: String(req.params.id),
          messageAr: `محاولة توقيع تسليم وردية بكلمة سر خاطئة (${code}) بواسطة ${req.user!.fullName} — لم يتم أي تسليم`,
          after: { code, shiftId: Number(req.params.id) }
        });
      } catch { /* audit must never mask the original refusal */ }
    }
    throw err;
  }
});

shiftRouter.get('/shifts/:id', requireAuth, requirePermission('shifts.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getEnvelope(db, req.user!.propertyId, Number(req.params.id)));
});

shiftRouter.post('/shifts/:id/receive', requireAuth, requirePermission('shifts.receive'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const b = (req.body || {}) as { varianceReason?: string; ledgerNotes?: string };
    const out = await receiveShift(db, req.user!.propertyId, req.user!, Number(req.params.id), {
      varianceReason: b.varianceReason ? String(b.varianceReason) : undefined,
      ledgerNotes: b.ledgerNotes ? String(b.ledgerNotes) : undefined
    });
    return { body: out };
  });
});

// ------------------------------------------------------- custody handover

shiftRouter.post('/shifts/:id/handovers', requireAuth, requirePermission('shifts.open'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const b = (req.body || {}) as {
    toUserId?: number;
    containerId?: number;
    amount?: number;
    currency?: string;
    note?: string;
  };
  if (!b.toUserId || !b.containerId || b.amount === undefined) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'toUserId و containerId و amount مطلوبة لتسليم العهدة' });
    return;
  }
  // QA 2026-12-26: a lost-response retry duplicated the custody
  // record (key was ignored; no key hit no guard either — the
  // no-key duplicate guard in runIdempotent now covers this path).
  await runIdempotent(req, res, async (db) => {
    const out = await createHandover(db, req.user!.propertyId, req.user!, {
      shiftId: Number(req.params.id),
      toUserId: Number(b.toUserId),
      containerId: Number(b.containerId),
      amount: b.amount,
      currency: b.currency ? String(b.currency) : undefined,
      note: b.note ? String(b.note) : undefined
    });
    return { statusCode: 201, body: { handover: out } };
  });
});

shiftRouter.post(
  '/shifts/handovers/:handoverId/accept',
  requireAuth,
  requirePermission('shifts.view'),
  async (req: AuthedRequest, res) => {
    await runIdempotent(req, res, async (db) => {
      const out = await acceptHandover(db, req.user!.propertyId, req.user!, Number(req.params.handoverId));
      return { body: { handover: out } };
    });
  }
);

shiftRouter.post(
  '/shifts/:id/operations/:opId/ledger',
  requireAuth,
  requirePermission('shifts.open', 'shifts.receive'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const b = (req.body || {}) as { matched?: boolean };
    const out = await withTransaction(async () => { const db = getDb(); return await setLedgerMatched(db, req.user!.propertyId, req.user!, Number(req.params.opId), Boolean(b.matched)); }
    );
    res.json({ operation: out });
  }
);

shiftRouter.post(
  '/shifts/operations/:opId/correct-method',
  requireAuth,
  requirePermission('shifts.receive'),
  async (req: AuthedRequest, res) => {
    const db = getDb();
    const b = (req.body || {}) as {
      containerId?: number;
      gatewayReference?: string;
      proofPhotoPath?: string;
      reason?: string;
    };
    if (!b.containerId) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'containerId مطلوب للتصحيح' });
      return;
    }
    const out = await withTransaction(async () => { const db = getDb(); return await correctPaymentMethod(db, req.user!.propertyId, req.user!, Number(req.params.opId), {
        containerId: Number(b.containerId),
        gatewayReference: b.gatewayReference !== undefined ? String(b.gatewayReference) : undefined,
        proofPhotoPath: b.proofPhotoPath !== undefined ? String(b.proofPhotoPath) : undefined,
        reason: String(b.reason || '')
      }); }
    );
    res.json(out);
  }
);
