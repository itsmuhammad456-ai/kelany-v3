import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Guest voice call to reception (migration 090) — WebRTC signalling
 * through the existing server. Covers: ring → answer → signal
 * exchange both ways → end with duration + audit, one active call
 * per stay, busy cap, reject, missed after ring timeout, checkout
 * kills calling, department scoping (buffet cannot answer),
 * anti-flood start cap. Synthetic seed data only; no real audio —
 * SDP/ICE payloads are opaque to the server.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-guest-call-${Date.now()}-${bootN}.db`);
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
  return { api, login, close, baseUrl };
}

async function issueToken(api: any, rec: string, baseUrl: string, stayIdx = 0) {
  const stays = await api('/api/guest-portal/stays', { token: rec });
  assert.equal(stays.status, 200, JSON.stringify(stays.json));
  assert.ok(stays.json.stays.length >= 2, 'seed has checked-in stays');
  const stay = stays.json.stays[stayIdx];
  const issued = await api('/api/guest-portal/tokens', {
    method: 'POST', token: rec, body: { stayId: stay.stayId, origin: baseUrl }
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.json));
  return { stay, token: new URL(issued.json.link).searchParams.get('token') || '' };
}

test('guest call: ring, answer, signals both ways, end with audit + duration', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const buffet = await login('buffet');
    const { token } = await issueToken(api, rec, baseUrl);

    // Bad token cannot call.
    const bad = await api('/api/public/guest-portal/call', {
      method: 'POST', body: { token: 'x'.repeat(43) }
    });
    assert.equal(bad.status, 404);

    const started = await api('/api/public/guest-portal/call', { method: 'POST', body: { token } });
    assert.equal(started.status, 201, JSON.stringify(started.json));
    assert.equal(started.json.call.status, 'RINGING');
    const callId = started.json.call.id;

    // One active call per stay.
    const dup = await api('/api/public/guest-portal/call', { method: 'POST', body: { token } });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'CALL_ALREADY_ACTIVE');

    // Guest posts the WebRTC offer + an ICE candidate.
    const offer = await api(`/api/public/guest-portal/call/${callId}/signal`, {
      method: 'POST', body: { token, kind: 'OFFER', payload: { type: 'offer', sdp: 'v=0 test' } }
    });
    assert.equal(offer.status, 200, JSON.stringify(offer.json));
    await api(`/api/public/guest-portal/call/${callId}/signal`, {
      method: 'POST', body: { token, kind: 'ICE', payload: { candidate: 'candidate:1 test' } }
    });

    // Buffet staff neither sees nor answers reception calls.
    const buffetRinging = await api('/api/guest-portal/calls/ringing', { token: buffet });
    assert.equal(buffetRinging.status, 200);
    assert.equal(buffetRinging.json.calls.length, 0);
    const buffetAnswer = await api(`/api/guest-portal/calls/${callId}/answer`, {
      method: 'POST', token: buffet, body: {}
    });
    assert.equal(buffetAnswer.status, 403);

    // Reception sees it ringing and answers.
    const ringing = await api('/api/guest-portal/calls/ringing', { token: rec });
    assert.equal(ringing.json.calls.length, 1);
    assert.equal(ringing.json.calls[0].id, callId);
    const answered = await api(`/api/guest-portal/calls/${callId}/answer`, {
      method: 'POST', token: rec, body: {}
    });
    assert.equal(answered.status, 200, JSON.stringify(answered.json));
    assert.equal(answered.json.call.status, 'ACTIVE');

    // Staff reads the guest offer, posts the answer back.
    const staffState = await api(`/api/guest-portal/calls/${callId}?after=0`, { token: rec });
    assert.equal(staffState.json.signals.length, 2);
    assert.equal(staffState.json.signals[0].kind, 'OFFER');
    await api(`/api/guest-portal/calls/${callId}/signal`, {
      method: 'POST', token: rec,
      body: { kind: 'ANSWER', payload: { type: 'answer', sdp: 'v=0 test' } }
    });

    // Guest poll sees ACTIVE + the answer signal, cursor works.
    const guestState = await api(
      `/api/public/guest-portal/call/${callId}?token=${encodeURIComponent(token)}&after=0`);
    assert.equal(guestState.json.call.status, 'ACTIVE');
    assert.equal(guestState.json.signals.length, 1);
    assert.equal(guestState.json.signals[0].kind, 'ANSWER');
    const cursor = guestState.json.signals[0].id;
    const guestState2 = await api(
      `/api/public/guest-portal/call/${callId}?token=${encodeURIComponent(token)}&after=${cursor}`);
    assert.equal(guestState2.json.signals.length, 0);

    // Guest ends; duration + audit recorded, no audio anywhere.
    const ended = await api(`/api/public/guest-portal/call/${callId}/end`, {
      method: 'POST', body: { token }
    });
    assert.equal(ended.json.call.status, 'ENDED');
    assert.equal(ended.json.call.endedBy, 'GUEST');
    const db = getDb();
    const audits = await db.prepare(
      "SELECT action FROM audit_logs WHERE entity_type = 'GUEST_PORTAL_CALL' AND entity_id = ? ORDER BY id"
    ).all(String(callId)) as Array<{ action: string }>;
    assert.deepEqual(audits.map((a) => a.action),
      ['GUEST_CALL_STARTED', 'GUEST_CALL_ANSWERED', 'GUEST_CALL_ENDED']);
  } finally {
    await close();
  }
});

test('guest call: reject, missed timeout, busy cap, checkout kills calling', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const a = await issueToken(api, rec, baseUrl, 0);
    const b = await issueToken(api, rec, baseUrl, 1);

    // Reject path.
    const c1 = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: a.token } });
    const rejected = await api(`/api/guest-portal/calls/${c1.json.call.id}/reject`, {
      method: 'POST', token: rec, body: {}
    });
    assert.equal(rejected.json.call.status, 'REJECTED');
    const guestSees = await api(
      `/api/public/guest-portal/call/${c1.json.call.id}?token=${encodeURIComponent(a.token)}&after=0`);
    assert.equal(guestSees.json.call.status, 'REJECTED');

    // Missed: backdate the ring past the timeout, next poll settles it.
    const c2 = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: a.token } });
    const db = getDb();
    await db.prepare('UPDATE guest_portal_calls SET started_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 120_000).toISOString(), c2.json.call.id);
    const ringing = await api('/api/guest-portal/calls/ringing', { token: rec });
    assert.equal(ringing.json.calls.length, 0, 'stale ring settled as missed');
    const missed = await api(
      `/api/public/guest-portal/call/${c2.json.call.id}?token=${encodeURIComponent(a.token)}&after=0`);
    assert.equal(missed.json.call.status, 'MISSED');

    // Busy cap: two concurrent rings fill the desk; a third stay
    // (same stay cannot double-ring, so simulate with a second call
    // row for another stay) gets CALL_BUSY.
    const c3 = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: a.token } });
    assert.equal(c3.status, 201);
    const c4 = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: b.token } });
    assert.equal(c4.status, 201);
    const stays = await api('/api/guest-portal/stays', { token: rec });
    if (stays.json.stays.length >= 3) {
      const third = await issueToken(api, rec, baseUrl, 2);
      const busy = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: third.token } });
      assert.equal(busy.status, 409);
      assert.equal(busy.json.error, 'CALL_BUSY');
    }
    // Cancel both rings.
    await api(`/api/public/guest-portal/call/${c3.json.call.id}/end`, { method: 'POST', body: { token: a.token } });
    await api(`/api/public/guest-portal/call/${c4.json.call.id}/end`, { method: 'POST', body: { token: b.token } });

    // Checkout kills the link — and calling with it.
    await db.prepare("UPDATE stays SET status = 'CHECKED_OUT' WHERE id = ?").run(a.stay.stayId);
    const afterCheckout = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: a.token } });
    assert.equal(afterCheckout.status, 410);
  } finally {
    await close();
  }
});

test('guest call: anti-flood start cap per stay', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const { token } = await issueToken(api, rec, baseUrl);
    // Start+cancel repeatedly; the per-stay cap (6/10min) or the
    // route bucket (8/10min) must stop the flood with 429.
    let blocked = 0;
    for (let i = 0; i < 10; i += 1) {
      const started = await api('/api/public/guest-portal/call', { method: 'POST', body: { token } });
      if (started.status === 429) { blocked += 1; break; }
      assert.equal(started.status, 201, JSON.stringify(started.json));
      await api(`/api/public/guest-portal/call/${started.json.call.id}/end`, {
        method: 'POST', body: { token }
      });
    }
    assert.ok(blocked > 0, 'flood of call starts is rate-limited');
  } finally {
    await close();
  }
});
