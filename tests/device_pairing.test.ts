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
 * Short-code pairing for the attendance sync agent (migration 087).
 * The agent requests a 6-digit code, the manager approves it next
 * to the chosen device, and the regenerated device token is
 * delivered encrypted to the agent's ephemeral ECDH key — the
 * manager never sees or copies the long token. Synthetic only.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-device-pairing-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const api = async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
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
    // Shift gate (2026-12-28): receptionist writes need his open shift.
    if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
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

test('short-code pairing: approve, encrypted delivery, sync 200, single-use, expiry, permissions', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const mgr = await login('manager');
    const rec = await login('reception');

    const dev = await api('/api/hr/attendance-devices', {
      method: 'POST', token: mgr, body: { name: 'جهاز اختبار الربط', model: 'DS-K1T321EFWX-B' }
    });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    const deviceId = Number(dev.json.device.id);
    const oldToken = String(dev.json.token);

    // Agent starts pairing: gets a 6-digit code, no device token.
    const agent = agentKeys();
    const start = await api('/api/devices/pairing/start', {
      method: 'POST', body: { publicKey: agent.publicKeyB64 }
    });
    assert.equal(start.status, 201, JSON.stringify(start.json));
    assert.match(String(start.json.code), /^\d{6}$/);
    assert.ok(start.json.pairingId && start.json.pollSecret);
    assert.ok(!JSON.stringify(start.json).includes('kdev_'));

    // Poll before approval: pending. Wrong poll secret: 401 Arabic.
    const pending = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: start.json.pairingId, pollSecret: start.json.pollSecret }
    });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.status, 'pending');
    assert.ok(Date.parse(String(pending.json.expiresAt)) >= Date.parse(String(start.json.expiresAt)));
    const wrongSecret = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: start.json.pairingId, pollSecret: 'wrong-secret' }
    });
    assert.equal(wrongSecret.status, 401);
    assert.match(String(wrongSecret.json.message || ''), /الربط/);

    // Reception cannot approve; wrong code is an Arabic refusal.
    const denied = await api(`/api/hr/attendance-devices/${deviceId}/pair`, {
      method: 'POST', token: rec, body: { code: start.json.code }
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    const wrongCode = start.json.code === '000000' ? '111111' : '000000';
    const wrong = await api(`/api/hr/attendance-devices/${deviceId}/pair`, {
      method: 'POST', token: mgr, body: { code: wrongCode }
    });
    assert.equal(wrong.status, 400, JSON.stringify(wrong.json));
    assert.match(String(wrong.json.message || ''), /كود الربط/);

    // Manager approves the right code: response carries NO token.
    const approve = await api(`/api/hr/attendance-devices/${deviceId}/pair`, {
      method: 'POST', token: mgr, body: { code: start.json.code }
    });
    assert.equal(approve.status, 200, JSON.stringify(approve.json));
    assert.equal(approve.json.paired, true);
    assert.ok(!JSON.stringify(approve.json).includes('kdev_'));

    // Agent polls: encrypted token, decrypts to a fresh device token.
    const delivered = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: start.json.pairingId, pollSecret: start.json.pollSecret }
    });
    assert.equal(delivered.status, 200, JSON.stringify(delivered.json));
    assert.equal(delivered.json.status, 'approved');
    assert.ok(!String(delivered.json.encryptedToken).includes('kdev_'));
    const newToken = decryptToken(agent.ecdh, delivered.json.serverPublicKey, delivered.json.encryptedToken);
    assert.match(newToken, /^kdev_[A-Za-z0-9_-]{43}$/);
    assert.notEqual(newToken, oldToken);

    // New token syncs (200), old token is dead (401).
    const syncOk = await api('/api/devices/attendance/events', {
      method: 'POST', token: newToken, body: { events: [] }
    });
    assert.equal(syncOk.status, 200, JSON.stringify(syncOk.json));
    const syncOld = await api('/api/devices/attendance/events', {
      method: 'POST', token: oldToken, body: { events: [] }
    });
    assert.equal(syncOld.status, 401);

    // Single-use: second poll and re-approving the same code refuse.
    const again = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: start.json.pairingId, pollSecret: start.json.pollSecret }
    });
    assert.equal(again.status, 410, JSON.stringify(again.json));
    const reapprove = await api(`/api/hr/attendance-devices/${deviceId}/pair`, {
      method: 'POST', token: mgr, body: { code: start.json.code }
    });
    assert.equal(reapprove.status, 409, JSON.stringify(reapprove.json));
    assert.match(String(reapprove.json.message || ''), /اتستخدم خلاص/);

    // Expiry: force a fresh pairing past its deadline; approval and
    // poll both refuse in Arabic.
    const agent2 = agentKeys();
    const start2 = await api('/api/devices/pairing/start', {
      method: 'POST', body: { publicKey: agent2.publicKeyB64 }
    });
    assert.equal(start2.status, 201);
    const db = getDb();
    await db.prepare(`UPDATE device_pairing_codes SET expires_at = ? WHERE id = ?`)
      .run(new Date(Date.now() - 60000).toISOString(), start2.json.pairingId);
    const expiredApprove = await api(`/api/hr/attendance-devices/${deviceId}/pair`, {
      method: 'POST', token: mgr, body: { code: start2.json.code }
    });
    assert.equal(expiredApprove.status, 409, JSON.stringify(expiredApprove.json));
    assert.match(String(expiredApprove.json.message || ''), /انتهى|كود الربط/);
    const expiredPoll = await api('/api/devices/pairing/poll', {
      method: 'POST', body: { pairingId: start2.json.pairingId, pollSecret: start2.json.pollSecret }
    });
    assert.equal(expiredPoll.status, 410, JSON.stringify(expiredPoll.json));
    assert.match(String(expiredPoll.json.message || ''), /انتهى/);

    // Deleting a previously paired device works (pairing rows must
    // not FK-block it) and its token dies.
    const del = await api(`/api/hr/attendance-devices/${deviceId}`, { method: 'DELETE', token: mgr });
    assert.equal(del.status, 200, JSON.stringify(del.json));
    const deadSync = await api('/api/devices/attendance/events', {
      method: 'POST', token: newToken, body: { events: [] }
    });
    assert.equal(deadSync.status, 401);
  } finally {
    await close();
  }
});
