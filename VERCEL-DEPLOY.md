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
- ~~**دفعة 4:** المهام المجدولة (ملخص الصبح، تنبيهات التحصيل، إرسال
  الإشعارات) تبقى مواعيد Vercel Cron~~ — خلصت: نقطة واحدة
  `/api/cron/tick` محمية بـ `CRON_SECRET`، وجدول يومي في
  `vercel.json` الساعة 06:00 UTC (08:00 القاهرة شتاءً، 09:00 صيفًا).
  لازم تحط `CRON_SECRET` في متغيرات Vercel قبل النشر، شوف قسم
  «Cron» تحت.
- ~~**دفعة 5:** التحديثات اللحظية (WebSocket) تعيد الاتصال لوحدها —
  الاتصال على Vercel بيقفل بعد 5 دقائق كحد أقصى~~ — خلصت، بس
  بصراحة: على Vercel مفيش تحديث لحظي، فيه تحديث دوري كل 45 ثانية
  (الشريط فوق هيقول «تحديث دوري»). على كمبيوترك التحديث اللحظي
  زي ما هو بالظبط. السبب تحت في قسم «Live updates».

**الدفعات الخمسة خلصت.** اللي فاضل قبل النشر خطواتك انت في
اللوحات، مجمّعة في قائمة واحدة تحت: «Final pre-deploy checklist».

---

## What batch 1 changed (technical)

- `api/index.js` — committed shim re-exporting the esbuild bundle
  `dist-server/index.js` (built from `server/vercelEntry.ts` by
  `scripts/build-vercel-api.mjs` in buildCommand; app code bundled,
  packages external so nft traces node_modules). Importing the .ts
  source directly crashed the function: @vercel/node transpiles only
  the entry and nft cannot parse the .ts graph. The entry lazily
  builds the Express app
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
- `server/db/pg.ts` — pool sized for serverless: max 1 per instance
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

Do this only when told the batches are ready — **all five batches
are now done**; work through the «Final pre-deploy checklist» at
the end of this file. Create the Storage buckets below before first deploy, and set
`CRON_SECRET` (below) with the other env vars.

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
| `DATABASE_URL` | Supabase Postgres connection string — **transaction pooler** (port 6543) on Vercel. See pooler note below. |
| `SUPABASE_URL` | Supabase project URL. Required: uploads depend on it (batch 2). |
| `SUPABASE_SERVICE_ROLE_KEY` | Backend-only; never in repo/chat. |

Optional / later:

| Name | Notes |
|---|---|
| `CRON_SECRET` | **Required for scheduled work** (batch 4): long random value; Vercel Cron sends it as `Authorization: Bearer …` automatically once set. Without it the cron endpoint refuses (503) and no briefing/digests/push-drain ever fire on Vercel. |
| `KELANY_PG_POOL_MAX` | Overrides the serverless pool size (default 1). |
| `HR_QR_SECRET` | HR QR attendance signing; QR issue/scan stays disabled until set. |
| `KELANY_VAPID_SUBJECT` | Push contact subject; VAPID keys themselves live in the DB (`push_config`), generated on first use — no env keys needed. |
| `KELANY_ALLOWED_ORIGINS` | Only for cross-origin frontends. Same-domain Vercel deployment does not need it. |
| `OCR_ENGINE`, `OCR_WORKERS`, … | OCR tuning knobs already in code; defaults are fine. |
| `NODE_ENV` | Vercel sets `production` automatically. |

Not needed on Vercel: `PORT` (no listen), `VITE_API_URL` (frontend
and API share the domain; leave unset), `KELANY_DB_PATH` /
`KELANY_BACKUP_DIR` (SQLite/local-disk only).

### Pooler note (session vs transaction)

On Vercel, `DATABASE_URL` should use the Supabase **transaction
pooler** (same host/user/password, port **6543**). The session
pooler (port 5432) caps total clients at pool_size 15, shared
with the PC server; concurrent serverless instances exhausted it
live on 2026-12-19 (`EMAXCONNSESSION`). The codebase was audited
for transaction-mode compatibility: no session state (no
`SET`/`LISTEN`/advisory locks/temp tables), transactions pin a
client only for their duration, pg sends unnamed statements, and
the UTC timezone pin rides the startup `options` parameter
(`options: '-c timezone=UTC'` in `server/db/pg.ts`), which
Supavisor passes in both modes — and Supabase's database default
timezone is UTC regardless, so `date()` filters behave the same.
The PC server keeps the session pooler (5432) unchanged; only the
Vercel env value changes port. Code-side, the serverless pool
defaults to max 1 per instance with a 5 s idle timeout, and
connect-refused errors retry with backoff.

## Cron / scheduled work (batch 4)

Serverless has no always-on process, so scheduled work runs
through one endpoint: **`GET|POST /api/cron/tick`**, gated by
`CRON_SECRET` (Bearer token; unset secret = 503 refusal, never
open — including locally, because the local server is reachable
through the Cloudflare tunnel). The tick is cadence-agnostic and
idempotent: the caller decides how often, the jobs decide what is
due from the **Africa/Cairo** wall clock, and date-scoped dedup
keys + atomic push-outbox claims mean duplicate calls in the same
window send nothing twice. Each run is logged in `cron_runs`
(migration 051; applies automatically on first boot, both
dialects).

What one tick does, per active property:

1. **Notification digests** — arrivals/departures today, overdue
   checkout, deposit unpaid, no-show, FX stale, collection
   due/overdue, pending-aging escalation, and the **08:00 morning
   briefing** (bell only, never a phone push; a no-op before 08:00
   Cairo). The same code the login/front-desk trigger already
   runs, so cron + login can never double-deliver.
2. **Attendance auto-checkout** — closes still-open check-ins from
   previous Cairo days at scheduled shift end (the existing
   nightly-job function; previously manual-endpoint only).
3. **Push outbox drain** — sends queued phone pushes with the
   existing urgent-only routing. Runs after digests so this
   tick's own notifications push in the same invocation. This is
   the safety net for the fire-and-forget drain after each emit,
   which a scaled-to-zero instance may freeze mid-flight.

Not scheduled, by design: the weekly owner digest is an assistant
answer on request (no delivery job exists to move), collection
reminder windows are shown/stamped by the reception UI, and OCR
worker cleanup is in-process only.

### Schedule in vercel.json (Hobby daily)

```json
"crons": [{ "path": "/api/cron/tick", "schedule": "0 6 * * *" }]
```

06:00 UTC = **08:00 Cairo in winter** (UTC+2) and **09:00 in
summer** (UTC+3, Egypt DST). The endpoint's Cairo due-window check
absorbs the shift: the briefing can never fire before 08:00 Cairo
or twice in a day — worst case it lands an hour late in summer,
or earlier via the login catch-up. Vercel Cron sends the
`CRON_SECRET` Bearer automatically once the env var exists;
nothing else to configure for the daily schedule.

### Honest cadence limits + the 15-minute options

With **daily cron only**, anything that becomes due after the
08:00/09:00 tick waits: an overdue-checkout alert for a 12:00
checkout, or a phone push whose in-request drain froze, is
delivered at the next tick or the next login/front-desk digest
run — whichever comes first. Minute-level reminders cannot fire
while no instance is awake; that is a Hobby-plan fact, not a code
gap. Two ways to tighten it, **no code change needed** (the tick
is idempotent at any cadence):

- **Vercel Schedules beta** (if available on the project):
  enable it in the Vercel dashboard and set the tick schedule to
  every 15 minutes (`*/15 * * * *`). Check the project's
  Schedules settings for the exact beta opt-in; if the beta is
  not offered, use the pinger below.
- **External pinger** (free): create a monitor on cron-job.org or
  UptimeRobot hitting `https://<your-new-project>.vercel.app/api/cron/tick`
  every 10–15 minutes with header
  `Authorization: Bearer <CRON_SECRET>`. Note each ping wakes an
  instance and spends a little Active CPU; 15-minute cadence is
  ~96 short invocations/day, small next to OCR scans, but watch
  the Hobby quota (4 Active-CPU-hours/month) in the dashboard
  during the trial.

Local mode is unchanged: `npm start` keeps the in-process 08:00
scheduler and login catch-up; the tick endpoint refuses until
`CRON_SECRET` is set in the local environment too.


## Known limits of the Hobby plan (checked 2026-12-14)

- Functions: 2 GB RAM, 1 vCPU, 300 s max per request; request body
  cap 4.5 MB (batch 3 compresses images client-side to a 3.5 MB target).
- WebSocket connections would close at 300 s — and are not used on
  Vercel at all (batch 5): live updates there are 45 s polling
  against a DB change counter, honestly labelled «تحديث دوري».
  Local mode keeps instant socket push. See «Live updates» below.
- Cron on Hobby: daily (Schedules beta: every 15 min) — batch 4
  designs around it; minute-level reminders cannot fire while no
  instance is awake. See the Cron section below for the honest
  cadence limits and the 15-minute options.
- Quotas: 4 Active-CPU-hours + 360 GB-hours/month. Keep-alive
  pinging would burn provisioned-memory hours and is **not** used;
  instances scale to zero and cold-start on demand.
- Hobby is officially non-commercial/personal use. If Vercel ever
  enforces that, the fallback is Pro ($20/month) or back to the
  PC + tunnel setup — data stays on Supabase either way.

## What batch 5 changed (technical) — live updates

**Verdict: no WebSocket on Vercel; honest polling instead.**
Wiring the socket into the function was rejected for three reasons,
in order of weight:

1. **Cross-instance silence.** The broadcast client set lives in one
   process's memory. On Vercel an event emitted on instance A never
   reaches a client connected to instance B — the socket would look
   connected while the screen silently goes stale. That is worse
   than no socket.
2. **Quota.** A held socket pins a 2 GB instance provisioned. The
   Hobby quota is 360 GB-hours/month ≈ 180 instance-hours; one
   reception tab connected around the clock burns it in about a
   week, work-hours-only in about two. Polling costs almost
   nothing (below).
3. **Plumbing.** The function entry is an Express `(req, res)`
   handler with no `http.Server` upgrade event for the `ws`
   library to attach to; Vercel's socket model does not map
   cleanly onto it.

Design — the DB-backed twin of the broadcast:

- **Migration 052** (`live_version`, SQLite + PG schema-f): one row
  per property, a monotonic counter. Every `broadcastEvent` /
  `broadcastNotification` — the exact 80 call sites that push to
  local sockets — also increments it (fire-and-forget upsert,
  identical syntax on both dialects; a marker failure never breaks
  the mutation behind the broadcast).
- **`GET /api/live/version`** (authenticated, any signed-in user of
  the property): returns `{ version }`, one PK lookup. Reveals only
  that something changed, never what.
- **Client controller** (`src/lib/liveSync.ts`, unit-tested with
  fake timers): socket first with the existing capped exponential
  back-off (3.5 s → 30 s, ±20% jitter) and AUTH_FAILED terminal
  state; **live-view resync on reconnect** (previously only the
  bell resynced — a gap could leave rooms/dashboard stale);
  polling **only while the socket is down and the tab is visible**;
  hidden tab suspends timers, visible/online catches up
  immediately; after 6 consecutive failures the socket probe
  stretches to every 5 minutes (no reconnect storm on the weak
  reception device; on Vercel the `/ws` handshake just fails
  against the SPA fallback and costs no function invocation).
- **Poll interval 45 s**: worst-case staleness under a minute at
  the front desk; 80 tiny requests/hour/client, negligible Active
  CPU against the 4 h/month quota even with several clients. The
  first poll after a drop is a baseline read (no spurious resync);
  a moved marker resyncs bell + live views. Poll 401 is terminal,
  same as socket AUTH_FAILED.
- **Pill honesty**: connected = «متصل» (emerald), transient retry =
  «إعادة الاتصال…» (amber), settled polling = «تحديث دوري»
  (sky), dead session = rose. Reception can tell instant from
  periodic at a glance.
- No presence/typing features exist in the codebase, so nothing
  ephemeral needed degrading.
- Local mode unchanged: instant socket push, zero polling while
  healthy. One intentional micro-change: the `AUTH_REQUIRED`
  handshake frame no longer bumps the refresh signal (it was a
  spurious refetch at every connect).

Honest behaviour comparison:

| | Local (PC + tunnel) | Vercel |
|---|---|---|
| Booking/room change on another device | Instant | Within 45 s |
| Notification bell | Instant | Within 45 s |
| After a disconnect | Reconnect + full resync | Polling resync on marker move |
| Cost while idle | PC electricity | ~0 (scale to zero) |

## Final pre-deploy checklist (all batches)

Muhammad's dashboard steps, in order. Nothing here touches
`kelany.vercel.app` — new project only.

1. **Supabase buckets** (kelany project `qpjrtylbfxqiehptwlbl` →
   Storage): create `expense-receipts`, `payment-proofs`,
   `room-photos` — each **Private**, **no policies**.
   `ocr-documents` already exists; leave it.
2. **New Vercel project**: Add New → Project → import
   `itsmuhammad456-ai/kelany-v3`, branch `main`, name e.g.
   `kelany-v3`, framework Vite (defaults from `vercel.json`).
   Verify region **Frankfurt (fra1)** under Settings → Functions.
3. **Environment variables** (Production scope; values pasted by
   Muhammad in the dashboard, never in chat/repo):
   `DATABASE_URL` (transaction-pooler string, port 6543 —
   do NOT switch to port 6543, see pooler note), `SUPABASE_URL`,
   `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET` (long random value;
   without it scheduled work refuses with 503).
   Optional: `HR_QR_SECRET` (QR attendance), `KELANY_PG_POOL_MAX`.
   Not needed: `PORT`, `VITE_API_URL`, `KELANY_DB_PATH`.
4. **Cron**: nothing to configure — `vercel.json` already carries
   the daily `0 6 * * *` UTC tick (08:00 Cairo winter / 09:00
   summer; the endpoint's Cairo due-window absorbs DST). Optional
   tightening later: Schedules beta every 15 min, or a free
   external pinger on `/api/cron/tick` with the `CRON_SECRET`
   Bearer header (see Cron section).
5. **First deploy verification**: build log shows the function
   bundle under the 250 MB limit (estimate ~140 MB); login page
   loads; login works; rooms/employees load (real 28/29, money
   zero); function logs show Postgres behaviour, never SQLite;
   pill reads «تحديث دوري» (polling — expected on Vercel); a
   change made on the phone appears on another device within
   ~45 s; morning briefing arrives after 08:00 Cairo (or on first
   login).
6. **Trial protocol — the decision numbers**: with the PC **off**,
   scan **10 ID cards** from the phone (front, real cards, normal
   reception pace). Record: each scan's wall time, name + national
   number read correctly or not, any error. Then read **Active
   CPU** and **GB-hours** in the Vercel dashboard (Usage) and
   divide by 10 → cost per scan. Thresholds: Hobby gives
   4 Active-CPU-hours/month; the pre-trial estimate was ~15
   CPU-seconds/scan → ~480 scans/month with half the quota left
   for everything else (~16/day). If measured cost keeps the hotel
   comfortably inside quota at real scan volume → stay on Vercel
   Hobby. If scans alone would eat the quota, or scan wall time
   is unusable at reception → decision point: Vercel Pro
   ($20/month), or back to PC + tunnel (data on Supabase either
   way, nothing to migrate back).
7. **Security before real use**: the seed/test users with the
   repo-public password must not front a public Vercel URL with
   real data — change the manager/admin passwords (or remove test
   users) before the trial link is shared with anyone. Same rule
   as the tunnel.
8. **Rollback**: stop using the Vercel URL; restart server +
   tunnel on the PC. Database and uploaded files are already in
   Supabase, so both modes see the same data.
