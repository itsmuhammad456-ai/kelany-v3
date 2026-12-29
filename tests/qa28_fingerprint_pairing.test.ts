import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-28 — adversarial round on the NEW short-code pairing
 * (migration 087) + device punch ingest. Synthetic data only,
 * marked QA28. Attacks: invalid EC points, poll-secret guessing
 * killing a pending pairing, start flooding, code brute force,
 * approve/poll races, delete/regenerate/re-pair while a token is
 * in flight, cross-property devices, Arabic-Indic digits,
 * failed+success punches in the same second, UNMAPPED punches
 * that become mappable later, reverse/late/midnight punches,
 * injection strings, oversized batches and person ids.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa28-fingerprint-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const api = async (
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
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `login ${u}`);
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { api, login, close };
}

function agentKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  return { ecdh, publicKeyB64: publicKey.toString('base64url') };
}

function decryptToken(ecdh: crypto.ECDH, serverPublicKey: string, encryptedToken: string): string {
  const shared = ecdh.computeSecret(Buffer.from(serverPublicKey, 'base64url'));
  const key = crypto.createHash('sha256').update(shared).digest();
  const payload = JSON.parse(encryptedToken);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(payload.data, 'base64url')),
    decipher.final()
  ]).toString('utf8');
}

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const toArabicDigits = (s: string) => s.replace(/\d/g, (d) => AR_DIGITS[Number(d)]);

test('QA28 pairing attacks: invalid points, poll-guess DoS, races, in-flight token death, flood, brute force', async () => {
  const { api, login, close } = await bootFresh();
  const seenCodes = new Set<string>();
  const startPairing = async (headers?: Record<string, string>) => {
    const agent = agentKeys();
    const start = await api('/api/devices/pairing/start', {
      method: 'POST', body: { publicKey: agent.publicKeyB64 }, headers
    });
    if (start.json.code) seenCodes.add(String(start.json.code));
    return { agent, start };
  };
  const wrongCodes = (n: number): string[] => {
    const out: string[] = [];
    for (let i = 0; out.length < n; i += 1) {
      const c = String(i).padStart(6, '0');
      if (!seenCodes.has(c)) out.push(c);
    }
    return out;
  };
  try {
    const mgr = await login('manager');
    const mkDevice = async (name: string) => {
      const dev = await api('/api/hr/attendance-devices', {
        method: 'POST', token: mgr, body: { name, model: 'QA28' }
      });
      assert.equal(dev.status, 201, JSON.stringify(dev.json));
      return { id: Number(dev.json.device.id), token: String(dev.json.token) };
    };
    const dev1 = await mkDevice('جهاز QA28 أول');
    const dev2 = await mkDevice('جهاز QA28 ثانٍ');

    // --- Invalid EC points must be refused at START (Arabic 400),
    // not explode as a 500 when the manager approves the code.
    const zeroPoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64)]).toString('base64url');
    const oneOne = Buffer.concat([
      Buffer.from([0x04]), Buffer.alloc(31), Buffer.from([1]), Buffer.alloc(31), Buffer.from([1])
    ]).toString('base64url');
    for (const badKey of [zeroPoint, oneOne, 'A'.repeat(100000), 12345, { x: 1 }, null]) {
      const r = await api('/api/devices/pairing/start', { method: 'POST', body: { publicKey: badKey } });
      assert.equal(r.status, 400, `bad publicKey ${String(badKey).slice(0, 20)} -> ${r.status} ${JSON.stringify(r.json)}`);
      assert.match(String(r.json.message || ''), /الربط/);
    }

    // --- Poll-secret guessing must NOT kill a pending pairing:
    // pairing ids are sequential, so 20 wrong guesses from anyone
    // used to expire the legit agent's pairing before approval.
    const victim = await startPairing();
    assert.equal(victim.start.status, 201);
    for (let i = 0; i < 25; i += 1) {
      const r = await api('/api/devices/pairing/poll', {
        method: 'POST', body: { pairingId: victim.start.json.pairingId, pollSecret: `guess-${i}` }
      });
      assert.equal(r.status, 401);
    }
    const stillPending = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: victim.start.json.pairingId, pollSecret: victim.start.json.pollSecret }
    });
    assert.equal(stillPending.status, 200, JSON.stringify(stillPending.json));
    assert.equal(stillPending.json.status, 'pending');

    // --- Cross-property: a device of another hotel is invisible —
    // pair/regenerate/delete all 404 and the code is NOT consumed.
    const db = getDb();
    const prop = await db
      .prepare(`INSERT INTO properties (code, name_ar, name_en) VALUES ('QA28-P2', 'فندق اختبار ثانٍ', 'QA28 second')`)
      .run();
    const foreign = await db
      .prepare(`INSERT INTO attendance_devices (property_id, name, model, serial, token_hash) VALUES (?, 'جهاز فندق آخر', '', '', 'x')`)
      .run(Number(prop.lastInsertRowid));
    const foreignId = Number(foreign.lastInsertRowid);
    const cross = await startPairing();
    for (const attempt of [
      api(`/api/hr/attendance-devices/${foreignId}/pair`, { method: 'POST', token: mgr, body: { code: cross.start.json.code } }),
      api(`/api/hr/attendance-devices/${foreignId}/regenerate-token`, { method: 'POST', token: mgr, body: {} }),
      api(`/api/hr/attendance-devices/${foreignId}`, { method: 'DELETE', token: mgr })
    ]) {
      assert.equal((await attempt).status, 404);
    }
    const crossOk = await api(`/api/hr/attendance-devices/${dev1.id}/pair`, {
      method: 'POST', token: mgr, body: { code: cross.start.json.code }
    });
    assert.equal(crossOk.status, 200, `code must survive cross-property attempts: ${JSON.stringify(crossOk.json)}`);

    // --- Regenerate AFTER approval but BEFORE delivery: the agent
    // must get an honest «انتهى» (410), never a dead token it then
    // saves as if pairing succeeded (sync would 401 forever).
    const regen = await api(`/api/hr/attendance-devices/${dev1.id}/regenerate-token`, {
      method: 'POST', token: mgr, body: {}
    });
    assert.equal(regen.status, 200);
    const deadDelivery = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: cross.start.json.pairingId, pollSecret: cross.start.json.pollSecret }
    });
    assert.equal(deadDelivery.status, 410, `regenerated-away pairing must not deliver: ${JSON.stringify(deadDelivery.json)}`);
    assert.match(String(deadDelivery.json.message || ''), /انتهى|اتستخدم/);

    // --- Re-pairing the same device twice before either poll: the
    // first approved pairing's token is already rotated away, so
    // its poll must 410; the second delivers the live token and a
    // real punch lands through it (happy path intact).
    const emp = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: {
        employeeCode: 'QA28-PAIR', fullName: 'موظف اختبار QA28 ربط', department: 'frontdesk',
        jobTitle: 'اختبار', baseSalary: 1000, devicePersonId: '9281', hireDate: '2026-11-01'
      }
    });
    assert.equal(emp.status, 201, JSON.stringify(emp.json));
    const pairA = await startPairing();
    const pairB = await startPairing();
    assert.equal((await api(`/api/hr/attendance-devices/${dev1.id}/pair`, {
      method: 'POST', token: mgr, body: { code: pairA.start.json.code }
    })).status, 200);
    assert.equal((await api(`/api/hr/attendance-devices/${dev1.id}/pair`, {
      method: 'POST', token: mgr, body: { code: pairB.start.json.code }
    })).status, 200);
    const pollA = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: pairA.start.json.pairingId, pollSecret: pairA.start.json.pollSecret }
    });
    assert.equal(pollA.status, 410, `superseded pairing must not deliver a dead token: ${JSON.stringify(pollA.json)}`);
    const pollB = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: pairB.start.json.pairingId, pollSecret: pairB.start.json.pollSecret }
    });
    assert.equal(pollB.status, 200, JSON.stringify(pollB.json));
    const liveToken = decryptToken(pairB.agent.ecdh, pollB.json.serverPublicKey, pollB.json.encryptedToken);
    const punch = await api('/api/devices/attendance/events', {
      method: 'POST', token: liveToken,
      body: { events: [{ personId: '9281', timestamp: '2026-12-27T06:00:00.000Z', authType: 'face', result: 'success' }] }
    });
    assert.equal(punch.status, 200, JSON.stringify(punch.json));
    assert.equal(punch.json.inserted, 1);

    // --- Race: same code approved to two devices concurrently.
    // Exactly one wins; the loser's device token is NOT rotated.
    const race = await startPairing();
    const [r1, r2] = await Promise.all([
      api(`/api/hr/attendance-devices/${dev1.id}/pair`, { method: 'POST', token: mgr, body: { code: race.start.json.code } }),
      api(`/api/hr/attendance-devices/${dev2.id}/pair`, { method: 'POST', token: mgr, body: { code: race.start.json.code } })
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409], `${r1.status}/${r2.status}`);
    const loserToken = r1.status === 200 ? dev2.token : liveToken;
    const loserSync = await api('/api/devices/attendance/events', {
      method: 'POST', token: loserToken, body: { events: [] }
    });
    assert.equal(loserSync.status, 200, 'loser device token must survive the race');
    // Poll race on the winning pairing: exactly one delivery.
    const [p1, p2] = await Promise.all([
      api('/api/devices/pairing/poll', { method: 'POST', body: { pairingId: race.start.json.pairingId, pollSecret: race.start.json.pollSecret } }),
      api('/api/devices/pairing/poll', { method: 'POST', body: { pairingId: race.start.json.pairingId, pollSecret: race.start.json.pollSecret } })
    ]);
    assert.deepEqual([p1.status, p2.status].sort(), [200, 410], `${p1.status}/${p2.status}`);

    // --- Delete device after approval, before poll: honest 404.
    const dev3 = await mkDevice('جهاز QA28 للحذف');
    const delPair = await startPairing();
    assert.equal((await api(`/api/hr/attendance-devices/${dev3.id}/pair`, {
      method: 'POST', token: mgr, body: { code: delPair.start.json.code }
    })).status, 200);
    assert.equal((await api(`/api/hr/attendance-devices/${dev3.id}`, { method: 'DELETE', token: mgr })).status, 200);
    const delPoll = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: delPair.start.json.pairingId, pollSecret: delPair.start.json.pollSecret }
    });
    assert.equal(delPoll.status, 404, JSON.stringify(delPoll.json));

    // --- Delete a device while a pairing is pending, then approve
    // with Arabic-Indic digits (manager typing on an Arabic
    // keyboard) against another device: must work.
    const dev4 = await mkDevice('جهاز QA28 مؤقت');
    const pendingPair = await startPairing();
    assert.equal((await api(`/api/hr/attendance-devices/${dev4.id}`, { method: 'DELETE', token: mgr })).status, 200);
    const goneApprove = await api(`/api/hr/attendance-devices/${dev4.id}/pair`, {
      method: 'POST', token: mgr, body: { code: pendingPair.start.json.code }
    });
    assert.equal(goneApprove.status, 404);
    const arabicApprove = await api(`/api/hr/attendance-devices/${dev2.id}/pair`, {
      method: 'POST', token: mgr, body: { code: toArabicDigits(String(pendingPair.start.json.code)) }
    });
    assert.equal(arabicApprove.status, 200, `Arabic-Indic digits must approve: ${JSON.stringify(arabicApprove.json)}`);

    // --- Start flooding from one IP is rate-limited (the endpoint
    // is unauthenticated and pending codes are capped globally, so
    // one flooder must not lock every hotel out of pairing); a
    // different IP still pairs.
    const floodIp = { 'x-forwarded-for': '203.0.113.9' };
    let floodOk = 0;
    let floodStatus = 0;
    for (let i = 0; i < 25; i += 1) {
      const { start } = await startPairing(floodIp);
      floodStatus = start.status;
      if (start.status === 201) floodOk += 1;
      else break;
    }
    assert.ok(floodOk <= 20, `one IP created ${floodOk} pairings`);
    assert.equal(floodStatus, 429, 'flooder must be rate-limited with 429');
    const otherIp = await startPairing({ 'x-forwarded-for': '203.0.113.10' });
    assert.equal(otherIp.start.status, 201, `another IP must still pair: ${JSON.stringify(otherIp.start.json)}`);

    // --- Code brute force by a manager session: 10 wrong codes
    // lock approval (even the correct code) with Arabic 429.
    const brute = await startPairing();
    assert.equal(brute.start.status, 201);
    for (const code of wrongCodes(10)) {
      const r = await api(`/api/hr/attendance-devices/${dev1.id}/pair`, {
        method: 'POST', token: mgr, body: { code }
      });
      assert.equal(r.status, 400, JSON.stringify(r.json));
    }
    const locked = await api(`/api/hr/attendance-devices/${dev1.id}/pair`, {
      method: 'POST', token: mgr, body: { code: brute.start.json.code }
    });
    assert.equal(locked.status, 429, JSON.stringify(locked.json));
    assert.match(String(locked.json.message || ''), /محاولات|استنى/);
  } finally {
    await close();
  }
});

test('QA28 punch ingest attacks: same-second fail/success, unmapped revival, order, midnight, injection, bulk', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const mgr = await login('manager');
    const dev = await api('/api/hr/attendance-devices', {
      method: 'POST', token: mgr,
      body: { name: `'); DROP TABLE attendance_devices;--<script>alert(1)</script>`, model: 'QA28' }
    });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    assert.match(String(dev.json.device.name), /DROP TABLE/); // stored literally
    const token = String(dev.json.token);
    const mkEmp = async (code: string, person: string) => {
      const r = await api('/api/hr/employees', {
        method: 'POST', token: mgr,
        body: {
          employeeCode: code, fullName: `موظف اختبار ${code}`, department: 'frontdesk',
          jobTitle: 'اختبار', baseSalary: 1000, devicePersonId: person, hireDate: '2026-11-01'
        }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return Number(r.json.id);
    };
    const empId = await mkEmp('QA28-ATT', '9201');
    const bulkEmpId = await mkEmp('QA28-BULK', '9203');
    const reviveEmpId = await mkEmp('QA28-REVIVE', '9204');
    const send = (events: unknown[]) =>
      api('/api/devices/attendance/events', { method: 'POST', token, body: { events } });
    const punch = (personId: string, timestamp: string, result = 'success', authType = 'face') =>
      ({ personId, timestamp, authType, result });
    const db = getDb();
    const typesOf = async (employeeId: number) => {
      const rows = await db
        .prepare('SELECT event_type, event_date FROM attendance_events WHERE employee_id = ? ORDER BY event_at ASC, id ASC')
        .all(employeeId) as Array<{ event_type: string; event_date: string }>;
      return rows;
    };

    // Failed face + successful retry inside the SAME second: the
    // success is a real punch and must not be swallowed as a
    // duplicate of the failure (dedup must separate result class).
    const sameSecond = await send([
      punch('9201', '2026-12-20T06:00:00.000Z', 'failed'),
      punch('9201', '2026-12-20T06:00:00.000Z', 'success')
    ]);
    assert.equal(sameSecond.status, 200, JSON.stringify(sameSecond.json));
    assert.deepEqual(
      [sameSecond.json.inserted, sameSecond.json.failed, sameSecond.json.duplicates],
      [1, 1, 0],
      JSON.stringify(sameSecond.json)
    );
    // And the mirror order next day: success then failed, same second.
    const mirror = await send([
      punch('9201', '2026-12-21T06:00:00.000Z', 'success'),
      punch('9201', '2026-12-21T06:00:00.000Z', 'failed')
    ]);
    assert.deepEqual([mirror.json.inserted, mirror.json.failed, mirror.json.duplicates], [1, 1, 0],
      JSON.stringify(mirror.json));
    // Whole-batch resend is idempotent: everything duplicates.
    const resend = await send([
      punch('9201', '2026-12-20T06:00:00.000Z', 'failed'),
      punch('9201', '2026-12-20T06:00:00.000Z', 'success'),
      punch('9201', '2026-12-21T06:00:00.000Z', 'success'),
      punch('9201', '2026-12-21T06:00:00.000Z', 'failed')
    ]);
    assert.deepEqual([resend.json.inserted, resend.json.duplicates], [0, 4], JSON.stringify(resend.json));

    // Reverse-order batch is sorted before IN/OUT derivation.
    const reversed = await send([
      punch('9201', '2026-12-22T06:00:00.000Z'),
      punch('9201', '2026-12-21T14:00:00.000Z')
    ]);
    assert.equal(reversed.json.inserted, 2);
    // Late arrival flips the already-stored later punch IN -> OUT.
    assert.equal((await send([punch('9201', '2026-12-23T14:00:00.000Z')])).json.inserted, 1);
    assert.equal((await send([punch('9201', '2026-12-23T06:00:00.000Z')])).json.inserted, 1);
    assert.deepEqual((await typesOf(empId)).map((e) => e.event_type),
      ['IN', 'IN', 'OUT', 'IN', 'IN', 'OUT']);

    // Across midnight Cairo: IN 23:30, OUT 07:30 next Cairo day.
    await send([punch('9201', '2026-12-24T21:30:00.000Z')]);
    await send([punch('9201', '2026-12-25T05:30:00.000Z')]);
    const afterMidnight = await typesOf(empId);
    assert.deepEqual(afterMidnight.slice(-2).map((e) => [e.event_type, e.event_date]),
      [['IN', '2026-12-24'], ['OUT', '2026-12-25']]);

    // Duplicate taps inside/at the 15-min window collapse; +16min
    // is a real second punch (OUT).
    const taps = await send([
      punch('9201', '2026-12-26T06:00:00.000Z'),
      punch('9201', '2026-12-26T06:10:00.000Z'),
      punch('9201', '2026-12-26T06:15:00.000Z'),
      punch('9201', '2026-12-26T06:16:00.000Z')
    ]);
    assert.deepEqual([taps.json.inserted, taps.json.duplicates], [2, 2], JSON.stringify(taps.json));

    // Quarantine: future (+2h), 1970, before-hire, impossible and
    // malformed timestamps, injection person/auth strings.
    const future = new Date(Date.now() + 2 * 3600000).toISOString();
    const quarantine = await send([
      punch('9201', future),
      punch('9201', '1970-01-01T00:00:00.000Z'),
      punch('9201', '2026-10-15T06:00:00.000Z'), // before hire 2026-11-01
      punch('9201', '2026-02-31T06:00:00.000Z'),
      punch('9201', '2026-12-20'),
      punch(`' OR '1'='1`, '2026-12-20T07:00:00.000Z'),
      punch('9201', '2026-12-27T06:00:00.000Z', 'success', `');DROP TABLE employees;--`),
      { personId: '9201', timestamp: 1766304000000, authType: 'face', result: 'success' },
      { personId: '9'.repeat(65), timestamp: '2026-12-20T07:00:00.000Z', authType: 'face', result: 'success' }
    ]);
    assert.equal(quarantine.status, 200, JSON.stringify(quarantine.json));
    assert.deepEqual(
      [quarantine.json.inserted, quarantine.json.unmapped, quarantine.json.failed],
      [1, 4, 4],
      JSON.stringify(quarantine.json)
    );
    const empCount = await db.prepare('SELECT COUNT(*) AS c FROM employees').get() as { c: number };
    assert.ok(Number(empCount.c) >= 3, 'employees table must survive injection strings');

    // UNMAPPED revival: punch while the employee is inactive stays
    // UNMAPPED; after reactivation the agent's resend of the SAME
    // punch must map it (dedup must not bury it forever).
    await db.prepare(`UPDATE employees SET employment_status = 'TERMINATED', is_active = 0 WHERE id = ?`).run(reviveEmpId);
    const whileInactive = await send([punch('9204', '2026-12-20T06:00:00.000Z')]);
    assert.deepEqual([whileInactive.json.inserted, whileInactive.json.unmapped], [0, 1]);
    await db.prepare(`UPDATE employees SET employment_status = 'ACTIVE', is_active = 1 WHERE id = ?`).run(reviveEmpId);
    const revived = await send([punch('9204', '2026-12-20T06:00:00.000Z')]);
    assert.deepEqual([revived.json.inserted, revived.json.duplicates], [1, 0],
      `resend after reactivation must map: ${JSON.stringify(revived.json)}`);
    assert.deepEqual((await typesOf(reviveEmpId)).map((e) => e.event_type), ['IN']);
    // Same for a corrected hire date: before-hire punch resends in.
    await db.prepare(`UPDATE employees SET hire_date = '2026-10-01' WHERE id = ?`).run(empId);
    const hireFixed = await send([punch('9201', '2026-10-15T06:00:00.000Z')]);
    assert.deepEqual([hireFixed.json.inserted, hireFixed.json.duplicates], [1, 0],
      `resend after hire-date fix must map: ${JSON.stringify(hireFixed.json)}`);

    // Oversized person id via mapping / employee create: Arabic
    // refusal, never a 5000-char device_person_id in the DB.
    const hugeMap = await api('/api/hr/device-punches/map', {
      method: 'POST', token: mgr, body: { personId: '9'.repeat(5000), employeeId: reviveEmpId }
    });
    assert.equal(hugeMap.status, 400, JSON.stringify(hugeMap.json).slice(0, 200));
    const hugeEmp = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: {
        employeeCode: 'QA28-HUGE', fullName: 'موظف اختبار ضخم', department: 'frontdesk',
        jobTitle: 'اختبار', baseSalary: 1000, devicePersonId: '9'.repeat(5000), hireDate: '2026-11-01'
      }
    });
    assert.equal(hugeEmp.status, 400, JSON.stringify(hugeEmp.json).slice(0, 200));
    const badEmpId = await api('/api/hr/device-punches/map', {
      method: 'POST', token: mgr, body: { personId: '9299', employeeId: 'abc' }
    });
    assert.ok([400, 404].includes(badEmpId.status), `bad employeeId -> ${badEmpId.status}`);

    // Bulk: 1200 punches, one malformed in the middle — the rest
    // land, counts are exact, and it finishes well inside the
    // agent timeout. 5001 in one batch is refused whole (413).
    const bulk: unknown[] = [];
    const bulkStart = Date.UTC(2026, 10, 2, 0, 0, 0);
    for (let i = 0; i < 1200; i += 1) {
      bulk.push(i === 600
        ? { personId: '9'.repeat(100), timestamp: 'garbage', authType: 'face', result: 'success' }
        : punch('9203', new Date(bulkStart + i * 30 * 60000).toISOString()));
    }
    const t0 = Date.now();
    const bulkRes = await send(bulk);
    const bulkMs = Date.now() - t0;
    assert.equal(bulkRes.status, 200, JSON.stringify(bulkRes.json));
    assert.deepEqual([bulkRes.json.inserted, bulkRes.json.failed], [1199, 1], JSON.stringify(bulkRes.json));
    assert.ok(bulkMs < 30000, `bulk ingest took ${bulkMs}ms`);
    console.log(`QA28 bulk ingest 1200 punches: ${bulkMs}ms`);
    const bulkEvents = await db
      .prepare('SELECT COUNT(*) AS c FROM attendance_events WHERE employee_id = ?')
      .get(bulkEmpId) as { c: number };
    assert.equal(Number(bulkEvents.c), 1199);
    const tooBig = await send(Array.from({ length: 5001 }, (_, i) =>
      punch('9203', new Date(bulkStart + i * 60000).toISOString())));
    assert.equal(tooBig.status, 413, JSON.stringify(tooBig.json).slice(0, 200));
    assert.match(String(tooBig.json.message || ''), /كبيرة/);

    // Concurrent identical batches: both succeed, punches land once.
    const concurrentBatch = [
      punch('9204', '2026-12-21T06:00:00.000Z'),
      punch('9204', '2026-12-21T14:00:00.000Z')
    ];
    const [c1, c2] = await Promise.all([send(concurrentBatch), send(concurrentBatch)]);
    assert.equal(c1.status, 200, JSON.stringify(c1.json));
    assert.equal(c2.status, 200, JSON.stringify(c2.json));
    assert.equal(c1.json.inserted + c2.json.inserted, 2);
    assert.equal(c1.json.duplicates + c2.json.duplicates, 2);
  } finally {
    await close();
  }
});
