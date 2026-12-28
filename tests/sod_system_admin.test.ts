import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * SYSTEM_ADMIN SoD override (owner decision 2026-12-03):
 * the System Admin may decide ANY pending request, including their own.
 * Every other role keeps Separation of Duties (self-decision -> 403).
 * Every self-decision by a System Admin is flagged in the audit log
 * (SELF_APPROVAL_BY_SYSTEM_ADMIN / SELF_REJECTION_BY_SYSTEM_ADMIN)
 * and in the decision trail reason — never silent.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-sod-admin-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  // Legacy advance scenarios predate the earned-days cap (migration
  // 060, covered in advance_earned_cap.test.ts) — cap off here.
  {
    const db0 = getDb();
    const pid0 = (db0.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
    db0.prepare(`INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (?, 'hr_advance_earned_cap_enabled', '0')
      ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = '0'`).run(pid0);
  }
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

async function recordPayment(
  api: ReturnType<typeof makeApi>,
  token: string,
  amount: number,
  key: string
): Promise<number> {
  const res = await api('/api/payments', {
    method: 'POST',
    token,
    headers: { 'Idempotency-Key': key },
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes: 'SoD override test payment' }
  });
  assert.equal(res.status, 201, `Payment record failed: ${JSON.stringify(res.json)}`);
  assert.equal(res.json.status, 'PENDING_APPROVAL');
  return Number(res.json.approvalRequestId);
}

async function decide(
  api: ReturnType<typeof makeApi>,
  token: string,
  approvalId: number,
  decision: 'APPROVED' | 'REJECTED',
  reason = 'Test decision'
) {
  return api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST',
    token,
    body: { decision, reason }
  });
}

function bookingDue(api: ReturnType<typeof makeApi>, token: string) {
  return api('/api/reservations/bookings/1', { token }).then(
    (r) => Number((r.json.financials as { balanceDue: number }).balanceDue)
  );
}

function cashBoxFdBalance(): number {
  const db = getDb();
  return (db.prepare("SELECT current_balance FROM cash_boxes WHERE code = 'CB-FD'").get() as { current_balance: number }).current_balance;
}

function selfApprovalAuditRows(action: string): Array<{ after_json: string }> {
  const db = getDb();
  return db.prepare('SELECT after_json FROM audit_logs WHERE action = ?').all(action) as Array<{ after_json: string }>;
}

function decisionReason(approvalId: number, decision: string): string {
  const db = getDb();
  const row = db
    .prepare('SELECT reason FROM approval_decisions WHERE approval_request_id = ? AND decision = ? ORDER BY id DESC LIMIT 1')
    .get(approvalId, decision) as { reason: string } | undefined;
  return row?.reason || '';
}

test('1. SYSTEM_ADMIN records a payment then approves it himself -> 200, executed, due reduced, audit flagged', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const adminToken = await loginAs(api, 'admin');
    const dueBefore = await bookingDue(api, adminToken);
    const cashBefore = cashBoxFdBalance();

    const approvalId = await recordPayment(api, adminToken, 1000, 'sod-admin-pay-1');
    const res = await decide(api, adminToken, approvalId, 'APPROVED', 'Verified cash receipt');
    assert.equal(res.status, 200, `Admin self-approve failed: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.status, 'APPROVED');
    assert.equal(res.json.executed, true);

    assert.equal(await bookingDue(api, adminToken), dueBefore - 1000, 'Approved payment must reduce the due by 1000');
    assert.equal(cashBoxFdBalance(), cashBefore + 1000, 'Approved payment must increase CB-FD by 1000');

    // Audit: a dedicated SELF_APPROVAL_BY_SYSTEM_ADMIN row exists for this request
    const rows = selfApprovalAuditRows('SELF_APPROVAL_BY_SYSTEM_ADMIN');
    assert.ok(rows.length >= 1, 'Expected a SELF_APPROVAL_BY_SYSTEM_ADMIN audit row');
    assert.ok(
      rows.some((r) => String(r.after_json || '').includes(`"requestNumber":"APR-`) || String(r.after_json || '').includes('APR-')),
      'Audit row must reference the approval request'
    );
    // Decision trail: the marker is stored in the decision reason
    assert.ok(
      decisionReason(approvalId, 'APPROVED').includes('SELF_APPROVAL_BY_SYSTEM_ADMIN'),
      'Decision reason must carry the SELF_APPROVAL_BY_SYSTEM_ADMIN marker'
    );
  } finally {
    await close();
  }
});

test('2. HOTEL_MANAGER records a payment then tries to approve it himself -> 403 SOD_VIOLATION (unchanged)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgrToken = await loginAs(api, 'manager');
    const approvalId = await recordPayment(api, mgrToken, 500, 'sod-mgr-pay-1');
    const res = await decide(api, mgrToken, approvalId, 'APPROVED');
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'SOD_VIOLATION');
    assert.equal(selfApprovalAuditRows('SELF_APPROVAL_BY_SYSTEM_ADMIN').length, 0, 'No self-approval audit row for a blocked manager');
  } finally {
    await close();
  }
});

test('3. RECEPTIONIST records a payment then tries to approve it himself -> 403 (unchanged)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const recToken = await loginAs(api, 'reception');
    const approvalId = await recordPayment(api, recToken, 500, 'sod-rec-pay-1');
    const res = await decide(api, recToken, approvalId, 'APPROVED');
    assert.equal(res.status, 403);
  } finally {
    await close();
  }
});

test('4. SYSTEM_ADMIN approves another user’s payment -> 200, and NO self-approval audit row', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const adminToken = await loginAs(api, 'admin');
    const recToken = await loginAs(api, 'reception');
    const approvalId = await recordPayment(api, recToken, 700, 'sod-rec-pay-2');
    const res = await decide(api, adminToken, approvalId, 'APPROVED', 'Verified cash receipt');
    assert.equal(res.status, 200, `Admin approving receptionist payment failed: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.status, 'APPROVED');
    assert.equal(selfApprovalAuditRows('SELF_APPROVAL_BY_SYSTEM_ADMIN').length, 0, 'Approving someone else must not flag self-approval');
    assert.ok(
      !decisionReason(approvalId, 'APPROVED').includes('SELF_APPROVAL_BY_SYSTEM_ADMIN'),
      'Decision reason must not carry the marker for someone else’s request'
    );
  } finally {
    await close();
  }
});

test('5. Second type: SYSTEM_ADMIN requests a salary advance then approves it himself -> 200, audit flagged', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const adminToken = await loginAs(api, 'admin');
    const empRes = await api('/api/hr/employees', {
      method: 'POST',
      token: adminToken,
      body: {
        employeeCode: 'EMP-SOD1',
        fullName: 'اختبار سلفة',
        department: 'الاستقبال',
        jobTitle: 'موظف استقبال',
        hireDate: '2026-11-01',
        baseSalary: 6000,
        shiftName: 'MORNING',
        allowances: [],
        salaryEffectiveFrom: '2026-11-01'
      }
    });
    assert.equal(empRes.status, 201, `Create employee failed: ${JSON.stringify(empRes.json)}`);
    const empId = Number((empRes.json.employee as { id: number }).id);

    const advRes = await api('/api/hr/advances', {
      method: 'POST',
      token: adminToken,
      body: { employeeId: empId, amount: 1000, installments: 1, reason: 'سلفة اختبار SoD' }
    });
    assert.equal(advRes.status, 201, `Advance request failed: ${JSON.stringify(advRes.json)}`);
    const apprId = Number(advRes.json.approvalRequestId);

    const res = await decide(api, adminToken, apprId, 'APPROVED', 'Advance approved');
    assert.equal(res.status, 200, `Admin self-approving advance failed: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.status, 'APPROVED');
    assert.ok(selfApprovalAuditRows('SELF_APPROVAL_BY_SYSTEM_ADMIN').length >= 1, 'Expected a SELF_APPROVAL audit row for the advance');
    assert.ok(
      decisionReason(apprId, 'APPROVED').includes('SELF_APPROVAL_BY_SYSTEM_ADMIN'),
      'Decision reason must carry the marker for the advance'
    );
  } finally {
    await close();
  }
});

test('6. SYSTEM_ADMIN rejects his own payment -> 200 REJECTED, due unchanged, rejection flagged', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const adminToken = await loginAs(api, 'admin');
    const dueBefore = await bookingDue(api, adminToken);
    const approvalId = await recordPayment(api, adminToken, 500, 'sod-admin-pay-2');
    const res = await decide(api, adminToken, approvalId, 'REJECTED', 'Wrong amount, re-record');
    assert.equal(res.status, 200, `Admin self-reject failed: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.status, 'REJECTED');
    assert.equal(await bookingDue(api, adminToken), dueBefore, 'Rejected payment must not change the due');
    assert.ok(selfApprovalAuditRows('SELF_REJECTION_BY_SYSTEM_ADMIN').length >= 1, 'Expected a SELF_REJECTION audit row');
    assert.ok(
      decisionReason(approvalId, 'REJECTED').includes('SELF_REJECTION_BY_SYSTEM_ADMIN'),
      'Decision reason must carry the SELF_REJECTION marker'
    );
  } finally {
    await close();
  }
});
