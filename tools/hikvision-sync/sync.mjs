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
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Error codes whose Arabic message was authored here (Modern Standard
 * Arabic, specific) and may pass through verbatim. Any other error —
 * a raw OS/network exception or a server-supplied message — is never
 * shown as-is: it is translated below to a specific Arabic reason,
 * and its original code is kept only in status/diagnostic logs. */
const OWN_ARABIC_ERROR_CODES = new Set([
  'DEVICE_AUTH', 'DEVICE_LOCKED', 'DEVICE_HTTP', 'DEVICE_HTTP_CLOSED',
  'DEVICE_TIMEOUT', 'DEVICE_UNREACHABLE', 'DEVICE_SDK', 'DEVICE_SDK_MISSING',
  'DEVICE_UNAUTHORIZED', 'KELANY_TIMEOUT', 'KELANY_HTTP', 'PAIR_VERIFY_FAILED',
  'PAIRING'
]);

export function arabicErrorMessage(err) {
  const msg = String(err?.message || '');
  if (/[\u0600-\u06FF]/.test(msg) && OWN_ARABIC_ERROR_CODES.has(String(err?.code || ''))) {
    return msg;
  }
  const raw = String(err?.cause?.code || err?.causeCode || err?.code || err?.name || '');
  const hay = raw + ' ' + msg;
  const status = Number(err?.status) || 0;
  if (/TimeoutError|AbortError|ETIMEDOUT|timed out/i.test(hay)) {
    return 'انتهت مهلة الاتصال؛ لم يستجب الجهاز أو كيلاني في الوقت المحدد، وستُعاد المحاولة تلقائيًا.';
  }
  if (/ECONNREFUSED/i.test(hay)) {
    return 'رُفض الاتصال؛ تأكد من أن الجهاز يعمل، وأن عنوانه صحيح، وأن الحاسوب والجهاز على الشبكة نفسها.';
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(hay)) {
    return 'تعذر العثور على العنوان المطلوب؛ تأكد من عمل الإنترنت ومن صحة عنوان كيلاني.';
  }
  if (/EHOSTUNREACH|ENETUNREACH/i.test(hay)) {
    return 'تعذر الوصول إلى الشبكة المطلوبة؛ تأكد من اتصال الحاسوب بالشبكة والإنترنت، وستُعاد المحاولة تلقائيًا.';
  }
  if (/ECONNRESET|EPIPE|UND_ERR_SOCKET|socket hang up/i.test(hay)) {
    return 'انقطع الاتصال أثناء تبادل البيانات؛ تأكد من الشبكة والإنترنت، وستُعاد المحاولة تلقائيًا.';
  }
  if (/CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS/i.test(hay)) {
    return 'تعذر التحقق من شهادة الاتصال الآمن؛ ستُعاد المحاولة تلقائيًا، وإذا استمرت المشكلة فراجع إعدادات الجهاز.';
  }

  if (/EADDRINUSE|address already in use/i.test(hay)) {
    return 'المنفذ اللازم لمستقبل البصمات مشغول ببرنامج آخر؛ ستستمر قراءة المتأخرات، وأغلق البرنامج الذي يستخدم المنفذ ثم أعد تشغيل المزامنة.';
  }
  if (/EADDRNOTAVAIL/i.test(hay)) {
    return 'عنوان الشبكة المطلوب لمستقبل البصمات غير متاح على هذا الحاسوب؛ ستستمر قراءة المتأخرات وستُعاد المحاولة تلقائيًا.';
  }
  if (/EBUSY|sharing violation|file.*locked/i.test(hay)) {
    return 'تعذر حفظ بيانات المزامنة لأن ملفًا لازمًا قيد الاستخدام في عملية أخرى؛ ستُعاد المحاولة تلقائيًا.';
  }
  if (/EROFS|read-only file system/i.test(hay)) {
    return 'تعذر حفظ بيانات المزامنة لأن مجلد التثبيت للقراءة فقط؛ أعد تشغيل setup.bat من مجلد مفكوك كامل.';
  }
  if (/EMFILE|ENFILE/i.test(hay)) {
    return 'بلغ برنامج المزامنة حد الملفات أو الاتصالات المفتوحة؛ ستجري إعادة تشغيله تلقائيًا وستستمر قراءة المتأخرات.';
  }
  if (/firewall|antivirus|defender|blocked by.*security/i.test(hay)) {
    return 'منع جدار الحماية أو مضاد الفيروسات برنامج المزامنة من الاتصال أو من فتح منفذ الاستقبال؛ اسمح لبرنامج المزامنة في إعدادات الأمان.';
  }
  if (/executionpolicy|running scripts is disabled|not digitally signed/i.test(hay)) {
    return 'منعت سياسة تنفيذ PowerShell تشغيل جسر المزامنة؛ ستستمر قراءة المتأخرات عبر الطرق البديلة.';
  }
  if (/DEVICE_SDK_MISSING|hcnetSDK.*not found|dll.*not found/i.test(hay)) {
    return 'لم تُعثر على مكتبة SDK الخاصة بهيكفيجن على هذا الحاسوب؛ ستستمر المحاولة عبر HTTPS وHTTP وقراءة المتأخرات.';
  }
  if (/ISUP.*(missing|not found|unavailable|library)|HCEHome|HCISUP/i.test(hay)) {
    return 'مكتبة مستقبل ISUP غير مثبتة أو غير جاهزة على هذا الحاسوب؛ سيعمل دفع HTTP الفوري مع قراءة المتأخرات.';
  }
  if (/EACCES|EPERM/i.test(hay)) {
    return 'رفض نظام التشغيل منح الإذن اللازم؛ قد يكون مضاد الفيروسات أو إعدادات الأمان مانعًا للبرنامج.';
  }
  if (/ENOSPC/i.test(hay)) {
    return 'لا توجد مساحة كافية على القرص لحفظ بيانات المزامنة؛ حرّر مساحة ثم أعد تشغيل البرنامج.';
  }
  if (/ENOENT|ENOTDIR/i.test(hay)) {
    return 'لم يُعثر على ملف مطلوب لتشغيل المزامنة؛ قد تكون الحزمة ناقصة، فأعد تنزيلها وفكّ ضغطها كاملة.';
  }
  if (/EISDIR/i.test(hay)) {
    return 'تعذر حفظ بيانات المزامنة لأن المسار المطلوب مجلد وليس ملفًا؛ أعد تشغيل setup.bat لإصلاح الإعدادات.';
  }
  if (/SyntaxError|Unexpected token|not valid JSON/i.test(hay)) {
    return 'وصلت بيانات غير مفهومة أثناء المزامنة؛ ستُعاد المحاولة تلقائيًا دون فقدان البصمات المحفوظة على الجهاز.';
  }
  if (status === 401 || status === 403) {
    return 'رفض كيلاني رمز الجهاز؛ يلزم إنشاء ربط جديد بكود قصير.';
  }
  if (status === 404) {
    return 'لم يعثر كيلاني على الخدمة المطلوبة؛ ستُعاد المحاولة تلقائيًا.';
  }
  if (status === 429) {
    return 'كيلاني مشغول مؤقتًا بسبب كثرة الطلبات؛ ستُعاد المحاولة تلقائيًا بعد قليل.';
  }
  if (status >= 500) {
    return 'حدث خطأ مؤقت في خدمة كيلاني؛ ستُعاد المحاولة تلقائيًا دون فقدان البصمات المحفوظة على الجهاز.';
  }
  if (status > 0) {
    return `رفض كيلاني الطلب (الرمز ${status})؛ ستُعاد المحاولة تلقائيًا.`;
  }
  if (/fetch failed/i.test(msg)) {
    return 'فشل الاتصال؛ تأكد من أن الجهاز يعمل، وأن الحاسوب والجهاز على الشبكة نفسها، وأن الإنترنت يعمل.';
  }
  return 'حدث خطأ غير متوقع أثناء المزامنة؛ ستُعاد المحاولة تلقائيًا دون فقدان البصمات المحفوظة على الجهاز.';
}

export function diagnosticCode(err, context = '') {
  const message = arabicErrorMessage(err);
  const probe = `${context} ${message} ${err?.code || ''}`;
  let kind = 'GEN';
  if (/EBUSY/.test(probe)) kind = 'LOCK';
  else if (/ENOENT|ENOTDIR/.test(probe)) kind = 'FILE';
  else if (/ENOSPC/.test(probe)) kind = 'DISK';
  else if (/EACCES|EPERM/.test(probe)) kind = 'PERM';
  else if (/EADDRINUSE/.test(probe)) kind = 'PORT';
  else if (/جدار الحماية|مضاد الفيروسات/.test(probe)) kind = 'FIRE';
  else if (/منفذ/.test(probe)) kind = 'PORT';
  else if (/PowerShell/.test(probe)) kind = 'PS';
  else if (/ISUP/.test(probe)) kind = 'ISUP';
  else if (/دفع|مستقبل البصمات/.test(probe)) kind = 'PUSH';
  else if (/SDK/.test(probe)) kind = 'SDK';
  else if (/كلمة السر|المصادقة|قفل|رمز الجهاز|401|403/.test(probe)) kind = 'AUTH';
  else if (/ملف|مجلد|غير موجود|ناقصة/.test(probe)) kind = 'FILE';
  else if (/إذن|صلاحية/.test(probe)) kind = 'PERM';
  else if (/قيد الاستخدام/.test(probe)) kind = 'LOCK';
  else if (/مساحة|القرص/.test(probe)) kind = 'DISK';
  else if (/شهادة|HTTPS/.test(probe)) kind = 'CERT';
  else if (/بيانات غير مفهومة/.test(probe)) kind = 'DATA';
  else if (/شبكة|اتصال|مهلة|كيلاني|الجهاز/.test(probe)) kind = 'NET';
  const hash = crypto.createHash('sha256').update(probe).digest('hex').slice(0, 4).toUpperCase();
  return `KFP-${kind}-${hash}`;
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

export const SYNC_VERSION = '2026-12-31.1';
export const DEFAULT_KELANY_URL = 'https://kelany-v3.vercel.app';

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
  const rawList = json?.AcsEvent?.InfoList;
  // Some firmware serialises a single match as an object, not a list.
  const list = Array.isArray(rawList) ? rawList : (rawList && typeof rawList === 'object' ? [rawList] : null);
  const events = [];
  const ignoredMinors = {};
  let ignored = 0;
  if (!list) return { events, ignored, ignoredMinors };
  for (const info of list) {
    const major = Number(info?.major);
    const minor = Number(info?.minor);
    const personId = String(info?.employeeNoString ?? info?.employeeNo ?? info?.personId ?? '').trim();
    // Device clocks variously emit ISO with offset, naive ISO, or a
    // space separator; normalise the separator before parsing.
    const time = String(info?.time ?? '').trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, '$1T$2');
    const verifyMode = authTypeOf(info);
    const isFailed = major === 5 && failed.has(minor);
    // Firmware minor codes vary; a person event whose own verify
    // mode is fingerprint/face/card/pin is a granted punch even if
    // its minor is not in the known list. Door/alarm events carry
    // no person verify mode and stay ignored.
    const isGranted = major === 5 && !isFailed
      && (granted.has(minor) || ['fingerprint', 'face', 'card', 'pin'].includes(verifyMode));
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
  const home = String(processEnv.KELANY_SYNC_HOME || '').trim();
  if (home) return home;
  const base = String(processEnv.LOCALAPPDATA || processEnv.USERPROFILE || processEnv.TEMP || '').trim();
  return base ? path.join(base, FIXED_INSTALL_DIR_NAME) : '';
}

export function decodeB64Config(env) {
  const out = { ...env };
  for (const [b64Key, key] of [['DEVICE_PASS_B64', 'DEVICE_PASS'], ['DEVICE_USER_B64', 'DEVICE_USER']]) {
    if (out[b64Key]) {
      try { out[key] = Buffer.from(String(out[b64Key]), 'base64').toString('utf8'); } catch { /* keep plain */ }
    }
  }
  return out;
}

export function normalizeKelanyUrl(raw) {
  const value = String(raw || '').trim().replace(/\/$/, '');
  if (value === DEFAULT_KELANY_URL) return value;
  // Local test servers only; a stray old-system URL never wins.
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(value)) return value;
  return DEFAULT_KELANY_URL;
}

export function subnetHosts(ip) {
  const parts = String(ip || '').trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return [];
  const hosts = [];
  for (let i = 1; i <= 254; i += 1) {
    if (i === parts[3]) continue;
    hosts.push(`${parts[0]}.${parts[1]}.${parts[2]}.${i}`);
  }
  return hosts;
}

export function isHikvisionResponse(status, headers, bodyText) {
  const auth = String(headers?.get?.('www-authenticate') || headers?.['www-authenticate'] || '');
  const server = String(headers?.get?.('server') || headers?.server || '');
  const body = String(bodyText || '');
  // Real Hikvision firmware does not always say "Hikvision": the
  // DS-K1T family can answer realm="IP Camera", Server: App-webs/,
  // a <userCheck> document, or "Document Error: Unauthorized".
  // The old check missed those, so a live terminal at the saved IP
  // was reported as "not answering" and the password box never
  // appeared after Muhammad reset the device password in SADP.
  if (/hikvision|isapi|acsEvent|app-webs|dnvrs-webs|hikvision-webs|userCheck|Document Error:\s*Unauthorized|std-cgi\.com|isapi\.org/i.test(server + body)) return true;
  return status === 401 && /digest/i.test(auth) &&
    /hikvision|isapi|ip camera|access terminal|app-webs|dnvrs-webs/i.test(auth + server + body);
}

export function isDigestAuthChallenge(status, headers) {
  const auth = String(headers?.get?.('www-authenticate') || headers?.['www-authenticate'] || '');
  return Number(status) === 401 && /digest/i.test(auth);
}

export function classifyNetworkError(err) {
  const code = String(err?.cause?.code || err?.causeCode || err?.code || err?.name || '');
  const msg = String(err?.message || '');
  if (/KELANY_TIMEOUT|TimeoutError|AbortError|ETIMEDOUT|timed out/i.test(code + ' ' + msg)) return 'timeout';
  if (/ECONNREFUSED/i.test(code + ' ' + msg)) return 'refused';
  if (/EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN/i.test(code + ' ' + msg)) return 'unreachable';
  if (/ECONNRESET|EPIPE|UND_ERR_SOCKET/i.test(code + ' ' + msg)) return 'reset';
  return 'network';
}

export function updateEnvValues(envPath, values) {
  try {
    let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    for (const [key, value] of Object.entries(values || {})) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key) || value === undefined || value === null) continue;
      const line = `${key}=${String(value).replace(/[\r\n]/g, '')}`;
      const pattern = new RegExp(`^${key}=.*$`, 'm');
      if (pattern.test(text)) text = text.replace(pattern, line);
      else text += `${text.endsWith('\n') || !text ? '' : '\n'}${line}\n`;
    }
    const tmp = envPath + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, envPath);
    return true;
  } catch { return false; }
}

export function updateEnvIp(envPath, newIp) {
  return updateEnvValues(envPath, { DEVICE_IP: newIp });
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

/** Atomic status snapshot for the tray icon (no secrets, counts only). */
export function writeSyncStatus(statusPath, patch) {
  if (!statusPath) return;
  const tmp = statusPath + '.tmp-' + process.pid;
  try {
    let prev = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prev = parsed;
    } catch { /* first status */ }
    const cleanPatch = Object.fromEntries(
      Object.entries(patch || {}).filter(([, value]) => value !== undefined)
    );
    const next = { ...prev, ...cleanPatch, version: SYNC_VERSION, updatedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    try { fs.renameSync(tmp, statusPath); }
    catch { fs.copyFileSync(tmp, statusPath); fs.rmSync(tmp, { force: true }); }
  } catch {
    // Status is only for the tray icon; never let it kill sync or
    // mask the real sync error.
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Hard-deadline JSON request. Live 2026-12-29: setup sat silent at
 * the pairing step with no code and no error. AbortSignal.timeout
 * alone did not surface a failure on that PC (hung connect/body),
 * so the whole fetch+body read races a hard timer, the abort is
 * fired, and the caller retries a bounded number of times with an
 * explicit Arabic step message instead of hanging forever.
 */
export async function requestJsonWithDeadline(fetchImpl, url, options = {}, timeoutMs = 8000, labelAr = 'طلب الشبكة') {
  const controller = new AbortController();
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { controller.abort(); } catch { /* already settled */ }
      const err = new Error(`انتهت مهلة ${labelAr}؛ لم يستجب كيلاني خلال ${Math.round(timeoutMs / 1000)} ثانية.`);
      err.code = 'KELANY_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });
  const work = (async () => {
    const res = await fetchImpl(url, { ...options, signal: controller.signal });
    let body = {};
    if (typeof res.text === 'function') {
      const text = await res.text();
      try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
    } else if (typeof res.json === 'function') {
      body = await res.json().catch(() => ({}));
    }
    return { res, body };
  })();
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  const algorithm = (challenge.match(/algorithm=([A-Za-z0-9-]+)/) || [])[1] || 'MD5';
  const hash = (s) => crypto.createHash(/sha-?256/i.test(algorithm) ? 'sha256' : 'md5').update(s).digest('hex');
  let ha1 = hash(`${username}:${realm}:${password}`);
  if (/-sess$/i.test(algorithm)) {
    const sessCnonce = crypto.randomBytes(8).toString('hex');
    ha1 = hash(`${ha1}:${nonce}:${sessCnonce}`);
  }
  const ha2 = hash(`${method}:${uri}`);
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const response = qop
    ? hash(`${ha1}:${nonce}:${nc}:${cnonce}:${qop.split(',')[0].trim()}:${ha2}`)
    : hash(`${ha1}:${nonce}:${ha2}`);
  let header =
    `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}", algorithm=${algorithm}`;
  if (qop) header += `, qop=${qop.split(',')[0].trim()}, nc=${nc}, cnonce="${cnonce}"`;
  if (opaque) header += `, opaque="${opaque}"`;
  return header;
}

function splitDeviceAddress(raw) {
  const value = String(raw || '').trim();
  const match = value.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/);
  return { host: match ? match[1] : value, httpPort: match?.[2] ? Number(match[2]) : 80 };
}

export function deviceEndpoint(cfg = {}) {
  const { host, httpPort } = splitDeviceAddress(cfg.deviceIp);
  const transport = String(cfg.deviceTransport || '').trim().toLowerCase();
  const scheme = transport === 'https' || String(cfg.deviceScheme || '').toLowerCase() === 'https'
    ? 'https' : 'http';
  const configuredPort = Number(cfg.devicePort || 0);
  const port = configuredPort > 0
    ? configuredPort
    : (scheme === 'https' && httpPort === 80 ? 443 : httpPort);
  return { host, scheme, port, transport: transport || scheme };
}

export function sdkDllCandidates(cfg = {}, processEnv = process.env) {
  const candidates = [];
  if (cfg.sdkDllPath) candidates.push(String(cfg.sdkDllPath));
  const roots = [
    processEnv['ProgramFiles(x86)'], processEnv.ProgramFiles,
    'C:\\Program Files (x86)', 'C:\\Program Files'
  ].filter(Boolean);
  for (const root of roots) {
    candidates.push(
      path.join(root, 'SADP', 'SADP', 'HCNetSDK.dll'),
      path.join(root, 'SADP', 'HCNetSDK.dll'),
      path.join(root, 'iVMS-4200', 'iVMS-4200', 'HCNetSDK.dll'),
      path.join(root, 'iVMS-4200', 'HCNetSDK.dll')
    );
  }
  return [...new Set(candidates)];
}

export function findSdkDll(cfg = {}, exists = fs.existsSync, processEnv = process.env) {
  return sdkDllCandidates(cfg, processEnv).find((candidate) => {
    try { return exists(candidate); } catch { return false; }
  }) || '';
}

function sdkBridgeError(messageAr, code = 'DEVICE_SDK', errorCode = 0, kind = 'sdk') {
  const err = new Error(messageAr);
  err.code = code;
  err.kind = kind;
  err.sdkErrorCode = Number(errorCode) || 0;
  return err;
}

/**
 * SDK 8000 fallback through the HCNetSDK.dll already installed with
 * SADP/iVMS on the reception PC. A 32-bit PowerShell child P/Invokes
 * NET_DVR_Login_V30 + NET_DVR_STDXMLConfig, tunnelling the same ISAPI
 * AcsEvent request over Hikvision's private SDK port when HTTP and
 * HTTPS are both disabled/hung. Credentials travel on stdin only,
 * never on a command line or in logs. We do not redistribute
 * Hikvision's DLL.
 */
export async function runSdkBridge(cfg, requests, options = {}) {
  if (typeof options.sdkBridgeImpl === 'function') {
    return options.sdkBridgeImpl(cfg, requests);
  }
  const dllPath = options.sdkDllPath || findSdkDll(cfg);
  if (!dllPath) {
    throw sdkBridgeError(
      'لا تستجيب خدمتا HTTP وHTTPS، ومكتبة هيكفيجن SDK غير موجودة على هذا الحاسوب. ثبّت برنامج SADP الرسمي مرة واحدة، وسيكمل المثبّت تلقائيًا.',
      'DEVICE_SDK_MISSING', 0, 'sdk-missing'
    );
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bridgePath = cfg.sdkBridgePath || path.join(here, 'sdk-bridge.ps1');
  if (!fs.existsSync(bridgePath)) {
    throw sdkBridgeError('ملف جسر SDK مفقود من حزمة المزامنة؛ أعد تنزيل الحزمة وفكّ ضغطها كاملة.', 'DEVICE_SDK_MISSING', 0, 'sdk-missing');
  }
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const ps32 = path.join(systemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const powershell = fs.existsSync(ps32) ? ps32 : 'powershell.exe';
  const { host } = splitDeviceAddress(cfg.deviceIp);
  const input = JSON.stringify({
    dllPath,
    host,
    port: Number(cfg.sdkPort || 8000),
    user: cfg.deviceUser || 'admin',
    pass: cfg.devicePass || '',
    requests
  });
  const timeoutMs = options.timeoutMs || 25000;
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', bridgePath
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* already gone */ }
      reject(sdkBridgeError('انتهت مهلة قراءة جهاز البصمة عبر منفذ SDK 8000؛ ستُعاد المحاولة تلقائيًا.', 'DEVICE_TIMEOUT', 0, 'timeout'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 4 * 1024 * 1024) {
        try { child.kill(); } catch { /* oversized */ }
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const spawnCode = String(err?.code || '');
      reject(sdkBridgeError(
        spawnCode === 'ENOENT'
          ? 'لم يُعثر على مشغّل جسر SDK في نظام ويندوز؛ قد تكون ملفات النظام أو حزمة المزامنة ناقصة.'
          : 'تعذر تشغيل جسر SDK في نظام ويندوز؛ قد يكون مضاد الفيروسات أو إعدادات الأمان مانعًا له.',
        'DEVICE_SDK', 0, 'sdk'
      ));
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && typeof parsed === 'object') {
            resolve({ ...parsed, dllPath });
            return;
          }
        } catch { /* keep looking for the JSON line */ }
      }
      reject(sdkBridgeError(
        'لم يُرجع جسر SDK نتيجة مفهومة من جهاز البصمة؛ قد يكون مضاد الفيروسات قد أوقفه أو أن مكتبة SDK غير متوافقة.',
        'DEVICE_SDK', 0, 'sdk'
      ));
    });
    child.stdin.end(input);
  });
}

export async function sdkDeviceRequest(cfg, method, uri, bodyObj, options = {}) {
  const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
  const out = await runSdkBridge(cfg, [{ method, uri, body }], options);
  if (!out?.ok) {
    const sdkCode = Number(out?.errorCode) || 0;
    const statusText = String(out?.statusText || out?.message || '');
    if (out?.stage === 'login' && (sdkCode === 1 || /password|user.*name|invalid user|كلمة السر/i.test(statusText))) {
      throw sdkBridgeError(
        'الجهاز رفض الدخول عبر منفذ SDK 8000 لأن كلمة السر المحفوظة غير صحيحة؛ أدخل كلمة السر الجديدة مرة واحدة.',
        'DEVICE_AUTH', sdkCode, 'auth'
      );
    }
    if (/lock|مغلق|قفل/i.test(statusText) || sdkCode === 153 || sdkCode === 154) {
      throw sdkBridgeError(
        'الجهاز رفض الدخول مؤقتًا عبر منفذ SDK 8000 بعد محاولات غير صحيحة متكررة؛ انتظر قليلًا ثم أدخل كلمة السر الجديدة.',
        'DEVICE_LOCKED', sdkCode, 'locked'
      );
    }
    throw sdkBridgeError(
      `لم يكمل جهاز البصمة قراءة البصمات عبر منفذ SDK 8000${sdkCode ? ` (رمز هيكفيجن ${sdkCode})` : ''}؛ ستُعاد المحاولة تلقائيًا.`,
      out?.stage === 'login' ? 'DEVICE_UNREACHABLE' : 'DEVICE_SDK',
      sdkCode,
      out?.stage === 'login' ? 'unreachable' : 'sdk'
    );
  }
  const first = Array.isArray(out.results) ? out.results[0] : null;
  if (!first?.ok) {
    const sdkCode = Number(first?.errorCode) || 0;
    throw sdkBridgeError(
      `جهاز البصمة رفض طلب قراءة البصمات عبر SDK 8000${sdkCode ? ` (رمز هيكفيجن ${sdkCode})` : ''}.`,
      'DEVICE_SDK', sdkCode, 'sdk'
    );
  }
  const text = String(first.body || '');
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {}; }
  return {
    res: { status: 200, ok: true, headers: { get: () => '' } },
    text,
    parsed,
    url: `sdk://${splitDeviceAddress(cfg.deviceIp).host}:8000${uri}`,
    host: splitDeviceAddress(cfg.deviceIp).host,
    httpPort: 8000,
    transport: 'sdk'
  };
}

export function tcpProbe(host, port, timeoutMs = 2500, connectImpl = net.connect) {
  return new Promise((resolve) => {
    let settled = false;
    let socket;
    const done = (result) => {
      if (settled) return;
      settled = true;
      try { socket?.destroy(); } catch { /* already closed */ }
      resolve({ host, port, ...result });
    };
    try {
      socket = connectImpl({ host, port });
    } catch (err) {
      done({ open: false, kind: classifyNetworkError(err), code: String(err?.code || '') });
      return;
    }
    socket.setTimeout?.(timeoutMs);
    socket.once('connect', () => done({ open: true, kind: 'open', code: '' }));
    socket.once('timeout', () => done({ open: false, kind: 'timeout', code: 'ETIMEDOUT' }));
    socket.once('error', (err) => done({
      open: false,
      kind: classifyNetworkError(err),
      code: String(err?.code || '')
    }));
  });
}

function deviceNetworkError(err, uri) {
  const kind = classifyNetworkError(err);
  const rawCode = String(err?.cause?.code || err?.code || '');
  const wrapped = new Error(
    rawCode === 'DEVICE_HTTP'
      ? 'أرسل جهاز البصمة ردًا أكبر من الحد المسموح به؛ ستُعاد المحاولة تلقائيًا.'
      : /CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS/i.test(rawCode)
        ? 'تعذر التحقق من شهادة الاتصال الآمن بجهاز البصمة؛ ستُعاد المحاولة تلقائيًا.'
        : kind === 'timeout'
          ? 'انتهت مهلة اتصال جهاز البصمة؛ لم يستجب الجهاز لخدمة الويب ISAPI في الوقت المحدد.'
          : kind === 'refused'
            ? 'رفض جهاز البصمة اتصال الويب ISAPI؛ الخدمة مغلقة أو المنفذ غير مفتوح، وليس هذا رفضًا لكلمة السر.'
            : 'تعذر الوصول إلى جهاز البصمة على الشبكة؛ تأكد من أن الحاسوب والجهاز على الشبكة نفسها.'
  );
  wrapped.code = kind === 'timeout' ? 'DEVICE_TIMEOUT' : kind === 'refused' ? 'DEVICE_HTTP_CLOSED' : 'DEVICE_UNREACHABLE';
  wrapped.kind = kind;
  wrapped.causeCode = String(err?.cause?.code || err?.code || '');
  wrapped.uri = uri;
  return wrapped;
}

function nativeDeviceRequest(cfg, method, uri, bodyText, headers, timeoutMs) {
  const { host, scheme, port } = deviceEndpoint(cfg);
  const transport = scheme === 'https' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request({
      host,
      port,
      path: uri,
      method,
      headers: {
        ...headers,
        ...(bodyText !== undefined ? { 'Content-Length': Buffer.byteLength(bodyText) } : {})
      },
      // The terminal is on the hotel LAN and normally presents a
      // self-signed certificate. Digest credentials still protect
      // the request; refusing the cert would make HTTPS fallback
      // useless exactly when HTTP has been disabled.
      rejectUnauthorized: false,
      servername: host
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          req.destroy(Object.assign(new Error('أرسل جهاز البصمة ردًا أكبر من الحد المسموح به.'), { code: 'DEVICE_HTTP' }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const lower = Object.fromEntries(
          Object.entries(res.headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v || '')])
        );
        resolve({
          res: {
            status: res.statusCode || 0,
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            headers: { get: (name) => lower[String(name).toLowerCase()] || '' }
          },
          text
        });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('انتهت مهلة طلب جهاز البصمة.'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
    if (bodyText !== undefined) req.write(bodyText);
    req.end();
  });
}

async function rawDeviceRequest(cfg, method, uri, bodyObj, options = {}) {
  const timeoutMs = options.timeoutMs || 8000;
  const { host, scheme, port } = deviceEndpoint(cfg);
  const authority = (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443)
    ? host : `${host}:${port}`;
  const url = `${scheme}://${authority}${uri}`;
  const headers = { ...(options.headers || {}) };
  let body;
  if (options.rawBody !== undefined) {
    headers['Content-Type'] = options.contentType || 'application/xml';
    body = String(options.rawBody);
  } else if (bodyObj !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(bodyObj);
  }
  try {
    let out;
    if (options.fetchImpl) {
      const controller = new AbortController();
      let timer = null;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { controller.abort(); } catch { /* settled */ }
          reject(Object.assign(new Error('انتهت مهلة طلب جهاز البصمة.'), { code: 'ETIMEDOUT' }));
        }, timeoutMs);
      });
      try {
        out = await Promise.race([
          (async () => {
            const res = await options.fetchImpl(url, { method, headers, body, signal: controller.signal });
            const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
            return { res, text };
          })(),
          deadline
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      out = await nativeDeviceRequest(cfg, method, uri, body, headers, timeoutMs);
    }
    let parsed = {};
    try { parsed = out.text ? JSON.parse(out.text) : {}; } catch { parsed = {}; }
    return { ...out, parsed, url, host, httpPort: port, scheme, transport: scheme };
  } catch (err) {
    throw deviceNetworkError(err, uri);
  }
}

function authErrorFromResponse(out, uri) {
  const locked = /<lockStatus>\s*locked\s*<\/lockStatus>|"lockStatus"\s*:\s*"locked"/i.test(out.text || '');
  const unlockMatch = String(out.text || '').match(/<unlockTime>\s*(\d+)\s*<\/unlockTime>|"unlockTime"\s*:\s*(\d+)/i);
  const err = new Error(locked
    ? `الجهاز رفض الدخول مؤقتًا بعد محاولات غير صحيحة متكررة${unlockMatch ? `؛ انتظر ${unlockMatch[1] || unlockMatch[2]} ثانية` : '؛ انتظر قليلًا'} ثم أدخل كلمة السر الجديدة.`
    : 'الجهاز رفض الدخول؛ راجع اسم المستخدم وكلمة السر.');
  err.code = locked ? 'DEVICE_LOCKED' : 'DEVICE_AUTH';
  err.kind = locked ? 'locked' : 'auth';
  err.status = out.res.status;
  err.uri = uri;
  return err;
}

/**
 * One authenticated ISAPI request. A 401 Digest challenge proves the
 * terminal IS reachable; it must never be flattened into
 * "unreachable". A stale nonce is retried once with the fresh
 * challenge, then a second 401 is a real credential refusal.
 */
export async function deviceRequest(cfg, method, uri, bodyObj, options = {}) {
  if (String(cfg.deviceTransport || '').toLowerCase() === 'sdk' && !options.fetchImpl) {
    return sdkDeviceRequest(cfg, method, uri, bodyObj, options);
  }
  // The timeout is a budget for the whole authenticated request,
  // not for each Digest leg. On hotel Wi-Fi the challenge can be
  // fast while AcsEvent is slow (or the reverse); giving each leg a
  // fresh full timeout made one poll look hung for minutes.
  const budgetMs = Math.max(1, Number(options.timeoutMs || 20000));
  const deadlineAt = Date.now() + budgetMs;
  const remainingOptions = () => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      const err = new Error('انتهت مهلة طلب جهاز البصمة.');
      err.code = 'ETIMEDOUT';
      throw deviceNetworkError(err, uri);
    }
    return { ...options, timeoutMs: remaining };
  };
  let out = await rawDeviceRequest(cfg, method, uri, bodyObj, remainingOptions());
  for (let authAttempt = 0; authAttempt < 2 && out.res.status === 401; authAttempt += 1) {
    const challenge = out.res.headers.get('www-authenticate') || '';
    if (!/digest/i.test(challenge)) throw authErrorFromResponse(out, uri);
    out = await rawDeviceRequest(cfg, method, uri, bodyObj, {
      ...remainingOptions(),
      headers: {
        ...(options.headers || {}),
        Authorization: digestHeader(challenge, method, uri, cfg.deviceUser || 'admin', cfg.devicePass || '')
      }
    });
    if (out.res.status === 401 && !/stale\s*=\s*"?true/i.test(out.res.headers.get('www-authenticate') || '')) break;
  }
  if (out.res.status === 401 || out.res.status === 403) throw authErrorFromResponse(out, uri);
  if (!out.res.ok) {
    const err = new Error(`استجاب الجهاز بخطأ HTTP ${out.res.status} على مسار قراءة البصمات؛ ليست هذه مشكلة في كلمة السر ولا في الشبكة.`);
    err.code = 'DEVICE_HTTP';
    err.kind = 'http';
    err.status = out.res.status;
    err.uri = uri;
    throw err;
  }
  return out;
}

export const DEVICE_TIMEOUT_MIN_MS = 20000;
export const DEVICE_TIMEOUT_MAX_MS = 60000;

function clampDeviceTimeout(value, fallback = DEVICE_TIMEOUT_MIN_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(DEVICE_TIMEOUT_MAX_MS, Math.max(1000, Math.round(n)));
}

function deviceTransportCandidates(cfg, options = {}) {
  if (Array.isArray(options.transports) && options.transports.length) {
    return options.transports.map((t) => typeof t === 'string'
      ? { transport: t, scheme: t, port: t === 'https' ? 443 : t === 'sdk' ? Number(cfg.sdkPort || 8000) : 80 }
      : t);
  }
  const saved = deviceEndpoint(cfg);
  const httpPort = splitDeviceAddress(cfg.deviceIp).httpPort || 80;
  const all = [
    { transport: 'http', scheme: 'http', port: saved.transport === 'http' ? saved.port : httpPort },
    { transport: 'https', scheme: 'https', port: saved.transport === 'https' ? saved.port : 443 },
    { transport: 'sdk', scheme: 'sdk', port: Number(cfg.sdkPort || 8000) }
  ];
  const first = all.find((c) => c.transport === saved.transport) || all[0];
  return [first, ...all.filter((c) => c.transport !== first.transport)];
}

function persistDeviceTransport(cfg, candidate, timeoutMs, options = {}) {
  cfg.deviceTransport = candidate.transport;
  cfg.deviceScheme = candidate.transport === 'https' ? 'https' : 'http';
  cfg.devicePort = Number(candidate.port || (candidate.transport === 'https' ? 443 : candidate.transport === 'sdk' ? 8000 : 80));
  cfg.deviceTimeoutMs = clampDeviceTimeout(timeoutMs, cfg.deviceTimeoutMs || DEVICE_TIMEOUT_MIN_MS);
  cfg._deviceTimeoutMs = cfg.deviceTimeoutMs;
  const envPath = options.envPath || cfg.envPath || '';
  if (envPath) {
    updateEnvValues(envPath, {
      DEVICE_TRANSPORT: cfg.deviceTransport,
      DEVICE_SCHEME: cfg.deviceScheme,
      DEVICE_PORT: cfg.devicePort,
      DEVICE_TIMEOUT_MS: cfg.deviceTimeoutMs
    });
  }
  if (typeof options.onTransportSuccess === 'function') {
    try { options.onTransportSuccess({ ...candidate }, cfg.deviceTimeoutMs); } catch { /* persistence callback only */ }
  }
}

function attemptKindAr(attempt) {
  const name = attempt.transport === 'sdk' ? 'SDK 8000' : attempt.transport.toUpperCase();
  if (attempt.kind === 'timeout') return `انتهت مهلة ${name}`;
  if (attempt.kind === 'refused') return `رُفض اتصال ${name}`;
  if (attempt.kind === 'auth') return `رفض الجهاز كلمة السر عبر ${name}`;
  if (attempt.kind === 'locked') return `رفض الجهاز الدخول مؤقتًا عبر ${name}`;
  if (attempt.kind === 'sdk-missing') return 'مكتبة SDK غير موجودة على الحاسوب';
  if (attempt.kind === 'http') return `استجاب الجهاز بخطأ عبر ${name}`;
  if (attempt.kind === 'reset') return `انقطع اتصال ${name} أثناء القراءة`;
  return `تعذر الوصول عبر ${name}`;
}

/**
 * Wi-Fi-first resilient device request (Muhammad, 2026-12-30:
 * «لا صعب اني اعمل غير بالواي فاي بس» — no cable may be required).
 * One poll cycle therefore absorbs a slow/intermittent terminal:
 * saved transport with an adaptive long timeout, one longer retry
 * after backoff, then the other web transport, then SDK 8000, all
 * in the SAME cycle. An explicit password refusal/lock stops every
 * fallback immediately so credentials are never sprayed. The first
 * transport that actually answers is remembered in cfg and in .env.
 */
export async function deviceRequestResilient(cfg, method, uri, bodyObj, options = {}) {
  const sleep = typeof options.sleepImpl === 'function'
    ? options.sleepImpl
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const baseTimeoutMs = clampDeviceTimeout(
    options.timeoutMs || cfg._deviceTimeoutMs || cfg.deviceTimeoutMs,
    DEVICE_TIMEOUT_MIN_MS
  );
  const cycleBudgetMs = Math.max(1000, Number(options.cycleBudgetMs || 240000));
  const startedAt = Date.now();
  const attempts = [];
  let lastError = null;
  let delayIndex = 0;
  const backoff = async () => {
    const configured = options.retryDelayMs;
    const delay = Array.isArray(configured)
      ? Number(configured[Math.min(delayIndex, configured.length - 1)] || 0)
      : configured !== undefined
        ? Number(configured || 0)
        : [1500, 3000, 6000][Math.min(delayIndex, 2)];
    delayIndex += 1;
    if (delay > 0) await sleep(delay);
  };
  const logAttempt = (attempt, messageAr) => {
    const logPath = options.diagnosticLogPath || cfg.diagnosticLogPath || '';
    if (!logPath) return;
    appendDeviceDiagnostic(logPath, {
      kind: attempt.kind,
      ip: splitDeviceAddress(cfg.deviceIp).host,
      transport: attempt.transport,
      uri,
      causeCode: attempt.causeCode || attempt.code || '',
      attempts: attempts.map((a) => `${a.transport}:${a.kind}:${a.timeoutMs}ms`),
      sdkErrorAr: attempt.transport === 'sdk' ? messageAr : '',
      messageAr
    });
  };

  for (const candidate of deviceTransportCandidates(cfg, options)) {
    if (candidate.transport === 'sdk' && options.fetchImpl && typeof options.sdkBridgeImpl !== 'function') {
      continue; // injected-fetch tests / no real bridge available
    }
    const firstTimeoutMs = candidate.transport === 'sdk'
      ? clampDeviceTimeout(options.sdkTimeoutMs || Math.max(45000, baseTimeoutMs * 2), 45000)
      : baseTimeoutMs;
    const retryTimeoutMs = clampDeviceTimeout(
      options.retryTimeoutMs || Math.ceil(firstTimeoutMs * 1.75),
      firstTimeoutMs
    );
    for (let attemptNo = 0; attemptNo < 2; attemptNo += 1) {
      if (attempts.length && Date.now() - startedAt > cycleBudgetMs) break;
      const timeoutMs = attemptNo === 0 ? firstTimeoutMs : retryTimeoutMs;
      const attemptStartedAt = Date.now();
      const candidateCfg = {
        ...cfg,
        deviceTransport: candidate.transport,
        deviceScheme: candidate.scheme,
        devicePort: candidate.port
      };
      try {
        const out = candidate.transport === 'sdk'
          ? await sdkDeviceRequest(candidateCfg, method, uri, bodyObj, { ...options, timeoutMs })
          : await deviceRequest(candidateCfg, method, uri, bodyObj, { ...options, timeoutMs });
        const elapsedMs = Date.now() - attemptStartedAt;
        // Adapt to this Wi-Fi: a near-timeout success earns a longer
        // budget next cycle; fast answers decay back toward 20s.
        const learnedTimeoutMs = elapsedMs > timeoutMs * 0.75
          ? clampDeviceTimeout(timeoutMs * 1.5, timeoutMs)
          : clampDeviceTimeout(Math.max(DEVICE_TIMEOUT_MIN_MS, timeoutMs * 0.85), timeoutMs);
        const attempt = {
          transport: candidate.transport, kind: 'ok', code: '', timeoutMs, elapsedMs
        };
        attempts.push(attempt);
        persistDeviceTransport(cfg, candidate, learnedTimeoutMs, options);
        logAttempt(attempt, `نجحت قراءة جهاز البصمة عبر ${candidate.transport === 'sdk' ? 'SDK 8000' : candidate.transport.toUpperCase()} خلال ${Math.round(elapsedMs / 1000)} ثانية؛ حُفظت هذه القناة للمحاولات التالية.`);
        return { ...out, transport: candidate.transport, attempts };
      } catch (err) {
        const kind = err?.kind || classifyNetworkError(err);
        const attempt = {
          transport: candidate.transport,
          kind,
          code: String(err?.code || ''),
          causeCode: String(err?.causeCode || err?.cause?.code || ''),
          timeoutMs,
          elapsedMs: Date.now() - attemptStartedAt
        };
        attempts.push(attempt);
        lastError = err;
        logAttempt(attempt, `${attemptKindAr(attempt)} بعد مهلة ${Math.round(timeoutMs / 1000)} ثانية؛ ${attemptNo === 0 && ['timeout', 'reset', 'unreachable', 'network'].includes(kind) ? 'ستُعاد المحاولة بمهلة أطول داخل الدورة نفسها.' : 'ستُجرّب قناة أخرى داخل الدورة نفسها إن بقيت قناة.'}`);
        if (err?.code === 'DEVICE_AUTH' || err?.code === 'DEVICE_LOCKED' || kind === 'auth' || kind === 'locked') {
          err.attempts = attempts;
          err.transport = candidate.transport;
          throw err;
        }
        if (kind === 'timeout') {
          cfg._deviceTimeoutMs = retryTimeoutMs;
          cfg.deviceTimeoutMs = retryTimeoutMs;
        }
        const retrySame = attemptNo === 0 && ['timeout', 'reset', 'unreachable', 'network'].includes(kind);
        if (retrySame) {
          await backoff();
          continue;
        }
        break; // refused/http/sdk-missing: another transport, not a longer same-port wait
      }
    }
    if (Date.now() - startedAt > cycleBudgetMs) break;
    await backoff();
  }

  const summary = attempts.length
    ? attempts.map(attemptKindAr).join('، ثم ')
    : 'لم تُجرّب أي قناة لقراءة جهاز البصمة';
  const err = new Error(`${summary}؛ لم تكتمل قراءة البصمات في هذه الدورة، وستُعاد المحاولة تلقائيًا من تقدّم المسح المحفوظ دون فقدان البصمات على الجهاز.`);
  err.code = lastError?.code || 'DEVICE_UNREACHABLE';
  err.kind = lastError?.kind || classifyNetworkError(lastError);
  err.causeCode = lastError?.causeCode || lastError?.cause?.code || '';
  err.uri = uri;
  err.transport = attempts[attempts.length - 1]?.transport || String(cfg.deviceTransport || 'http');
  err.attempts = attempts;
  throw err;
}

async function deviceFetch(cfg, uri, bodyObj, timeoutMs = DEVICE_TIMEOUT_MIN_MS, options = {}) {
  const out = await deviceRequestResilient(cfg, 'POST', uri, bodyObj, { ...options, timeoutMs });
  return out.parsed;
}

async function devicePost(cfg, uri, bodyObj) {
  return deviceFetch(cfg, uri, bodyObj);
}

export function appendDeviceDiagnostic(logPath, result) {
  if (!logPath) return false;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      if (fs.statSync(logPath).size > 256 * 1024) fs.renameSync(logPath, logPath + '.old');
    } catch { /* first log */ }
    const ports = (result.ports || []).map((p) => `${p.port}:${p.open ? 'مفتوح' : p.kind}`).join('، ');
    const line = [
      new Date().toISOString(),
      `النتيجة=${result.kind || ''}`,
      `العنوان=${result.ip || ''}`,
      `HTTP=${result.httpStatus || ''}`,
      `المسار=${result.uri || ''}`,
      `المنافذ=${ports}`,
      `رمز_الشبكة=${result.causeCode || ''}`,
      `القناة=${result.transport || ''}`,
      `المحاولات=${(result.attempts || []).join(',')}`,
      `رمز_SDK=${result.sdkErrorCode || ''}`,
      `خطأ_SDK=${String(result.sdkErrorAr || '').replace(/\s+/g, ' ')}`,
      `الرسالة=${String(result.messageAr || '').replace(/\s+/g, ' ')}`
    ].join(' | ') + '\n';
    fs.appendFileSync(logPath, line, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function acsProbeBody() {
  return {
    AcsEventCond: {
      searchID: crypto.randomUUID(), searchResultPosition: 0, maxResults: 1,
      major: 5, minor: 0,
      startTime: localIso(new Date(Date.now() - 60000)),
      endTime: localIso(new Date())
    }
  };
}

async function probeWebCandidate(cfg, scheme, port, options) {
  const candidate = { ...cfg, deviceTransport: scheme, deviceScheme: scheme, devicePort: port };
  const timeoutMs = options.timeoutMs || 15000;
  let challengeOut;
  try {
    challengeOut = await rawDeviceRequest(candidate, 'GET', '/ISAPI/System/deviceInfo', undefined, {
      fetchImpl: options.fetchImpl, timeoutMs
    });
  } catch (err) {
    return { ok: false, transport: scheme, scheme, port, networkError: err, kind: err.kind || 'unreachable', messageAr: err.message };
  }
  const challengeStatus = challengeOut.res.status;
  const recognized = isHikvisionResponse(challengeStatus, challengeOut.res.headers, challengeOut.text);
  const digestChallenge = isDigestAuthChallenge(challengeStatus, challengeOut.res.headers);
  try {
    const info = await deviceRequest(candidate, 'GET', '/ISAPI/System/deviceInfo', undefined, {
      fetchImpl: options.fetchImpl, timeoutMs
    });
    const model = (info.text.match(/<model>([^<]+)<\/model>/i) || [])[1] || '';
    const acsOut = await deviceRequest(candidate, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', acsProbeBody(), {
      fetchImpl: options.fetchImpl, timeoutMs
    });
    assertAcsEventResponse(acsOut.parsed);
    return {
      ok: true, kind: 'ok', transport: scheme, scheme, port, httpStatus: 200,
      recognized, digestChallenge, model,
      uri: '/ISAPI/AccessControl/AcsEvent?format=json',
      messageAr: scheme === 'https'
        ? 'استجاب جهاز البصمة عبر HTTPS، وكلمة السر ومسار قراءة البصمات يعملان، حتى إن كانت خدمة HTTP مغلقة.'
        : 'استجاب جهاز البصمة عبر HTTP وISAPI، وكلمة السر ومسار قراءة البصمات يعملان.'
    };
  } catch (err) {
    if (err.code === 'DEVICE_AUTH' || err.code === 'DEVICE_LOCKED') {
      return {
        ok: false, kind: err.kind || 'auth', transport: scheme, scheme, port,
        httpStatus: err.status || challengeStatus, recognized, digestChallenge,
        uri: err.uri || '/ISAPI/System/deviceInfo',
        messageAr: 'الجهاز رفض الدخول: يستجيب على الشبكة وطلب المصادقة، لكن كلمة السر المحفوظة مرفوضة. أدخل كلمة السر الجديدة مرة واحدة.'
      };
    }
    if (err.code === 'DEVICE_HTTP') {
      try {
        const acsRetry = await deviceRequest(candidate, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', acsProbeBody(), {
          fetchImpl: options.fetchImpl, timeoutMs
        });
        assertAcsEventResponse(acsRetry.parsed);
        return {
          ok: true, kind: 'ok', transport: scheme, scheme, port, httpStatus: 200,
          recognized, digestChallenge,
          uri: '/ISAPI/AccessControl/AcsEvent?format=json',
          messageAr: 'مسار قراءة البصمات يعمل رغم رفض مسار بيانات الجهاز.'
        };
      } catch (acsErr) {
        if (acsErr.code === 'DEVICE_AUTH' || acsErr.code === 'DEVICE_LOCKED') {
          return {
            ok: false, kind: acsErr.kind || 'auth', transport: scheme, scheme, port,
            httpStatus: acsErr.status || 401, recognized, digestChallenge, uri: acsErr.uri,
            messageAr: 'الجهاز رفض الدخول: يستجيب وطلب المصادقة، لكن كلمة السر المحفوظة مرفوضة. أدخل كلمة السر الجديدة مرة واحدة.'
          };
        }
        err = acsErr;
      }
    }
    return {
      ok: false, kind: err.kind || (err.code === 'DEVICE_HTTP' ? 'http' : 'unreachable'),
      transport: scheme, scheme, port, httpStatus: err.status || challengeStatus,
      recognized, digestChallenge, uri: err.uri || '/ISAPI/System/deviceInfo',
      causeCode: err.causeCode || '', messageAr: err.message
    };
  }
}

async function probeSdkCandidate(cfg, options) {
  const candidate = { ...cfg, deviceTransport: 'sdk' };
  options = { ...options, timeoutMs: Math.max(45000, Number(options.timeoutMs || 0)) };
  try {
    const info = await sdkDeviceRequest(candidate, 'GET', '/ISAPI/System/deviceInfo', undefined, options);
    const model = (info.text.match(/<model>([^<]+)<\/model>/i) || [])[1] || '';
    const sdkAcs = await sdkDeviceRequest(candidate, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', acsProbeBody(), options);
    assertAcsEventResponse(sdkAcs.parsed);
    return {
      ok: true, kind: 'ok', transport: 'sdk', scheme: 'sdk', port: 8000,
      httpStatus: 200, recognized: true, model,
      uri: '/ISAPI/AccessControl/AcsEvent?format=json',
      messageAr: 'يقرأ جهاز البصمة البصمات عبر منفذ SDK 8000، حتى إن كانت خدمتا HTTP وHTTPS مغلقتين.'
    };
  } catch (err) {
    // Some firmware may reject deviceInfo over STDXMLConfig while
    // AcsEvent works; prove the real polling path before failing.
    if (!['DEVICE_AUTH', 'DEVICE_LOCKED', 'DEVICE_SDK_MISSING'].includes(err.code)) {
      try {
        const sdkRetry = await sdkDeviceRequest(candidate, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', acsProbeBody(), options);
        assertAcsEventResponse(sdkRetry.parsed);
        return {
          ok: true, kind: 'ok', transport: 'sdk', scheme: 'sdk', port: 8000,
          httpStatus: 200, recognized: true,
          uri: '/ISAPI/AccessControl/AcsEvent?format=json',
          messageAr: 'يقرأ جهاز البصمة البصمات عبر منفذ SDK 8000.'
        };
      } catch (acsErr) {
        err = acsErr;
      }
    }
    return {
      ok: false,
      kind: err.kind || 'sdk',
      transport: 'sdk', scheme: 'sdk', port: 8000,
      sdkErrorCode: err.sdkErrorCode || 0,
      uri: '/ISAPI/AccessControl/AcsEvent?format=json',
      messageAr: err.message
    };
  }
}

/**
 * Precise setup probe for DS-K1T321EFWX-B and family. Order:
 * saved working transport, HTTP 80, HTTPS 443, then Hikvision SDK
 * 8000 through SADP's HCNetSDK.dll. Newer DS-K1T321 firmware can
 * disable HTTP/HTTPS/SADP independently, so SADP seeing the device
 * and port 8000 answering never proves ISAPI web service is on.
 * Any Digest challenge is reachable/auth and stops fallback, so a
 * wrong saved password is never sprayed across transports.
 */
export async function probeDevice(cfg, options = {}) {
  const { host } = splitDeviceAddress(cfg.deviceIp);
  const timeoutMs = options.timeoutMs || 15000;
  const tcpProbeImpl = options.tcpProbeImpl || tcpProbe;
  const saved = deviceEndpoint(cfg);
  const portNumbers = [...new Set([80, 443, 8000, 8443, saved.port])];
  const ports = await Promise.all(
    portNumbers.map((port) => tcpProbeImpl(host, port, Math.min(timeoutMs, 5000)))
  );
  const base = { ip: host, httpPort: saved.port, ports, uri: '/ISAPI/System/deviceInfo' };
  const finish = (result) => {
    const full = { ...base, ...result };
    if (options.logPath) appendDeviceDiagnostic(options.logPath, full);
    return full;
  };
  const sdkOpen = ports.some((p) => p.port === 8000 && p.open);
  // DHCP incident 2026-12-30: the terminal moved .162 -> .147 ->
  // .53 while sync kept timing out on the saved address. If every
  // probed port at that address is silent, do not spend another
  // HTTP+HTTPS+SDK timeout ladder there: return at once so setup
  // runs the LAN discovery scan and adopts the verified new IP.
  if (!ports.some((p) => p.open)) {
    const timedOut = ports.some((p) => p.kind === 'timeout');
    return finish({
      ok: false,
      kind: timedOut ? 'timeout' : 'unreachable',
      transport: saved.transport || 'http',
      scheme: saved.scheme || 'http',
      port: saved.port || 80,
      attempts: ports.map((p) => `${p.port}:${p.kind}`),
      messageAr: `لم يستجب أي منفذ لجهاز البصمة على العنوان المحفوظ ${host}؛ قد يكون عنوانه تغيّر على الشبكة، وسيبحث المثبّت عنه تلقائيًا ويستبدل العنوان القديم بالعنوان الذي تتحقق منه كلمة السر.`
    });
  }
  const webCandidates = [];
  const addWeb = (scheme, port) => {
    if (!webCandidates.some((c) => c.scheme === scheme && c.port === port)) webCandidates.push({ scheme, port });
  };
  if (saved.transport === 'http' || saved.transport === 'https') addWeb(saved.scheme, saved.port);
  addWeb('http', splitDeviceAddress(cfg.deviceIp).httpPort || 80);
  addWeb('https', 443);

  const attempts = [];
  // If SDK was the saved working transport, prove it first; if it
  // now fails for a non-auth reason, web fallbacks still get tried.
  if (saved.transport === 'sdk' && sdkOpen) {
    const sdkResult = await probeSdkCandidate(cfg, options);
    attempts.push(sdkResult);
    if (sdkResult.ok || sdkResult.kind === 'auth' || sdkResult.kind === 'locked') {
      return finish({ ...sdkResult, attempts: attempts.map((a) => `${a.transport}:${a.kind}`) });
    }
  }
  for (const candidate of webCandidates) {
    const result = await probeWebCandidate(cfg, candidate.scheme, candidate.port, options);
    attempts.push(result);
    if (result.ok || result.kind === 'auth' || result.kind === 'locked') {
      return finish({ ...result, attempts: attempts.map((a) => `${a.transport}:${a.kind}`) });
    }
  }
  let sdkResult = null;
  if (sdkOpen && saved.transport !== 'sdk') {
    sdkResult = await probeSdkCandidate(cfg, options);
    attempts.push(sdkResult);
    if (sdkResult.ok || sdkResult.kind === 'auth' || sdkResult.kind === 'locked') {
      return finish({ ...sdkResult, attempts: attempts.map((a) => `${a.transport}:${a.kind}`) });
    }
  }
  const httpAttempt = attempts.find((a) => a.kind === 'http');
  if (httpAttempt) {
    return finish({
      ...httpAttempt,
      attempts: attempts.map((a) => `${a.transport}:${a.kind}`),
      sdkErrorAr: sdkResult?.messageAr || ''
    });
  }
  const webOpen = ports.some((p) => [80, 443].includes(p.port) && p.open);
  if (sdkOpen && !webOpen) {
    return finish({
      ok: false, kind: 'http-closed', transport: 'sdk', scheme: 'sdk', port: 8000,
      attempts: attempts.map((a) => `${a.transport}:${a.kind}`),
      sdkErrorAr: sdkResult?.messageAr || '',
      messageAr: 'جهاز البصمة موجود على الشبكة ومنفذ هيكفيجن 8000 مفتوح، لكن خدمتي HTTP وHTTPS لا تستجيبان، وليست هذه كلمة سر غير صحيحة. جُرّب منفذ SDK 8000 أيضًا ولم تكتمل القراءة؛ سيعرض المثبّت خطوة واحدة لتفعيل HTTP ثم يعيد الاختبار تلقائيًا.'
    });
  }
  const firstNetwork = attempts.find((a) => a.networkError) || attempts[0] || {};
  return finish({
    ok: false,
    kind: firstNetwork.kind === 'timeout' ? 'timeout' : firstNetwork.kind === 'refused' ? 'http-closed' : (firstNetwork.kind || 'unreachable'),
    transport: firstNetwork.transport || 'http',
    scheme: firstNetwork.scheme || 'http',
    port: firstNetwork.port || 80,
    causeCode: firstNetwork.networkError?.causeCode || firstNetwork.causeCode || '',
    attempts: attempts.map((a) => `${a.transport}:${a.kind}`),
    sdkErrorAr: sdkResult?.messageAr || '',
    messageAr: sdkOpen
      ? 'جهاز البصمة موجود ومنفذ 8000 مفتوح، لكن HTTP وHTTPS وSDK لم تكمل قراءة البصمات، وليست هذه كلمة سر غير صحيحة.'
      : (firstNetwork.messageAr || 'تعذر الوصول إلى جهاز البصمة على الشبكة.')
  });
}

/**
 * Self-heal a moved terminal IP (DHCP): scan the /24 around the
 * saved address, identify Hikvision ISAPI responders, and adopt
 * only one that accepts our credentials. If a terminal answers a
 * Digest challenge but rejects the saved password, return it as
 * authHost so setup asks for the new password at that exact IP
 * instead of claiming no device answered.
 */
export async function findDeviceOnLanDetailed(cfg, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  let hosts = options.hosts;
  if (!hosts) {
    const hostSet = new Set(subnetHosts(cfg.deviceIp));
    const savedHost = splitDeviceAddress(cfg.deviceIp).host;
    if (savedHost) hostSet.add(savedHost);
    try {
      for (const addrs of Object.values(os.networkInterfaces())) {
        for (const addr of addrs || []) {
          if (addr.family === 'IPv4' && !addr.internal) {
            for (const host of subnetHosts(addr.address)) hostSet.add(host);
            hostSet.add(addr.address);
          }
        }
      }
    } catch { /* saved subnet only */ }
    hosts = [...hostSet];
  }
  const concurrency = options.concurrency || 16;
  const timeoutMs = options.timeoutMs || 2500;
  let index = 0;
  let found = '';
  let foundTransport = '';
  let authHost = '';
  let authTransport = '';
  let authRecognized = false;
  const diagnostics = { scanned: 0, httpResponses: 0, digestChallenges: 0, recognized: 0 };
  const worker = async () => {
    while (!found && index < hosts.length) {
      const host = hosts[index++];
      diagnostics.scanned += 1;
      for (const scheme of ['http', 'https']) {
        if (found) break;
        try {
          const probeCfg = {
            ...cfg, deviceIp: host, deviceTransport: scheme,
            deviceScheme: scheme, devicePort: scheme === 'https' ? 443 : 80
          };
          const out = await rawDeviceRequest(probeCfg, 'GET', '/ISAPI/System/deviceInfo', undefined, {
            fetchImpl, timeoutMs
          });
          diagnostics.httpResponses += 1;
          const digest = isDigestAuthChallenge(out.res.status, out.res.headers);
          const recognized = isHikvisionResponse(out.res.status, out.res.headers, out.text);
          if (digest) diagnostics.digestChallenges += 1;
          if (recognized) diagnostics.recognized += 1;
          if (!digest && !recognized) continue;
          const serialMatch = out.text.match(/<serialNumber>([^<]+)<\/serialNumber>/i);
          if (cfg.deviceSerial && serialMatch && serialMatch[1].trim() !== cfg.deviceSerial) continue;
          if (!recognized && host !== splitDeviceAddress(cfg.deviceIp).host) {
            // Never spray saved credentials at an unidentified LAN host.
            if (!authHost) { authHost = host; authTransport = scheme; }
            continue;
          }
          try {
            await deviceRequest(probeCfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', acsProbeBody(), {
              fetchImpl, timeoutMs: Math.max(timeoutMs, 15000)
            });
            found = host;
            foundTransport = scheme;
          } catch (err) {
            if ((err.code === 'DEVICE_AUTH' || err.code === 'DEVICE_LOCKED') && (!authHost || recognized && !authRecognized)) {
              authHost = host;
              authTransport = scheme;
              authRecognized = recognized;
            }
          }
          // A web response (even auth/http error) identifies this
          // host enough; do not try the other scheme with credentials.
          break;
        } catch { /* try HTTPS, then next host */ }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length || 1) }, worker));
  const result = { found, foundTransport, authHost: found ? '' : authHost, authTransport: found ? '' : authTransport, diagnostics };
  if (options.logPath) {
    appendDeviceDiagnostic(options.logPath, {
      kind: found ? 'scan-found' : authHost ? 'scan-auth' : 'scan-none',
      ip: found || authHost || splitDeviceAddress(cfg.deviceIp).host,
      messageAr: `بحث الشبكة: جرى فحص ${diagnostics.scanned} عنوانًا، ووردت ${diagnostics.httpResponses} استجابة ويب، و${diagnostics.digestChallenges} طلب مصادقة، وعُرفت ${diagnostics.recognized} أجهزة هيكفيجن.`
    });
  }
  return result;
}

export async function findDeviceOnLan(cfg, options = {}) {
  return (await findDeviceOnLanDetailed(cfg, options)).found;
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

/** A 200 reply without an AcsEvent object is an ISAPI error body
 * (range/parameter rejected), NOT an empty result. Treating it as
 * zero events made sync report healthy reading forever while no
 * punch ever arrived (live 2026-12-30). The device's own status
 * string is kept only as causeCode for logs/status, never shown. */
export function assertAcsEventResponse(json) {
  const acs = json?.AcsEvent;
  const total = Number(acs?.totalMatches ?? acs?.totalMatch ?? 0) || 0;
  if (!acs || typeof acs !== 'object' || (total > 0 && acs.InfoList === undefined)) {
    const err = new Error('رفض جهاز البصمة طلب قراءة البصمات ولم يرسل قائمة أحداث؛ ستُعاد المحاولة تلقائيًا بنافذة أصغر.');
    err.code = 'DEVICE_HTTP';
    err.kind = 'http';
    err.causeCode = String(json?.subStatusCode || json?.statusString || acs?.responseStatusStrg || '');
    throw err;
  }
  return acs;
}

async function fetchDeviceEvents(cfg, fromDate, toDate, options = {}) {
  const uri = '/ISAPI/AccessControl/AcsEvent?format=json';
  const searchID = crypto.randomUUID();
  const pageSize = 30; // capability max on DS-K1T-series terminals
  const all = [];
  let position = 0;
  let lastSignature = '';
  const fetchDeadline = Date.now() + Math.max(240000, Number(options.cycleBudgetMs || 0) + 60000);
  for (let page = 0; page < 200; page += 1) {
    if (Date.now() > fetchDeadline) {
      const err = new Error('استغرقت قراءة بصمات الجهاز وقتًا أطول من المسموح به؛ ستُعاد المحاولة تلقائيًا.');
      err.code = 'DEVICE_UNREACHABLE';
      throw err;
    }
    const out = await deviceRequestResilient(cfg, 'POST', uri, {
      AcsEventCond: {
        searchID,
        searchResultPosition: position,
        maxResults: pageSize,
        major: 5,
        minor: 0,
        startTime: localIso(fromDate),
        endTime: localIso(toDate)
      }
    }, options);
    const acs = assertAcsEventResponse(out.parsed);
    const list = Array.isArray(acs.InfoList) ? acs.InfoList
      : (acs.InfoList && typeof acs.InfoList === 'object' ? [acs.InfoList] : []);
    const totalMatches = Number(acs.totalMatches ?? acs.totalMatch ?? 0) || 0;
    const more = String(acs.responseStatusStrg || '').toUpperCase() === 'MORE'
      || (totalMatches > 0 && position + list.length < totalMatches);
    if (more && list.length === 0) {
      const err = new Error('أعلن جهاز البصمة وجود نتائج إضافية ثم أرسل صفحة فارغة؛ ستُعاد المحاولة تلقائيًا بنافذة أصغر.');
      err.code = 'DEVICE_HTTP';
      err.kind = 'http';
      throw err;
    }
    // Firmware that ignores searchResultPosition repeats page one
    // forever; detect it instead of pushing duplicates for minutes.
    const signature = list.map((e) => `${e?.serialNo ?? ''}|${e?.time ?? ''}|${e?.employeeNoString ?? ''}|${e?.minor ?? ''}`).join(';');
    if (more && signature && signature === lastSignature) {
      const err = new Error('كرر جهاز البصمة صفحة نتائج البصمات نفسها؛ ستُعاد المحاولة تلقائيًا بنافذة أصغر.');
      err.code = 'DEVICE_HTTP';
      err.kind = 'http';
      throw err;
    }
    lastSignature = signature;
    all.push(...list);
    position += list.length;
    if (!more) break;
    if (page === 199) {
      const err = new Error('عدد بصمات الجهاز في هذه الفترة كبير جدًا؛ ستُقسّم القراءة وتُعاد المحاولة تلقائيًا.');
      err.code = 'DEVICE_UNREACHABLE';
      throw err;
    }
  }
  return { AcsEvent: { InfoList: all } };
}

// ---------- immediate push: ISUP/EHome + HTTP Listening ----------
// The terminal supports ISUP 5.0, but receiving ISUP requires
// Hikvision's closed ISUP server SDK / Device Gateway / platform.
// HCNetSDK.dll installed with SADP is only the client SDK for port
// 8000. This package therefore (1) discovers any ISUP/EHome server
// libraries already installed with iVMS/Device Gateway/HikCentral,
// verifies their PE architecture/exports without redistributing
// them, and supervises a bridge only when a verified API profile is
// present; (2) never enables ISUP on the terminal before that
// receiver reports listening, because enabling ISUP can disable
// Hik-Connect/other platform access; and (3) always configures the
// documented HTTP Listening push as the immediate Wi-Fi fallback,
// with AcsEvent polling retained for backlog/reconciliation.

export const PUSH_PATH = '/kelany-fingerprint-event';
export const PUSH_PORT = 18080;

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function xmlField(text, name) {
  const match = String(text || '').match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i'));
  return match ? match[1].trim()
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&') : '';
}

export function parsePushedAccessEvent(contentType, body, cfg = {}) {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
  const infos = [];
  const addInfo = (raw, fallbackTime = '') => {
    if (!raw || typeof raw !== 'object') return;
    infos.push({
      major: Number(raw.majorEventType ?? raw.major ?? 5),
      minor: Number(raw.subEventType ?? raw.minorEventType ?? raw.minor ?? 0),
      employeeNoString: String(raw.employeeNoString ?? raw.employeeNo ?? raw.personId ?? ''),
      time: String(raw.dateTime ?? raw.time ?? fallbackTime ?? ''),
      currentVerifyMode: String(raw.currentVerifyMode ?? raw.verifyMode ?? ''),
      serialNo: raw.serialNo ?? ''
    });
  };
  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const json = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
      if (Array.isArray(json?.AcsEvent?.InfoList)) {
        for (const info of json.AcsEvent.InfoList) addInfo(info);
      } else if (json?.AccessControllerEvent) {
        addInfo(json.AccessControllerEvent, json.dateTime || json.time || '');
      } else if (json?.employeeNoString || json?.employeeNo) {
        addInfo(json, json.dateTime || json.time || '');
      }
    } catch { /* XML/multipart below */ }
  }
  if (!infos.length && /AccessControllerEvent|EventNotificationAlert/i.test(text)) {
    addInfo({
      majorEventType: xmlField(text, 'majorEventType') || 5,
      subEventType: xmlField(text, 'subEventType') || xmlField(text, 'minorEventType'),
      employeeNoString: xmlField(text, 'employeeNoString') || xmlField(text, 'employeeNo'),
      dateTime: xmlField(text, 'dateTime') || xmlField(text, 'time'),
      currentVerifyMode: xmlField(text, 'currentVerifyMode') || xmlField(text, 'verifyMode'),
      serialNo: xmlField(text, 'serialNo')
    });
  }
  return parseAcsEvents(
    { AcsEvent: { InfoList: infos } },
    cfg.grantedMinors || DEFAULT_GRANTED_MINORS,
    cfg.failedMinors || DEFAULT_FAILED_MINORS
  );
}

export function localAddressForDevice(cfg = {}, interfaces = os.networkInterfaces()) {
  const deviceHost = splitDeviceAddress(cfg.deviceIp).host;
  const prefix = deviceHost.split('.').slice(0, 3).join('.') + '.';
  const candidates = [];
  for (const addrs of Object.values(interfaces || {})) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) candidates.push(addr.address);
    }
  }
  return candidates.find((address) => address.startsWith(prefix)) || candidates[0] || '';
}

export function buildHttpHostNotificationXml({ id, host, port, path: urlPath = PUSH_PATH, username, password }) {
  return '<HttpHostNotification version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">' +
    `<id>${Number(id)}</id>` +
    `<url>${xmlEscape(urlPath)}</url>` +
    '<protocolType>HTTP</protocolType>' +
    '<parameterFormatType>JSON</parameterFormatType>' +
    '<addressingFormatType>ipaddress</addressingFormatType>' +
    `<ipAddress>${xmlEscape(host)}</ipAddress>` +
    `<portNo>${Number(port)}</portNo>` +
    '<httpAuthenticationMethod>basic</httpAuthenticationMethod>' +
    `<userName>${xmlEscape(username)}</userName>` +
    `<password>${xmlEscape(password)}</password>` +
    '</HttpHostNotification>';
}

export async function configureHttpPush(cfg, options = {}) {
  const receiverHost = options.receiverHost || cfg.pushHost || localAddressForDevice(cfg, options.interfaces);
  const receiverPort = Number(options.receiverPort || cfg.pushPort || PUSH_PORT);
  if (!receiverHost) {
    return { ok: false, kind: 'no-local-address', messageAr: 'تعذر تحديد عنوان حاسوب الاستقبال على شبكة الواي فاي نفسها؛ ستستمر قراءة البصمات بالاستطلاع والمتأخرات.' };
  }
  if (!cfg.pushPassword) {
    cfg.pushPassword = crypto.randomBytes(18).toString('base64url');
    const envPath = options.envPath || cfg.envPath || '';
    if (envPath) updateEnvValues(envPath, { DEVICE_PUSH_PASS: cfg.pushPassword, DEVICE_PUSH_PORT: receiverPort });
  }
  const username = cfg.pushUser || 'kelany';
  try {
    const current = await deviceRequestResilient(cfg, 'GET', '/ISAPI/Event/notification/httpHosts', undefined, options);
    const blocks = String(current.text || '').match(/<HttpHostNotification[\s\S]*?<\/HttpHostNotification>/gi) || [];
    let chosenId = 0;
    const used = new Set();
    for (const block of blocks) {
      const id = Number(xmlField(block, 'id')) || 0;
      if (id) used.add(id);
      if (xmlField(block, 'url') === PUSH_PATH) chosenId = id;
    }
    if (!chosenId) {
      for (let id = 1; id <= 10; id += 1) if (!used.has(id)) { chosenId = id; break; }
    }
    if (!chosenId) {
      return { ok: false, kind: 'no-slot', messageAr: 'لا توجد خانة دفع HTTP حرة في جهاز البصمة؛ ستستمر قراءة البصمات بالاستطلاع والمتأخرات.' };
    }
    const xml = buildHttpHostNotificationXml({
      id: chosenId, host: receiverHost, port: receiverPort,
      username, password: cfg.pushPassword
    });
    await deviceRequestResilient(cfg, 'PUT', `/ISAPI/Event/notification/httpHosts/${chosenId}`, undefined, {
      ...options, rawBody: xml, contentType: 'application/xml'
    });
    cfg.pushConfiguredHost = receiverHost;
    cfg.pushConfiguredPort = receiverPort;
    return {
      ok: true, kind: 'configured', id: chosenId, receiverHost, receiverPort,
      messageAr: 'ضُبط دفع أحداث البصمة فور حدوثها إلى حاسوب الاستقبال عبر الواي فاي؛ وتبقى قراءة المتأخرات عاملة للتحقق واستكمال أي حدث فائت.'
    };
  } catch (err) {
    if (err?.code === 'DEVICE_AUTH' || err?.code === 'DEVICE_LOCKED') throw err;
    return {
      ok: false, kind: err?.kind || 'unreachable',
      messageAr: `تعذر ضبط دفع أحداث البصمة الفوري (${arabicErrorMessage(err)}) ستستمر قراءة البصمات بالاستطلاع والمتأخرات وستُعاد محاولة الضبط تلقائيًا.`
    };
  }
}

export function startHttpPushReceiver(cfg, options = {}) {
  const port = Number(options.port ?? cfg.pushPort ?? PUSH_PORT);
  const pendingPath = options.pendingPath || cfg.pushPendingPath || '';
  const statusPath = options.statusPath || '';
  let retryTimer = null;
  const readPending = () => {
    if (!pendingPath) return [];
    try {
      return fs.readFileSync(pendingPath, 'utf8').split(/\r?\n/).filter(Boolean)
        .map((line) => JSON.parse(line)).filter((event) => event?.personId && event?.timestamp);
    } catch { return []; }
  };
  const writePending = (events) => {
    if (!pendingPath) return;
    try {
      fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
      fs.writeFileSync(pendingPath, events.map((event) => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''));
    } catch { /* AcsEvent backlog remains the safety net */ }
  };
  const deliver = async (events) => {
    if (!events.length) return { received: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 };
    if (typeof options.onEvents === 'function') return options.onEvents(events);
    return pushToKelany(cfg, events, { ...deviceHealthOk(cfg), transport: 'http' });
  };
  const flushPending = async () => {
    const pending = readPending();
    if (!pending.length) return;
    try {
      await deliver(pending);
      writePending([]);
    } catch { /* retry timer / AcsEvent backlog */ }
  };
  const server = http.createServer((req, res) => {
    const urlPath = String(req.url || '').split('?')[0];
    if (req.method !== 'POST' || urlPath !== PUSH_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('غير موجود');
      return;
    }
    if (cfg.pushPassword) {
      const expected = 'Basic ' + Buffer.from(`${cfg.pushUser || 'kelany'}:${cfg.pushPassword}`).toString('base64');
      const actual = String(req.headers.authorization || '');
      const ok = actual.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
      if (!ok) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Kelany"', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('غير مصرح');
        return;
      }
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', async () => {
      const parsed = parsePushedAccessEvent(req.headers['content-type'], Buffer.concat(chunks), cfg);
      // Acknowledge only after the event is durably queued or
      // delivered, so a Wi-Fi/Kelany outage cannot silently eat it.
      const queued = [...readPending(), ...parsed.events];
      writePending(queued);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('تم الاستلام');
      if (parsed.events.length) {
        writeSyncStatus(statusPath, {
          state: 'running', lastPushAt: new Date().toISOString(),
          lastPunchAt: parsed.events[parsed.events.length - 1].timestamp,
          transport: 'http', lastErrorAr: ''
        });
        console.log(`وصل حدث بصمة فوري عبر الواي فاي: ${parsed.events.length} بصمة.`);
      }
      await flushPending();
    });
  });
  server.on('error', (err) => {
    console.error(`تعذر تشغيل مستقبل دفع البصمات الفوري: ${arabicErrorMessage(err)} (رمز التشخيص: ${diagnosticCode(err, 'دفع HTTP')}) ستستمر قراءة المتأخرات بالاستطلاع.`);
  });
  server.listen(port, '0.0.0.0', () => {
    console.log(`يعمل مستقبل دفع البصمات الفوري على المنفذ ${port} عبر الواي فاي.`);
    flushPending().catch(() => {});
  });
  retryTimer = setInterval(() => { flushPending().catch(() => {}); }, 30000);
  retryTimer.unref?.();
  server.on('close', () => { if (retryTimer) clearInterval(retryTimer); });
  return server;
}

// ---------- ISUP/EHome receiver (installed Hikvision library) ----------

export const ISUP_REGISTRATION_PORT = 7660;
export const ISUP_ALARM_PORT = 7661;
export const ISUP_CMS_LIBRARY_NAMES = ['HCEHomeCMS.dll', 'HCISUPCMS.dll'];
export const ISUP_ALARM_LIBRARY_NAMES = ['HCEHomeAlarm.dll', 'HCISUPAlarm.dll'];
const ISUP_CMS_EXPORTS = [
  'NET_ECMS_StartListen', 'NET_ECMS_Init', 'NET_ECMS_GetLastError',
  'NET_ECMS_SetSDKLocalCfg'
];
const ISUP_ALARM_EXPORTS = [
  'NET_EALARM_StartListen', 'NET_EALARM_Init', 'NET_EALARM_GetLastError'
];

export function isupFirewallRules() {
  return [
    { name: 'Kelany Fingerprint ISUP Registration - TCP 7660', protocol: 'TCP', localPort: ISUP_REGISTRATION_PORT, remoteAddress: 'LocalSubnet', profile: 'Private' },
    { name: 'Kelany Fingerprint ISUP Registration - UDP 7660', protocol: 'UDP', localPort: ISUP_REGISTRATION_PORT, remoteAddress: 'LocalSubnet', profile: 'Private' },
    { name: 'Kelany Fingerprint ISUP Alarm - TCP 7661', protocol: 'TCP', localPort: ISUP_ALARM_PORT, remoteAddress: 'LocalSubnet', profile: 'Private' }
  ];
}

function isupDefaultRoots(processEnv = process.env) {
  const roots = [];
  for (const base of [processEnv['ProgramFiles(x86)'], processEnv.ProgramFiles, processEnv.ProgramData]) {
    if (!base) continue;
    for (const name of [
      'iVMS-4200', 'Hikvision', 'HikCentral', 'Device Gateway',
      'Hikvision Device Gateway', 'SADP', 'HiLookVision', 'Guarding Vision'
    ]) roots.push(path.join(base, name));
  }
  roots.push(
    'C:\\Program Files (x86)\\iVMS-4200', 'C:\\Program Files\\iVMS-4200',
    'C:\\Program Files (x86)\\Hikvision', 'C:\\Program Files\\Hikvision',
    'C:\\Program Files (x86)\\Device Gateway', 'C:\\Program Files\\Device Gateway'
  );
  return [...new Set(roots)];
}

export function isupLibraryCandidates(cfg = {}, processEnv = process.env) {
  const explicit = [cfg.isupCmsDll, cfg.isupAlarmDll].filter(Boolean).map(String);
  const roots = Array.isArray(cfg.isupLibraryRoots) && cfg.isupLibraryRoots.length
    ? cfg.isupLibraryRoots.map(String)
    : isupDefaultRoots(processEnv);
  const names = [...ISUP_CMS_LIBRARY_NAMES, ...ISUP_ALARM_LIBRARY_NAMES];
  const direct = [];
  for (const root of roots) {
    for (const name of names) {
      direct.push(path.join(root, name), path.join(root, 'iVMS-4200', name));
    }
  }
  return { explicit, roots, names, direct: [...new Set([...explicit, ...direct])] };
}

/**
 * Bounded discovery of already-installed Hikvision ISUP/EHome server
 * libraries. No DLL is copied or redistributed. The scan stays in
 * known Hikvision install roots, depth-limited, so it cannot wander
 * the whole reception disk or delay polling.
 */
export function findIsupLibraries(cfg = {}, options = {}) {
  const exists = options.existsSync || fs.existsSync;
  const readdir = options.readdirSync || fs.readdirSync;
  const { explicit, roots, names, direct } = isupLibraryCandidates(cfg, options.processEnv || process.env);
  const wanted = new Map(names.map((name) => [name.toLowerCase(), name]));
  const found = new Map();
  const add = (filePath) => {
    const base = path.basename(String(filePath));
    const canonical = wanted.get(base.toLowerCase());
    if (!canonical) return;
    try { if (!exists(filePath)) return; } catch { return; }
    if (!found.has(canonical)) found.set(canonical, String(filePath));
  };
  for (const candidate of direct) add(candidate);
  for (const candidate of explicit) add(candidate);

  const maxDepth = Math.max(0, Number(options.maxDepth ?? 4));
  const maxDirs = Math.max(1, Number(options.maxDirs ?? 2000));
  let visited = 0;
  const queue = roots.map((root) => ({ dir: root, depth: 0 }));
  while (queue.length && visited < maxDirs && found.size < names.length) {
    const { dir, depth } = queue.shift();
    visited += 1;
    let entries = [];
    try { entries = readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries || []) {
      const name = String(entry?.name || '');
      if (!name) continue;
      const full = path.join(dir, name);
      const isDir = typeof entry.isDirectory === 'function' ? entry.isDirectory() : false;
      const isFile = typeof entry.isFile === 'function' ? entry.isFile() : !isDir;
      if (isFile) add(full);
      if (isDir && depth < maxDepth && !/^(node_modules|\.git|cache|temp|tmp)$/i.test(name)) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  const cmsPath = ISUP_CMS_LIBRARY_NAMES.map((name) => found.get(name)).find(Boolean) || '';
  const alarmPath = ISUP_ALARM_LIBRARY_NAMES.map((name) => found.get(name)).find(Boolean) || '';
  return {
    cmsPath,
    alarmPath,
    found: [...found.entries()].map(([name, filePath]) => ({ name, path: filePath })),
    searchedRoots: roots,
    visitedDirs: visited
  };
}

/** Parse a Windows PE export table without loading/executing the DLL. */
export function parsePeExports(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const fail = (reason) => ({ ok: false, reason, machine: 0, architecture: '', exports: [] });
  if (buffer.length < 0x40 || buffer.toString('ascii', 0, 2) !== 'MZ') return fail('not-pe');
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset <= 0 || peOffset + 24 > buffer.length ||
      buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') return fail('not-pe');
  const machine = buffer.readUInt16LE(peOffset + 4);
  const sectionCount = buffer.readUInt16LE(peOffset + 6);
  const optionalSize = buffer.readUInt16LE(peOffset + 20);
  const optionalOffset = peOffset + 24;
  if (optionalOffset + optionalSize > buffer.length || optionalSize < 96) return fail('truncated-pe');
  const magic = buffer.readUInt16LE(optionalOffset);
  const dataDirOffset = optionalOffset + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : -1);
  if (dataDirOffset < optionalOffset || dataDirOffset + 8 > optionalOffset + optionalSize) {
    return fail('unsupported-pe');
  }
  const exportRva = buffer.readUInt32LE(dataDirOffset);
  const exportSize = buffer.readUInt32LE(dataDirOffset + 4);
  const architecture = machine === 0x14c ? 'x86' : machine === 0x8664 ? 'x64' : `machine-${machine}`;
  if (!exportRva || !exportSize) {
    return { ok: true, reason: 'no-exports', machine, architecture, exports: [] };
  }
  const sections = [];
  const sectionOffset = optionalOffset + optionalSize;
  for (let i = 0; i < sectionCount; i += 1) {
    const offset = sectionOffset + i * 40;
    if (offset + 40 > buffer.length) return fail('truncated-sections');
    sections.push({
      virtualSize: buffer.readUInt32LE(offset + 8),
      virtualAddress: buffer.readUInt32LE(offset + 12),
      rawSize: buffer.readUInt32LE(offset + 16),
      rawOffset: buffer.readUInt32LE(offset + 20)
    });
  }
  const rvaToOffset = (rva) => {
    for (const section of sections) {
      const span = Math.max(section.virtualSize, section.rawSize);
      if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
        const offset = section.rawOffset + (rva - section.virtualAddress);
        return offset >= 0 && offset < buffer.length ? offset : -1;
      }
    }
    return rva < buffer.length ? rva : -1;
  };
  const exportOffset = rvaToOffset(exportRva);
  if (exportOffset < 0 || exportOffset + 40 > buffer.length) return fail('bad-export-directory');
  const nameCount = buffer.readUInt32LE(exportOffset + 24);
  const namesRva = buffer.readUInt32LE(exportOffset + 32);
  const namesOffset = rvaToOffset(namesRva);
  if (nameCount > 10000 || namesOffset < 0 || namesOffset + nameCount * 4 > buffer.length) {
    return fail('bad-export-names');
  }
  const exports = [];
  for (let i = 0; i < nameCount; i += 1) {
    const nameOffset = rvaToOffset(buffer.readUInt32LE(namesOffset + i * 4));
    if (nameOffset < 0) continue;
    let end = nameOffset;
    while (end < buffer.length && buffer[end] !== 0 && end - nameOffset < 512) end += 1;
    const name = buffer.toString('ascii', nameOffset, end);
    if (/^[A-Za-z_][A-Za-z0-9_@]*$/.test(name)) exports.push(name);
  }
  return { ok: true, reason: '', machine, architecture, exports: [...new Set(exports)] };
}

export function inspectIsupLibraries(cfg = {}, options = {}) {
  const discovered = options.discovered || findIsupLibraries(cfg, options);
  const readFile = options.readFileSync || fs.readFileSync;
  const inspectOne = (filePath, expectedExports) => {
    if (!filePath) return { path: '', present: false, ok: false, architecture: '', exports: [], matchedExports: [] };
    try {
      const parsed = parsePeExports(readFile(filePath));
      const matchedExports = expectedExports.filter((name) => parsed.exports.includes(name));
      return {
        path: filePath, present: true, ok: parsed.ok,
        architecture: parsed.architecture, exports: parsed.exports,
        matchedExports, reason: parsed.reason || ''
      };
    } catch {
      return { path: filePath, present: true, ok: false, architecture: '', exports: [], matchedExports: [], reason: 'unreadable' };
    }
  };
  const cms = inspectOne(discovered.cmsPath, ISUP_CMS_EXPORTS);
  const alarm = inspectOne(discovered.alarmPath, ISUP_ALARM_EXPORTS);
  const apiProfile = String(cfg.isupApiProfile || '').trim();
  const exportsReady = cms.matchedExports.length > 0 && alarm.matchedExports.length > 0;
  const verifiedProfile = apiProfile === 'verified-ehome-v1' && cfg.isupBridgeImplemented === true;
  const status = !cms.present || !alarm.present
    ? 'library-missing'
    : !exportsReady
      ? 'exports-missing'
      : verifiedProfile
        ? 'ready-to-start'
        : 'library-found-api-unverified';
  const messageAr = status === 'library-missing'
    ? 'لم تُوجد مكتبتا خادم ISUP/EHome من هيكفيجن على حاسوب الاستقبال؛ لن يُفعّل ISUP على الجهاز ولن يُعطّل Hik-Connect، وسيعمل دفع HTTP الفوري مع قراءة المتأخرات.'
    : status === 'exports-missing'
      ? 'وُجدت مكتبة هيكفيجن، لكن دوال تسجيل ISUP أو استقبال الإنذار المطلوبة غير موجودة فيها؛ لن يُفعّل ISUP على الجهاز، وسيعمل دفع HTTP الفوري مع قراءة المتأخرات.'
      : status === 'ready-to-start'
        ? 'وُجدت مكتبتا خادم ISUP/EHome وسيبدأ مستقبل ISUP على حاسوب الاستقبال.'
        : 'وُجدت مكتبتا ISUP/EHome، لكن توقيعات واجهتهما غير موثقة في هذه الحزمة؛ لن تُستدعى بتخمين ولن يُفعّل ISUP على الجهاز، وسيعمل دفع HTTP الفوري مع قراءة المتأخرات.';
  return { ...discovered, cms, alarm, apiProfile, exportsReady, verifiedProfile, status, messageAr };
}

function randomAlphaNumeric(length, randomBytes = crypto.randomBytes) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join('');
}

export function ensureIsupCredentials(cfg, options = {}) {
  const randomBytes = options.randomBytes || crypto.randomBytes;
  if (!/^[A-Za-z0-9]{1,32}$/.test(String(cfg.isupDeviceId || ''))) {
    cfg.isupDeviceId = 'KELANY' + randomAlphaNumeric(12, randomBytes).toUpperCase();
  }
  if (!/^[A-Za-z0-9]{8,32}$/.test(String(cfg.isupKey || ''))) {
    cfg.isupKey = randomAlphaNumeric(24, randomBytes);
  }
  cfg.isupRegistrationPort = Number(cfg.isupRegistrationPort || ISUP_REGISTRATION_PORT) || ISUP_REGISTRATION_PORT;
  cfg.isupAlarmPort = Number(cfg.isupAlarmPort || ISUP_ALARM_PORT) || ISUP_ALARM_PORT;
  const envPath = options.envPath || cfg.envPath || '';
  if (envPath) {
    updateEnvValues(envPath, {
      DEVICE_ISUP_ID: cfg.isupDeviceId,
      DEVICE_ISUP_KEY: cfg.isupKey,
      DEVICE_ISUP_REGISTRATION_PORT: cfg.isupRegistrationPort,
      DEVICE_ISUP_ALARM_PORT: cfg.isupAlarmPort
    });
  }
  return {
    deviceId: cfg.isupDeviceId,
    registrationPort: cfg.isupRegistrationPort,
    alarmPort: cfg.isupAlarmPort
  };
}

function replaceXmlField(xml, aliases, value) {
  for (const alias of aliases) {
    const pattern = new RegExp(`(<${alias}(?:\\s[^>]*)?>)([\\s\\S]*?)(</${alias}>)`, 'i');
    if (pattern.test(xml)) {
      return {
        xml: xml.replace(pattern, `$1${xmlEscape(value)}$3`),
        field: alias
      };
    }
  }
  return { xml, field: '' };
}

/**
 * Patch only fields the terminal itself returned from Ehome GET.
 * Firmware field names vary; inventing a whole schema could disable
 * platform access or be rejected. Essential fields must already be
 * present, otherwise configuration stops before any PUT.
 */
export function buildIsupTerminalXml(existingXml, values) {
  let xml = String(existingXml || '');
  const changed = [];
  const missing = [];
  const patch = (label, aliases, value, essential = true) => {
    const result = replaceXmlField(xml, aliases, value);
    xml = result.xml;
    if (result.field) changed.push(result.field);
    else if (essential) missing.push(label);
  };
  patch('enabled', ['enabled', 'isEnable', 'enable'], 'true');
  patch('serverAddress', ['serverAddress', 'ipAddress', 'address', 'hostName', 'domainName'], values.serverAddress);
  patch('serverPort', ['serverPort', 'portNo', 'port'], values.registrationPort);
  patch('deviceId', ['deviceID', 'deviceId', 'accountName', 'userName'], values.deviceId);
  const versionField = ['protocolVersion', 'isupVersion', 'version']
    .find((alias) => new RegExp(`<${alias}(?:\\s[^>]*)?>`, 'i').test(xml));
  const existingVersion = versionField ? xmlField(xml, versionField) : '';
  const versionValue = /v/i.test(existingVersion) ? 'V5.0' : '5.0';
  patch('version', ['protocolVersion', 'isupVersion', 'version'], versionValue);
  patch('key', ['encryptionKey', 'isupKey', 'secretKey', 'authenticationCode', 'key', 'password'], values.key);
  patch('addressType', ['addressingFormatType', 'addressType', 'serverAddressType'], 'ipaddress', false);
  patch('alarmAddress', ['alarmCenterAddress', 'alarmServerAddress', 'listeningAddress', 'alarmHostAddress'], values.serverAddress, false);
  patch('alarmPort', ['alarmCenterPort', 'alarmServerPort', 'listeningPort', 'alarmHostPort'], values.alarmPort, false);
  patch('alarmUrl', ['alarmCenterUrl', 'alarmServerUrl', 'listeningUrl'], '/', false);
  return { xml, changed, missing, ok: missing.length === 0 && /<Ehome|<EHome|<ISUP/i.test(xml) };
}

function redactIsupXml(xml) {
  return String(xml || '').replace(
    /(<(?:encryptionKey|isupKey|secretKey|authenticationCode|key|password)(?:\s[^>]*)?>)[\s\S]*?(<\/(?:encryptionKey|isupKey|secretKey|authenticationCode|key|password)>)/gi,
    '$1[محجوب]$2'
  );
}

export async function configureIsupTerminal(cfg, options = {}) {
  const credentials = ensureIsupCredentials(cfg, options);
  const receiverHost = options.receiverHost || cfg.isupHost || cfg.pushHost || localAddressForDevice(cfg, options.interfaces);
  if (!receiverHost) {
    return { ok: false, kind: 'no-local-address', messageAr: 'تعذر تحديد عنوان حاسوب الاستقبال على شبكة الواي فاي نفسها؛ لن يُفعّل ISUP، وسيعمل دفع HTTP الفوري مع قراءة المتأخرات.' };
  }
  const endpoints = options.endpoints || [
    '/ISAPI/System/Network/Ehome/1',
    '/ISAPI/System/Network/EhomeList?centerID=1'
  ];
  let endpoint = '';
  let existingXml = '';
  let lastError = null;
  for (const candidate of endpoints) {
    try {
      const current = await deviceRequestResilient(cfg, 'GET', candidate, undefined, options);
      if (/<Ehome|<EHome|<ISUP/i.test(String(current.text || ''))) {
        endpoint = candidate;
        existingXml = String(current.text || '');
        break;
      }
      lastError = new Error('استجاب الجهاز دون إعدادات EHome قابلة للقراءة.');
      lastError.kind = 'http';
    } catch (err) {
      if (err?.code === 'DEVICE_AUTH' || err?.code === 'DEVICE_LOCKED') throw err;
      lastError = err;
    }
  }
  if (!endpoint) {
    return {
      ok: false, kind: lastError?.kind || 'unsupported',
      messageAr: 'لم يعرض جهاز البصمة إعدادات ISUP/EHome عبر ISAPI؛ لن يُغيّر إعداد المنصة ولن يُعطّل Hik-Connect، وسيعمل دفع HTTP الفوري مع قراءة المتأخرات.'
    };
  }
  const snapshotPath = options.snapshotPath || cfg.isupSnapshotPath || '';
  let snapshotSaved = false;
  if (snapshotPath) {
    try {
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fs.writeFileSync(snapshotPath, JSON.stringify({
        savedAt: new Date().toISOString(), endpoint, xml: existingXml
      }, null, 2), { encoding: 'utf8', mode: 0o600 });
      snapshotSaved = true;
    } catch { /* configuration still stops unless receiver is ready */ }
  }
  const receiverReady = options.receiverReady ?? cfg.isupReceiverReady ?? false;
  if (!receiverReady) {
    return {
      ok: false, kind: 'receiver-unavailable', endpoint, snapshotSaved,
      messageAr: 'حُفظ إعداد ISUP السابق للتراجع، لكن مستقبل ISUP لا يستمع بعد؛ لن يُفعّل ISUP على الجهاز ولن يُعطّل Hik-Connect، وسيعمل دفع HTTP الفوري مع قراءة المتأخرات.'
    };
  }
  const built = buildIsupTerminalXml(existingXml, {
    serverAddress: receiverHost,
    registrationPort: credentials.registrationPort,
    alarmPort: credentials.alarmPort,
    deviceId: credentials.deviceId,
    key: cfg.isupKey
  });
  if (!built.ok) {
    return {
      ok: false, kind: 'schema-incomplete', endpoint, snapshotSaved, missing: built.missing,
      messageAr: 'إعدادات ISUP التي عرضها الجهاز ناقصة الحقول الأساسية؛ لن يُرسل ضبط مخمّن ولن يُعطّل Hik-Connect، وسيعمل دفع HTTP الفوري مع قراءة المتأخرات.'
    };
  }
  try {
    await deviceRequestResilient(cfg, 'PUT', endpoint, undefined, {
      ...options, rawBody: built.xml, contentType: 'application/xml'
    });
    const verify = await deviceRequestResilient(cfg, 'GET', endpoint, undefined, options);
    const verifyXml = String(verify.text || '');
    const verified = verifyXml.includes(receiverHost) &&
      verifyXml.includes(String(credentials.registrationPort)) &&
      verifyXml.includes(credentials.deviceId);
    if (!verified) throw new Error('لم يظهر ضبط ISUP الجديد عند إعادة قراءته من الجهاز.');
    cfg.isupConfiguredHost = receiverHost;
    return {
      ok: true, kind: 'configured', endpoint, snapshotSaved, receiverHost,
      registrationPort: credentials.registrationPort, alarmPort: credentials.alarmPort,
      messageAr: 'ضُبط ISUP 5.0 على جهاز البصمة ليرسل إلى مستقبل حاسوب الاستقبال عبر الواي فاي، وحُفظ الإعداد السابق للتراجع. قد يتوقف Hik-Connect لأن تفعيل ISUP يعطّل الوصول إلى المنصات الأخرى، وتبقى قراءة المتأخرات عاملة.'
    };
  } catch (err) {
    if (err?.code === 'DEVICE_AUTH' || err?.code === 'DEVICE_LOCKED') throw err;
    let rolledBack = false;
    try {
      await deviceRequestResilient(cfg, 'PUT', endpoint, undefined, {
        ...options, rawBody: existingXml, contentType: 'application/xml'
      });
      rolledBack = true;
    } catch { /* original error is reported; backlog remains */ }
    return {
      ok: false, kind: err?.kind || 'configure-failed', endpoint, snapshotSaved, rolledBack,
      messageAr: `تعذر إتمام ضبط ISUP والتحقق منه (${arabicErrorMessage(err)}) ${rolledBack ? 'أُعيد الإعداد السابق إلى الجهاز.' : 'تعذرت إعادة الإعداد السابق تلقائيًا.'} سيعمل دفع HTTP الفوري مع قراءة المتأخرات.`
    };
  }
}

export function parseIsupBridgeMessage(input, cfg = {}) {
  let message = input;
  if (typeof input === 'string') {
    try { message = JSON.parse(input); } catch {
      return { type: 'invalid', ok: false, messageAr: 'وصلت رسالة غير مفهومة من جسر ISUP؛ ستستمر قراءة المتأخرات.' };
    }
  }
  if (!message || typeof message !== 'object') {
    return { type: 'invalid', ok: false, messageAr: 'وصلت رسالة غير مفهومة من جسر ISUP؛ ستستمر قراءة المتأخرات.' };
  }
  const type = String(message.type || '').trim().toLowerCase();
  const deviceId = String(message.deviceId || message.deviceID || '').trim();
  if (deviceId && cfg.isupDeviceId && deviceId !== cfg.isupDeviceId) {
    return { type: 'auth-rejected', ok: false, reason: 'device-id', messageAr: 'رفض مستقبل ISUP تسجيل جهاز لا يطابق معرّف الربط المحفوظ.' };
  }
  if (type === 'auth' || type === 'auth-rejected') {
    const accepted = message.accepted === true && message.keyMatches === true;
    return accepted
      ? { type: 'auth-ok', ok: true, deviceId, messageAr: 'قبل مستقبل ISUP مفتاح ربط جهاز البصمة.' }
      : { type: 'auth-rejected', ok: false, reason: 'key', messageAr: 'رفض مستقبل ISUP تسجيل جهاز البصمة لأن مفتاح الربط غير مطابق.' };
  }
  if (type === 'event') {
    const parsed = message.event && typeof message.event === 'object'
      ? parsePushedAccessEvent('application/json', JSON.stringify(message.event), cfg)
      : parsePushedAccessEvent(message.contentType || '', message.body || '', cfg);
    return {
      type: 'event', ok: true, deviceId, events: parsed.events,
      ignored: parsed.ignored, messageAr: 'وصل حدث بصمة عبر ISUP.'
    };
  }
  const known = {
    ready: 'بدأ مستقبل ISUP في الاستماع على حاسوب الاستقبال.',
    registered: 'سجّل جهاز البصمة نفسه في مستقبل ISUP.',
    disconnected: 'انقطع اتصال جهاز البصمة بمستقبل ISUP؛ ستجري إعادة الاتصال وستستمر قراءة المتأخرات.',
    heartbeat: 'مستقبل ISUP يعمل.',
    unavailable: 'مستقبل ISUP غير متاح؛ سيعمل دفع HTTP الفوري مع قراءة المتأخرات.',
    error: 'حدث خطأ في مستقبل ISUP؛ ستجري إعادة تشغيله وستستمر قراءة المتأخرات.'
  };
  if (known[type]) {
    return {
      type, ok: !['unavailable', 'error'].includes(type), deviceId,
      reason: String(message.reason || ''), messageAr: known[type]
    };
  }
  return { type: 'invalid', ok: false, messageAr: 'وصلت رسالة غير معروفة من جسر ISUP؛ ستستمر قراءة المتأخرات.' };
}

function readPendingEvents(pendingPath) {
  if (!pendingPath) return [];
  try {
    return fs.readFileSync(pendingPath, 'utf8').split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line)).filter((event) => event?.personId && event?.timestamp);
  } catch { return []; }
}

function writePendingEvents(pendingPath, events) {
  if (!pendingPath) return false;
  try {
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.writeFileSync(pendingPath, events.map((event) => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''));
    return true;
  } catch { return false; }
}

/**
 * Supervise the native ISUP bridge. In production it starts only
 * with a verified API profile; a simulated spawnImpl is accepted in
 * tests. Events are queued durably before delivery, exactly like
 * HTTP push, and bridge death restarts with backoff while polling
 * and HTTP push continue independently.
 */
export function startIsupReceiver(cfg, options = {}) {
  ensureIsupCredentials(cfg, options);
  const inspection = options.inspection || inspectIsupLibraries(cfg, options);
  const statusPath = options.statusPath || '';
  const pendingPath = options.pendingPath || cfg.isupPendingPath || cfg.pushPendingPath || '';
  const controller = {
    ready: false,
    registered: false,
    status: inspection.status,
    inspection,
    restarts: 0,
    rejectedAuth: 0,
    stop() { this.stopped = true; try { this.child?.kill(); } catch { /* already gone */ } },
    child: null,
    stopped: false
  };
  const report = (patch, messageAr) => {
    Object.assign(controller, patch);
    writeSyncStatus(statusPath, {
      isupState: controller.status,
      isupReady: controller.ready,
      isupRegistered: controller.registered,
      isupMessageAr: messageAr || ''
    });
    if (typeof options.onStatus === 'function') {
      try { options.onStatus({ ...controller, messageAr }); } catch { /* observer only */ }
    }
    const logPath = options.diagnosticLogPath || cfg.diagnosticLogPath || '';
    if (logPath && messageAr) {
      appendDeviceDiagnostic(logPath, {
        kind: `isup-${controller.status}`, ip: splitDeviceAddress(cfg.deviceIp).host,
        transport: 'isup', messageAr
      });
    }
  };
  const deliver = async (events) => {
    if (!events.length) return;
    if (typeof options.onEvents === 'function') return options.onEvents(events);
    return pushToKelany(cfg, events, { ...deviceHealthOk(cfg), transport: 'isup' });
  };
  const flushPending = async () => {
    const pending = readPendingEvents(pendingPath);
    if (!pending.length) return;
    try {
      await deliver(pending);
      writePendingEvents(pendingPath, []);
    } catch { /* next event/restart/backlog retries */ }
  };
  const handleMessage = async (line) => {
    const parsed = parseIsupBridgeMessage(line, cfg);
    if (parsed.type === 'ready') {
      cfg.isupReceiverReady = true;
      report({ ready: true, status: 'listening' }, parsed.messageAr);
      if (typeof options.onReady === 'function') {
        try { options.onReady(controller); } catch { /* configuration retries in main loop */ }
      }
    } else if (parsed.type === 'registered' || parsed.type === 'auth-ok') {
      report({ registered: true, status: 'registered' }, parsed.messageAr);
    } else if (parsed.type === 'auth-rejected') {
      controller.rejectedAuth += 1;
      report({ registered: false, status: 'auth-rejected' }, parsed.messageAr);
    } else if (parsed.type === 'disconnected') {
      report({ registered: false, status: 'disconnected' }, parsed.messageAr);
    } else if (parsed.type === 'event') {
      const queued = [...readPendingEvents(pendingPath), ...parsed.events];
      writePendingEvents(pendingPath, queued);
      if (parsed.events.length) {
        writeSyncStatus(statusPath, {
          state: 'running', lastPushAt: new Date().toISOString(),
          lastPunchAt: parsed.events[parsed.events.length - 1].timestamp,
          transport: 'isup', lastErrorAr: ''
        });
        console.log(`وصل حدث بصمة فوري عبر ISUP: ${parsed.events.length} بصمة.`);
      }
      await flushPending();
    } else if (parsed.type === 'unavailable' || parsed.type === 'error') {
      cfg.isupReceiverReady = false;
      report({ ready: false, registered: false, status: parsed.type }, parsed.messageAr);
    }
    return parsed;
  };
  controller.handleMessage = handleMessage;

  const simulated = typeof options.spawnImpl === 'function' || typeof options.bridgeImpl === 'function';
  if (!simulated && inspection.status !== 'ready-to-start') {
    cfg.isupReceiverReady = false;
    report({ ready: false, registered: false, status: inspection.status }, inspection.messageAr);
    console.log(inspection.messageAr);
    return controller;
  }

  const maxRestarts = Number(options.maxRestarts ?? 5);
  const restartDelayMs = Number(options.restartDelayMs ?? 30000);
  const spawnBridge = () => {
    if (controller.stopped) return;
    let child;
    if (typeof options.bridgeImpl === 'function') {
      child = options.bridgeImpl(cfg, inspection);
    } else if (typeof options.spawnImpl === 'function') {
      child = options.spawnImpl(cfg, inspection);
    } else {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const bridgePath = cfg.isupBridgePath || path.join(here, 'isup-bridge.ps1');
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const ps32 = path.join(systemRoot, 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const powershell = fs.existsSync(ps32) ? ps32 : 'powershell.exe';
      child = spawn(powershell, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bridgePath
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.end(JSON.stringify({
        cmsDll: inspection.cms.path,
        alarmDll: inspection.alarm.path,
        apiProfile: cfg.isupApiProfile || '',
        deviceId: cfg.isupDeviceId,
        key: cfg.isupKey,
        registrationPort: cfg.isupRegistrationPort,
        alarmPort: cfg.isupAlarmPort
      }));
    }
    controller.child = child;
    let buffer = '';
    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines.filter(Boolean)) handleMessage(line).catch(() => {});
    });
    child.stderr?.on('data', () => { /* never echo native stderr/secrets */ });
    let exited = false;
    const onExit = () => {
      if (exited || controller.stopped) return;
      exited = true;
      cfg.isupReceiverReady = false;
      report(
        { ready: false, registered: false, status: 'restarting' },
        'توقف جسر ISUP؛ ستجري إعادة تشغيله تلقائيًا وستستمر قراءة المتأخرات ودفع HTTP.'
      );
      if (controller.restarts < maxRestarts) {
        controller.restarts += 1;
        const delay = Math.min(300000, restartDelayMs * 2 ** Math.min(controller.restarts - 1, 4));
        const timer = setTimeout(spawnBridge, delay);
        timer.unref?.();
      }
    };
    child.on?.('close', onExit);
    child.on?.('error', onExit);
    flushPending().catch(() => {});
  };
  report({ status: simulated ? 'simulated-starting' : 'starting' },
    simulated ? 'بدأت محاكاة مستقبل ISUP للاختبار.' : 'يجري بدء مستقبل ISUP على حاسوب الاستقبال.');
  spawnBridge();
  return controller;
}

// ---------- Kelany client ----------

async function pushToKelany(cfg, events, health = null, attempts = 4) {
  const url = `${cfg.kelanyUrl.replace(/\/$/, '')}/api/devices/attendance/events`;
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const { res, body } = await requestJsonWithDeadline(fetch, url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.deviceToken}`
        },
        body: JSON.stringify(health ? { events, health } : { events })
      }, 20000, 'إرسال البصمات إلى كيلاني');
      if (res.status === 401) {
        const err = new Error('كيلاني رفض رمز الجهاز (401)؛ سيُفتح الربط بكود قصير جديد تلقائيًا.');
        err.status = 401;
        err.code = 'DEVICE_UNAUTHORIZED';
        throw err;
      }
      if (!res.ok) {
        const httpErr = new Error(res.status === 429
          ? 'كيلاني مشغول مؤقتًا بسبب كثرة الطلبات؛ ستُعاد المحاولة تلقائيًا.'
          : res.status >= 500
            ? 'حدث خطأ مؤقت في خدمة كيلاني؛ ستُعاد المحاولة تلقائيًا.'
            : `رفض كيلاني إرسال البصمات (الرمز ${res.status})؛ ستُعاد المحاولة تلقائيًا.`);
        httpErr.status = res.status;
        httpErr.code = 'KELANY_HTTP';
        throw httpErr;
      }
      return body;
    } catch (err) {
      lastErr = err;
      if (err && err.status === 401) throw err;
      if (attempt < attempts - 1) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
  throw lastErr;
}

// ---------- main loop ----------

export function deviceHealthOk(cfg) {
  return {
    deviceOk: true,
    transport: String(cfg.deviceTransport || deviceEndpoint(cfg).scheme),
    agentVersion: SYNC_VERSION
  };
}

export function deviceHealthError(cfg, err) {
  return {
    deviceOk: false,
    transport: String(err?.transport || cfg.deviceTransport || deviceEndpoint(cfg).scheme),
    errorCode: String(err?.code || 'DEVICE_UNREACHABLE'),
    errorAr: arabicErrorMessage(err),
    agentVersion: SYNC_VERSION
  };
}

/**
 * One or two failed Wi-Fi cycles must not flip a terminal that read
 * successfully minutes ago to «لا يقرأ». deviceOk:null is a neutral
 * agent heartbeat: Kelany updates agentLastSeenAt/transport/version
 * and preserves the last successful read and error. Only the third
 * consecutive failed cycle (or an explicit auth refusal) is reported
 * as deviceOk:false.
 */
export function deviceHealthTransient(cfg, err, failureCount = 1) {
  return {
    deviceOk: null,
    transport: String(err?.transport || cfg.deviceTransport || deviceEndpoint(cfg).scheme),
    errorCode: 'DEVICE_TRANSIENT',
    errorAr: `تعثرت قراءة جهاز البصمة مؤقتًا في المحاولة ${failureCount}؛ تجري إعادة المحاولة تلقائيًا عبر القنوات البديلة، ولم تُفقد البصمات المحفوظة على الجهاز.`,
    agentVersion: SYNC_VERSION
  };
}

async function reportDeviceHealth(cfg, health) {
  // One attempt only: the next 30-second poll is the retry, and a
  // Kelany outage must not turn health reporting into a storm.
  await pushToKelany(cfg, [], health, 1);
}

export const BACKLOG_FIRST_RUN_DAYS = 14;
const SYNC_OVERLAP_MS = 5 * 60000;

/** Long backlogs scan a day at a time; the steady state an hour at
 * a time. Live 2026-12-30: after a week without a delivered punch
 * every poll rescanned ~168 hourly windows from the last punch,
 * pushing a Kelany health heartbeat for EACH empty hour, so Kelany
 * showed connected/reading with a fresh heartbeat while the scan
 * restarted on any transient failure long before reaching today —
 * and the new punch never arrived. Daily windows + persisted scan
 * progress + one heartbeat make the backlog finish in seconds and
 * resume where it stopped. */
export function syncChunkMs(rangeMs) {
  return rangeMs > 48 * 3600000 ? 24 * 3600000 : 3600000;
}

/** Where this poll starts scanning. Anchor is the later of the last
 * delivered punch and the last fully scanned window, minus the
 * 5-minute overlap (server dedup makes the overlap harmless). A
 * future anchor (device clock ahead, future-dated punch) must never
 * park the scan in the future while real punches arrive: rescan
 * the last two hours instead. First run reaches back
 * BACKLOG_FIRST_RUN_DAYS so a punch from before the outage is
 * delivered, not just today's. */
export function syncWindowStart(state, now) {
  const anchors = [state?.lastEventTime, state?.scannedThrough]
    .map((v) => Date.parse(String(v || '')))
    .filter((v) => !Number.isNaN(v));
  if (!anchors.length) return new Date(now.getTime() - BACKLOG_FIRST_RUN_DAYS * 24 * 3600000);
  const anchor = Math.max(...anchors);
  if (anchor > now.getTime() + SYNC_OVERLAP_MS) return new Date(now.getTime() - 2 * 3600000);
  return new Date(anchor - SYNC_OVERLAP_MS);
}

function readSyncState(statePath) {
  let state = {};
  for (const candidatePath of [statePath, statePath + '.bak']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
      if (parsed && typeof parsed === 'object') { state = parsed; break; }
    } catch { /* first run / corrupt state: try backup */ }
  }
  // Scan progress lives in its own file: state.json (the delivered-
  // punch watermark) is written only after Kelany accepts events,
  // while empty-window progress may advance during an outage.
  try {
    const scan = JSON.parse(fs.readFileSync(statePath + '.scan.json', 'utf8'));
    if (scan?.scannedThrough) state = { ...state, scannedThrough: scan.scannedThrough };
  } catch { /* no scan progress yet */ }
  return state;
}

function writeJsonAtomic(filePath, value) {
  const text = JSON.stringify(value, null, 2);
  const tmp = filePath + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    try { fs.writeFileSync(filePath, text); return true; } catch { return false; }
  }
}

export async function syncOnce(cfg, statePath, statusPath = '', options = {}) {
  const state = readSyncState(statePath);
  const now = options.now ? new Date(options.now) : new Date();
  const from = syncWindowStart(state, now);
  const chunkMs = syncChunkMs(now.getTime() - from.getTime());
  let lastEventTime = String(state.lastEventTime || '');
  if (lastEventTime && Date.parse(lastEventTime) > now.getTime()) {
    lastEventTime = now.toISOString();
  }
  let totalEvents = 0;
  let totalIgnored = 0;
  const totalIgnoredMinors = {};
  let lastPunchAt = '';
  let stateWriteFailed = false;
  const totalCounts = { received: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 };

  // Progress is persisted after every window that was proven empty
  // or whose events Kelany accepted. lastEventTime NEVER advances
  // before a successful push; scannedThrough only covers windows
  // with nothing left to send, so a transient failure or restart
  // resumes instead of rescanning the whole backlog.
  const persistProgress = (scannedThrough, deliveredEvents) => {
    if (!writeJsonAtomic(statePath + '.scan.json', { scannedThrough })) {
      stateWriteFailed = true; /* dedup covers the rescan */
    }
    if (deliveredEvents) {
      if (writeJsonAtomic(statePath, { lastEventTime, scannedThrough })) {
        try { fs.copyFileSync(statePath, statePath + '.bak'); } catch { /* backup only */ }
      } else {
        stateWriteFailed = true;
      }
    }
  };

  const processWindow = async (windowStart, windowEnd) => {
    let raw;
    try {
      // End-exclusive windows: an event exactly on a boundary
      // belongs to the next window only (device times are whole
      // seconds), so it is not pushed twice as a duplicate.
      const fetchEnd = windowEnd < now
        ? new Date(Math.max(windowStart.getTime(), windowEnd.getTime() - 1000))
        : windowEnd;
      raw = await fetchDeviceEvents(cfg, windowStart, fetchEnd, options);
    } catch (err) {
      // A Wi-Fi timeout/refusal is not a window-size problem:
      // splitting would repeat the whole HTTP/HTTPS/SDK fallback
      // for every half and bury the backlog. Resume this exact
      // window next cycle from persisted scan progress instead.
      const noSplit = ['DEVICE_AUTH', 'DEVICE_LOCKED', 'DEVICE_SDK_MISSING', 'DEVICE_UNAUTHORIZED', 'DEVICE_TIMEOUT', 'DEVICE_HTTP_CLOSED', 'DEVICE_UNREACHABLE'];
      if (windowEnd.getTime() - windowStart.getTime() > 3600000 && !noSplit.includes(err?.code)) {
        const mid = new Date(windowStart.getTime() + Math.floor((windowEnd.getTime() - windowStart.getTime()) / 2));
        await processWindow(windowStart, mid);
        await processWindow(mid, windowEnd);
        return;
      }
      throw err;
    }
    const { events, ignored, ignoredMinors } = parseAcsEvents(raw, cfg.grantedMinors, cfg.failedMinors);
    // No Kelany call for an empty window: one heartbeat at the end
    // of the poll, not one per empty hour of backlog.
    for (let i = 0; i < events.length; i += 100) {
      const part = await pushToKelany(cfg, events.slice(i, i + 100), deviceHealthOk(cfg));
      for (const k of Object.keys(totalCounts)) totalCounts[k] += Number(part[k] || 0);
    }
    totalEvents += events.length;
    totalIgnored += ignored;
    for (const [k, v] of Object.entries(ignoredMinors)) {
      totalIgnoredMinors[k] = (totalIgnoredMinors[k] || 0) + v;
    }
    if (events.length) {
      lastPunchAt = events[events.length - 1].timestamp;
      // Cap at now: a future-dated punch (device clock ahead) is
      // quarantined by Kelany and must not park the watermark in
      // the future, hiding every real punch until then.
      const capped = new Date(Math.min(Date.parse(lastPunchAt), now.getTime())).toISOString();
      if (!lastEventTime || Date.parse(capped) > Date.parse(lastEventTime)) lastEventTime = capped;
    }
    persistProgress(windowEnd.toISOString(), events.length > 0);
  };

  for (let chunkStart = from; chunkStart < now; chunkStart = new Date(chunkStart.getTime() + chunkMs)) {
    const chunkEnd = new Date(Math.min(now.getTime(), chunkStart.getTime() + chunkMs));
    await processWindow(chunkStart, chunkEnd);
  }
  if (!totalEvents) await pushToKelany(cfg, [], deviceHealthOk(cfg));

  const unmappedNote = totalCounts.unmapped > 0
    ? `وصلت إلى كيلاني ${totalCounts.unmapped} بصمة غير مرتبطة بموظف؛ اربط رقم الشخص على الجهاز بموظف من صفحة الحضور، وستُحتسب البصمات المحفوظة.`
    : '';
  writeSyncStatus(statusPath, {
    state: 'running',
    lastSyncAt: new Date().toISOString(),
    lastPunchAt: lastPunchAt || undefined,
    lastCounts: totalCounts,
    ignoredMinors: totalIgnoredMinors,
    scannedThrough: now.toISOString(),
    transport: String(cfg.deviceTransport || deviceEndpoint(cfg).scheme),
    lastErrorAr: unmappedNote || (stateWriteFailed
      ? 'تعذر حفظ تقدّم المزامنة على القرص؛ ستُعاد قراءة النافذة الأخيرة ولن تتكرر البصمات في كيلاني.'
      : ''),
    lastErrorCode: ''
  });
  const stamp = now.toLocaleTimeString('en-GB');
  const ignoredDetail = totalIgnored
    ? ` | أنواع متجاهلة: ${Object.entries(totalIgnoredMinors).map(([k, v]) => `${k}×${v}`).join('، ')}`
    : '';
  console.log(
    `[${stamp}] جهاز: ${totalEvents} بصمة (${totalIgnored} حدث غير حضور تم تجاهله) | كيلاني: جديد ${totalCounts.inserted}، ` +
    `مكرر ${totalCounts.duplicates}، غير مرتبط ${totalCounts.unmapped}، فاشل ${totalCounts.failed}${ignoredDetail}`
  );
  return { totalEvents, totalIgnored, ignoredMinors: totalIgnoredMinors, counts: totalCounts, lastPunchAt, from: from.toISOString() };
}

/**
 * Single-instance guard: Desktop icon + Startup shortcut + scheduled
 * task may all fire at logon, but only one copy may poll the device.
 * The lock file holds the running pid; a stale lock (crashed copy)
 * is taken over. Exits 0 when another copy is alive so the scheduled
 * task restart-on-failure does not loop. --once bypasses the lock.
 */
export function lockDecision({ pid, alive, mtimeMs, nowMs = Date.now() }) {
  if (!pid && mtimeMs && nowMs - mtimeMs < 10000) return 'wait';
  if (alive) return 'blocked';
  return 'takeover';
}

export function acquireSingleInstanceLock(lockPath, options = {}) {
  const staleMs = options.staleMs || 180000;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}|${Date.now()}|${lockPath}`);
      fs.closeSync(fd);
      const heartbeat = setInterval(() => {
        try {
          const current = fs.readFileSync(lockPath, 'utf8');
          if (current.startsWith(String(process.pid) + '|')) {
            const now = new Date();
            fs.utimesSync(lockPath, now, now);
          }
        } catch { /* lock replaced */ }
      }, 30000);
      heartbeat.unref?.();
      const release = () => {
        try {
          const current = fs.readFileSync(lockPath, 'utf8');
          if (current.startsWith(String(process.pid) + '|')) fs.unlinkSync(lockPath);
        } catch { /* gone */ }
      };
      process.on('exit', release);
      process.on('SIGINT', () => process.exit(0));
      process.on('SIGTERM', () => process.exit(0));
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let pid = 0;
      let mtime = 0;
      try { pid = Number(String(fs.readFileSync(lockPath, 'utf8')).split('|')[0]); } catch { /* unreadable */ }
      try { mtime = fs.statSync(lockPath).mtimeMs; } catch { /* raced */ }
      let alive = false;
      if (pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); alive = true; }
        catch (killErr) { alive = killErr?.code === 'EPERM'; }
      }
      const decision = lockDecision({ pid, alive, mtimeMs: mtime });
      if (decision === 'wait') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
        continue;
      }
      if (decision === 'blocked') {
        console.log('المزامنة تعمل بالفعل في نسخة أخرى؛ ستُغلق هذه النسخة منعًا للتكرار.');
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
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const pollMs = options.pollMs || 3000;
  const requestTimeoutMs = options.requestTimeoutMs || 8000;
  const startAttempts = options.startAttempts || 5;
  const base = String(kelanyUrl || DEFAULT_KELANY_URL).replace(/\/$/, '');
  const emit = (type, data = {}) => {
    try { onEvent({ type, ...data }); } catch { /* status UI must never break pairing */ }
  };
  const ecdh = crypto.createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();

  emit('step', { step: 4, messageAr: 'جارٍ طلب كود الربط من كيلاني...' });
  log('خطوة 4 من 6: جارٍ طلب كود الربط من كيلاني...');
  let start = null;
  let lastStartErr = null;
  for (let attempt = 1; attempt <= startAttempts && !start; attempt += 1) {
    try {
      const { res, body } = await requestJsonWithDeadline(fetchImpl, `${base}/api/devices/pairing/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicKey: publicKey.toString('base64url') })
      }, requestTimeoutMs, 'طلب كود الربط');
      if (!res.ok || !body.code || !body.pairingId || !body.pollSecret) {
        const err = new Error(res.status === 429
          ? 'كيلاني مشغول مؤقتًا بسبب كثرة طلبات الربط؛ ستُعاد المحاولة تلقائيًا.'
          : res.status >= 500
            ? 'حدث خطأ مؤقت في خدمة كيلاني أثناء بدء الربط؛ ستُعاد المحاولة تلقائيًا.'
            : `رفض كيلاني بدء الربط (الرمز ${res.status})؛ حاول مرة أخرى بعد قليل.`);
        err.status = res.status;
        err.code = 'KELANY_HTTP';
        throw err;
      }
      start = body;
    } catch (err) {
      lastStartErr = err;
      const status = Number(err?.status) || 0;
      const retryable = !status || status === 429 || status >= 500;
      if (!retryable) break;
      if (attempt < startAttempts) {
        const messageAr = `لم تصل المحاولة ${attempt} إلى كيلاني (${arabicErrorMessage(err)})؛ ستُعاد المحاولة تلقائيًا...`;
        emit('retry', { step: 4, attempt, messageAr });
        log(messageAr);
        await new Promise((r) => setTimeout(r, Math.min(2000 * attempt, options.retryDelayMs ?? 2000 * attempt)));
      }
    }
  }
  if (!start) {
    const serverStatus = Number(lastStartErr?.status) || 0;
    const messageAr = serverStatus && serverStatus < 500 && serverStatus !== 429
      ? `رفض كيلاني بدء الربط: ${arabicErrorMessage(lastStartErr)} شغّل setup.bat مرة واحدة لإصدار كود جديد.`
      : `تعذر الوصول إلى كيلاني لطلب كود الربط بعد ${startAttempts} محاولات: ${arabicErrorMessage(lastStartErr)} تأكد من عمل الإنترنت على حاسوب الاستقبال، ثم شغّل setup.bat مرة واحدة.`;
    emit('error', { step: 4, messageAr });
    throw Object.assign(new Error(messageAr), { code: 'PAIRING' });
  }
  const expiresInSeconds = Number(start.expiresInSeconds) || 600;
  emit('code', { step: 5, code: String(start.code), expiresInSeconds, messageAr: 'أدخل هذا الكود في كيلاني: الحضور والانصراف، أجهزة الحضور، ربط بكود قصير.' });
  log('');
  log('==================================================');
  log(`   كود الربط:  ${start.code}`);
  log('==================================================');
  log('خطوة 5 من 6: افتح كيلاني، الحضور والانصراف، أجهزة الحضور،');
  log('واضغط «ربط بكود قصير» بجانب جهاز البصمة وأدخل هذا الكود.');
  log(`الكود صالح لمدة ${Math.round(expiresInSeconds / 60)} دقائق؛ في انتظار الربط...`);
  let deadline = Date.now() + expiresInSeconds * 1000;
  let lastWaitLog = Date.now();
  let transientPollErrors = 0;
  for (;;) {
    if (Date.now() > deadline) {
      const messageAr = 'انتهت صلاحية كود الربط قبل إتمام الربط؛ شغّل setup.bat مرة واحدة لإصدار كود جديد.';
      emit('error', { step: 5, messageAr });
      throw Object.assign(new Error(messageAr), { code: 'PAIRING' });
    }
    await new Promise((r) => setTimeout(r, pollMs));
    let res;
    let body;
    try {
      ({ res, body } = await requestJsonWithDeadline(fetchImpl, `${base}/api/devices/pairing/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairingId: start.pairingId, pollSecret: start.pollSecret })
      }, requestTimeoutMs, 'متابعة الربط'));
      if (!res.ok && (res.status === 429 || res.status >= 500)) {
        const err = new Error(res.status === 429
          ? 'كيلاني مشغول مؤقتًا بسبب كثرة الطلبات أثناء متابعة الربط.'
          : 'حدث خطأ مؤقت في خدمة كيلاني أثناء متابعة الربط.');
        err.status = res.status;
        err.code = 'KELANY_HTTP';
        throw err;
      }
      transientPollErrors = 0;
    } catch (err) {
      transientPollErrors += 1;
      if (transientPollErrors === 1 || transientPollErrors % 5 === 0) {
        const messageAr = `انقطع الإنترنت مؤقتًا أثناء انتظار الربط (${arabicErrorMessage(err)})؛ ما تزال المحاولة مستمرة تلقائيًا، فلا تُغلق النافذة.`;
        emit('retry', { step: 5, attempt: transientPollErrors, messageAr });
        log(messageAr);
      }
      continue;
    }
    if (res.ok && body.status === 'pending') {
      // The server slides expiry while this agent is alive and
      // polling, so a code Muhammad is looking at never dies under
      // him. It only expires after setup stops polling.
      const serverDeadline = Date.parse(String(body.expiresAt || ''));
      if (!Number.isNaN(serverDeadline) && serverDeadline > deadline) deadline = serverDeadline;
      if (Date.now() - lastWaitLog >= 15000) {
        lastWaitLog = Date.now();
        const secondsLeft = Math.max(0, Math.round((deadline - Date.now()) / 1000));
        emit('waiting', { step: 5, code: String(start.code), secondsLeft, messageAr: 'في انتظار إدخال الكود في كيلاني...' });
        log('في انتظار إدخال الكود في كيلاني...');
      }
      continue;
    }
    if (res.ok && body.status === 'approved' && body.encryptedToken && body.serverPublicKey) {
      let token = '';
      try {
        const shared = ecdh.computeSecret(Buffer.from(String(body.serverPublicKey), 'base64url'));
        const key = crypto.createHash('sha256').update(shared).digest();
        const payload = JSON.parse(String(body.encryptedToken));
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64url'));
        decipher.setAuthTag(Buffer.from(payload.tag, 'base64url'));
        token = Buffer.concat([
          decipher.update(Buffer.from(payload.data, 'base64url')),
          decipher.final()
        ]).toString('utf8');
      } catch {
        const messageAr = 'وصل الربط لكن بياناته غير سليمة؛ شغّل setup.bat مرة واحدة لإصدار كود جديد.';
        emit('error', { step: 6, messageAr });
        throw Object.assign(new Error(messageAr), { code: 'PAIRING' });
      }
      if (!isValidDeviceToken(token)) {
        const messageAr = 'وصل الربط لكن الإعدادات غير سليمة؛ شغّل setup.bat مرة واحدة لإصدار كود جديد.';
        emit('error', { step: 6, messageAr });
        throw Object.assign(new Error(messageAr), { code: 'PAIRING' });
      }
      emit('step', { step: 6, messageAr: 'وصل الربط؛ جارٍ التحقق من عمل الرمز فعليًا...' });
      log('خطوة 6 من 6: وصل الربط؛ جارٍ التحقق من عمل الرمز فعليًا...');
      let verifyRes = null;
      for (let attempt = 1; attempt <= 2 && !verifyRes; attempt += 1) {
        try {
          const out = await requestJsonWithDeadline(fetchImpl, `${base}/api/devices/attendance/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ events: [], health: { deviceOk: false, transport: 'unknown', errorCode: 'PAIRING_ONLY', errorAr: 'ارتبط برنامج المزامنة، ولم يُتحقق بعد من قراءة جهاز البصمة للبصمات.', agentVersion: SYNC_VERSION } })
          }, requestTimeoutMs, 'التأكد من الربط');
          verifyRes = out.res;
        } catch {
          if (attempt === 2) verifyRes = null;
        }
      }
      if (!verifyRes || !verifyRes.ok) {
        const err = new Error('وصل الربط لكن كيلاني رفض الرمز؛ سيُعاد الربط بكود جديد تلقائيًا.');
        err.code = 'PAIR_VERIFY_FAILED';
        throw err;
      }
      emit('paired', { step: 6, deviceName: body.deviceName || '', messageAr: 'تم الربط بنجاح والمصادقة تعمل.' });
      log(`تم الربط بنجاح${body.deviceName ? ` مع «${body.deviceName}»` : ''}؛ وصلت الإعدادات وتُحقق من عملها.`);
      return token;
    }
    const messageAr = res.status === 410
      ? 'انتهت صلاحية كود الربط؛ شغّل setup.bat مرة واحدة لإصدار كود جديد.'
      : `لم يكتمل الربط (رد كيلاني ${res.status})؛ شغّل setup.bat مرة واحدة لإصدار كود جديد.`;
    emit('error', { step: 5, messageAr });
    throw Object.assign(new Error(messageAr), { code: 'PAIRING', status: res.status });
  }
}

async function runPairingMode() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const configDir = resolveConfigDir(here);
  const env = mergeConfig(loadEnv(path.join(configDir, '.env')), process.env);
  const urlArg = process.argv.indexOf('--kelany-url');
  const kelanyUrl = (urlArg >= 0 && process.argv[urlArg + 1]) || DEFAULT_KELANY_URL;
  const eventsMode = process.argv.includes('--events');
  const onEvent = eventsMode
    ? (event) => console.log('@@EVENT@@ ' + JSON.stringify(event))
    : undefined;
  const tokenFileArg = process.argv.indexOf('--token-file');
  const tokenFile = tokenFileArg >= 0 ? process.argv[tokenFileArg + 1] : '';
  if (!tokenFile) {
    console.error('يحتاج وضع الربط إلى خيار --token-file من setup.bat؛ شغّل setup.bat بدلًا من التشغيل اليدوي.');
    process.exit(1);
  }
  try {
    let token;
    try {
      token = await pairWithKelany(kelanyUrl, { onEvent });
    } catch (err) {
      if (!err || err.code !== 'PAIR_VERIFY_FAILED') throw err;
      // System-side hiccup, not the manager's steps: re-pair once
      // automatically with a fresh code instead of sending him
      // back through setup or long-token copying.
      console.log('حدثت مشكلة في الربط من جهة النظام؛ سيُصدر كود ربط جديد، فأدخله في كيلاني كما أدخلت السابق تمامًا.');
      if (onEvent) onEvent({ type: 'retry', step: 4, messageAr: 'سيُصدر كود ربط جديد تلقائيًا...' });
      token = await pairWithKelany(kelanyUrl, { onEvent });
    }
    fs.writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    if (onEvent) onEvent({ type: 'error', messageAr: arabicErrorMessage(err) });
    console.error(arabicErrorMessage(err));
    process.exit(1);
  }
}

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const configDir = resolveConfigDir(here);
  const env = decodeB64Config(mergeConfig(loadEnv(path.join(configDir, '.env')), process.env));
  const cfg = {
    deviceIp: String(env.DEVICE_IP || '').trim(),
    deviceUser: env.DEVICE_USER || 'admin',
    devicePass: env.DEVICE_PASS || '',
    kelanyUrl: normalizeKelanyUrl(env.KELANY_URL),
    deviceToken: String(env.DEVICE_TOKEN || '').trim(),
    pollSeconds: Math.min(300, Math.max(10, Number(env.POLL_SECONDS || 30) || 30)),
    deviceSerial: String(env.DEVICE_SERIAL || '').trim(),
    deviceTransport: String(env.DEVICE_TRANSPORT || '').trim().toLowerCase(),
    deviceScheme: String(env.DEVICE_SCHEME || '').trim().toLowerCase(),
    devicePort: Number(env.DEVICE_PORT || 0) || 0,
    sdkPort: Number(env.DEVICE_SDK_PORT || 8000) || 8000,
    sdkDllPath: String(env.DEVICE_SDK_DLL || '').trim(),
    deviceTimeoutMs: Number(env.DEVICE_TIMEOUT_MS || 0) || 0,
    envPath: path.join(configDir, '.env'),
    diagnosticLogPath: path.join(configDir, 'device-diagnostics.log'),
    pushPort: Number(env.DEVICE_PUSH_PORT || PUSH_PORT) || PUSH_PORT,
    pushHost: String(env.DEVICE_PUSH_HOST || '').trim(),
    pushUser: 'kelany',
    pushPassword: String(env.DEVICE_PUSH_PASS || '').trim(),
    pushPendingPath: path.join(configDir, 'push-pending.jsonl'),
    isupDeviceId: String(env.DEVICE_ISUP_ID || '').trim(),
    isupKey: String(env.DEVICE_ISUP_KEY || '').trim(),
    isupRegistrationPort: Number(env.DEVICE_ISUP_REGISTRATION_PORT || ISUP_REGISTRATION_PORT) || ISUP_REGISTRATION_PORT,
    isupAlarmPort: Number(env.DEVICE_ISUP_ALARM_PORT || ISUP_ALARM_PORT) || ISUP_ALARM_PORT,
    isupHost: String(env.DEVICE_ISUP_HOST || '').trim(),
    isupCmsDll: String(env.DEVICE_ISUP_CMS_DLL || '').trim(),
    isupAlarmDll: String(env.DEVICE_ISUP_ALARM_DLL || '').trim(),
    isupApiProfile: String(env.DEVICE_ISUP_API_PROFILE || '').trim(),
    isupBridgeImplemented: false,
    isupPendingPath: path.join(configDir, 'push-pending.jsonl'),
    isupSnapshotPath: path.join(configDir, 'isup-previous-config.json'),
    grantedMinors: parseMinorList(env.GRANTED_MINORS, DEFAULT_GRANTED_MINORS),
    failedMinors: parseMinorList(env.FAILED_MINORS, DEFAULT_FAILED_MINORS)
  };
  const findOnly = process.argv.includes('--find-device') || process.argv.includes('--test-device');
  if (cfg.deviceIp && !/^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$/.test(cfg.deviceIp)) {
    console.error('عنوان جهاز البصمة في الإعدادات غير صحيح؛ شغّل setup.bat مرة واحدة وسيُصلح تلقائيًا.');
    process.exit(1);
  }
  const missing = [
    ['DEVICE_IP', cfg.deviceIp],
    ['DEVICE_PASS', cfg.devicePass],
    ...(findOnly ? [] : [['DEVICE_TOKEN', cfg.deviceToken]])
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`ينقص ملف الإعدادات: ${missing.join('، ')}؛ شغّل setup.bat مرة واحدة لإكمال الإعدادات تلقائيًا.`);
    process.exit(1);
  }
  if (!findOnly && !isValidDeviceToken(cfg.deviceToken)) {
    console.error(`رمز الجهاز في الإعدادات ناقص أو غير صحيح: وصل ${String(cfg.deviceToken).trim().length} حرفًا، والصحيح 48 حرفًا تمامًا ويبدأ بـ kdev_؛ غالبًا قُصّ عند اللصق. شغّل setup.bat مرة واحدة لإصدار كود ربط قصير جديد.`);
    process.exit(1);
  }
  const diagnosticLogPath = path.join(configDir, 'device-diagnostics.log');
  const persistTransport = (result) => {
    if (!result?.transport) return;
    cfg.deviceTransport = result.transport;
    cfg.deviceScheme = result.transport === 'https' ? 'https' : 'http';
    cfg.devicePort = Number(result.port || (result.transport === 'https' ? 443 : result.transport === 'sdk' ? 8000 : 80));
    updateEnvValues(path.join(configDir, '.env'), {
      DEVICE_TRANSPORT: cfg.deviceTransport,
      DEVICE_SCHEME: cfg.deviceScheme,
      DEVICE_PORT: cfg.devicePort
    });
  };
  if (process.argv.includes('--test-device')) {
    const result = await probeDevice(cfg, { logPath: diagnosticLogPath });
    if (result.ok || result.kind === 'auth' || result.kind === 'locked') persistTransport(result);
    console.log('@@DEVICE@@ ' + JSON.stringify(result));
    console.log(result.messageAr);
    if (!result.ok) process.exitCode = result.kind === 'auth' || result.kind === 'locked' ? 4 : 3;
    return;
  }
  if (process.argv.includes('--find-device')) {
    const result = await findDeviceOnLanDetailed(cfg, { logPath: diagnosticLogPath });
    console.log('@@DEVICE_SCAN@@ ' + JSON.stringify(result));
    if (result.found) {
      cfg.deviceIp = result.found;
      updateEnvIp(path.join(configDir, '.env'), result.found);
      if (result.foundTransport) persistTransport({ transport: result.foundTransport, port: result.foundTransport === 'https' ? 443 : 80 });
      console.log(`DEVICE_FOUND=${result.found}`);
      console.log(`وُجد جهاز البصمة على العنوان ${result.found}، وكلمة السر المحفوظة تعمل عليه.`);
    } else if (result.authHost) {
      console.log(`DEVICE_AUTH_HOST=${result.authHost}`);
      console.log(`الجهاز رفض الدخول: وُجد جهاز بصمة يستجيب ويطلب المصادقة على العنوان ${result.authHost}، لكن كلمة السر المحفوظة مرفوضة.`);
      process.exitCode = 4;
    } else {
      console.log('لم يُعثر على جهاز بصمة يستجيب عبر HTTP أو HTTPS في الشبكة الحالية.');
      process.exitCode = 3;
    }
    return;
  }
  if (process.argv.includes('--verify-auth')) {
    try {
      await pushToKelany(cfg, [], {
        deviceOk: false, transport: 'unknown', errorCode: 'PAIRING_ONLY',
        errorAr: 'ارتبط برنامج المزامنة، ولم يُتحقق بعد من قراءة جهاز البصمة للبصمات.',
        agentVersion: SYNC_VERSION
      }, 2);
      console.log('@@AUTH@@ ' + JSON.stringify({ ok: true, kind: 'ok' }));
      console.log('كيلاني: المصادقة ناجحة؛ رمز الجهاز يعمل.');
    } catch (err) {
      // Only a real 401 means the saved pairing is dead. A timeout,
      // firewall block, DNS failure or Kelany 5xx on the reception
      // PC must NEVER make setup generate a new code: approving it
      // rotates the token and kills a pairing that was healthy.
      const kind = isAuthError(err) ? 'auth' : classifyNetworkError(err);
      console.log('@@AUTH@@ ' + JSON.stringify({ ok: false, kind, status: Number(err?.status || 0), messageAr: arabicErrorMessage(err) }));
      console.error(isAuthError(err)
        ? 'كيلاني رفض رمز الجهاز (401)؛ الربط المحفوظ لم يعد صالحًا فعلًا.'
        : `تعذر التحقق من الربط بسبب الشبكة، ولن يُلغى الربط المحفوظ: ${arabicErrorMessage(err)}`);
      process.exitCode = isAuthError(err) ? 2 : 5;
    }
    return;
  }
  if (process.argv.includes('--diagnose')) {
    const started = Date.now();
    const kelany = await (async () => {
      try {
        const { res } = await requestJsonWithDeadline(fetch, `${cfg.kelanyUrl}/api/health`, {}, 10000, 'فحص كيلاني');
        return { ok: res.ok, status: res.status, kind: res.ok ? 'ok' : 'http' };
      } catch (err) { return { ok: false, status: 0, kind: classifyNetworkError(err), messageAr: arabicErrorMessage(err) }; }
    })();
    const ports = {};
    for (const port of [80, 443, 8000]) ports[String(port)] = await tcpProbe(cfg.deviceIp, port, 5000);
    const result = { version: SYNC_VERSION, kelany, deviceIp: cfg.deviceIp, ports, elapsedMs: Date.now() - started };
    console.log('@@DIAGNOSE@@ ' + JSON.stringify(result));
    console.log(kelany.ok ? 'يستجيب كيلاني لحاسوب الاستقبال.' : `لم يستجب كيلاني لحاسوب الاستقبال: ${kelany.messageAr || ('الرمز ' + kelany.status)}`);
    console.log(`منافذ جهاز البصمة: 80=${ports['80'].open ? 'مفتوح' : 'مغلق أو انتهت المهلة'}، 443=${ports['443'].open ? 'مفتوح' : 'مغلق أو انتهت المهلة'}، 8000=${ports['8000'].open ? 'مفتوح' : 'مغلق أو انتهت المهلة'}.`);
    if (!kelany.ok) process.exitCode = 5;
    return;
  }
  const statePath = path.join(configDir, 'state.json');
  const statusPath = path.join(configDir, 'status.json');
  const once = process.argv.includes('--once');
  if (!once) {
    const lockPath = globalLockPath(here);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    if (!acquireSingleInstanceLock(lockPath)) {
      console.error('تعذر الحصول على قفل المزامنة؛ ستعيد الأيقونة المحاولة تلقائيًا.');
      process.exit(1);
    }
  }
  writeSyncStatus(statusPath, { state: 'running', pollSeconds: cfg.pollSeconds, lastErrorAr: '' });
  if (!once) startHttpPushReceiver(cfg, { statusPath });
  const isupReceiver = !once ? startIsupReceiver(cfg, { statusPath }) : null;
  let pushConfiguredForIp = '';
  let pushConfigurePromise = null;
  let lastPushConfigureAt = 0;
  let isupConfiguredForIp = '';
  let isupConfigurePromise = null;
  let lastIsupConfigureAt = 0;
  console.log(`بدأ برنامج مزامنة جهاز البصمة؛ يفحص كل ${cfg.pollSeconds} ثانية. للإيقاف اضغط Ctrl+C.`);
  let unreachableCount = 0;
  let deviceAuthCount = 0;
  let kelanyAuthCount = 0;
  let lastLanScanAt = 0;
  let transientFailureCount = 0;
  for (;;) {
    try {
      await syncOnce(cfg, statePath, statusPath);
      unreachableCount = 0;
      deviceAuthCount = 0;
      kelanyAuthCount = 0;
      transientFailureCount = 0;
      if (!once && pushConfiguredForIp !== cfg.deviceIp && !pushConfigurePromise &&
          Date.now() - lastPushConfigureAt > 600000) {
        lastPushConfigureAt = Date.now();
        pushConfigurePromise = configureHttpPush(cfg)
          .then((result) => {
            console.log(result.messageAr);
            if (result.ok) pushConfiguredForIp = cfg.deviceIp;
          })
          .catch((err) => console.error(`تعذر ضبط دفع البصمات الفوري: ${arabicErrorMessage(err)} ستستمر قراءة المتأخرات.`))
          .finally(() => { pushConfigurePromise = null; });
      }
      if (!once && isupReceiver?.ready && isupConfiguredForIp !== cfg.deviceIp &&
          !isupConfigurePromise && Date.now() - lastIsupConfigureAt > 600000) {
        lastIsupConfigureAt = Date.now();
        isupConfigurePromise = configureIsupTerminal(cfg, { receiverReady: true })
          .then((result) => {
            console.log(result.messageAr);
            if (result.ok) isupConfiguredForIp = cfg.deviceIp;
          })
          .catch((err) => console.error(`تعذر ضبط ISUP: ${arabicErrorMessage(err)} ستستمر قراءة المتأخرات ودفع HTTP.`))
          .finally(() => { isupConfigurePromise = null; });
      }
    } catch (err) {
      const deviceErrorCodes = ['DEVICE_UNREACHABLE','DEVICE_TIMEOUT','DEVICE_HTTP_CLOSED','DEVICE_HTTP','DEVICE_SDK','DEVICE_SDK_MISSING','DEVICE_AUTH','DEVICE_LOCKED'];
      if (deviceErrorCodes.includes(err?.code) && isValidDeviceToken(cfg.deviceToken)) {
        const explicitRefusal = err?.code === 'DEVICE_AUTH' || err?.code === 'DEVICE_LOCKED';
        if (!explicitRefusal) transientFailureCount += 1;
        const health = explicitRefusal || transientFailureCount >= 3
          ? deviceHealthError(cfg, err)
          : deviceHealthTransient(cfg, err, transientFailureCount);
        try { await reportDeviceHealth(cfg, health); } catch { /* next poll retries */ }
      }
      if (!once && ['DEVICE_UNREACHABLE','DEVICE_TIMEOUT','DEVICE_HTTP_CLOSED'].includes(err?.code)) {
        unreachableCount += 1;
        // A moved DHCP address must not wait through three long
        // timeout cycles: scan after the first unreachable cycle,
        // then at most every two minutes while it stays missing.
        if (unreachableCount >= 1 && Date.now() - lastLanScanAt > 120000) {
          lastLanScanAt = Date.now();
          try {
            const scan = await findDeviceOnLanDetailed(cfg, { logPath: diagnosticLogPath });
            const found = scan.found;
            if (found && found !== cfg.deviceIp) {
              cfg.deviceIp = found;
              updateEnvIp(path.join(configDir, '.env'), found);
              if (scan.foundTransport) persistTransport({ transport: scan.foundTransport, port: scan.foundTransport === 'https' ? 443 : 80 });
              console.log(`تغير عنوان جهاز البصمة؛ وُجد على ${found} وحُدّثت الإعدادات تلقائيًا.`);
              unreachableCount = 0;
            }
          } catch { /* keep retrying saved address */ }
        }
      }
      if (err?.code === 'DEVICE_AUTH') deviceAuthCount += 1;
      if (isAuthError(err)) kelanyAuthCount += 1;
      writeSyncStatus(statusPath, {
        state: isAuthError(err) ? 'auth-error' : (err?.code === 'DEVICE_AUTH' && deviceAuthCount >= 3 ? 'device-auth' : 'error'),
        lastErrorAr: arabicErrorMessage(err),
        // Original technical code: record only, never shown as text.
        lastErrorCode: String(err?.causeCode || err?.cause?.code || err?.code || err?.name || '')
      });
      if (!once && err?.code === 'DEVICE_AUTH' && deviceAuthCount >= 3) {
        console.error('رفض جهاز البصمة كلمة السر 3 مرات؛ ستتباطأ المحاولات حتى لا يُقفل الحساب، وستبقى الخدمة عاملة وستفتح الأيقونة الإعداد تلقائيًا.');
      }
      console.error(`[${new Date().toLocaleTimeString('en-GB')}] خطأ: ${arabicErrorMessage(err)} ما تزال الخدمة عاملة وستعيد المحاولة تلقائيًا، والبصمات محفوظة على الجهاز حتى تصل.`);
      if (!once && isAuthError(err)) {
        console.error('توقفت المزامنة لأن كيلاني رفض رمز الجهاز؛ ستفتح الأيقونة الربط بكود قصير جديد.');
        process.exit(2);
      }
    }
    if (once) break;
    const authBackoffCount = Math.max(deviceAuthCount, kelanyAuthCount);
    const backoffSeconds = authBackoffCount > 0
      ? Math.min(300, cfg.pollSeconds * 2 ** Math.min(authBackoffCount, 4))
      : cfg.pollSeconds;
    await new Promise((r) => setTimeout(r, backoffSeconds * 1000));
  }
}

process.on('unhandledRejection', (err) => {
  console.error(`خطأ غير متوقع: ${arabicErrorMessage(err)} سيُغلق البرنامج وستعيد الأيقونة تشغيله تلقائيًا.`);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  console.error(`خطأ غير متوقع: ${arabicErrorMessage(err)} سيُغلق البرنامج وستعيد الأيقونة تشغيله تلقائيًا.`);
  process.exit(1);
});

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const argvPath = fs.realpathSync(path.resolve(process.argv[1]));
    const modulePath = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? argvPath.toLowerCase() === modulePath.toLowerCase()
      : argvPath === modulePath;
  } catch { return false; }
}
if (isMainModule()) {
  if (process.argv.includes('--pair')) runPairingMode();
  else {
    main().catch((err) => {
      console.error(`خطأ: ${arabicErrorMessage(err)} ستعيد الأيقونة المحاولة تلقائيًا.`);
      process.exit(1);
    });
  }
}
