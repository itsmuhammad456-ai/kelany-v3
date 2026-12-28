import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Guest-request alerts — the alert window/sound payload must reach
 * only the owning department (+ managers), SOS must reach reception,
 * and receiving a request must remove it from everyone's alerts
 * (that is what stops the sound on all devices). Synthetic seed only.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-guest-alerts-${Date.now()}-${bootN}.db`);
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

test('guest alerts: department-only, SOS to reception, receive stops alerts for all', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const hk = await login('housekeeping');
    const buffet = await login('buffet');
    const mgr = await login('manager');

    const stays = await api('/api/guest-portal/stays', { token: rec });
    assert.equal(stays.status, 200, JSON.stringify(stays.json));
    const stay = stays.json.stays[0];
    const issued = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stay.stayId, origin: baseUrl }
    });
    assert.equal(issued.status, 201, JSON.stringify(issued.json));
    const token = new URL(issued.json.link).searchParams.get('token') || '';

    // Housekeeping request (towels).
    const towels = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'TOWELS', quantity: 2 }
    });
    assert.equal(towels.status, 201, JSON.stringify(towels.json));
    const towelsId = towels.json.request?.id ?? towels.json.id;

    const hkAlerts = await api('/api/guest-portal/alerts', { token: hk });
    assert.equal(hkAlerts.status, 200, JSON.stringify(hkAlerts.json));
    assert.ok(hkAlerts.json.alerts.some((a: any) => a.id === towelsId), 'housekeeping alerted for towels');
    assert.equal(hkAlerts.json.alerts[0].roomNumber, stay.roomNumber);

    const buffetAlerts = await api('/api/guest-portal/alerts', { token: buffet });
    assert.ok(!buffetAlerts.json.alerts.some((a: any) => a.id === towelsId), 'buffet NOT alerted for towels');

    const recAlerts = await api('/api/guest-portal/alerts', { token: rec });
    assert.ok(!recAlerts.json.alerts.some((a: any) => a.id === towelsId), 'reception NOT woken for housekeeping task');

    const mgrAlerts = await api('/api/guest-portal/alerts', { token: mgr });
    assert.ok(mgrAlerts.json.alerts.some((a: any) => a.id === towelsId), 'manager alerted for everything');

    // SOS reaches reception + manager, flagged, first.
    const sos = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'SOS', details: 'اختبار طوارئ' }
    });
    assert.equal(sos.status, 201, JSON.stringify(sos.json));
    const sosId = sos.json.request?.id ?? sos.json.id;
    const recSos = await api('/api/guest-portal/alerts', { token: rec });
    assert.equal(recSos.json.sosCount, 1);
    assert.equal(recSos.json.alerts[0].id, sosId, 'SOS first');
    assert.equal(recSos.json.alerts[0].isSos, true);
    const hkSos = await api('/api/guest-portal/alerts', { token: hk });
    assert.ok(!hkSos.json.alerts.some((a: any) => a.id === sosId), 'housekeeping not alerted for SOS');

    // Receiving removes it from everyone's alerts (sound stops).
    const received = await api(`/api/guest-portal/requests/${sosId}/status`, {
      method: 'POST', token: rec, body: { status: 'RECEIVED' }
    });
    assert.equal(received.status, 200, JSON.stringify(received.json));
    const recAfter = await api('/api/guest-portal/alerts', { token: rec });
    assert.equal(recAfter.json.sosCount, 0);
    assert.ok(!recAfter.json.alerts.some((a: any) => a.id === sosId));
    const mgrAfter = await api('/api/guest-portal/alerts', { token: mgr });
    assert.ok(!mgrAfter.json.alerts.some((a: any) => a.id === sosId), 'gone for manager too');

    // Audit recorded the receipt.
    const audit = await api('/api/admin/audit-logs?limit=50', { token: mgr });
    if (audit.status === 200) {
      const rows = audit.json.logs || audit.json.auditLogs || audit.json.items || [];
      assert.ok(
        rows.some((r: any) => String(r.action || '').includes('GUEST_PORTAL_REQUEST_STATUS')),
        'receipt audited'
      );
    }
  } finally {
    await close();
  }
});

test('SOS siren contract: continuous max volume, mute/snooze cannot stop it, normal unchanged', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/components/GuestRequestAlerts.tsx'), 'utf8');
  // Continuous siren at maximum gain, started whenever an SOS is open.
  assert.match(src, /function startSiren\(\)/);
  assert.match(src, /exponentialRampToValueAtTime\(1\.0,/);
  assert.match(src, /if \(hasSos\) \{/);
  // Mute must not gate the SOS branch: siren starts before the muted check.
  assert.ok(src.indexOf('if (hasSos)') < src.indexOf('if (!current || muted)'));
  // No repeat cap on SOS: cap only in the normal beep path.
  assert.equal((src.match(/MAX_REPEATS/g) || []).length >= 2, true);
  assert.ok(!/hasSos[\s\S]{0,400}MAX_REPEATS/.test(src), 'SOS not capped');
  // Snooze button and mute button are hidden for SOS.
  assert.match(src, /\{!sos && \(\s*<button[\s\S]{0,200}SNOOZE_MS|!sos && \([\s\S]{0,120}إخفاء مؤقت/);
  assert.match(src, /\{!sos && \(<button\n\s+onClick=\{toggleMute\}/);
  // Normal requests keep the gentle repeat.
  assert.match(src, /const REPEAT_MS = 15_000;/);
  assert.match(src, /beep\(false\)/);
});
