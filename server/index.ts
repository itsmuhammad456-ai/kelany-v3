import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import express, { type Request, type Response, type NextFunction } from 'express';
import { initDatabase, runMigrations } from './db/connection.ts';
import { getDb } from './db/database.ts';
import { startMorningBriefingScheduler } from './services/proactiveBriefingService.ts';
import { ALL_MIGRATIONS } from './db/migrations/index.ts';
import { seedDatabase } from './db/seed.ts';
import { runPgMigrations } from './db/pg-migrate.ts';
import { ensurePgSeeded } from './db/bootSeed.ts';
import { setupWebSocket } from './ws.ts';
import { authRouter } from './routes/authRoutes.ts';
import { backupRouter, restoreWriteGate } from './routes/backupRoutes.ts';
import { startBackupScheduler } from './services/backupService.ts';
import { notificationPushRouter } from './routes/notificationPushRoutes.ts';
import { myBoardRouter } from './routes/myBoardRoutes.ts';
import { hrRouter } from './routes/hrRoutes.ts';
import { pmsRouter } from './routes/pmsRoutes.ts';
import { roomPhotosRouter } from './routes/roomPhotosRoutes.ts';
import { financeRouter } from './routes/financeRoutes.ts';
import { guestCreditRouter } from './routes/guestCreditRoutes.ts';
import { profitDistributionRouter } from './routes/profitDistributionRoutes.ts';
import { ownerReportRouter } from './routes/ownerReportRoutes.ts';
import { containerAdminRouter } from './routes/containerAdminRoutes.ts';
import { expenseRouter } from './routes/expenseRoutes.ts';
import { monthlyEssentialsRouter } from './routes/monthlyEssentialsRoutes.ts';
import { channelRouter } from './routes/channelRoutes.ts';
import { opsRouter } from './routes/operationsRoutes.ts';
import { shiftRouter } from './routes/shiftRoutes.ts';
import { nightAuditRouter } from './routes/nightAuditRoutes.ts';
import { assistantRouter } from './routes/assistantRoutes.ts';
import { cronRouter } from './routes/cronRoutes.ts';
import { liveRouter } from './routes/liveRoutes.ts';
import { trainingRouter, trainingWriteGuard } from './routes/trainingRoutes.ts';
import { whatsappRouter } from './routes/whatsappRoutes.ts';
import { seasonalRouter } from './routes/seasonalRoutes.ts';
import { reviewRouter } from './routes/reviewRoutes.ts';
import { guestPortalRouter } from './routes/guestPortalRoutes.ts';
import { guestRegisterRouter } from './routes/guestRegisterRoutes.ts';
import { ReservationError, startTentativeDeadlineScheduler } from './services/reservationService.ts';
import { ApprovalError } from './services/approvalService.ts';
import { AccountingError } from './services/accountingService.ts';
import { DayClosedError } from './db/dayLockGuard.ts';
import { GuestCreditError } from './services/guestCreditService.ts';
import { ProfitDistributionError } from './services/profitDistributionService.ts';
import { InventoryError } from './services/inventoryService.ts';
import { TourControlError } from './services/tourControlService.ts';
import { SeasonalError } from './services/seasonalRateService.ts';
import { MaintenanceError } from './services/maintenanceService.ts';
import { APP_VERSION } from './version.ts';
import { describeLangPath } from './services/ocrLanguages.ts';
import { warmOcrEngines } from './services/ocrService.ts';

/**
 * Builds the Express app (CORS, routes, static frontend, error
 * handler). Database setup happens in createApp (SQLite) or
 * createAppAsync (Postgres) before this is called.
 */
export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  // Security headers on every response (API + static): no MIME
  // sniffing (uploaded files must stay their declared type), no
  // framing (clickjacking), and no referrer leakage to third parties.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // CORS for the deployed frontend (Vercel static hosting): the frontend
  // calls the backend cross-origin when VITE_API_URL is set. Without
  // these headers the browser blocks the preflight — the Authorization
  // header and JSON bodies make every API call non-simple. Allowed
  // origins come from KELANY_ALLOWED_ORIGINS (comma-separated, e.g.
  // https://kelany-v3.vercel.app); unset = same-origin only, no CORS
  // headers are added and local behaviour is unchanged. Credentials are
  // never used (Bearer token header), so no Allow-Credentials is needed.
  // The WebSocket handshake needs no CORS (the ws library does not
  // enforce Origin; the AUTH message with the JWT is the gate).
  const allowedOrigins = new Set(
    (process.env.KELANY_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean)
  );
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '86400');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'Kelany Hotel Management System', version: APP_VERSION, time: new Date().toISOString() });
  });

  // Training write-guard first: a trainee inside وضع التدريب cannot
  // write to the real system at all (reads + /training + /auth pass).
  app.use('/api', trainingWriteGuard);
  // Restore write-gate (QA 2026-12-26): mutations during a live
  // restore get an Arabic 503 instead of being wiped silently.
  app.use('/api', restoreWriteGate);
  app.use('/api', authRouter);
  app.use('/api', trainingRouter);
  app.use('/api', backupRouter);
  app.use('/api', myBoardRouter);
  app.use('/api/notifications', notificationPushRouter);
  // HR routes mount BEFORE opsRouter: both define POST /hr/employees
  // and the HR version (user linking, allowances, salary history) is
  // the live one; opsRouter keeps its legacy handler as a fallback
  // that now delegates to the same service.
  app.use('/api', hrRouter);
  app.use('/api', pmsRouter);
  app.use('/api', roomPhotosRouter);
  app.use('/api', financeRouter);
  app.use('/api', guestCreditRouter);
  app.use('/api', profitDistributionRouter);
  app.use('/api', ownerReportRouter);
  app.use('/api', expenseRouter);
  app.use('/api', monthlyEssentialsRouter);
  app.use('/api', channelRouter);
  app.use('/api', containerAdminRouter);
  app.use('/api', guestRegisterRouter);
  app.use('/api', opsRouter);
  app.use('/api', shiftRouter);
  app.use('/api', nightAuditRouter);
  app.use('/api', assistantRouter);
  // Cron tick (Vercel batch 4): CRON_SECRET-gated, idempotent,
  // cadence-agnostic scheduled work. Harmless locally — refuses
  // until CRON_SECRET is set; in-process schedulers unchanged.
  app.use('/api', cronRouter);
  // Live-update polling marker (Vercel batch 5): authenticated,
  // one PK lookup; the safety net when no WebSocket is healthy.
  app.use('/api', liveRouter);
  // Guest WhatsApp queue (migration 072): auto-generated rows,
  // manual wa.me send only — nothing is ever sent automatically.
  app.use('/api', whatsappRouter);
  // Seasonal rates & offers (migration 073).
  app.use('/api', seasonalRouter);
  // Guest reviews (migration 076): public token page + staff views.
  app.use('/api', reviewRouter);
  // Guest service portal QR (migration 088): public per-stay page +
  // department request board.
  app.use('/api', guestPortalRouter);

  // Serve built frontend in production if dist/ exists
  const distDir = path.resolve('./dist');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get(/^(?!\/api|\/ws).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Global typed domain error handler
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    // Multer size limit (10 MB server-side; the client compresses to
    // ~3.5 MB first, so this is a backstop) — clear Arabic message,
    // never multer's raw English "File too large".
    const multerCode = (err as { code?: string }).code;
    if (err.name === 'PayloadTooLargeError' || (err as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'البيانات المرسلة كبيرة جدًا — لم يتم الحفظ. قلّل حجم النص أو الصورة وحاول تاني' });
      return;
    }
    if (err instanceof SyntaxError && (err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: 'INVALID_JSON', message: 'البيانات المرسلة غير سليمة — لم يتم الحفظ. حدّث الصفحة وحاول تاني' });
      return;
    }
    if (err.name === 'MulterError' && multerCode === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: 'FILE_TOO_LARGE',
        message: 'حجم الصورة كبير جدًا — صوّر البطاقة من أقرب بحيث تملأ الشاشة، أو قلّل دقة الكاميرا، وحاول تاني'
      });
      return;
    }
    if (/null byte|invalid filename|multipart:|malformed part/i.test(err.message || '')) {
      res.status(400).json({ error: 'UPLOAD_ERROR', message: 'اسم الملف أو صيغة الرفع غير سليمة — غيّر اسم الصورة وحاول تاني' });
      return;
    }
    if (err.name === 'MulterError') {
      res.status(400).json({ error: 'UPLOAD_ERROR', message: 'تعذّر رفع الملف — تأكد أنه صورة واحدة بحجم مقبول وحاول تاني' });
      return;
    }
    if (
      err instanceof ReservationError ||
      err instanceof ApprovalError ||
      err instanceof AccountingError ||
      err instanceof DayClosedError ||
      err instanceof GuestCreditError ||
      err instanceof ProfitDistributionError ||
      err instanceof InventoryError ||
      err instanceof TourControlError ||
      err instanceof SeasonalError ||
      err instanceof MaintenanceError
    ) {
      res.status(err.statusCode).json({ error: err.code, message: err.message, conflicts: (err as MaintenanceError).conflicts });
      return;
    }
    // DB unavailable (connection killed / pooler down / pool queue
    // timeout — track E interruption tests) is a retryable 503 with
    // an honest Arabic message, not a generic 500: reception should
    // retry, not report a bug. Nothing was saved either way.
    const dbErrCode = (err as { code?: string }).code || '';
    const dbDown =
      ['57P01', '57P02', '57P03', '53300', '08000', '08003', '08006', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(dbErrCode) ||
      /timeout (expired|exceeded) when trying to connect|terminating connection|Connection terminated|EMAXCONNSESSION|max clients reached/i.test(err.message || '');
    if (dbDown) {
      console.error('[Kelany HMS] database unavailable', JSON.stringify({ code: dbErrCode || err.name, path: _req.path, method: _req.method }));
      res.status(503).json({
        error: 'DB_UNAVAILABLE',
        code: dbErrCode || err.name,
        message: 'قاعدة البيانات غير متاحة لحظيًا — لم يتم الحفظ. انتظر ثواني وحاول تاني.'
      });
      return;
    }
    // QA 2026-12-27: deceptive ids (abc / 1e9 / 0x10 / huge) reach
    // Postgres as invalid bigint/date input — that is a client
    // error with an Arabic message, never a 500. FK violations are
    // a 409 conflict (referenced row), also Arabic.
    const pgClientCode = (err as { code?: string }).code || '';
    if (['22P02', '22003', '22007', '22008', '22P03'].includes(pgClientCode)) {
      res.status(400).json({ error: 'INVALID_ID', message: 'المعرّف أو القيمة المرسلة غير صالحة — حدّث الصفحة وحاول تاني' });
      return;
    }
    if (pgClientCode === '23503') {
      res.status(409).json({ error: 'REFERENCED', message: 'لا يمكن تنفيذ العملية — السجل مرتبط ببيانات أخرى' });
      return;
    }
    // QA28 concurrency storm: Postgres constraint/lock races are a
    // visible Arabic 409, never a 500. 23P01 = stays_no_overlap
    // exclusion (last room sold concurrently — the room-row lock
    // normally turns this into OVERLAPPING_BOOKING first, this is
    // the backstop); 23505 = a unique guard won by a concurrent
    // twin (handover-per-shift, night-audit-per-day, …; idempotency
    // replays are handled before reaching here); 40P01/40001 =
    // deadlock/serialization abort — safe to retry, nothing saved.
    if (pgClientCode === '23P01') {
      res.status(409).json({ error: 'OVERLAPPING_BOOKING', message: 'الغرفة محجوزة بالفعل في نفس التواريخ (حجز متزامن سبقك إليها) — اختر غرفة أو تواريخ تانية' });
      return;
    }
    if (pgClientCode === '23505') {
      res.status(409).json({ error: 'CONCURRENT_DUPLICATE', message: 'نفس العملية تمت من جهاز آخر في نفس اللحظة — لم تُكرَّر. حدّث الصفحة وتأكد من النتيجة' });
      return;
    }
    if (pgClientCode === '40P01' || pgClientCode === '40001') {
      res.status(409).json({ error: 'CONCURRENT_CONFLICT', message: 'تعارضت العملية مع عملية متزامنة أخرى ولم تُحفظ — حاول تاني بعد ثواني' });
      return;
    }
    const status = (err as { statusCode?: number }).statusCode || 500;
    // Diagnostic log WITHOUT personal data: error code / constraint /
    // column only — never err.message or err.detail, which can carry
    // the offending value (e.g. a date or ID number). The code also
    // rides in the response so reception can report it exactly
    // instead of «it just failed» (live approval failure 2026-12-20:
    // a Postgres date error hid behind a generic Arabic message).
    const pgCode = (err as { code?: string }).code || '';
    console.error('[Kelany HMS] unhandled error', JSON.stringify({
      code: pgCode || err.name,
      constraint: (err as { constraint?: string }).constraint || undefined,
      column: (err as { column?: string }).column || undefined,
      table: (err as { table?: string }).table || undefined,
      path: _req.path,
      method: _req.method,
    }));
    res.status(status).json({
      error: 'SERVER_ERROR',
      code: pgCode || err.name,
      message: 'حدث خطأ في الخادم — لم يتم الحفظ. أبلغ المشرف بكود الخطأ الظاهر.',
    });
  });

  return app;
}

/**
 * SQLite boot (unchanged behaviour): init + migrate + test seed,
 * then build the app. Used by tests and local dev.
 */
export function createApp(options?: { dbPath?: string; seed?: boolean }) {
  const db = initDatabase(options?.dbPath);
  runMigrations(db, ALL_MIGRATIONS);
  if (options?.seed !== false) {
    seedDatabase(db);
  }
  return buildApp();
}

/**
 * Postgres boot (Supabase): run pg migrations, then the boot-seed
 * policy (no seed on a populated DB; skeleton-only on an empty DB),
 * then build the app. Used when DATABASE_URL is set.
 */
export async function createAppAsync(options?: { seed?: boolean }) {
  await runPgMigrations();
  if (options?.seed !== false) {
    await ensurePgSeeded();
  }
  return buildApp();
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isMainModule) {
  const port = Number(process.env.PORT || 3001);
  // DATABASE_URL set → Supabase Postgres; unset → local SQLite
  // (dev/tests unchanged).
  const usePostgres = Boolean(process.env.DATABASE_URL);
  const start = async () => {
    const app = usePostgres ? await createAppAsync() : createApp();
    const server = http.createServer(app);
    setupWebSocket(server);
    server.listen(port, async () => {
      console.log(
        `[Kelany HMS] Server running on http://localhost:${port} (version ${APP_VERSION})${usePostgres ? ' [Postgres]' : ' [SQLite]'}`
      );
      // Proactive morning briefing (wave 2, item 7): 08:00 bell-only
      // delivery. Started ONLY here (main module) — createApp() never
      // starts it, so tests importing the app stay deterministic. The
      // scheduler takes the unified db, so it runs in both modes.
      await startMorningBriefingScheduler(getDb());
      // Tentative confirmation deadlines (batch C, migration 054):
      // 60s local timer running the same shared processor as the
      // serverless cron tick — warning once, auto-release past the
      // deadline (never when money was collected). Main block only.
      await startTentativeDeadlineScheduler(getDb());
      // Automatic daily backup (migration 068): hourly local check
      // running the same idempotent job as the serverless cron tick
      // (one auto snapshot per Africa/Cairo day, retention-pruned,
      // restore-drilled at creation). Main block only.
      await startBackupScheduler(getDb());
      // OCR fingerprint at startup: proves which build is running AND
      // whether the bundled language packs are present and intact — the
      // two facts needed when a scan reads 0% on some machine.
      // OCR warm-up (2026-12-23): load Paddle sessions + spawn the
      // first Tesseract worker + parse the digit bank in the
      // background so the first reception scan does not pay cold
      // start inside its wait. Main-module only (tests stay cold).
      warmOcrEngines();
      const coreLangs = describeLangPath(['eng', 'ara'], 'fast');
      console.log(
        `[Kelany HMS] OCR langs: ${coreLangs.source} ${coreLangs.langPath ?? '(CDN default)'} ` +
          `[${coreLangs.files.map((f) => `${f.lang}=${f.size}${f.ok ? '' : '!BAD'}`).join(', ')}]`
      );
    });
  };
  start().catch((err) => {
    console.error('[Kelany HMS] Fatal startup error:', err);
    process.exit(1);
  });
}
