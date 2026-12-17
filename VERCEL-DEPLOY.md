# تشغيل كيلاني على Vercel — دليل النشر

## ملخص لمحمد

دي الدفعة الأولى من خمس دفعات لتجهيز كيلاني للشغل على Vercel، عشان
السيستم يفضل شغال حتى لو كمبيوترك مقفول. الدفعة دي فيها الأساس بس:
السيرفر بقى يقدر يشتغل كدالة Serverless على Vercel من غير ما يفضل
صاحي على طول، ولسه ما اتنشرش حاجة.

**قاعدة ثابتة:** النشر هيكون في **مشروع Vercel جديد تمامًا**. مشروع
`kelany.vercel.app` القديم عليه بيانات حقيقية وممنوع اللمس نهائيًا —
ما تنشرش فوقه ولا تعدّل فيه.

اللي جاي في الدفعات الجاية قبل ما النشر يبقى جاهز للاستخدام الفعلي:

- ~~**دفعة 2:** صور البطاقات والمرفقات على تخزين Supabase~~ — خلصت،
  شوف قسم «Buckets» تحت: لازم تنشئ 3 buckets جديدة في Supabase
  (الرابع `ocr-documents` موجود أصلًا) قبل أول نشر.
- ~~**دفعة 3:** ضغط صورة البطاقة على التليفون قبل الرفع (حد الرفع على
  Vercel هو 4.5 ميجا للطلب الواحد)~~ — خلصت: الصور بتتضغط على
  الجهاز قبل الرفع لهدف 3.5 ميجا كحد أقصى، وصور البطاقة بتفضل
  2000 بكسل بجودة 85% زي ما هي (نفس مدخل الـ OCR المتقاس)،
  وصور الآيفون HEIC بتطلع رسالة واضحة بدل خطأ غامض.
- **دفعة 4:** المهام المجدولة (ملخص الصبح، تنبيهات التحصيل، إرسال
  الإشعارات) تبقى مواعيد Vercel Cron.
- **دفعة 5:** التحديثات اللحظية (WebSocket) تعيد الاتصال لوحدها —
  الاتصال على Vercel بيقفل بعد 5 دقائق كحد أقصى.

لحد ما الدفعات دي تخلص، التشغيل المحلي على كمبيوترك زي ما هو بالظبط:
`npm start` على بورت 3001 بالتحديثات اللحظية والمهام المجدولة.

---

## What batch 1 changed (technical)

- `api/index.ts` — serverless entry: lazily builds the Express app
  once per warm instance (`createAppAsync` on Postgres when
  `DATABASE_URL` is set) and exports a `(req, res)` handler. No
  `listen()`, no schedulers, no WebSocket in serverless mode.
  On Vercel a missing `DATABASE_URL` is a clear 500 config error,
  never a silent SQLite fallback (read-only/ephemeral filesystem).
- `vercel.json` — Vite build to `dist/`; `/api/*` rewrites to the
  function, everything else falls back to the SPA; function
  `maxDuration` 300 s; region `fra1` (Frankfurt, same city as the
  Supabase project); `server/assets/**` (tessdata + ONNX models)
  included in the function bundle; onnxruntime CUDA/TensorRT
  providers and non-linux-x64 binaries excluded (see bundle size).
- `server/db/pg.ts` — pool sized for serverless: max 2 per instance
  on Vercel (10 locally, unchanged), `KELANY_PG_POOL_MAX` overrides.
- `server/utils/paths.ts` — upload dirs default to
  `/tmp/kelany-uploads` on Vercel (the deployment filesystem is
  read-only elsewhere; import-time `mkdir` would crash cold start).
  Local default `./data/uploads` unchanged. Durable uploads move to
  Supabase Storage in batch 2.
- `tests/vercel_serverless.test.ts` — smoke test: handler serves
  health + login + authenticated read with no `listen()`.

### Function bundle size (estimate, measured on disk)

Limit: **250 MB** uncompressed. Raw `node_modules` would blow it —
`onnxruntime-node` alone is 566 MB across platforms, and its CUDA
provider `.so` is 271 MB by itself. With the `excludeFiles` pruning
in `vercel.json` (CPU-only linux-x64, which is all Vercel runs):

| Part | Size |
|---|---|
| onnxruntime CPU (`libonnxruntime.so.1` + binding + JS) | ~46 MB |
| sharp + libvips (linux-x64) | ~19 MB |
| tesseract.js + core (wasm variants) | ~31 MB |
| xlsx, @supabase/supabase-js, pg, express, ws, multer, rest | ~17 MB |
| `server/` code + assets (tessdata eng+ara, ONNX models, dictionaries) | ~26 MB |
| **Estimated total** | **~140 MB of 250 MB** |

This is an on-disk estimate of the traced subset, not a Vercel
build measurement — the first real deploy build log is the proof.
If it ever exceeds the limit, the fallback is Vercel's
large-functions beta (5 GB), not dropping OCR.


## What batch 2 changed (technical)

- `server/db/storage.ts` is now the unified durable-file layer
  (it was dead code before — nothing imported it). One contract:
  the DB stores a storage key `<bucket>/<name>`. Backend is
  Supabase Storage when `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`
  are set, local disk (`data/uploads/<bucket>/`) otherwise, so
  local dev / PC + tunnel behave exactly as before. On Vercel
  without the Supabase env, uploads fail with a clear config error
  instead of silently saving to ephemeral `/tmp`.
- Buckets (all PRIVATE, zero policies — the service-role key
  bypasses RLS and every download goes through the existing
  authenticated, permission-gated API proxy; no public URLs, no
  signed URLs for guest ID documents):
  `ocr-documents` (guest ID/passport scans — already exists),
  `expense-receipts`, `payment-proofs`, `room-photos`.
  A missing bucket is a clear Arabic/English error naming the
  bucket; the OCR scan route checks the bucket BEFORE running the
  engine, so a missing bucket never burns OCR CPU or records a
  scan pointing at a file that was not saved.
- Upload sites moved: `POST /api/ocr/scan` (scratch file only for
  OCR processing, durable copy to `ocr-documents`, DB stores the
  key), `POST /api/expenses/receipts`, `POST /api/payments/proofs`
  (both memory-buffered now, no disk). Download sites moved:
  `GET /api/ocr/image/:id` (ocr.view_pii + audit, unchanged),
  `GET /api/files/payment-proofs/:name`,
  `GET /api/files/expense-receipts/:name`,
  `GET /api/rooms/:id/image/:index`, OCR focus-field re-read and
  document delete. Content-Type and filename are preserved.
- Legacy values keep resolving in local mode: old OCR rows hold a
  raw filesystem path, old receipt/proof rows hold
  `data/uploads/<bucket>/<name>` — both normalise to key form on
  read. In Supabase mode those old files still live on the PC disk,
  not in the cloud, so old rows 404 until re-uploaded/re-scanned
  (they are test-era files; new scans/uploads are durable).
  Room-photo entries in `rooms.images_json` may be
  `room-photos/<name>` keys or legacy uploads-relative paths.
- Frontend: expense receipt display and the approval-detail
  "view receipt" button now fetch through the auth-gated proxy
  (a bare `<img src>`/`<a href>` could never send the Bearer
  token, so receipts never displayed before).
- Not file-backed, unchanged: xlsx/ICS exports stream from memory;
  DB backups stay SQLite-only (501 on Postgres); OCR language packs
  ship bundled in git (on-demand download writes are local-only).
- `tests/storage_supabase.test.ts` — mocked Supabase client
  (no network/credentials): round-trip, missing-bucket error,
  local fallback + legacy paths, Vercel-without-env refusal, and
  gated proxy downloads with the Supabase backend active.

## What batch 3 changed (technical)

- Problem: Vercel Functions reject request bodies over 4.5 MB
  before the server sees them. Full-res phone ID photos are
  3–8 MB, so every image is now re-encoded in the browser to a
  **3.5 MB target** (~1 MB headroom for multipart framing).
- `src/lib/imageUploadPlan.ts` — pure decision logic (unit
  tested): profiles, attempt ladder, scaling, file-kind
  detection, Arabic/English error texts. `src/lib/imageCompress.ts`
  — the async browser encoder (`prepareImageForUpload`):
  `createImageBitmap` with EXIF `imageOrientation: 'from-image'`
  (img fallback for old Safari), canvas JPEG encode following
  the ladder (quality steps before dimension steps), yielding
  to the UI between attempts so a weak reception PC never
  freezes; callers keep their existing progress states.
- Profiles: **OCR 2000 px / q0.85** — deliberately unchanged
  from the measured OCR input, so extraction behaviour does
  not move in this batch (a card filling a 2000 px frame keeps
  name/number strokes legible; shrinking further is what kills
  small print). Receipts/proofs **1280 px / q0.7** (house rule).
  Size check (sharp proxy in the VM): a synthetic 4032×3024
  phone photo re-encodes to ~0.41 MB at 2000 px/q85; even pure
  random noise at 2000×1500/q85 is 2.04 MB — the first ladder
  attempt passes with wide margin, the ladder is insurance for
  extreme-noise shots. Still over target after the ladder →
  clear Arabic retake message, never a platform 413.
- Sites covered: OCR scan modal (front/back/marriage
  certificate/passport + zones/crop/perspective all funnel
  through `downscaleForOcr`, now delegating to the shared
  encoder), camera frame-check (1280 px), expense receipts
  (local duplicate removed, shared import), payment proofs.
  Room-photo upload UI does not exist yet (photos are
  display-only today) — when it lands it must use
  `prepareImageForUpload`. Non-images (PDF receipts, allowed
  server-side) pass through unchanged within target, clear
  error above it.
- HEIC: Chrome/Android canvas cannot decode it → typed
  `HEIC_UNSUPPORTED` error with Arabic guidance (iPhone camera
  "Most Compatible" / retake as JPEG); Safari decodes it and it
  becomes JPEG transparently. No HEIC library bundled (would
  add ~1 MB+ to the reception bundle for an iPhone-only edge).
  Decode failure on a small JPEG/PNG/WebP uploads the original
  (server validates content); the server's existing HEIC/type
  rejection is unchanged.
- Server: multer limits unchanged (10 MB backstop); the global
  error handler now maps `LIMIT_FILE_SIZE` to 413 with a clear
  Arabic retake message instead of multer's raw English.
- `tests/image_upload_plan.test.ts` — 7 tests pinning target,
  profiles, scaling, ladder order, decisions, error texts.
  Actual canvas compression was NOT browser-verified in the VM
  (no headless browser); sizes above are a sharp proxy. First
  real check: scan a card from the phone after deploy/pull.

## Supabase Storage buckets (Muhammad, dashboard — before first deploy)

In the Supabase dashboard for the **kelany** project
(`qpjrtylbfxqiehptwlbl`) → **Storage → New bucket**, create each of
these as **Private** (public OFF), with **no policies** — the
server accesses them with the service-role key only:

1. `expense-receipts` — expense receipt photos/PDFs
2. `payment-proofs` — transfer proof photos
3. `room-photos` — room photos

`ocr-documents` already exists (private, 0 policies) — leave it
as is. If a bucket is missing, uploads fail with an error naming
the bucket; nothing is silently lost.

## Creating the NEW Vercel project (Muhammad, dashboard)

Do this only when told the batches are ready — batches 1–3 alone are
not a usable deployment yet (schedulers/WS land in batches 4–5). Create the Storage buckets below before first deploy.

1. Vercel dashboard → **Add New → Project** → Import
   `itsmuhammad456-ai/kelany-v3`, branch `main`.
   **Never** select or redeploy the existing `kelany` project.
2. Project name: something new, e.g. `kelany-v3`. Framework preset:
   **Vite** (auto-detected; `vercel.json` already sets build command
   `npm run build` and output `dist/` — leave the defaults).
3. Region: **Frankfurt (fra1)** — set in `vercel.json`; verify under
   Project → Settings → Functions after creation.
4. Environment variables (Production scope) — names below; values
   are pasted by Muhammad himself in the dashboard, never in chat
   or the repo.
5. Deploy, then verify: login page loads, login works, rooms load,
   one card scan completes, and the function logs show `[Postgres]`
   behaviour (no SQLite). Check Active CPU usage in the dashboard
   after the first ~10 scans (Hobby quota: 4 Active-CPU-hours and
   360 GB-hours per month; ~480 scans/month estimated if a scan
   burns ~15 CPU-seconds and half the quota is left for the rest).

## Environment variables (verified against code)

Required on Vercel:

| Name | Notes |
|---|---|
| `DATABASE_URL` | Supabase Postgres connection string. His existing **session pooler** string works unchanged. See pooler note below. |
| `SUPABASE_URL` | Supabase project URL. Required: uploads depend on it (batch 2). |
| `SUPABASE_SERVICE_ROLE_KEY` | Backend-only; never in repo/chat. |

Optional / later:

| Name | Notes |
|---|---|
| `CRON_SECRET` | Batch 4: Vercel Cron endpoints check it. Set a long random value when batch 4 lands. |
| `KELANY_PG_POOL_MAX` | Overrides the serverless pool size (default 2). |
| `HR_QR_SECRET` | HR QR attendance signing; QR issue/scan stays disabled until set. |
| `KELANY_VAPID_SUBJECT` | Push contact subject; VAPID keys themselves live in the DB (`push_config`), generated on first use — no env keys needed. |
| `KELANY_ALLOWED_ORIGINS` | Only for cross-origin frontends. Same-domain Vercel deployment does not need it. |
| `OCR_ENGINE`, `OCR_WORKERS`, … | OCR tuning knobs already in code; defaults are fine. |
| `NODE_ENV` | Vercel sets `production` automatically. |

Not needed on Vercel: `PORT` (no listen), `VITE_API_URL` (frontend
and API share the domain; leave unset), `KELANY_DB_PATH` /
`KELANY_BACKUP_DIR` (SQLite/local-disk only).

### Pooler note (session vs transaction)

His current `DATABASE_URL` uses the Supabase **session pooler**
(port 5432) because the code pins the session timezone to UTC at
connection startup (`options: '-c timezone=UTC'` in
`server/db/pg.ts`) — date filters depend on it. That keeps working
on Vercel unchanged, with the pool capped at 2 per instance.
The **transaction pooler** (port 6543) multiplexes better for
serverless but does not preserve session-level settings, so the
UTC pin would silently stop applying — do not switch to 6543
without a code change to set the timezone per transaction. If
session-pooler connection caps ever bite under many warm
instances, that code change is the fix, not a blind env swap.

## Known limits of the Hobby plan (checked 2026-12-14)

- Functions: 2 GB RAM, 1 vCPU, 300 s max per request; request body
  cap 4.5 MB (batch 3 compresses images client-side to a 3.5 MB target).
- WebSocket connections close at 300 s; client reconnect is batch 5.
- Cron on Hobby: daily (Schedules beta: every 15 min) — batch 4
  designs around it; minute-level reminders cannot fire while no
  instance is awake.
- Quotas: 4 Active-CPU-hours + 360 GB-hours/month. Keep-alive
  pinging would burn provisioned-memory hours and is **not** used;
  instances scale to zero and cold-start on demand.
- Hobby is officially non-commercial/personal use. If Vercel ever
  enforces that, the fallback is Pro ($20/month) or back to the
  PC + tunnel setup — data stays on Supabase either way.
