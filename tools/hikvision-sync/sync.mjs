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

/**
 * Kelany device tokens are exactly `kdev_` + 43 base64url chars
 * (48 total). A shorter value is a truncated paste into the setup
 * console — it can never authenticate, so fail loudly at startup
 * with the received length instead of a bare 401 from Kelany.
 */
export function isValidDeviceToken(token) {
  return /^kdev_[A-Za-z0-9_-]{43}$/.test(String(token || '').trim());
}

export const SYNC_VERSION = '2026-12-30.1';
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
  if (bodyObj !== undefined) {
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
  let out = await rawDeviceRequest(cfg, method, uri, bodyObj, options);
  for (let authAttempt = 0; authAttempt < 2 && out.res.status === 401; authAttempt += 1) {
    const challenge = out.res.headers.get('www-authenticate') || '';
    if (!/digest/i.test(challenge)) throw authErrorFromResponse(out, uri);
    out = await rawDeviceRequest(cfg, method, uri, bodyObj, {
      ...options,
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

async function deviceFetch(cfg, uri, bodyObj, timeoutMs = 15000, options = {}) {
  const out = await deviceRequest(cfg, 'POST', uri, bodyObj, { ...options, timeoutMs });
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
  const timeoutMs = options.timeoutMs || 6000;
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
  const timeoutMs = options.timeoutMs || 6000;
  const tcpProbeImpl = options.tcpProbeImpl || tcpProbe;
  const saved = deviceEndpoint(cfg);
  const portNumbers = [...new Set([80, 443, 8000, 8443, saved.port])];
  const ports = await Promise.all(
    portNumbers.map((port) => tcpProbeImpl(host, port, Math.min(timeoutMs, 3000)))
  );
  const base = { ip: host, httpPort: saved.port, ports, uri: '/ISAPI/System/deviceInfo' };
  const finish = (result) => {
    const full = { ...base, ...result };
    if (options.logPath) appendDeviceDiagnostic(options.logPath, full);
    return full;
  };
  const sdkOpen = ports.some((p) => p.port === 8000 && p.open);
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
  const concurrency = options.concurrency || 32;
  const timeoutMs = options.timeoutMs || 900;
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
              fetchImpl, timeoutMs: Math.max(timeoutMs, 4000)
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

async function fetchDeviceEvents(cfg, fromDate, toDate) {
  const uri = '/ISAPI/AccessControl/AcsEvent?format=json';
  const searchID = crypto.randomUUID();
  const pageSize = 30; // capability max on DS-K1T-series terminals
  const all = [];
  let position = 0;
  let lastSignature = '';
  const fetchDeadline = Date.now() + 90000;
  for (let page = 0; page < 200; page += 1) {
    if (Date.now() > fetchDeadline) {
      const err = new Error('استغرقت قراءة بصمات الجهاز وقتًا أطول من المسموح به؛ ستُعاد المحاولة تلقائيًا.');
      err.code = 'DEVICE_UNREACHABLE';
      throw err;
    }
    const out = await deviceRequest(cfg, 'POST', uri, {
      AcsEventCond: {
        searchID,
        searchResultPosition: position,
        maxResults: pageSize,
        major: 5,
        minor: 0,
        startTime: localIso(fromDate),
        endTime: localIso(toDate)
      }
    }, { timeoutMs: 15000 });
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
    transport: String(cfg.deviceTransport || deviceEndpoint(cfg).scheme),
    errorCode: String(err?.code || 'DEVICE_UNREACHABLE'),
    errorAr: arabicErrorMessage(err),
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
      raw = await fetchDeviceEvents(cfg, windowStart, fetchEnd);
    } catch (err) {
      const noSplit = ['DEVICE_AUTH', 'DEVICE_LOCKED', 'DEVICE_SDK_MISSING', 'DEVICE_UNAUTHORIZED'];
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
    for (const port of [80, 443, 8000]) ports[String(port)] = await tcpProbe(cfg.deviceIp, port, 3000);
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
  console.log(`بدأ برنامج مزامنة جهاز البصمة؛ يفحص كل ${cfg.pollSeconds} ثانية. للإيقاف اضغط Ctrl+C.`);
  let unreachableCount = 0;
  let deviceAuthCount = 0;
  let kelanyAuthCount = 0;
  let lastLanScanAt = 0;
  let lastTransportHealAt = 0;
  for (;;) {
    try {
      await syncOnce(cfg, statePath, statusPath);
      unreachableCount = 0;
      deviceAuthCount = 0;
      kelanyAuthCount = 0;
    } catch (err) {
      const deviceErrorCodes = ['DEVICE_UNREACHABLE','DEVICE_TIMEOUT','DEVICE_HTTP_CLOSED','DEVICE_HTTP','DEVICE_SDK','DEVICE_SDK_MISSING','DEVICE_AUTH','DEVICE_LOCKED'];
      if (!once && deviceErrorCodes.includes(err?.code) && err?.code !== 'DEVICE_AUTH' && err?.code !== 'DEVICE_LOCKED' && Date.now() - lastTransportHealAt > 300000) {
        lastTransportHealAt = Date.now();
        // Self-heal transport changes without Muhammad: HTTP may
        // have been disabled while HTTPS/SDK still work, or the
        // reverse after a firmware/settings change.
        try {
          const probe = await probeDevice(cfg, { logPath: diagnosticLogPath });
          if (probe.ok) {
            persistTransport(probe);
            console.log(`تغيرت قناة قراءة جهاز البصمة؛ ستستمر القراءة عبر ${probe.transport === 'sdk' ? 'SDK 8000' : probe.transport.toUpperCase()} تلقائيًا.`);
            unreachableCount = 0;
            deviceAuthCount = 0;
            continue;
          }
          if (probe.kind === 'auth' || probe.kind === 'locked') {
            persistTransport(probe);
            err = Object.assign(new Error(probe.messageAr), { code: probe.kind === 'locked' ? 'DEVICE_LOCKED' : 'DEVICE_AUTH', kind: probe.kind });
          }
        } catch { /* report original error below */ }
      }
      if (deviceErrorCodes.includes(err?.code) && isValidDeviceToken(cfg.deviceToken)) {
        try { await reportDeviceHealth(cfg, deviceHealthError(cfg, err)); } catch { /* next poll retries */ }
      }
      if (!once && ['DEVICE_UNREACHABLE','DEVICE_TIMEOUT','DEVICE_HTTP_CLOSED'].includes(err?.code)) {
        unreachableCount += 1;
        if (unreachableCount >= 3 && Date.now() - lastLanScanAt > 600000) {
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
