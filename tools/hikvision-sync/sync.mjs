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
import fs from 'node:fs';
import os from 'node:os';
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

export const SYNC_VERSION = '2026-12-29.7';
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

export function updateEnvIp(envPath, newIp) {
  try {
    let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    if (/^DEVICE_IP=.*$/m.test(text)) text = text.replace(/^DEVICE_IP=.*$/m, `DEVICE_IP=${newIp}`);
    else text += `\nDEVICE_IP=${newIp}\n`;
    const tmp = envPath + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, envPath);
    return true;
  } catch { return false; }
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
      const err = new Error(`انتهت مهلة ${labelAr} — كيلاني ما ردش خلال ${Math.round(timeoutMs / 1000)} ثواني.`);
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
  const wrapped = new Error(
    kind === 'timeout'
      ? 'انتهت مهلة اتصال جهاز البصمة — الجهاز ما ردش على خدمة HTTP/ISAPI في الوقت المحدد.'
      : kind === 'refused'
        ? 'جهاز البصمة رفض اتصال HTTP/ISAPI — الخدمة مقفولة أو المنفذ مش مفتوح، وده غير رفض كلمة السر.'
        : 'مش قادرين نوصل لجهاز البصمة على الشبكة — اتأكد إن الكمبيوتر والجهاز على نفس الشبكة.'
  );
  wrapped.code = kind === 'timeout' ? 'DEVICE_TIMEOUT' : kind === 'refused' ? 'DEVICE_HTTP_CLOSED' : 'DEVICE_UNREACHABLE';
  wrapped.kind = kind;
  wrapped.causeCode = String(err?.cause?.code || err?.code || '');
  wrapped.uri = uri;
  return wrapped;
}

async function rawDeviceRequest(cfg, method, uri, bodyObj, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 8000;
  const { host, httpPort } = splitDeviceAddress(cfg.deviceIp);
  const authority = httpPort === 80 ? host : `${host}:${httpPort}`;
  const url = `http://${authority}${uri}`;
  const headers = { ...(options.headers || {}) };
  let body;
  if (bodyObj !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(bodyObj);
  }
  const controller = new AbortController();
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { controller.abort(); } catch { /* settled */ }
      const err = new Error('device request timeout');
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
  });
  const work = (async () => {
    const res = await fetchImpl(url, { method, headers, body, signal: controller.signal });
    const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {}; }
    return { res, text, parsed, url, host, httpPort };
  })();
  try {
    return await Promise.race([work, deadline]);
  } catch (err) {
    throw deviceNetworkError(err, uri);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function authErrorFromResponse(out, uri) {
  const locked = /<lockStatus>\s*locked\s*<\/lockStatus>|"lockStatus"\s*:\s*"locked"/i.test(out.text || '');
  const unlockMatch = String(out.text || '').match(/<unlockTime>\s*(\d+)\s*<\/unlockTime>|"unlockTime"\s*:\s*(\d+)/i);
  const err = new Error(locked
    ? `جهاز البصمة قافل الدخول مؤقتًا بعد محاولات غلط${unlockMatch ? `، استنى ${unlockMatch[1] || unlockMatch[2]} ثانية` : ''} وبعدين اكتب كلمة السر الجديدة.`
    : 'الجهاز رفض الدخول — راجع اسم المستخدم وكلمة السر');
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
    const err = new Error(`الجهاز رد بخطأ HTTP ${out.res.status} على ${uri} — دي مش مشكلة كلمة سر ولا غياب شبكة.`);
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
      `الرسالة=${String(result.messageAr || '').replace(/\s+/g, ' ')}`
    ].join(' | ') + '\n';
    fs.appendFileSync(logPath, line, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Precise setup probe for DS-K1T321EFWX-B and family:
 * TCP 80 (HTTP/ISAPI) + TCP 8000 (Hikvision SDK, diagnostic only),
 * unauthenticated GET /ISAPI/System/deviceInfo, authenticated
 * deviceInfo, then authenticated POST /ISAPI/AccessControl/AcsEvent.
 * Port 8000 open with 80 closed means the terminal is present but
 * HTTP/ISAPI is closed/disabled — not a password problem and not
 * "device absent". Any Digest challenge is reachable/auth.
 */
export async function probeDevice(cfg, options = {}) {
  const { host, httpPort } = splitDeviceAddress(cfg.deviceIp);
  const timeoutMs = options.timeoutMs || 6000;
  const tcpProbeImpl = options.tcpProbeImpl || tcpProbe;
  const ports = await Promise.all([
    tcpProbeImpl(host, httpPort, Math.min(timeoutMs, 3000)),
    tcpProbeImpl(host, 8000, Math.min(timeoutMs, 3000))
  ]);
  const base = { ip: host, httpPort, ports, uri: '/ISAPI/System/deviceInfo' };
  const finish = (result) => {
    const full = { ...base, ...result };
    if (options.logPath) appendDeviceDiagnostic(options.logPath, full);
    return full;
  };
  let challengeOut = null;
  try {
    challengeOut = await rawDeviceRequest(cfg, 'GET', '/ISAPI/System/deviceInfo', undefined, {
      fetchImpl: options.fetchImpl, timeoutMs
    });
  } catch (err) {
    const sdkOpen = ports.some((p) => p.port === 8000 && p.open);
    const httpOpen = ports.some((p) => p.port === httpPort && p.open);
    if (sdkOpen && !httpOpen) {
      return finish({
        ok: false, kind: 'http-closed', causeCode: err.causeCode || '',
        messageAr: 'جهاز البصمة موجود على الشبكة ومنفذ هيكفيجن 8000 مفتوح، بس خدمة HTTP/ISAPI على منفذ 80 مقفولة أو مش مفعّلة. دي مش كلمة سر غلط.'
      });
    }
    return finish({
      ok: false,
      kind: err.kind === 'timeout' ? 'timeout' : err.kind === 'refused' ? 'http-closed' : 'unreachable',
      causeCode: err.causeCode || '',
      messageAr: err.message
    });
  }
  const challengeStatus = challengeOut.res.status;
  const recognized = isHikvisionResponse(challengeStatus, challengeOut.res.headers, challengeOut.text);
  const digestChallenge = isDigestAuthChallenge(challengeStatus, challengeOut.res.headers);
  try {
    const info = await deviceRequest(cfg, 'GET', '/ISAPI/System/deviceInfo', undefined, {
      fetchImpl: options.fetchImpl, timeoutMs
    });
    const model = (info.text.match(/<model>([^<]+)<\/model>/i) || [])[1] || '';
    // Authenticated deviceInfo alone is not sync success: prove the
    // exact AcsEvent path the daemon polls also accepts us.
    await deviceRequest(cfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {
      AcsEventCond: {
        searchID: crypto.randomUUID(), searchResultPosition: 0, maxResults: 1,
        major: 5, minor: 0,
        startTime: localIso(new Date(Date.now() - 60000)),
        endTime: localIso(new Date())
      }
    }, { fetchImpl: options.fetchImpl, timeoutMs });
    return finish({
      ok: true, kind: 'ok', httpStatus: 200, recognized, digestChallenge, model,
      uri: '/ISAPI/AccessControl/AcsEvent?format=json',
      messageAr: 'جهاز البصمة رد على HTTP/ISAPI وكلمة السر ومسار قراءة البصمات شغالين.'
    });
  } catch (err) {
    if (err.code === 'DEVICE_AUTH' || err.code === 'DEVICE_LOCKED') {
      return finish({
        ok: false, kind: err.kind || 'auth', httpStatus: err.status || challengeStatus,
        recognized, digestChallenge, uri: err.uri || base.uri,
        messageAr: 'جهاز البصمة بيرد على الشبكة وطلب مصادقة، بس كلمة السر المحفوظة مرفوضة. اكتب كلمة السر الجديدة مرة واحدة.'
      });
    }
    if (err.code === 'DEVICE_HTTP') {
      // Some firmware can reject deviceInfo yet serve AcsEvent.
      // deviceRequest above stops at deviceInfo, so try the real
      // polling path once before calling it an HTTP/path failure.
      try {
        await deviceRequest(cfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {
          AcsEventCond: {
            searchID: crypto.randomUUID(), searchResultPosition: 0, maxResults: 1,
            major: 5, minor: 0,
            startTime: localIso(new Date(Date.now() - 60000)),
            endTime: localIso(new Date())
          }
        }, { fetchImpl: options.fetchImpl, timeoutMs });
        return finish({
          ok: true, kind: 'ok', httpStatus: 200, recognized, digestChallenge,
          uri: '/ISAPI/AccessControl/AcsEvent?format=json',
          messageAr: 'مسار قراءة البصمات شغال رغم رفض مسار بيانات الجهاز.'
        });
      } catch (acsErr) {
        if (acsErr.code === 'DEVICE_AUTH' || acsErr.code === 'DEVICE_LOCKED') {
          return finish({
            ok: false, kind: acsErr.kind || 'auth', httpStatus: acsErr.status || 401,
            recognized, digestChallenge, uri: acsErr.uri,
            messageAr: 'جهاز البصمة بيرد وطلب مصادقة، بس كلمة السر المحفوظة مرفوضة. اكتب كلمة السر الجديدة مرة واحدة.'
          });
        }
        err = acsErr;
      }
    }
    const sdkOpen = ports.some((p) => p.port === 8000 && p.open);
    return finish({
      ok: false,
      kind: err.kind || (err.code === 'DEVICE_HTTP' ? 'http' : 'unreachable'),
      httpStatus: err.status || challengeStatus,
      recognized, digestChallenge, uri: err.uri || base.uri, causeCode: err.causeCode || '',
      messageAr: sdkOpen && err.code !== 'DEVICE_HTTP'
        ? 'جهاز البصمة موجود ومنفذ 8000 مفتوح، بس HTTP/ISAPI ما كملش الرد. دي مش كلمة سر غلط.'
        : err.message
    });
  }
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
  let authHost = '';
  let authRecognized = false;
  const diagnostics = { scanned: 0, httpResponses: 0, digestChallenges: 0, recognized: 0 };
  const worker = async () => {
    while (!found && index < hosts.length) {
      const host = hosts[index++];
      diagnostics.scanned += 1;
      try {
        const probeCfg = { ...cfg, deviceIp: host };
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
          // A Digest challenge on the ISAPI path is enough to ask
          // for the password, but Never spray credentials
          // at an unidentified host with saved credentials at an unidentified LAN host.
          if (!authHost) authHost = host;
          continue;
        }
        try {
          await deviceRequest(probeCfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {
            AcsEventCond: {
              searchID: crypto.randomUUID(), searchResultPosition: 0, maxResults: 1,
              major: 5, minor: 0,
              startTime: localIso(new Date(Date.now() - 60000)),
              endTime: localIso(new Date())
            }
          }, { fetchImpl, timeoutMs: Math.max(timeoutMs, 4000) });
          found = host;
        } catch (err) {
          if ((err.code === 'DEVICE_AUTH' || err.code === 'DEVICE_LOCKED') && (!authHost || recognized && !authRecognized)) {
            authHost = host;
            authRecognized = recognized;
          }
        }
      } catch { /* no HTTP/ISAPI answer from this host */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length || 1) }, worker));
  const result = { found, authHost: found ? '' : authHost, diagnostics };
  if (options.logPath) {
    appendDeviceDiagnostic(options.logPath, {
      kind: found ? 'scan-found' : authHost ? 'scan-auth' : 'scan-none',
      ip: found || authHost || splitDeviceAddress(cfg.deviceIp).host,
      messageAr: `بحث الشبكة: فحصنا ${diagnostics.scanned} عنوان، رد HTTP ${diagnostics.httpResponses}، تحديات مصادقة ${diagnostics.digestChallenges}، أجهزة هيكفيجن معروفة ${diagnostics.recognized}.`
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

async function fetchDeviceEvents(cfg, fromDate, toDate) {
  const uri = '/ISAPI/AccessControl/AcsEvent?format=json';
  const searchID = crypto.randomUUID();
  const pageSize = 30; // capability max on DS-K1T-series terminals
  const all = [];
  let position = 0;
  const fetchDeadline = Date.now() + 90000;
  for (let page = 0; page < 200; page += 1) {
    if (Date.now() > fetchDeadline) {
      const err = new Error('قراءة بصمات الجهاز طولت أكثر من اللازم — هنحاول تاني لوحدنا.');
      err.code = 'DEVICE_UNREACHABLE';
      throw err;
    }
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
    if (page === 199) {
      const err = new Error('بصمات الجهاز كتير جدًا في الفترة دي — هنقسمها ونحاول تاني لوحدنا.');
      err.code = 'DEVICE_UNREACHABLE';
      throw err;
    }
  }
  return { AcsEvent: { InfoList: all } };
}

// ---------- Kelany client ----------

async function pushToKelany(cfg, events) {
  const url = `${cfg.kelanyUrl.replace(/\/$/, '')}/api/devices/attendance/events`;
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const { res, body } = await requestJsonWithDeadline(fetch, url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.deviceToken}`
        },
        body: JSON.stringify({ events })
      }, 20000, 'إرسال البصمات لكيلاني');
      if (res.status === 401) {
        const err = new Error('كيلاني رفض رمز الجهاز (401) — هنفتح الربط بكود قصير جديد لوحدنا');
        err.status = 401;
        err.code = 'DEVICE_UNAUTHORIZED';
        throw err;
      }
      if (!res.ok) throw new Error(`كيلاني رد بخطأ (رمز ${res.status}) — هحاول تاني`);
      return body;
    } catch (err) {
      lastErr = err;
      if (err && err.status === 401) throw err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
  throw lastErr;
}

// ---------- main loop ----------

async function syncChunk(cfg, from, to, statusPath) {
  const raw = await fetchDeviceEvents(cfg, from, to);
  const { events, ignored, ignoredMinors } = parseAcsEvents(raw, cfg.grantedMinors, cfg.failedMinors);
  let counts = { received: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 };
  if (!events.length) await pushToKelany(cfg, []);
  for (let i = 0; i < events.length; i += 100) {
    const part = await pushToKelany(cfg, events.slice(i, i + 100));
    for (const k of Object.keys(counts)) counts[k] += Number(part[k] || 0);
  }
  return { events, ignored, ignoredMinors, counts };
}

async function syncOnce(cfg, statePath, statusPath = '') {
  let watermark = null;
  for (const candidatePath of [statePath, statePath + '.bak']) {
    try {
      const state = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
      if (state.lastEventTime && !Number.isNaN(Date.parse(state.lastEventTime))) {
        watermark = new Date(state.lastEventTime);
        break;
      }
    } catch { /* first run / corrupt state: try backup */ }
  }
  const now = new Date();
  const from = watermark
    ? new Date(watermark.getTime() - 5 * 60000)
    : new Date(now.getTime() - 7 * 24 * 3600000);
  // Hourly chunks: a long outage advances the watermark piece by
  // piece instead of failing forever on one giant window.
  let totalEvents = 0;
  let totalIgnored = 0;
  let lastPunchAt = '';
  const totalCounts = { received: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 };
  for (let chunkStart = from; chunkStart < now; chunkStart = new Date(chunkStart.getTime() + 3600000)) {
    const chunkEnd = new Date(Math.min(now.getTime(), chunkStart.getTime() + 3600000));
    const { events, ignored, counts } = await syncChunk(cfg, chunkStart, chunkEnd, statusPath);
    totalEvents += events.length;
    totalIgnored += ignored;
    for (const k of Object.keys(totalCounts)) totalCounts[k] += counts[k];
    if (events.length) {
      lastPunchAt = events[events.length - 1].timestamp;
      const stateText = JSON.stringify({ lastEventTime: lastPunchAt }, null, 2);
      const stateTmp = statePath + '.tmp-' + process.pid;
      try {
        fs.writeFileSync(stateTmp, stateText);
        fs.renameSync(stateTmp, statePath);
        fs.copyFileSync(statePath, statePath + '.bak');
      } catch {
        try { fs.writeFileSync(statePath, stateText); } catch { /* dedup covers retry */ }
      }
    }
  }
  writeSyncStatus(statusPath, {
    state: 'running',
    lastSyncAt: new Date().toISOString(),
    lastPunchAt: lastPunchAt || undefined,
    lastCounts: totalCounts,
    lastErrorAr: ''
  });
  const stamp = now.toLocaleTimeString('en-GB');
  console.log(
    `[${stamp}] جهاز: ${totalEvents} بصمة (${totalIgnored} حدث غير حضور تم تجاهله) | كيلاني: جديد ${totalCounts.inserted}، ` +
    `مكرر ${totalCounts.duplicates}، غير مرتبط ${totalCounts.unmapped}، فاشل ${totalCounts.failed}`
  );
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
        console.log('المزامنة شغالة أصلًا في نسخة تانية — النسخة دي هتقفل عشان ما يحصلش تكرار.');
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

  emit('step', { step: 4, messageAr: 'بنطلب كود الربط من كيلاني...' });
  log('خطوة 4 من 6: بنطلب كود الربط من كيلاني...');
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
        const err = new Error(body.message || `كيلاني رفض بدء الربط (رمز ${res.status}) — جرّب تاني بعد شوية.`);
        err.status = res.status;
        throw err;
      }
      start = body;
    } catch (err) {
      lastStartErr = err;
      const status = Number(err?.status) || 0;
      const retryable = !status || status === 429 || status >= 500;
      if (!retryable) break;
      if (attempt < startAttempts) {
        const messageAr = `محاولة ${attempt} ما وصلتش لكيلاني (${arabicErrorMessage(err)}) — بنعيد المحاولة لوحدنا...`;
        emit('retry', { step: 4, attempt, messageAr });
        log(messageAr);
        await new Promise((r) => setTimeout(r, Math.min(2000 * attempt, options.retryDelayMs ?? 2000 * attempt)));
      }
    }
  }
  if (!start) {
    const serverStatus = Number(lastStartErr?.status) || 0;
    const messageAr = serverStatus && serverStatus < 500 && serverStatus !== 429
      ? `كيلاني رفض بدء الربط: ${arabicErrorMessage(lastStartErr)} شغّل setup.bat مرة واحدة عشان يطلع كود جديد.`
      : `مش قادرين نوصل لكيلاني لطلب كود الربط بعد ${startAttempts} محاولات: ${arabicErrorMessage(lastStartErr)} اتأكد إن النت شغال على كمبيوتر الاستقبال، وبعدين شغّل setup.bat مرة واحدة.`;
    emit('error', { step: 4, messageAr });
    throw new Error(messageAr);
  }
  const expiresInSeconds = Number(start.expiresInSeconds) || 600;
  emit('code', { step: 5, code: String(start.code), expiresInSeconds, messageAr: 'اكتب الكود ده في كيلاني: الحضور والانصراف، أجهزة الحضور، ربط بكود قصير.' });
  log('');
  log('==================================================');
  log(`   كود الربط:  ${start.code}`);
  log('==================================================');
  log('خطوة 5 من 6: افتح كيلاني، الحضور والانصراف، أجهزة الحضور،');
  log('واضغط «ربط بكود قصير» جنب جهاز البصمة واكتب الكود ده.');
  log(`الكود صالح ${Math.round(expiresInSeconds / 60)} دقائق — مستني الربط...`);
  const deadline = Date.now() + expiresInSeconds * 1000;
  let lastWaitLog = Date.now();
  let transientPollErrors = 0;
  for (;;) {
    if (Date.now() > deadline) {
      const messageAr = 'كود الربط انتهى قبل ما يتربط — شغّل setup.bat مرة واحدة عشان يطلع كود جديد.';
      emit('error', { step: 5, messageAr });
      throw new Error(messageAr);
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
        const err = new Error(body.message || `كيلاني مشغول لحظة (رمز ${res.status})`);
        err.status = res.status;
        throw err;
      }
      transientPollErrors = 0;
    } catch (err) {
      transientPollErrors += 1;
      if (transientPollErrors === 1 || transientPollErrors % 5 === 0) {
        const messageAr = `النت قطع لحظة وإحنا مستنيين الربط (${arabicErrorMessage(err)}) — لسه بنحاول لوحدنا، ما تقفلش النافذة.`;
        emit('retry', { step: 5, attempt: transientPollErrors, messageAr });
        log(messageAr);
      }
      continue;
    }
    if (res.ok && body.status === 'pending') {
      if (Date.now() - lastWaitLog >= 15000) {
        lastWaitLog = Date.now();
        const secondsLeft = Math.max(0, Math.round((deadline - Date.now()) / 1000));
        emit('waiting', { step: 5, code: String(start.code), secondsLeft, messageAr: 'لسه مستنيين إدخال الكود في كيلاني...' });
        log('لسه مستنيين إدخال الكود في كيلاني...');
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
        const messageAr = 'الربط وصل بس بياناته مش سليمة — شغّل setup.bat مرة واحدة عشان يطلع كود جديد.';
        emit('error', { step: 6, messageAr });
        throw new Error(messageAr);
      }
      if (!isValidDeviceToken(token)) {
        const messageAr = 'الربط وصل بس الإعدادات مش سليمة — شغّل setup.bat مرة واحدة عشان يطلع كود جديد.';
        emit('error', { step: 6, messageAr });
        throw new Error(messageAr);
      }
      emit('step', { step: 6, messageAr: 'وصل الربط، بنتأكد إن الرمز شغال فعلًا...' });
      log('خطوة 6 من 6: وصل الربط، بنتأكد إن الرمز شغال فعلًا...');
      let verifyRes = null;
      for (let attempt = 1; attempt <= 2 && !verifyRes; attempt += 1) {
        try {
          const out = await requestJsonWithDeadline(fetchImpl, `${base}/api/devices/attendance/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ events: [] })
          }, requestTimeoutMs, 'التأكد من الربط');
          verifyRes = out.res;
        } catch {
          if (attempt === 2) verifyRes = null;
        }
      }
      if (!verifyRes || !verifyRes.ok) {
        const err = new Error('الربط وصل بس كيلاني رفض الرمز — هنعيد الربط بكود جديد لوحدنا.');
        err.code = 'PAIR_VERIFY_FAILED';
        throw err;
      }
      emit('paired', { step: 6, deviceName: body.deviceName || '', messageAr: 'تم الربط بنجاح والمصادقة شغالة.' });
      log(`تم الربط بنجاح${body.deviceName ? ` مع «${body.deviceName}»` : ''} — الإعدادات وصلت واتأكدنا إنها شغالة.`);
      return token;
    }
    const messageAr = body.message || `الربط ما كملش (رد كيلاني ${res.status}) — شغّل setup.bat مرة واحدة عشان يطلع كود جديد.`;
    emit('error', { step: 5, messageAr });
    throw new Error(messageAr);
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
    console.error('وضع الربط محتاج --token-file من setup.bat — شغّل setup.bat بدل التشغيل اليدوي.');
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
      console.log('حصلت مشكلة في الربط من ناحية النظام — هنطلع كود ربط جديد، اكتبه في كيلاني زي اللي قبله بالضبط.');
      if (onEvent) onEvent({ type: 'retry', step: 4, messageAr: 'هنطلع كود ربط جديد لوحدنا...' });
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
    grantedMinors: parseMinorList(env.GRANTED_MINORS, DEFAULT_GRANTED_MINORS),
    failedMinors: parseMinorList(env.FAILED_MINORS, DEFAULT_FAILED_MINORS)
  };
  const findOnly = process.argv.includes('--find-device') || process.argv.includes('--test-device');
  if (cfg.deviceIp && !/^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$/.test(cfg.deviceIp)) {
    console.error('عنوان جهاز البصمة في الإعدادات مش مظبوط — شغّل setup.bat مرة واحدة وهيصلحه لوحده.');
    process.exit(1);
  }
  const missing = [
    ['DEVICE_IP', cfg.deviceIp],
    ['DEVICE_PASS', cfg.devicePass],
    ...(findOnly ? [] : [['DEVICE_TOKEN', cfg.deviceToken]])
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`ناقص في ملف .env: ${missing.join('، ')} — انسخ .env.example إلى .env واملأه (شوف README.md)`);
    process.exit(1);
  }
  if (!findOnly && !isValidDeviceToken(cfg.deviceToken)) {
    console.error(`رمز الجهاز في .env ناقص أو مش مظبوط: وصل ${String(cfg.deviceToken).trim().length} حرف والمفروض 48 حرف بالضبط ويبدأ بـ kdev_ — غالبًا اللصق اتقص. شغّل setup.bat مرة واحدة وهيطلع كود ربط قصير جديد.`);
    process.exit(1);
  }
  const diagnosticLogPath = path.join(configDir, 'device-diagnostics.log');
  if (process.argv.includes('--test-device')) {
    const result = await probeDevice(cfg, { logPath: diagnosticLogPath });
    console.log('@@DEVICE@@ ' + JSON.stringify(result));
    console.log(result.messageAr);
    if (!result.ok) process.exitCode = result.kind === 'auth' || result.kind === 'locked' ? 4 : 3;
    return;
  }
  if (process.argv.includes('--find-device')) {
    const result = await findDeviceOnLanDetailed(cfg, { logPath: diagnosticLogPath });
    console.log('@@DEVICE_SCAN@@ ' + JSON.stringify(result));
    if (result.found) {
      console.log(`DEVICE_FOUND=${result.found}`);
      console.log(`لقينا جهاز البصمة على العنوان ${result.found} وكلمة السر المحفوظة شغالة عليه.`);
    } else if (result.authHost) {
      console.log(`DEVICE_AUTH_HOST=${result.authHost}`);
      console.log(`لقينا جهاز بصمة بيرد وبيطلب مصادقة على العنوان ${result.authHost}، بس كلمة السر المحفوظة مرفوضة.`);
      process.exitCode = 4;
    } else {
      console.log('ما لقيناش جهاز بصمة بيرد على HTTP/ISAPI في الشبكة الحالية.');
      process.exitCode = 3;
    }
    return;
  }
  if (process.argv.includes('--verify-auth')) {
    await pushToKelany(cfg, []);
    console.log('كيلاني: المصادقة ناجحة — رمز الجهاز شغال.');
    return;
  }
  const statePath = path.join(configDir, 'state.json');
  const statusPath = path.join(configDir, 'status.json');
  const once = process.argv.includes('--once');
  if (!once) {
    const lockPath = globalLockPath(here);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    if (!acquireSingleInstanceLock(lockPath)) {
      console.error('مش قادرين ناخد قفل المزامنة — الأيقونة هتحاول تاني لوحدها.');
      process.exit(1);
    }
  }
  writeSyncStatus(statusPath, { state: 'running', pollSeconds: cfg.pollSeconds, lastErrorAr: '' });
  console.log(`وكيل مزامنة جهاز البصمة بدأ — كل ${cfg.pollSeconds} ثانية. للإيقاف: Ctrl+C`);
  let unreachableCount = 0;
  let deviceAuthCount = 0;
  let lastLanScanAt = 0;
  for (;;) {
    try {
      await syncOnce(cfg, statePath, statusPath);
      unreachableCount = 0;
      deviceAuthCount = 0;
    } catch (err) {
      if (!once && ['DEVICE_UNREACHABLE','DEVICE_TIMEOUT','DEVICE_HTTP_CLOSED'].includes(err?.code)) {
        unreachableCount += 1;
        if (unreachableCount >= 3 && Date.now() - lastLanScanAt > 600000) {
          lastLanScanAt = Date.now();
          try {
            const found = await findDeviceOnLan(cfg);
            if (found && found !== cfg.deviceIp) {
              cfg.deviceIp = found;
              updateEnvIp(path.join(configDir, '.env'), found);
              console.log(`عنوان جهاز البصمة اتغير، لقيناه على ${found} وحدثنا الإعدادات لوحدنا.`);
              unreachableCount = 0;
            }
          } catch { /* keep retrying saved address */ }
        }
      }
      if (err?.code === 'DEVICE_AUTH') deviceAuthCount += 1;
      writeSyncStatus(statusPath, {
        state: isAuthError(err) ? 'auth-error' : (err?.code === 'DEVICE_AUTH' && deviceAuthCount >= 3 ? 'device-auth' : 'error'),
        lastErrorAr: arabicErrorMessage(err)
      });
      if (!once && err?.code === 'DEVICE_AUTH' && deviceAuthCount >= 3) {
        console.error('جهاز البصمة رفض كلمة السر 3 مرات — وقفنا المحاولة عشان ما يقفلش الحساب، والأيقونة هتفتح الإعداد لوحدها.');
        process.exit(3);
      }
      console.error(`[${new Date().toLocaleTimeString('en-GB')}] خطأ: ${arabicErrorMessage(err)}${isAuthError(err) ? ' — المزامنة وقفت عشان ما تفضلش تحاول برمز مرفوض. شغّل setup.bat مرة واحدة.' : ` — هحاول تاني بعد ${cfg.pollSeconds} ثانية`}`);
      if (isAuthError(err)) process.exit(2);
    }
    if (once) break;
    const backoffSeconds = deviceAuthCount > 0
      ? Math.min(1800, cfg.pollSeconds * 2 ** deviceAuthCount)
      : cfg.pollSeconds;
    await new Promise((r) => setTimeout(r, backoffSeconds * 1000));
  }
}

process.on('unhandledRejection', (err) => {
  console.error(`خطأ غير متوقع: ${arabicErrorMessage(err)} — البرنامج هيقفل والأيقونة هتشغله تاني لوحدها.`);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  console.error(`خطأ غير متوقع: ${arabicErrorMessage(err)} — البرنامج هيقفل والأيقونة هتشغله تاني لوحدها.`);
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
      console.error(`خطأ: ${arabicErrorMessage(err)} — الأيقونة هتحاول تاني لوحدها.`);
      process.exit(isAuthError(err) ? 2 : 1);
    });
  }
}
