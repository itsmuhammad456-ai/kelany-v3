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
  last_seen_at: string | null;
  created_at: string;
}

export interface PunchInput {
  personId?: unknown;
  timestamp?: unknown;
  authType?: unknown;
  result?: unknown;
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
function publicDevice(row: AttendanceDeviceRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    model: row.model,
    serial: row.serial,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at
  };
}

export async function listDevices(db: Db, propertyId: number): Promise<Array<Record<string, unknown>>> {
  const rows = await db
    .prepare('SELECT * FROM attendance_devices WHERE property_id = ? ORDER BY id ASC')
    .all(propertyId) as AttendanceDeviceRow[];
  return rows.map(publicDevice);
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
  events: PunchInput[]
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
    const dedupKey = `${device.id}|${p.personId}|${punchIso}`;
    const existing = await db
      .prepare('SELECT id FROM device_punch_inbox WHERE dedup_key = ?')
      .get(dedupKey) as { id: number } | undefined;
    if (existing) {
      counts.duplicates += 1;
      continue;
    }

    if (!isSuccessResult(p.result)) {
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
    await db
      .prepare(
        `INSERT INTO device_punch_inbox
           (property_id, device_id, person_id, event_at, auth_type, result, dedup_key, employee_id, attendance_event_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'MAPPED')`
      )
      .run(device.property_id, device.id, p.personId, punchIso, p.authType, p.result, dedupKey, emp.id, out.eventId);
    if (out.isDuplicate) counts.duplicates += 1;
    else counts.inserted += 1;
  }

  for (const key of syncCollector) {
    const [empId, month] = key.split(':');
    await syncAttendanceLogs(db, device.property_id, Number(empId), month);
  }
  await db
    .prepare('UPDATE attendance_devices SET last_seen_at = ? WHERE id = ?')
    .run(new Date().toISOString(), device.id);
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
  if (!employeeId) throw devError('VALIDATION_ERROR', 'اختر الموظف المراد الربط به');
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
