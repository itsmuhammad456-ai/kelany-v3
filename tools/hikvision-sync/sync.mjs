// Kelany ↔ Hikvision attendance sync agent.
//
// Runs on a PC on the SAME hotel LAN as the terminal (Kelany itself
// is in the cloud and cannot reach the device). Every POLL_SECONDS
// it asks the terminal for new access-control events (ISAPI
// AcsEvent search, HTTP Digest auth), maps the attendance punches,
// and pushes them to Kelany: POST /api/devices/attendance/events
// with the per-device Bearer token. Kelany deduplicates by
// device|person|timestamp, so retries and the 5-minute watermark
// overlap below can never double-record a punch.
//
// Plain Node >= 18, zero dependencies (global fetch + node:crypto).
// Config lives in .env next to this file — see .env.example and
// README.md (Arabic, copy-paste). Logs carry COUNTS ONLY: no names,
// no person numbers, no credentials ever printed.
//
// Event codes (major 5 = access-control event). Minor codes vary a
// little by model/firmware, so both sets are configurable in .env:
//   granted (success): 1 legal card, 38 fingerprint, 40 card,
//     43/46/54/63/66/69/72 fingerprint-combination passes,
//     75 face verify pass (0x4B), 77 employeeNo+face pass (0x4D)
//   failed: 39 fingerprint fail, 41 card fail, 76 face verify fail
// Everything else under major 5 (door opened/closed/held/forced,
// alarms, …) is not attendance and is ignored. If a punch type on
// your firmware does not arrive, punch once, read the ignored-minor
// counts in the log, and add that minor to GRANTED_MINORS.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Common network failures in plain Arabic (never raw English). */
export function arabicErrorMessage(err) {
  const raw = String(err?.cause?.code || err?.code || err?.name || err?.message || err || '');
  const msg = String(err?.message || '');
  if (/TimeoutError|AbortError|timed out/i.test(raw + msg)) {
    return 'انتهت مهلة الاتصال — الجهاز أو كيلاني ما ردش في الوقت المحدد، هحاول تاني.';
  }
  if (/ECONNREFUSED/i.test(raw + msg)) {
    return 'الاتصال اترفض — اتأكد إن الجهاز شغال وإن عنوانه صح وإن الكمبيوتر والجهاز على نفس الشبكة.';
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(raw + msg)) {
    return 'مش قادر أوصل للعنوان — اتأكد إن النت شغال وإن عنوان كيلاني صح.';
  }
  if (/EHOSTUNREACH|ENETUNREACH|ECONNRESET|EPIPE/i.test(raw + msg)) {
    return 'الشبكة قطعت أثناء الاتصال — اتأكد من الشبكة والنت، هحاول تاني.';
  }
  if (/fetch failed/i.test(msg)) {
    return 'فشل الاتصال — اتأكد إن الجهاز شغال، وإن الكمبيوتر والجهاز على نفس الشبكة، وإن النت شغال.';
  }
  // Our own Arabic messages pass through; anything else stays generic.
  if (/[\u0600-\u06FF]/.test(msg)) return msg;
  return 'حصل خطأ غير متوقع أثناء المزامنة — هحاول تاني.';
}

/**
 * Kelany device tokens are exactly `kdev_` + 43 base64url chars
 * (48 total). A shorter value is a truncated paste into the setup
 * console — it can never authenticate, so fail loudly at startup
 * with the received length instead of a bare 401 from Kelany.
 */
export function isValidDeviceToken(token) {
  return /^kdev_[A-Za-z0-9_-]{43}$/.test(String(token || '').trim());
}

export const DEFAULT_GRANTED_MINORS = [1, 38, 40, 43, 46, 54, 63, 66, 69, 72, 75, 77];
export const DEFAULT_FAILED_MINORS = [39, 41, 76];

const MINOR_AUTH_TYPE = new Map([
  [1, 'card'], [40, 'card'], [41, 'card'],
  [38, 'fingerprint'], [39, 'fingerprint'], [43, 'fingerprint'], [46, 'fingerprint'],
  [54, 'fingerprint'], [63, 'fingerprint'], [66, 'fingerprint'], [69, 'fingerprint'], [72, 'fingerprint'],
  [75, 'face'], [76, 'face'], [77, 'face']
]);

function authTypeOf(info) {
  const byMinor = MINOR_AUTH_TYPE.get(Number(info.minor));
  if (byMinor) return byMinor;
  const mode = String(info.currentVerifyMode || '').toLowerCase();
  if (mode.includes('face')) return 'face';
  if (mode.includes('fp') || mode.includes('finger')) return 'fingerprint';
  if (mode.includes('card')) return 'card';
  if (mode.includes('pw') || mode.includes('pin') || mode.includes('password')) return 'pin';
  return mode || '';
}

/**
 * Pure parser: one AcsEvent search response -> Kelany punch events.
 * Tolerant by design: unknown shapes yield no events, never throw.
 * Only major=5 events with a person number and a known granted /
 * failed minor become punches; the rest are counted as ignored
 * (with their minor codes, so a missing punch type is diagnosable
 * from counts alone).
 */
export function parseAcsEvents(json, grantedMinors = DEFAULT_GRANTED_MINORS, failedMinors = DEFAULT_FAILED_MINORS) {
  const granted = new Set(grantedMinors.map(Number));
  const failed = new Set(failedMinors.map(Number));
  const list = json?.AcsEvent?.InfoList;
  const events = [];
  const ignoredMinors = {};
  let ignored = 0;
  if (!Array.isArray(list)) return { events, ignored, ignoredMinors };
  for (const info of list) {
    const major = Number(info?.major);
    const minor = Number(info?.minor);
    const personId = String(info?.employeeNoString ?? '').trim();
    const time = String(info?.time ?? '').trim();
    const isGranted = major === 5 && granted.has(minor);
    const isFailed = major === 5 && failed.has(minor);
    if ((!isGranted && !isFailed) || !personId || !time || Number.isNaN(Date.parse(time))) {
      ignored += 1;
      const key = `${major}/${minor}`;
      ignoredMinors[key] = (ignoredMinors[key] || 0) + 1;
      continue;
    }
    events.push({
      personId,
      timestamp: new Date(time).toISOString(),
      authType: authTypeOf(info),
      result: isGranted ? 'success' : 'failed'
    });
  }
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { events, ignored, ignoredMinors };
}

// ---------- config ----------

/**
 * Merge config sources. The .env file setup wrote WINS over process
 * environment variables: a stray DEVICE_TOKEN/KELANY_URL left in the
 * Windows user environment from an old manual setup used to override
 * the freshly paired .env, so pairing said success and sync then
 * 401'd forever with the old token (live 2026-12-29). Process env
 * only fills keys the file does not set.
 */
export function mergeConfig(fileEnv, processEnv) {
  return { ...processEnv, ...fileEnv };
}

export const FIXED_INSTALL_DIR_NAME = 'KelanyFingerprintSync';

/**
 * One fixed install home for every copy, wherever it was unzipped.
 * Live 2026-12-29: several kelany-fingerprint-sync folders each had
 * their own .env + sync.lock, so an old copy kept polling with a
 * rotated/dead token (401 every 30s) while the freshly paired copy
 * was elsewhere. Config, state and the single-instance lock now all
 * live under %LOCALAPPDATA%\KelanyFingerprintSync on Windows.
 */
export function fixedInstallDir(processEnv = process.env) {
  const base = String(processEnv.LOCALAPPDATA || '').trim();
  return base ? path.join(base, FIXED_INSTALL_DIR_NAME) : '';
}

export function resolveConfigDir(here, processEnv = process.env, exists = fs.existsSync) {
  const fixed = fixedInstallDir(processEnv);
  if (fixed && exists(path.join(fixed, '.env'))) return fixed;
  return here;
}

export function globalLockPath(here, processEnv = process.env) {
  const fixed = fixedInstallDir(processEnv);
  return path.join(fixed || here, 'sync.lock');
}

export function isAuthError(err) {
  return Number(err?.status) === 401 || err?.code === 'DEVICE_UNAUTHORIZED';
}

function loadEnv(envPath) {
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !line.trimStart().startsWith('#')) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function parseMinorList(raw, fallback) {
  const list = String(raw || '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return list.length ? list : fallback;
}

// ---------- device client (ISAPI + Digest) ----------

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

function digestHeader(challenge, method, uri, username, password) {
  const get = (k) => (challenge.match(new RegExp(`${k}="([^"]*)"`)) || [])[1] || '';
  const realm = get('realm');
  const nonce = get('nonce');
  const qop = get('qop');
  const opaque = get('opaque');
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const response = qop
    ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop.split(',')[0].trim()}:${ha2}`)
    : md5(`${ha1}:${nonce}:${ha2}`);
  let header =
    `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}"`;
  if (qop) header += `, qop=${qop.split(',')[0].trim()}, nc=${nc}, cnonce="${cnonce}"`;
  if (opaque) header += `, opaque="${opaque}"`;
  return header;
}

async function devicePost(cfg, uri, bodyObj) {
  const url = `http://${cfg.deviceIp}${uri}`;
  const body = JSON.stringify(bodyObj);
  let res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(15000)
  });
  if (res.status === 401) {
    const challenge = res.headers.get('www-authenticate') || '';
    if (!/digest/i.test(challenge)) throw new Error('الجهاز رفض الدخول — راجع اسم المستخدم وكلمة السر');
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: digestHeader(challenge, 'POST', uri, cfg.deviceUser, cfg.devicePass)
      },
      body,
      signal: AbortSignal.timeout(15000)
    });
  }
  if (!res.ok) throw new Error(`الجهاز رد بخطأ (رمز ${res.status}) — راجع بيانات الجهاز وحاول تاني`);
  return await res.json();
}

/** Device-local ISO with offset, e.g. 2026-12-21T08:00:00+02:00. */
function localIso(d) {
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

async function fetchDeviceEvents(cfg, fromDate, toDate) {
  const uri = '/ISAPI/AccessControl/AcsEvent?format=json';
  const searchID = crypto.randomUUID();
  const pageSize = 30; // capability max on DS-K1T-series terminals
  const all = [];
  let position = 0;
  for (let page = 0; page < 200; page += 1) {
    const json = await devicePost(cfg, uri, {
      AcsEventCond: {
        searchID,
        searchResultPosition: position,
        maxResults: pageSize,
        major: 5,
        minor: 0,
        startTime: localIso(fromDate),
        endTime: localIso(toDate)
      }
    });
    const acs = json?.AcsEvent || {};
    const list = Array.isArray(acs.InfoList) ? acs.InfoList : [];
    all.push(...list);
    position += list.length;
    const more = String(acs.responseStatusStrg || '').toUpperCase() === 'MORE';
    if (!more || list.length === 0) break;
  }
  return { AcsEvent: { InfoList: all } };
}

// ---------- Kelany client ----------

async function pushToKelany(cfg, events) {
  const url = `${cfg.kelanyUrl.replace(/\/$/, '')}/api/devices/attendance/events`;
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.deviceToken}`
        },
        body: JSON.stringify({ events }),
        signal: AbortSignal.timeout(20000)
      });
      if (res.status === 401) {
        const err = new Error('كيلاني رفض رمز الجهاز (401) — شغّل setup.bat reconfigure وادخل كود الربط القصير الجديد');
        err.status = 401;
        err.code = 'DEVICE_UNAUTHORIZED';
        throw err;
      }
      if (!res.ok) throw new Error(`كيلاني رد بخطأ (رمز ${res.status}) — هحاول تاني`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      // 401 is definitive (token rotated/dead) — retrying the same
      // token only delays the honest error by 14 seconds.
      if (err && err.status === 401) throw err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
  throw lastErr;
}

// ---------- main loop ----------

async function syncOnce(cfg, statePath) {
  let watermark = null;
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (state.lastEventTime) watermark = new Date(state.lastEventTime);
  } catch { /* first run */ }
  const now = new Date();
  // First run: last 24h, so a test punch from setup is not missed.
  // Later runs: watermark minus 5 minutes overlap (server dedup
  // makes the overlap harmless; it covers clock/paging edges).
  const from = watermark
    ? new Date(watermark.getTime() - 5 * 60000)
    : new Date(now.getTime() - 24 * 3600000);

  const raw = await fetchDeviceEvents(cfg, from, now);
  const { events, ignored, ignoredMinors } = parseAcsEvents(raw, cfg.grantedMinors, cfg.failedMinors);

  let counts = { received: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 };
  // Always push at least one (possibly empty) batch: it authenticates
  // the token and stamps last-seen, so a dead token fails honestly
  // at setup instead of looking successful until the first punch.
  if (!events.length) await pushToKelany(cfg, []);
  for (let i = 0; i < events.length; i += 100) {
    const part = await pushToKelany(cfg, events.slice(i, i + 100));
    for (const k of Object.keys(counts)) counts[k] += Number(part[k] || 0);
  }
  if (events.length) {
    const last = events[events.length - 1].timestamp;
    if (!watermark || new Date(last) > watermark) {
      fs.writeFileSync(statePath, JSON.stringify({ lastEventTime: last }, null, 2));
    }
  }
  const stamp = now.toLocaleTimeString('en-GB');
  console.log(
    `[${stamp}] جهاز: ${events.length} بصمة (${ignored} حدث غير حضور تم تجاهله` +
    `${ignored ? ` ${JSON.stringify(ignoredMinors)}` : ''}) | كيلاني: جديد ${counts.inserted}، ` +
    `مكرر ${counts.duplicates}، غير مرتبط ${counts.unmapped}، فاشل ${counts.failed}`
  );
}

/**
 * Single-instance guard: Desktop icon + Startup shortcut + scheduled
 * task may all fire at logon, but only one copy may poll the device.
 * The lock file holds the running pid; a stale lock (crashed copy)
 * is taken over. Exits 0 when another copy is alive so the scheduled
 * task restart-on-failure does not loop. --once bypasses the lock.
 */
export function acquireSingleInstanceLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      const release = () => { try { fs.unlinkSync(lockPath); } catch { /* gone */ } };
      process.on('exit', release);
      process.on('SIGINT', () => process.exit(0));
      process.on('SIGTERM', () => process.exit(0));
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let pid = 0;
      try { pid = Number(fs.readFileSync(lockPath, 'utf8').trim()); } catch { /* unreadable */ }
      let alive = false;
      if (pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      }
      if (alive) {
        console.log('المزامنة شغالة أصلًا في نافذة تانية — النسخة دي هتقفل عشان ما يحصلش تكرار.');
        process.exit(0);
      }
      try { fs.unlinkSync(lockPath); } catch { /* raced */ }
    }
  }
  return false;
}


/**
 * Short-code pairing (default setup path — no long token to copy).
 *
 * This agent generates an ephemeral ECDH (P-256) keypair, asks
 * Kelany for a 6-digit pairing code and displays it. The manager
 * types the code next to the chosen device in Kelany (attendance
 * devices tab, «ربط بكود قصير»); Kelany regenerates the device
 * token and returns it encrypted to this agent's public key. The
 * plaintext token is written ONLY to the token file setup.ps1
 * asked for (deleted by setup right after reading) — it is never
 * printed to the console.
 */
export async function pairWithKelany(kelanyUrl, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const log = options.log || console.log;
  const pollMs = options.pollMs || 3000;
  const base = String(kelanyUrl || 'https://kelany-v3.vercel.app').replace(/\/$/, '');
  const ecdh = crypto.createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  const startRes = await fetchImpl(`${base}/api/devices/pairing/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicKey: publicKey.toString('base64url') }),
    signal: AbortSignal.timeout(20000)
  });
  const start = await startRes.json().catch(() => ({}));
  if (!startRes.ok || !start.code || !start.pairingId || !start.pollSecret) {
    throw new Error(start.message || 'تعذر بدء الربط مع كيلاني — اتأكد إن النت شغال وجرّب تاني.');
  }
  log('');
  log('==================================================');
  log(`   كود الربط:  ${start.code}`);
  log('==================================================');
  log('افتح كيلاني ← الحضور والانصراف ← أجهزة الحضور،');
  log('واضغط «ربط بكود قصير» جنب جهاز البصمة واكتب الكود ده.');
  log(`الكود صالح ${Math.round((start.expiresInSeconds || 600) / 60)} دقائق — مستني الربط...`);
  const deadline = Date.now() + (Number(start.expiresInSeconds) || 600) * 1000;
  let lastWaitLog = Date.now();
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error('كود الربط انتهى قبل ما يتربط — شغّل الإعداد تاني عشان يطلع كود جديد.');
    }
    await new Promise((r) => setTimeout(r, pollMs));
    let res;
    try {
      res = await fetchImpl(`${base}/api/devices/pairing/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairingId: start.pairingId, pollSecret: start.pollSecret }),
        signal: AbortSignal.timeout(20000)
      });
    } catch {
      continue; // transient network drop: keep waiting until expiry
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.status === 'pending') {
      if (Date.now() - lastWaitLog >= 30000) {
        lastWaitLog = Date.now();
        log('لسه مستني إدخال الكود في كيلاني...');
      }
      continue;
    }
    if (res.ok && body.status === 'approved' && body.encryptedToken && body.serverPublicKey) {
      const shared = ecdh.computeSecret(Buffer.from(String(body.serverPublicKey), 'base64url'));
      const key = crypto.createHash('sha256').update(shared).digest();
      const payload = JSON.parse(String(body.encryptedToken));
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(payload.tag, 'base64url'));
      const token = Buffer.concat([
        decipher.update(Buffer.from(payload.data, 'base64url')),
        decipher.final()
      ]).toString('utf8');
      if (!isValidDeviceToken(token)) {
        throw new Error('الربط وصل بس الإعدادات مش سليمة — شغّل الإعداد تاني عشان يطلع كود جديد.');
      }
      // Prove the delivered token actually authenticates BEFORE
      // setup saves it and declares success (live 2026-12-29:
      // pairing said success, then sync 401 forever). An empty
      // events batch is the authenticated heartbeat.
      const verifyRes = await fetchImpl(`${base}/api/devices/attendance/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ events: [] }),
        signal: AbortSignal.timeout(20000)
      }).catch(() => null);
      if (!verifyRes || !verifyRes.ok) {
        const err = new Error('الربط وصل بس كيلاني رفض الرمز — هنعيد الربط بكود جديد لوحدنا.');
        err.code = 'PAIR_VERIFY_FAILED';
        throw err;
      }
      log(`تم الربط بنجاح${body.deviceName ? ` مع «${body.deviceName}»` : ''} — الإعدادات وصلت واتأكدنا إنها شغالة.`);
      return token;
    }
    throw new Error(body.message || 'الربط ما كملش — شغّل الإعداد تاني عشان يطلع كود جديد.');
  }
}

async function runPairingMode() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const configDir = resolveConfigDir(here);
  const env = mergeConfig(loadEnv(path.join(configDir, '.env')), process.env);
  const kelanyUrl = env.KELANY_URL || 'https://kelany-v3.vercel.app';
  const tokenFileArg = process.argv.indexOf('--token-file');
  const tokenFile = tokenFileArg >= 0 ? process.argv[tokenFileArg + 1] : '';
  if (!tokenFile) {
    console.error('وضع الربط محتاج --token-file من setup.bat — شغّل setup.bat بدل التشغيل اليدوي.');
    process.exit(1);
  }
  try {
    let token;
    try {
      token = await pairWithKelany(kelanyUrl);
    } catch (err) {
      if (!err || err.code !== 'PAIR_VERIFY_FAILED') throw err;
      // System-side hiccup, not the manager's steps: re-pair once
      // automatically with a fresh code instead of sending him
      // back through setup or long-token copying.
      console.log('حصلت مشكلة في الربط من ناحية النظام — هنطلع كود ربط جديد، اكتبه في كيلاني زي اللي قبله بالضبط.');
      token = await pairWithKelany(kelanyUrl);
    }
    fs.writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error(arabicErrorMessage(err));
    process.exit(1);
  }
}

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const configDir = resolveConfigDir(here);
  const env = mergeConfig(loadEnv(path.join(configDir, '.env')), process.env);
  const cfg = {
    deviceIp: env.DEVICE_IP || '',
    deviceUser: env.DEVICE_USER || 'admin',
    devicePass: env.DEVICE_PASS || '',
    kelanyUrl: env.KELANY_URL || 'https://kelany-v3.vercel.app',
    deviceToken: env.DEVICE_TOKEN || '',
    pollSeconds: Math.max(10, Number(env.POLL_SECONDS || 30)),
    grantedMinors: parseMinorList(env.GRANTED_MINORS, DEFAULT_GRANTED_MINORS),
    failedMinors: parseMinorList(env.FAILED_MINORS, DEFAULT_FAILED_MINORS)
  };
  const missing = [
    ['DEVICE_IP', cfg.deviceIp],
    ['DEVICE_PASS', cfg.devicePass],
    ['DEVICE_TOKEN', cfg.deviceToken]
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`ناقص في ملف .env: ${missing.join('، ')} — انسخ .env.example إلى .env واملأه (شوف README.md)`);
    process.exit(1);
  }
  if (!isValidDeviceToken(cfg.deviceToken)) {
    console.error(`رمز الجهاز في .env ناقص أو مش مظبوط: وصل ${String(cfg.deviceToken).trim().length} حرف والمفروض 48 حرف بالضبط ويبدأ بـ kdev_ — غالبًا اللصق اتقص. جدّد الرمز من كيلاني وانسخه وشغّل setup.bat reconfigure.`);
    process.exit(1);
  }
  if (process.argv.includes('--verify-auth')) {
    await pushToKelany(cfg, []);
    console.log('كيلاني: المصادقة ناجحة — رمز الجهاز شغال.');
    return;
  }
  const statePath = path.join(configDir, 'state.json');
  const once = process.argv.includes('--once');
  if (!once) {
    const lockPath = globalLockPath(here);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    acquireSingleInstanceLock(lockPath);
  }
  console.log(`وكيل مزامنة جهاز البصمة بدأ — كل ${cfg.pollSeconds} ثانية. للإيقاف: Ctrl+C`);
  for (;;) {
    try {
      await syncOnce(cfg, statePath);
    } catch (err) {
      console.error(`[${new Date().toLocaleTimeString('en-GB')}] خطأ: ${arabicErrorMessage(err)}${isAuthError(err) ? ' — المزامنة وقفت عشان ما تفضلش تحاول برمز مرفوض. شغّل setup.bat مرة واحدة.' : ` — هحاول تاني بعد ${cfg.pollSeconds} ثانية`}`);
      if (isAuthError(err)) process.exit(2);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--pair')) runPairingMode();
  else main();
}
