import crypto from 'node:crypto';
import type { Db } from '../db/database.ts';
import { formatDateISO } from '../utils/crypto.ts';
import { AccountingError } from './accountingService.ts';
import { getEmployeeOrThrow, type HrSettings } from './hrService.ts';


function qrError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

function getSecret(): string {
  const s = (process.env.HR_QR_SECRET || '').trim();
  if (!s) {
    throw qrError(
      'HR_QR_SECRET_NOT_CONFIGURED',
      'HR_QR_SECRET is not configured on the server — QR issue/scan is disabled until the hotel sets it',
      500
    );
  }
  return s;
}

function b64urlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

interface QrPayload {
  v: 1;
  eid: number;
  ver: number;
  exp: string;
}

/** Build the signed token: kel1.<base64url(payload)>.<base64url(hmac)>. */
export function buildQrToken(payload: QrPayload): string {
  const payloadB64 = b64urlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = crypto.createHmac('sha256', getSecret()).update(payloadB64).digest();
  return `kel1.${payloadB64}.${b64urlEncode(sig)}`;
}

function parseQrToken(token: string): QrPayload {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'kel1') {
    throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  }
  const [_, payloadB64, sigB64] = parts;
  const expected = crypto.createHmac('sha256', getSecret()).update(payloadB64).digest();
  let provided: Buffer;
  try {
    provided = b64urlDecode(sigB64);
  } catch {
    throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  }
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  }
  let payload: QrPayload;
  try {
    payload = JSON.parse(b64urlDecode(payloadB64).toString('utf8')) as QrPayload;
  } catch {
    throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  }
  if (payload.v !== 1 || !Number.isFinite(payload.eid) || !Number.isFinite(payload.ver) || !payload.exp) {
    throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  }
  return payload;
}

/**
 * Issue (or re-issue) a QR token for an employee. Re-issue bumps
 * employees.qr_token_version and revokes the previous active token in
 * the same transaction, so the old printed card dies at once.
 * Caller owns the transaction.
 */
export async function issueQrToken(
  db: Db,
  propertyId: number,
  employeeId: number,
  issuedBy: number,
  settings: HrSettings
): Promise<{ token: string; tokenId: number; version: number; expiresAt: string }> {
  getSecret();
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw qrError('EMPLOYEE_INACTIVE', 'الموظف غير نشط', 409);
  }
  const newVersion = Number(emp.qr_token_version || 1) + 1;
  await db.prepare('UPDATE employees SET qr_token_version = ? WHERE id = ? AND property_id = ?').run(newVersion, employeeId, propertyId);
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE qr_tokens SET revoked_at = ?, revoked_by = ?
     WHERE property_id = ? AND employee_id = ? AND revoked_at IS NULL AND expires_at > ?`
    )
    .run(now, issuedBy, propertyId, employeeId, now);
  const expires = new Date(Date.now() + settings.qrTokenDays * 86400000);
  const expiresAt = expires.toISOString();
  const res = await db
    .prepare(
      `INSERT INTO qr_tokens (property_id, employee_id, token_version, issued_by, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(propertyId, employeeId, newVersion, issuedBy, expiresAt);
  const tokenId = Number(res.lastInsertRowid);
  const token = buildQrToken({ v: 1, eid: employeeId, ver: newVersion, exp: expiresAt });
  return { token, tokenId, version: newVersion, expiresAt };
}

/** Revoke the employee's active token(s) without issuing a new one. Caller owns the transaction. */
export async function revokeQrToken(db: Db, propertyId: number, employeeId: number, revokedBy: number): Promise<{ revoked: number }> {
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  const now = new Date().toISOString();
  const upd = await db
    .prepare(
      `UPDATE qr_tokens SET revoked_at = ?, revoked_by = ?
       WHERE property_id = ? AND employee_id = ? AND revoked_at IS NULL`
    )
    .run(now, revokedBy, propertyId, employeeId);
  // Bump the version too, so any already-printed token fails the
  // version check even if its row were somehow still readable.
  await db.prepare('UPDATE employees SET qr_token_version = qr_token_version + 1 WHERE id = ? AND property_id = ?').run(employeeId, propertyId);
  void emp;
  return { revoked: Number(upd.changes) };
}

/**
 * Verify a scanned QR token. Every failure is the same generic
 * 401 INVALID_QR — no detail leaks to the scanner UI. A terminated /
 * suspended employee is the one distinct case (409, nothing written).
 */
export async function verifyQrToken(
  db: Db,
  propertyId: number,
  token: string
): Promise<{ employeeId: number; tokenId: number; version: number }> {
  const payload = parseQrToken(token);
  if (Date.parse(payload.exp) <= Date.now()) {
    throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  }
  const emp = (await db.prepare('SELECT * FROM employees WHERE id = ? AND property_id = ?').get(payload.eid, propertyId)) as
    | { id: number; qr_token_version: number; employment_status: string; is_active: number }
    | undefined;
  if (!emp) throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw qrError('EMPLOYEE_INACTIVE', 'الموظف غير نشط', 409);
  }
  if (Number(emp.qr_token_version) !== Number(payload.ver)) {
    throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  }
  const now = new Date().toISOString();
  const row = (await db
    .prepare(
      `SELECT id FROM qr_tokens
       WHERE property_id = ? AND employee_id = ? AND token_version = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, payload.eid, payload.ver, now)) as { id: number } | undefined;
  if (!row) throw qrError('INVALID_QR', 'رمز غير صالح — أعد إصداره من بطاقة الموظف', 401);
  return { employeeId: payload.eid, tokenId: row.id, version: payload.ver };
}

export async function markTokenUsed(db: Db, tokenId: number): Promise<void> {
  const now = new Date().toISOString();
  await db.prepare(`UPDATE qr_tokens SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?`).run(now, tokenId);
}

/** Active token row for the printable card (no token string is stored — it is rebuilt from the row). */
export async function getActiveQrToken(
  db: Db,
  propertyId: number,
  employeeId: number
): Promise<{ id: number; tokenVersion: number; issuedAt: string; expiresAt: string; token: string } | null> {
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  const now = new Date().toISOString();
  const row = (await db
    .prepare(
      `SELECT * FROM qr_tokens
       WHERE property_id = ? AND employee_id = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, employeeId, now)) as
    | { id: number; token_version: number; issued_at: string; expires_at: string }
    | undefined;
  if (!row) return null;
  if (Number(row.token_version) !== Number(emp.qr_token_version)) return null;
  return {
    id: row.id,
    tokenVersion: row.token_version,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    token: buildQrToken({ v: 1, eid: employeeId, ver: row.token_version, exp: row.expires_at })
  };
}

export async function qrCardPayload(db: Db, propertyId: number, employeeId: number) {
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  const active = await getActiveQrToken(db, propertyId, employeeId);
  return {
    employee: {
      id: emp.id,
      employeeCode: emp.employee_code,
      fullName: emp.full_name,
      department: emp.department,
      jobTitle: emp.job_title,
      shiftName: emp.shift_name,
      employmentStatus: emp.employment_status
    },
    token: active?.token || null,
    tokenVersion: active?.tokenVersion || null,
    issuedAt: active?.issuedAt || null,
    expiresAt: active?.expiresAt || null,
    generatedAt: formatDateISO()
  };
}
