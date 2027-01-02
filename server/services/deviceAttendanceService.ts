import crypto from 'node:crypto';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { cairoDateString, getEmployeeOrThrow, getHrSettings, isValidDateString, parseCairoTimestamp } from './hrService.ts';
import { syncAttendanceLogs, syncMonthsForEventDate } from './attendanceService.ts';

/**
 * Hikvision attendance terminal integration (migration 056).
 *
 * Architecture: the terminal lives on the hotel LAN, Kelany runs in
 * the cloud and cannot reach it. A small sync agent on the hotel PC
 * (tools/hikvision-sync) polls the device over ISAPI and pushes
 * punches here with a per-device Bearer token. Only the token's
 * sha256 hash is stored; the plaintext is shown to the manager
 * exactly once at creation/regeneration.
 *
 * Every delivered punch lands in device_punch_inbox first — MAPPED
 * (turned into an attendance_events row), UNMAPPED (person number
 * not linked to an employee yet; backfilled when the manager maps
 * it) or FAILED (device refused the auth; never an attendance
 * event). Nothing is silently dropped. dedup_key makes agent
 * retries and watermark overlap safe.
 *
 * Method CHECK: attendance_events.method only allows
 * QR/FINGERPRINT/MANUAL/KIOSK_PIN in both dialects (SQLite cannot
 * alter a CHECK without rebuilding the append-only log), so device
 * punches are method='FINGERPRINT', source='hikvision', and the
 * exact auth type (face/fingerprint/card/PIN) is kept in notes and
 * in the inbox auth_type column. UI label: «جهاز البصمة».
 */

function devError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

export interface AttendanceDeviceRow {
  id: number;
  property_id: number;
  name: string;
  model: string;
  serial: string;
  token_hash: string;
  last_seen_at: string | Date | null;
  agent_last_seen_at?: string | Date | null;
  device_last_read_at?: string | Date | null;
  last_punch_at?: string | Date | null;
  device_last_error_at?: string | Date | null;
  device_last_error_code?: string | null;
  device_last_error_ar?: string | null;
  device_transport?: string | null;
  agent_version?: string | null;
  push_secret_hash?: string | null;
  push_last_at?: string | null;
  push_last_result?: string | null;
  created_at: string;
}

export interface PunchInput {
  personId?: unknown;
  timestamp?: unknown;
  authType?: unknown;
  result?: unknown;
}

export interface DeviceHealthInput {
  deviceOk?: unknown;
  transport?: unknown;
  errorCode?: unknown;
  errorAr?: unknown;
  agentVersion?: unknown;
}

export interface IngestCounts {
  received: number;
  inserted: number;
  duplicates: number;
  unmapped: number;
  failed: number;
}

export function hashDeviceToken(token: string): string {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function newDeviceToken(): string {
  return `kdev_${crypto.randomBytes(32).toString('base64url')}`;
}

/** Public shape — token_hash NEVER leaves the server. */
const DEVICE_HEALTH_FRESH_MS = 180000;

function isoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function isFresh(value: string | null, nowMs = Date.now()): boolean {
  if (!value) return false;
  const at = new Date(value).getTime();
  return !Number.isNaN(at) && nowMs - at <= DEVICE_HEALTH_FRESH_MS && at - nowMs <= 60000;
}

/**
 * Direct HTTP Listening push is the primary, adopted transport
 * (Muhammad, 2027-01-02: اعتماد بدون حزم). Device status therefore
 * derives from the last direct push and its result — never from the
 * legacy sync-agent heartbeat, so stopping the old package does not
 * mark the terminal «واقف». The agent fields remain for history and
 * optional backlog only; nothing is deleted.
 */
function publicDevice(row: AttendanceDeviceRow, pushStaleHours = 26): Record<string, unknown> {
  const agentLastSeenAt = isoOrNull(row.agent_last_seen_at || row.last_seen_at);
  const deviceLastReadAt = isoOrNull(row.device_last_read_at);
  const lastDeviceErrorAt = isoOrNull(row.device_last_error_at);
  const agentConnected = isFresh(agentLastSeenAt);
  const errorAfterRead = Boolean(
    lastDeviceErrorAt && (!deviceLastReadAt || new Date(lastDeviceErrorAt).getTime() >= new Date(deviceLastReadAt).getTime())
  );
  const deviceReading = agentConnected && isFresh(deviceLastReadAt) && !errorAfterRead;
  const pushConfigured = Boolean(String(row.push_secret_hash || ''));
  const pushLastAt = isoOrNull(row.push_last_at);
  const pushAgeMs = pushLastAt ? Date.now() - new Date(pushLastAt).getTime() : null;
  const pushStale = pushConfigured && (pushAgeMs === null || pushAgeMs > pushStaleHours * 3600000);
  const pushStatus = !pushConfigured ? 'not-configured'
    : !pushLastAt ? 'waiting-first-push'
    : pushStale ? 'stale' : 'receiving';
  return {
    id: row.id,
    name: row.name,
    model: row.model,
    serial: row.serial,
    // Legacy field = agent heartbeat only; the UI must not call
    // this terminal connectivity.
    lastSeenAt: agentLastSeenAt,
    agentLastSeenAt,
    agentConnected,
    agentStatus: agentLastSeenAt ? (agentConnected ? 'connected' : 'disconnected') : 'never',
    deviceLastReadAt,
    deviceReading,
    deviceStatus: deviceReading ? 'reading' : (deviceLastReadAt || lastDeviceErrorAt ? 'not-reading' : 'never'),
    lastPunchAt: isoOrNull(row.last_punch_at),
    // When direct push is receiving, legacy-package errors are
    // noise that frightens staff — hide them entirely.
    lastDeviceErrorAt: pushStatus === 'receiving' ? null : lastDeviceErrorAt,
    lastDeviceErrorCode: pushStatus === 'receiving' ? '' : String(row.device_last_error_code || ''),
    lastDeviceErrorAr: pushStatus === 'receiving' ? '' : String(row.device_last_error_ar || ''),
    deviceTransport: String(row.device_transport || ''),
    agentVersion: String(row.agent_version || ''),
    // Direct push (migration 105): configured/last-arrival only —
    // the secret itself never leaves the server after generation.
    pushConfigured,
    pushLastAt,
    // Plain Arabic only: strip the technical diagnostic tail.
    pushLastResult: String(row.push_last_result || '').split('|')[0].trim()
      .replace('متجاهل', 'حدث باب لا يُحسب بصمة'),
    primaryTransport: 'direct-push',
    pushStatus,
    pushStale,
    pushStaleHours,
    pushAgeHours: pushAgeMs === null ? null : Math.max(0, Math.round((pushAgeMs / 3600000) * 10) / 10),
    legacyAgentOptional: true,
    createdAt: row.created_at
  };
}

const DEVICE_TRANSPORTS = new Set(['http', 'https', 'sdk', 'push', 'unknown']);

/**
 * Record one agent heartbeat + terminal-health report. An empty
 * punch batch alone never proves the terminal readable: only an
 * explicit deviceOk report (or actual punches, handled by ingest)
 * advances device_last_read_at.
 */
export async function recordDeviceHealth(
  db: Db,
  device: AttendanceDeviceRow,
  health: DeviceHealthInput | undefined,
  punchesProvedRead = false,
  lastPunchAt: string | null = null
): Promise<void> {
  const now = new Date().toISOString();
  const hasHealth = Boolean(health && typeof health === 'object');
  const deviceOk = punchesProvedRead || (hasHealth && health!.deviceOk === true);
  const deviceFailed = hasHealth && health!.deviceOk === false && !punchesProvedRead;
  const transportRaw = hasHealth ? String(health!.transport || '').trim().toLowerCase() : '';
  const transport = DEVICE_TRANSPORTS.has(transportRaw) ? transportRaw : '';
  const errorCode = deviceFailed ? String(health!.errorCode || 'DEVICE_UNREACHABLE').trim().slice(0, 64) : '';
  const errorAr = deviceFailed
    ? String(health!.errorAr || 'جهاز البصمة لا يرد حاليًا.').trim().slice(0, 500)
    : '';
  const agentVersion = hasHealth ? String(health!.agentVersion || '').trim().slice(0, 32) : '';
  // Build the SET list in JS: binding JS booleans / nulls into CASE
  // expressions poisoned the Postgres transaction live (25P02 on
  // 2026-12-29) while SQLite accepted them. Only strings are bound.
  // Direct push is not the legacy agent: a terminal push must not
  // fake an agent heartbeat (adoption without package, 2027-01-02).
  const isDirectPush = transport === 'push';
  const sets: string[] = isDirectPush ? [] : ['last_seen_at = ?', 'agent_last_seen_at = ?'];
  const params: unknown[] = isDirectPush ? [] : [now, now];
  if (deviceOk) {
    sets.push('device_last_read_at = ?', 'device_last_error_at = NULL',
      "device_last_error_code = ''", "device_last_error_ar = ''");
    params.push(now);
  } else if (deviceFailed) {
    sets.push('device_last_error_at = ?', 'device_last_error_code = ?', 'device_last_error_ar = ?');
    params.push(now, errorCode, errorAr);
  }
  if (lastPunchAt) {
    sets.push('last_punch_at = CASE WHEN last_punch_at IS NULL OR ? > last_punch_at THEN ? ELSE last_punch_at END');
    params.push(lastPunchAt, lastPunchAt);
  }
  if (transport) { sets.push('device_transport = ?'); params.push(transport); }
  if (agentVersion) { sets.push('agent_version = ?'); params.push(agentVersion); }
  if (!sets.length) return;
  params.push(device.id);
  await db.prepare(`UPDATE attendance_devices SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

export async function listDevices(db: Db, propertyId: number): Promise<Array<Record<string, unknown>>> {
  const rows = await db
    .prepare('SELECT * FROM attendance_devices WHERE property_id = ? ORDER BY id ASC')
    .all(propertyId) as AttendanceDeviceRow[];
  const settings = await getHrSettings(db, propertyId);
  return rows.map((row) => publicDevice(row, settings.devicePushStaleHours));
}

export async function createDevice(
  db: Db,
  propertyId: number,
  input: { name?: unknown; model?: unknown; serial?: unknown },
  actor: AuthUser
): Promise<{ device: Record<string, unknown>; token: string }> {
  const name = String(input.name || '').trim();
  if (!name) throw devError('VALIDATION_ERROR', 'اسم الجهاز مطلوب (مثال: جهاز بصمة الاستقبال)');
  if (name.length > 120 || String(input.model || '').length > 120 || String(input.serial || '').length > 120) {
    throw devError('VALIDATION_ERROR', 'بيانات الجهاز طويلة جدًا — الاسم والموديل والرقم التسلسلي بحد أقصى 120 حرفًا');
  }
  const token = newDeviceToken();
  const res = await db
    .prepare(
      `INSERT INTO attendance_devices (property_id, name, model, serial, token_hash)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(propertyId, name, String(input.model || '').trim(), String(input.serial || '').trim(), hashDeviceToken(token));
  const id = Number(res.lastInsertRowid);
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'ATTENDANCE_DEVICE_CREATED', entityType: 'ATTENDANCE_DEVICE', entityId: id,
    after: { name, model: String(input.model || '').trim() }
  });
  const row = await db.prepare('SELECT * FROM attendance_devices WHERE id = ?').get(id) as AttendanceDeviceRow;
  return { device: publicDevice(row), token };
}

export async function regenerateDeviceToken(
  db: Db,
  propertyId: number,
  deviceId: number,
  actor: AuthUser
): Promise<{ device: Record<string, unknown>; token: string }> {
  const row = await db
    .prepare('SELECT * FROM attendance_devices WHERE id = ? AND property_id = ?')
    .get(deviceId, propertyId) as AttendanceDeviceRow | undefined;
  if (!row) throw devError('NOT_FOUND', 'الجهاز غير موجود', 404);
  const token = newDeviceToken();
  await db.prepare('UPDATE attendance_devices SET token_hash = ? WHERE id = ?').run(hashDeviceToken(token), deviceId);
  // QA 2026-12-28: an approved-but-undelivered pairing holds the
  // PREVIOUS token encrypted — regenerating rotates it away, so
  // delivering it would hand the agent a dead token it saves as if
  // pairing succeeded (sync 401 forever, no honest error). Expire
  // it so the poll answers «انتهى» and the agent re-pairs.
  try {
    await db
      .prepare(
        `UPDATE device_pairing_codes
         SET status = 'expired', code_hash = '', encrypted_token = '', server_public_key = ''
         WHERE device_id = ? AND status = 'approved'`
      )
      .run(deviceId);
  } catch { /* table absent on a pre-087 database */ }
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'ATTENDANCE_DEVICE_TOKEN_REGENERATED', entityType: 'ATTENDANCE_DEVICE', entityId: deviceId,
    after: { name: row.name }
  });
  return { device: publicDevice(row), token };
}

/**
 * Delete a registered device (e.g. an old duplicate registration).
 *
 * Historical punches are NEVER deleted or broken: device_punch_inbox
 * rows keep everything (person, time, status, employee and
 * attendance_event links) and only lose the device attribution
 * (device_id = NULL — the column is nullable in both dialects).
 * attendance_events does not reference the device at all, so the
 * attendance log and payroll history are untouched. Refusing the
 * delete when punches exist would make old duplicate devices that
 * actually received punches undeletable, which is exactly the case
 * this exists for. The audit log preserves the device identity and
 * how many punches were detached. The device token dies with the
 * row, so a sync agent still using it gets 401 from then on.
 */
export async function deleteDevice(
  db: Db,
  propertyId: number,
  deviceId: number,
  actor: AuthUser
): Promise<{ deleted: true; device: { id: number; name: string }; detachedPunches: number }> {
  const row = await db
    .prepare('SELECT * FROM attendance_devices WHERE id = ? AND property_id = ?')
    .get(deviceId, propertyId) as AttendanceDeviceRow | undefined;
  if (!row) throw devError('NOT_FOUND', 'الجهاز غير موجود', 404);
  const detached = await db
    .prepare('UPDATE device_punch_inbox SET device_id = NULL WHERE device_id = ? AND property_id = ?')
    .run(deviceId, propertyId);
  // Pairing rows reference the device (migration 087): remove them
  // with the device or the FK blocks the delete. They hold no
  // history worth keeping — ciphertext is wiped on delivery anyway.
  try {
    await db.prepare('DELETE FROM device_pairing_codes WHERE device_id = ?').run(deviceId);
  } catch { /* table absent on a pre-087 database */ }
  await db.prepare('DELETE FROM attendance_devices WHERE id = ? AND property_id = ?').run(deviceId, propertyId);
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'ATTENDANCE_DEVICE_DELETED', entityType: 'ATTENDANCE_DEVICE', entityId: deviceId,
    before: { name: row.name, model: row.model, serial: row.serial, detachedPunches: Number(detached.changes || 0) }
  });
  return { deleted: true, device: { id: deviceId, name: row.name }, detachedPunches: Number(detached.changes || 0) };
}

/**
 * Resolve a Bearer token to its device, or null. Lookup is by hash;
 * the stored hash is then compared timing-safe as belt-and-braces.
 */
export async function authenticateDevice(db: Db, token: string): Promise<AttendanceDeviceRow | null> {
  const presented = String(token || '').trim();
  if (!presented) return null;
  const hash = hashDeviceToken(presented);
  const row = await db
    .prepare('SELECT * FROM attendance_devices WHERE token_hash = ?')
    .get(hash) as AttendanceDeviceRow | undefined;
  if (!row) return null;
  const a = Buffer.from(hash, 'utf8');
  const b = Buffer.from(String(row.token_hash || ''), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return row;
}


/**
 * Direct push secret (migration 105): the terminal pushes each
 * punch to /api/devices/hikvision-push/<deviceId>/<secret> over
 * HTTPS. The secret is shown to the manager exactly once (to type
 * into the terminal's HTTP Listening URL); only its hash is stored.
 * Regenerating kills the old URL immediately.
 */
export async function generateDevicePushSecret(
  db: Db,
  propertyId: number,
  deviceId: number,
  actor: AuthUser
): Promise<{ device: Record<string, unknown>; push: { domain: string; url: string; port: number; protocol: string } }> {
  const row = await db
    .prepare('SELECT * FROM attendance_devices WHERE id = ? AND property_id = ?')
    .get(deviceId, propertyId) as AttendanceDeviceRow | undefined;
  if (!row) throw devError('NOT_FOUND', 'الجهاز غير موجود', 404);
  const secret = crypto.randomBytes(24).toString('base64url');
  await db.prepare('UPDATE attendance_devices SET push_secret_hash = ? WHERE id = ?')
    .run(hashDeviceToken(secret), deviceId);
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'ATTENDANCE_DEVICE_PUSH_SECRET_GENERATED', entityType: 'ATTENDANCE_DEVICE', entityId: deviceId,
    after: { name: row.name }
  });
  const domain = String(process.env.KELANY_PUBLIC_DOMAIN || 'kelany-v3.vercel.app').trim();
  return {
    device: publicDevice({ ...row, push_secret_hash: 'set' }),
    push: { domain, url: `/api/devices/hikvision-push/${deviceId}/${secret}`, port: 443, protocol: 'HTTPS' }
  };
}

/** Resolve a push URL (deviceId + secret) to its device, or null. */
export async function authenticateDevicePush(
  db: Db,
  deviceId: number,
  secret: string
): Promise<AttendanceDeviceRow | null> {
  const presented = String(secret || '').trim();
  if (!presented || !Number.isInteger(deviceId) || deviceId <= 0) return null;
  const row = await db
    .prepare('SELECT * FROM attendance_devices WHERE id = ?')
    .get(deviceId) as AttendanceDeviceRow | undefined;
  if (!row || !String(row.push_secret_hash || '')) return null;
  const a = Buffer.from(hashDeviceToken(presented), 'utf8');
  const b = Buffer.from(String(row.push_secret_hash), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return row;
}

/** Safe diagnostic stamp for one push arrival — counts only. */
export async function recordDevicePushResult(
  db: Db,
  deviceId: number,
  counts: IngestCounts,
  ignored: number,
  diagnostic = ''
): Promise<void> {
  const result = `وصل ${counts.received}، دخل ${counts.inserted}، مكرر ${counts.duplicates}، غير مرتبط ${counts.unmapped}، فاشل ${counts.failed}، متجاهل ${ignored}`
    + (diagnostic ? ` | ${diagnostic}` : '');
  await db.prepare('UPDATE attendance_devices SET push_last_at = ?, push_last_result = ? WHERE id = ?')
    .run(new Date().toISOString(), result.slice(0, 1200), deviceId);
}

const AUTH_LABEL_AR: Record<string, string> = {
  face: 'وجه',
  fingerprint: 'بصمة إصبع',
  card: 'كارت',
  pin: 'رقم سري',
  password: 'رقم سري'
};

function isSuccessResult(result: string): boolean {
  return ['success', 'granted', 'ok', 'true', '1'].includes(result.trim().toLowerCase());
}

interface PrevEvent {
  id: number;
  event_type: string;
  event_at: string;
  event_date: string;
}

/**
 * Turn one successful, mapped punch into an attendance_events row.
 * IN/OUT: OUT only when the employee's latest event BEFORE this
 * punch is an IN no more than 18h earlier (open session); otherwise
 * IN (no event, last was OUT, or the open IN is stale — the
 * employee forgot to punch out yesterday, so today starts fresh
 * instead of closing a 30-hour "session").
 *
 * A punch inside the HR duplicate window after the previous event
 * (duplicate-punch window, boundary inclusive — QA 2026-12-25: a
 * punch exactly 15:00 after IN flipped to OUT) is a double-tap: no new event, the
 * inbox row points at the existing one. This stops an accidental
 * second punch flipping IN→OUT two minutes after arrival.
 */
async function insertDevicePunch(
  db: Db,
  propertyId: number,
  employeeId: number,
  device: { id: number; name: string } | null,
  punchAt: Date,
  authType: string,
  duplicateWindowMinutes: number,
  openSessionMaxHours = 18,
  timeZone = 'Africa/Cairo',
  syncCollector?: Set<string>
): Promise<{ eventId: number; eventType: 'IN' | 'OUT'; isDuplicate: boolean }> {
  const punchIso = punchAt.toISOString();
  const prev = await db
    .prepare(
      `SELECT id, event_type, event_at, event_date FROM attendance_events
       WHERE property_id = ? AND employee_id = ? AND event_at < ?
       ORDER BY event_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, employeeId, punchIso) as PrevEvent | undefined;
  const gapMs = prev ? punchAt.getTime() - new Date(prev.event_at).getTime() : Number.POSITIVE_INFINITY;
  if (prev && gapMs >= 0 && gapMs <= duplicateWindowMinutes * 60000) {
    return { eventId: prev.id, eventType: prev.event_type === 'OUT' ? 'OUT' : 'IN', isDuplicate: true };
  }
  // Out-of-order arrival (agent backlog / clock fix / late mapping):
  // a punch landing just BEFORE an existing event inside the duplicate
  // window is the same tap seen twice — do not insert a second event.
  const next = await db
    .prepare(
      `SELECT id, event_type, event_at, event_date FROM attendance_events
       WHERE property_id = ? AND employee_id = ? AND event_at >= ?
       ORDER BY event_at ASC, id ASC LIMIT 1`
    )
    .get(propertyId, employeeId, punchIso) as PrevEvent | undefined;
  if (next && new Date(next.event_at).getTime() - punchAt.getTime() <= duplicateWindowMinutes * 60000) {
    return { eventId: next.id, eventType: next.event_type === 'OUT' ? 'OUT' : 'IN', isDuplicate: true };
  }
  const eventType: 'IN' | 'OUT' =
    prev && prev.event_type === 'IN' && gapMs <= openSessionMaxHours * 3600000 ? 'OUT' : 'IN';
  const eventDate = cairoDateString(punchAt, timeZone);
  const authLabel = AUTH_LABEL_AR[authType.trim().toLowerCase()] || authType.trim();
  const res = await db
    .prepare(
      `INSERT INTO attendance_events
         (property_id, employee_id, event_at, event_date, event_type, method, device_id, device_label, notes, source)
       VALUES (?, ?, ?, ?, ?, 'FINGERPRINT', ?, ?, ?, 'hikvision')`
    )
    .run(
      propertyId, employeeId, punchIso, eventDate, eventType,
      device ? String(device.id) : '', device ? device.name : '',
      authLabel ? `جهاز البصمة — ${authLabel}` : 'جهاز البصمة'
    );
  const eventId = Number(res.lastInsertRowid);
  const months = new Set(syncMonthsForEventDate(eventDate));
  if (prev && eventType === 'OUT') {
    for (const m of syncMonthsForEventDate(String(prev.event_date))) months.add(m);
  }
  // Out-of-order insert: later device events were classified without
  // this punch (e.g. 16:00 stored as IN, then 08:00 arrives). Walk
  // forward re-deriving IN/OUT alternation for hikvision events;
  // manual events stay as anchors and are never rewritten.
  if (next) {
    const later = await db
      .prepare(
        `SELECT id, event_type, event_at, event_date, source FROM attendance_events
         WHERE property_id = ? AND employee_id = ? AND event_at > ?
         ORDER BY event_at ASC, id ASC`
      )
      .all(propertyId, employeeId, punchIso) as Array<PrevEvent & { source: string }>;
    let prevType: string = eventType;
    let prevAt = punchAt.getTime();
    for (const ev of later) {
      const evAt = new Date(ev.event_at).getTime();
      let evType = ev.event_type;
      if (ev.source === 'hikvision') {
        const expected = prevType === 'IN' && evAt - prevAt <= openSessionMaxHours * 3600000 ? 'OUT' : 'IN';
        if (expected !== ev.event_type) {
          await db.prepare('UPDATE attendance_events SET event_type = ? WHERE id = ?').run(expected, ev.id);
          months.add(String(ev.event_date).slice(0, 7));
        }
        evType = expected;
      }
      prevType = evType;
      prevAt = evAt;
    }
  }
  // Deferred month sync: a backlog batch must not recompute the whole
  // month per punch (120 mapped punches took ~10s that way; the agent
  // times out at 15s). Callers collect (employee, month) and flush once.
  if (syncCollector) {
    for (const m of months) syncCollector.add(`${employeeId}:${m}`);
  } else {
    for (const m of months) await syncAttendanceLogs(db, propertyId, employeeId, m);
  }
  return { eventId, eventType, isDuplicate: false };
}

/**
 * Ingest one batch from the sync agent. Caller owns the transaction.
 * Malformed entries (no personId / unparseable timestamp) count as
 * failed and are not stored — there is no honest event time to file
 * them under; everything well-formed is stored whatever its fate.
 */
export async function ingestDevicePunches(
  db: Db,
  device: AttendanceDeviceRow,
  events: PunchInput[],
  health?: DeviceHealthInput
): Promise<IngestCounts> {
  const counts: IngestCounts = { received: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 };
  const list = Array.isArray(events) ? events : [];
  // Never silently truncate: the agent chunks at 100, so anything past
  // a generous ceiling is a broken client — refuse loudly (Arabic)
  // instead of dropping punches while reporting success.
  if (list.length > 5000) {
    throw devError('BATCH_TOO_LARGE', `دفعة البصمات كبيرة جدًا (${list.length}) — الحد الأقصى 5000 بصمة في المرة الواحدة، قسّمها على دفعات`, 413);
  }
  counts.received = list.length;
  const syncCollector = new Set<string>();
  const settings = await getHrSettings(db, device.property_id);

  // QA 2026-12-25: malformed types were coerced into punches
  // (['8105'] -> '8105', result:true -> success, 100k-char personId /
  // authType stored verbatim). The agent sends plain strings; anything
  // else is a broken/hostile client — count failed, store nothing.
  const parsed = list
    .map((e) => {
      const okPerson = (typeof e?.personId === 'string' || typeof e?.personId === 'number')
        && String(e.personId).trim().length >= 1 && String(e.personId).trim().length <= 64;
      const okTs = typeof e?.timestamp === 'string' && e.timestamp.length <= 64;
      const okAuth = e?.authType === undefined || (typeof e.authType === 'string' && e.authType.length <= 32);
      const okResult = typeof e?.result === 'string' && e.result.length <= 32;
      return {
        personId: okPerson ? String(e!.personId).trim() : '',
        // Strict parse (QA 2026-12-26): new Date() rolls impossible
        // days over (2026-04-31 -> May 1 attendance) and reads a
        // naive timestamp in the SERVER timezone (UTC on Vercel, so
        // 08:00 became 10:00 Cairo). Naive means Cairo wall time,
        // impossible means malformed/failed, never another day.
        at: okTs ? parseCairoTimestamp(String(e!.timestamp), settings.timezone) : new Date(NaN),
        authType: okAuth ? String(e?.authType ?? '').trim() : '',
        result: okResult ? String(e!.result).trim() : '',
        malformed: !(okPerson && okTs && okAuth && okResult)
      };
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime());

  for (const p of parsed) {
    if (p.malformed || !p.personId || Number.isNaN(p.at.getTime())) {
      counts.failed += 1;
      continue;
    }
    const punchIso = p.at.toISOString();
    // QA 2026-12-28: the result class is part of the dedup key — a
    // failed face attempt and the successful retry inside the SAME
    // second are two different punches; keying on time alone
    // swallowed the success as a "duplicate" of the failure and
    // the employee lost the attendance. Variants of success
    // (success/granted/ok) still dedup together.
    const dedupKey = `${device.id}|${p.personId}|${punchIso}|${isSuccessResult(p.result) ? 'ok' : 'fail'}`;
    const existing = await db
      .prepare('SELECT id, status FROM device_punch_inbox WHERE dedup_key = ?')
      .get(dedupKey) as { id: number; status: string } | undefined;
    // An UNMAPPED row is not a final answer: it was quarantined
    // (future clock / before hire / inactive employee / unlinked
    // person). If the cause has since been fixed, the agent's
    // resend must map it instead of dedup burying it forever.
    if (existing && existing.status !== 'UNMAPPED') {
      counts.duplicates += 1;
      continue;
    }

    if (!isSuccessResult(p.result)) {
      if (existing) {
        counts.duplicates += 1;
        continue;
      }
      await db
        .prepare(
          `INSERT INTO device_punch_inbox
             (property_id, device_id, person_id, event_at, auth_type, result, dedup_key, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'FAILED')`
        )
        .run(device.property_id, device.id, p.personId, punchIso, p.authType, p.result || 'failed', dedupKey);
      counts.failed += 1;
      continue;
    }

    const emp = await db
      .prepare('SELECT id, employment_status, is_active, hire_date FROM employees WHERE property_id = ? AND device_person_id = ?')
      .get(device.property_id, p.personId) as
      | { id: number; employment_status: string; is_active: number | boolean; hire_date: string }
      | undefined;

    // Sanity quarantine: a punch from the future (device clock wrong)
    // or dated before the employee was hired (previous holder of the
    // device number) must never become attendance — it would poison
    // IN/OUT alternation and payroll. It stays visible as UNMAPPED so
    // the manager can re-map/retry once the clock/hire date is right.
    const punchDate = cairoDateString(p.at, settings.timezone);
    const isFuture = p.at.getTime() > Date.now() + 15 * 60000;
    // An empty/garbage hire_date cannot prove the punch is after
    // hiring — quarantine instead of trusting it (QA 2026-12-25).
    const beforeHire = !!emp && (!isValidDateString(String(emp.hire_date || '').slice(0, 10))
      || punchDate < String(emp.hire_date).slice(0, 10));
    if (!emp || emp.employment_status !== 'ACTIVE' || !emp.is_active || isFuture || beforeHire) {
      if (existing) {
        // Still quarantined and already stored — a true duplicate.
        counts.duplicates += 1;
        continue;
      }
      // Unmapped (or mapped to an inactive employee): kept, visible
      // in «بصمات غير مرتبطة», backfilled on mapping. Never dropped.
      await db
        .prepare(
          `INSERT INTO device_punch_inbox
             (property_id, device_id, person_id, event_at, auth_type, result, dedup_key, employee_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'UNMAPPED')`
        )
        .run(device.property_id, device.id, p.personId, punchIso, p.authType, p.result, dedupKey, emp ? emp.id : null);
      counts.unmapped += 1;
      continue;
    }

    const out = await insertDevicePunch(
      db, device.property_id, emp.id, device, p.at, p.authType, settings.duplicateWindowMinutes, settings.deviceOpenSessionMaxHours, settings.timezone, syncCollector
    );
    if (existing) {
      // Revived quarantine row: same inbox row becomes MAPPED.
      await db
        .prepare(
          `UPDATE device_punch_inbox SET status = 'MAPPED', employee_id = ?, attendance_event_id = ? WHERE id = ?`
        )
        .run(emp.id, out.eventId, existing.id);
    } else {
      await db
        .prepare(
          `INSERT INTO device_punch_inbox
             (property_id, device_id, person_id, event_at, auth_type, result, dedup_key, employee_id, attendance_event_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'MAPPED')`
        )
        .run(device.property_id, device.id, p.personId, punchIso, p.authType, p.result, dedupKey, emp.id, out.eventId);
    }
    if (out.isDuplicate) counts.duplicates += 1;
    else counts.inserted += 1;
  }

  for (const key of syncCollector) {
    const [empId, month] = key.split(':');
    await syncAttendanceLogs(db, device.property_id, Number(empId), month);
  }
  const validPunchTimes = parsed
    .filter((p) => !p.malformed && p.personId && !Number.isNaN(p.at.getTime()))
    .map((p) => p.at.toISOString())
    .sort();
  await recordDeviceHealth(
    db,
    device,
    health,
    validPunchTimes.length > 0,
    validPunchTimes.length ? validPunchTimes[validPunchTimes.length - 1] : null
  );
  return counts;
}

/** Unmapped person numbers with punch counts, newest activity first. */
export async function listUnmappedPunches(
  db: Db,
  propertyId: number
): Promise<Array<{ personId: string; count: number; lastAt: string }>> {
  const rows = await db
    .prepare(
      `SELECT person_id, COUNT(*) AS c, MAX(event_at) AS last_at
       FROM device_punch_inbox
       WHERE property_id = ? AND status = 'UNMAPPED'
         AND person_id NOT LIKE 'TEST-%'
         AND NOT (person_id = '1' AND event_at < '2027-01-01')
       GROUP BY person_id
       ORDER BY MAX(event_at) DESC`
    )
    .all(propertyId) as Array<{ person_id: string; c: number; last_at: string }>;
  return rows.map((r) => ({ personId: r.person_id, count: Number(r.c), lastAt: String(r.last_at) }));
}

/**
 * Link a device person number to an employee and backfill that
 * person's unmapped punches into attendance_events in chronological
 * order (same IN/OUT + duplicate-window logic as live ingest).
 * Caller owns the transaction.
 */
export async function mapDevicePerson(
  db: Db,
  propertyId: number,
  personIdRaw: unknown,
  employeeIdRaw: unknown,
  actor: AuthUser
): Promise<{ personId: string; employeeId: number; backfilled: number; duplicates: number; skipped: number }> {
  const personId = String(personIdRaw ?? '').trim();
  const employeeId = Number(employeeIdRaw);
  if (!personId) throw devError('VALIDATION_ERROR', 'رقم الشخص على الجهاز مطلوب');
  // Same 64-char ceiling the ingest path enforces (QA 2026-12-28:
  // a 5000-char person id was stored verbatim on the employee).
  if (personId.length > 64) {
    throw devError('VALIDATION_ERROR', 'رقم الشخص على الجهاز طويل جدًا — بحد أقصى 64 حرفًا');
  }
  if (!Number.isInteger(employeeId) || employeeId <= 0) {
    throw devError('VALIDATION_ERROR', 'اختر الموظف المراد الربط به');
  }
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw devError('EMPLOYEE_INACTIVE', `الموظف ${emp.full_name} غير نشط (منتهية خدمته) — لا يمكن ربط بصمات به`, 409);
  }
  const existingPerson = String((emp as { device_person_id?: string }).device_person_id || '').trim();
  if (existingPerson && existingPerson !== personId) {
    throw devError(
      'DEVICE_PERSON_ALREADY_SET',
      `الموظف ${emp.full_name} مرتبط بالفعل برقم الجهاز ${existingPerson} — امسح الرقم القديم من ملفه أولًا لو قصدك تستبدله، عشان بصماته ما تضيعش`,
      409
    );
  }
  const other = await db
    .prepare('SELECT id, full_name FROM employees WHERE property_id = ? AND device_person_id = ? AND id != ?')
    .get(propertyId, personId, employeeId) as { id: number; full_name: string } | undefined;
  if (other) {
    throw devError(
      'DEVICE_PERSON_DUPLICATE',
      `رقم الشخص ${personId} على جهاز البصمة مرتبط بالفعل بالموظف ${other.full_name} — لا يمكن ربطه بموظفين`,
      409
    );
  }
  await db
    .prepare('UPDATE employees SET device_person_id = ? WHERE id = ? AND property_id = ?')
    .run(personId, employeeId, propertyId);

  const settings = await getHrSettings(db, propertyId);
  const rows = await db
    .prepare(
      `SELECT * FROM device_punch_inbox
       WHERE property_id = ? AND person_id = ? AND status = 'UNMAPPED'
       ORDER BY event_at ASC, id ASC`
    )
    .all(propertyId, personId) as Array<{
      id: number; device_id: number | null; event_at: string; auth_type: string;
    }>;
  let backfilled = 0;
  let duplicates = 0;
  let skipped = 0;
  const syncCollector = new Set<string>();
  for (const row of rows) {
    // Same sanity quarantine as live ingest: future / before-hire
    // punches stay UNMAPPED instead of becoming attendance.
    const rowAt = new Date(row.event_at);
    const rowDate = cairoDateString(rowAt, settings.timezone);
    if (rowAt.getTime() > Date.now() + 15 * 60000 || !isValidDateString(String(emp.hire_date || '').slice(0, 10)) || rowDate < String(emp.hire_date).slice(0, 10)) {
      skipped += 1;
      continue;
    }
    let device: { id: number; name: string } | null = null;
    if (row.device_id) {
      const d = await db
        .prepare('SELECT id, name FROM attendance_devices WHERE id = ?')
        .get(row.device_id) as { id: number; name: string } | undefined;
      if (d) device = d;
    }
    const out = await insertDevicePunch(
      db, propertyId, employeeId, device, new Date(row.event_at), row.auth_type || '',
      settings.duplicateWindowMinutes, settings.deviceOpenSessionMaxHours, settings.timezone, syncCollector
    );
    await db
      .prepare(
        `UPDATE device_punch_inbox SET status = 'MAPPED', employee_id = ?, attendance_event_id = ? WHERE id = ?`
      )
      .run(employeeId, out.eventId, row.id);
    if (out.isDuplicate) duplicates += 1;
    else backfilled += 1;
  }
  for (const key of syncCollector) {
    const [empId, month] = key.split(':');
    await syncAttendanceLogs(db, propertyId, Number(empId), month);
  }
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'DEVICE_PERSON_MAPPED', entityType: 'EMPLOYEE', entityId: employeeId,
    after: { personId, employeeName: emp.full_name, backfilled, duplicates, skipped }
  });
  return { personId, employeeId, backfilled, duplicates, skipped };
}

// ===== Short-code pairing (migration 087) =====
//
// The manager never copies the 48-char device token anymore. The
// sync agent asks for a pairing, the server shows IT a 6-digit code
// (the agent displays it on the hotel PC), the manager types that
// code next to the chosen device in Kelany, and the freshly
// regenerated device token is delivered to the agent encrypted to
// its ephemeral ECDH (P-256) public key. The plaintext token never
// appears in the UI, chat or logs, and the stored ciphertext is
// wiped on delivery or expiry. Codes live 10 minutes, are
// single-use, and approval needs hr.devices.manage.

export const PAIRING_TTL_MINUTES = 10;
const PAIRING_MAX_PENDING = 30;
// Failed manager approvals per actor+property (in-memory; the
// endpoint already needs a manager session, this just slows a
// hijacked session guessing 6-digit codes).
const pairingApproveFailures = new Map<string, { count: number; windowStart: number }>();

interface PairingRow {
  id: number;
  code_hash: string;
  poll_secret_hash: string;
  agent_public_key: string;
  status: string;
  property_id: number | null;
  device_id: number | null;
  encrypted_token: string;
  server_public_key: string;
  attempts: number;
  expires_at: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

async function expireStalePairings(db: Db): Promise<void> {
  const now = new Date();
  await db
    .prepare(
      `UPDATE device_pairing_codes
       SET status = 'expired', encrypted_token = '', server_public_key = ''
       WHERE status IN ('pending','approved') AND expires_at <= ?`
    )
    .run(now.toISOString());
  // Keep only the code hash for one day after a terminal state so
  // re-entering the same code says used/expired/approved instead
  // of the misleading generic wrong-or-expired. Ciphertext is
  // already wiped above/on delivery.
  await db
    .prepare(
      `UPDATE device_pairing_codes SET code_hash = ''
       WHERE status IN ('consumed','expired') AND expires_at <= ?`
    )
    .run(new Date(now.getTime() - 24 * 3600000).toISOString());
}

export async function startDevicePairing(
  db: Db,
  input: { publicKey?: unknown }
): Promise<{ pairingId: number; code: string; pollSecret: string; expiresAt: string; expiresInSeconds: number }> {
  const publicKeyB64 = typeof input.publicKey === 'string' ? input.publicKey.trim() : '';
  // Cap before decoding (65 raw bytes ≈ 87 base64url chars) so a
  // multi-MB "key" is refused without allocating its decode.
  let publicKey: Buffer = Buffer.alloc(0);
  if (publicKeyB64.length <= 200) {
    try {
      publicKey = Buffer.from(publicKeyB64, 'base64url');
    } catch {
      publicKey = Buffer.alloc(0);
    }
  }
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw devError('VALIDATION_ERROR', 'طلب الربط غير صالح — حدّث برنامج المزامنة وجرّب تاني');
  }
  // QA 2026-12-28: length+prefix alone accepted points that are not
  // on the P-256 curve (e.g. all zeros); the pairing then exploded
  // with a 500 at manager-approval time, code unconsumed, manager
  // stuck. Prove the point is usable NOW via a throwaway ECDH.
  try {
    const probe = crypto.createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(publicKey);
  } catch {
    throw devError('VALIDATION_ERROR', 'طلب الربط غير صالح — حدّث برنامج المزامنة وجرّب تاني');
  }
  await expireStalePairings(db);
  const pending = await db
    .prepare(`SELECT COUNT(*) AS c FROM device_pairing_codes WHERE status = 'pending'`)
    .get() as { c: number };
  if (Number(pending.c) >= PAIRING_MAX_PENDING) {
    throw devError('PAIRING_BUSY', 'في طلبات ربط كتير مفتوحة دلوقتي — استنى دقائق وجرّب تاني', 429);
  }
  const pollSecret = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + PAIRING_TTL_MINUTES * 60000).toISOString();
  // 6-digit code, unique among pending pairings.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    try {
      const res = await db
        .prepare(
          `INSERT INTO device_pairing_codes (code_hash, poll_secret_hash, agent_public_key, status, expires_at)
           VALUES (?, ?, ?, 'pending', ?)`
        )
        .run(sha256Hex(code), sha256Hex(pollSecret), publicKeyB64, expiresAt);
      return {
        pairingId: Number(res.lastInsertRowid),
        code,
        pollSecret,
        expiresAt,
        expiresInSeconds: PAIRING_TTL_MINUTES * 60
      };
    } catch (err) {
      // Unique pending-code collision: draw another code.
      if (!/unique|duplicate/i.test(String((err as Error)?.message || err))) throw err;
    }
  }
  throw devError('PAIRING_BUSY', 'تعذر إنشاء كود ربط دلوقتي — جرّب تاني بعد دقيقة', 429);
}

export async function approveDevicePairing(
  db: Db,
  propertyId: number,
  deviceId: number,
  input: { code?: unknown },
  actor: AuthUser
): Promise<{ paired: true; device: Record<string, unknown> }> {
  // Managers may type the code on an Arabic keyboard — accept
  // Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩) as the same code.
  const code = String(input.code || '').trim()
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  if (!/^\d{6}$/.test(code)) {
    throw devError('VALIDATION_ERROR', 'كود الربط لازم يكون 6 أرقام زي ما ظهر على كمبيوتر الاستقبال');
  }
  const failKey = `${propertyId}:${actor.id}`;
  const now = Date.now();
  const failures = pairingApproveFailures.get(failKey);
  if (failures && now - failures.windowStart < 10 * 60000 && failures.count >= 10) {
    throw devError('PAIRING_LOCKED', 'محاولات ربط كتير غلط — استنى 10 دقائق وجرّب تاني', 429);
  }
  const device = await db
    .prepare('SELECT * FROM attendance_devices WHERE id = ? AND property_id = ?')
    .get(deviceId, propertyId) as AttendanceDeviceRow | undefined;
  if (!device) throw devError('NOT_FOUND', 'الجهاز غير موجود', 404);
  await expireStalePairings(db);
  const pairing = await db
    .prepare(`SELECT * FROM device_pairing_codes WHERE code_hash = ? ORDER BY id DESC LIMIT 1`)
    .get(sha256Hex(code)) as PairingRow | undefined;
  if (pairing && pairing.status !== 'pending') {
    const message = pairing.status === 'consumed'
      ? 'كود الربط ده اتستخدم خلاص والربط وصل لبرنامج المزامنة — ما تدخلوش تاني، بصم على الجهاز للتجربة'
      : pairing.status === 'approved'
        ? 'كود الربط ده اتقبل خلاص وبرنامج المزامنة بيستلمه — ما تدخلوش تاني'
        : 'كود الربط ده انتهى لأن نافذة الإعداد وقفت عن المتابعة — شغّل setup.bat مرة واحدة عشان يطلع كود جديد';
    throw devError(pairing.status === 'expired' ? 'PAIRING_EXPIRED' : 'PAIRING_CONSUMED', message, 409);
  }
  if (!pairing) {
    const entry = failures && now - failures.windowStart < 10 * 60000
      ? failures
      : { count: 0, windowStart: now };
    entry.count += 1;
    pairingApproveFailures.set(failKey, entry);
    throw devError('PAIRING_CODE_INVALID', 'كود الربط غلط أو انتهى — شغّل الإعداد على كمبيوتر الاستقبال عشان يطلع كود جديد واكتبه هنا', 400);
  }
  // Fresh device token; the old one dies immediately, exactly like
  // regenerate-token. Plaintext is encrypted to the agent's
  // ephemeral key and never returned to the manager.
  const token = newDeviceToken();
  const serverEcdh = crypto.createECDH('prime256v1');
  const serverPublicKey = serverEcdh.generateKeys();
  let shared: Buffer;
  try {
    shared = serverEcdh.computeSecret(Buffer.from(pairing.agent_public_key, 'base64url'));
  } catch {
    // Start validates the point now; this guards rows written
    // before that check — Arabic refusal, never a bare 500.
    throw devError('PAIRING_CODE_INVALID', 'طلب الربط ده غير صالح — شغّل الإعداد على كمبيوتر الاستقبال عشان يطلع كود جديد', 400);
  }
  const key = crypto.createHash('sha256').update(shared).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const encryptedToken = JSON.stringify({
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: data.toString('base64url'),
    // QA 2026-12-29: fingerprint of the token inside, so poll can
    // prove the device still holds THIS token before delivering.
    // A hash only — the same value attendance_devices stores.
    fp: hashDeviceToken(token)
  });
  // Claim the pairing FIRST (conditional pending->approved), then
  // rotate the device token, both in the caller's transaction: a
  // concurrent approval can never leave the device holding a token
  // different from the one encrypted for the agent (live 2026-12-29:
  // pairing said success, sync then 401 forever).
  const updated = await db
    .prepare(
      `UPDATE device_pairing_codes
       SET status = 'approved', property_id = ?, device_id = ?, encrypted_token = ?,
           server_public_key = ?, approved_by = ?, approved_at = ?
       WHERE id = ? AND status = 'pending'`
    )
    .run(propertyId, deviceId, encryptedToken, serverPublicKey.toString('base64url'), actor.id, new Date().toISOString(), pairing.id);
  if (!Number(updated.changes || 0)) {
    throw devError('PAIRING_CODE_INVALID', 'كود الربط اتستخدم أو انتهى — شغّل الإعداد عشان يطلع كود جديد', 409);
  }
  const rotated = await db
    .prepare('UPDATE attendance_devices SET token_hash = ? WHERE id = ? AND property_id = ?')
    .run(hashDeviceToken(token), deviceId, propertyId);
  if (!Number(rotated.changes || 0)) {
    throw devError('NOT_FOUND', 'الجهاز غير موجود', 404);
  }
  // This approval rotated the device token, so any OTHER approved
  // pairing for the same device now holds a dead token — expire it
  // instead of delivering it as a successful pairing (QA 2026-12-28,
  // same class as regenerate-after-approve).
  await db
    .prepare(
      `UPDATE device_pairing_codes
       SET status = 'expired', encrypted_token = '', server_public_key = ''
       WHERE device_id = ? AND status = 'approved' AND id != ?`
    )
    .run(deviceId, pairing.id);
  pairingApproveFailures.delete(failKey);
  await writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username,
    action: 'ATTENDANCE_DEVICE_PAIRED', entityType: 'ATTENDANCE_DEVICE', entityId: deviceId,
    after: { name: device.name, method: 'short_code' }
  });
  return { paired: true, device: publicDevice(device) };
}

export async function pollDevicePairing(
  db: Db,
  input: { pairingId?: unknown; pollSecret?: unknown }
): Promise<Record<string, unknown>> {
  const pairingId = Number(input.pairingId);
  const pollSecret = String(input.pollSecret || '');
  if (!pairingId || !pollSecret) {
    throw devError('VALIDATION_ERROR', 'طلب الربط غير صالح — شغّل الإعداد من الأول');
  }
  await expireStalePairings(db);
  const pairing = await db
    .prepare('SELECT * FROM device_pairing_codes WHERE id = ?')
    .get(pairingId) as PairingRow | undefined;
  if (!pairing) throw devError('NOT_FOUND', 'طلب الربط مش موجود — شغّل الإعداد من الأول عشان يطلع كود جديد', 404);
  const presented = Buffer.from(sha256Hex(pollSecret), 'utf8');
  const stored = Buffer.from(String(pairing.poll_secret_hash || ''), 'utf8');
  if (presented.length !== stored.length || !crypto.timingSafeEqual(presented, stored)) {
    // QA 2026-12-28: wrong-secret polls used to EXPIRE a pending
    // pairing after 20 tries — but pairing ids are sequential, so
    // anyone could kill a legit agent's pairing before the manager
    // approved it. The poll secret is 256-bit; guessing it is not
    // the threat, killing the pairing is. Refuse read-only.
    throw devError('PAIRING_UNAUTHORIZED', 'طلب الربط غير صالح — شغّل الإعداد من الأول', 401);
  }
  if (pairing.status === 'pending') {
    // Sliding expiry while the setup agent is alive and polling:
    // a code on Muhammad's screen must not die before he enters
    // it. If setup closes, polling stops and the code expires.
    // Cap the whole attempt at two hours from creation.
    const createdMs = Date.parse(String((pairing as PairingRow & { created_at?: string }).created_at || ''));
    const capMs = Number.isNaN(createdMs) ? Date.now() + 2 * 3600000 : createdMs + 2 * 3600000;
    const nextExpiryMs = Math.min(Date.now() + PAIRING_TTL_MINUTES * 60000, capMs);
    let expiresAt = pairing.expires_at;
    if (nextExpiryMs > Date.parse(pairing.expires_at)) {
      expiresAt = new Date(nextExpiryMs).toISOString();
      await db.prepare(`UPDATE device_pairing_codes SET expires_at = ? WHERE id = ? AND status = 'pending'`)
        .run(expiresAt, pairingId);
    }
    return { status: 'pending', expiresAt };
  }
  if (pairing.status === 'approved') {
    // QA 2026-12-29: never deliver a token the device no longer
    // holds. If the token rotated after approval by ANY path, the
    // encrypted token is dead and the agent would save it as a
    // successful pairing, then sync 401 forever. Expire honestly
    // so setup re-pairs with a fresh code instead.
    let fp = '';
    try { fp = String(JSON.parse(String(pairing.encrypted_token || '{}')).fp || ''); } catch { fp = ''; }
    if (fp && pairing.device_id) {
      const dev = await db
        .prepare('SELECT token_hash FROM attendance_devices WHERE id = ?')
        .get(pairing.device_id) as { token_hash: string } | undefined;
      if (!dev || String(dev.token_hash || '') !== fp) {
        await db
          .prepare(
            `UPDATE device_pairing_codes
             SET status = 'expired', encrypted_token = '', server_public_key = ''
             WHERE id = ? AND status = 'approved'`
          )
          .run(pairingId);
        throw devError('PAIRING_EXPIRED', 'كود الربط انتهى — شغّل الإعداد على كمبيوتر الاستقبال عشان يطلع كود جديد', 410);
      }
    }
    // Deliver exactly once, then wipe the ciphertext + code.
    const delivered = await db
      .prepare(
        `UPDATE device_pairing_codes
         SET status = 'consumed', encrypted_token = '', server_public_key = ''
         WHERE id = ? AND status = 'approved'`
      )
      .run(pairingId);
    if (!Number(delivered.changes || 0)) {
      throw devError('PAIRING_CONSUMED', 'كود الربط اتستخدم خلاص — لو الربط ما كملش شغّل الإعداد عشان يطلع كود جديد', 410);
    }
    const device = pairing.device_id
      ? await db.prepare('SELECT name FROM attendance_devices WHERE id = ?').get(pairing.device_id) as { name: string } | undefined
      : undefined;
    return {
      status: 'approved',
      deviceName: device?.name || '',
      encryptedToken: pairing.encrypted_token,
      serverPublicKey: pairing.server_public_key
    };
  }
  throw devError(
    pairing.status === 'consumed' ? 'PAIRING_CONSUMED' : 'PAIRING_EXPIRED',
    pairing.status === 'consumed'
      ? 'كود الربط اتستخدم خلاص — لو الربط ما كملش شغّل الإعداد عشان يطلع كود جديد'
      : 'كود الربط انتهى — شغّل الإعداد على كمبيوتر الاستقبال عشان يطلع كود جديد',
    410
  );
}
