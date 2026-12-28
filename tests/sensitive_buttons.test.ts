import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { policyFromSettings, SENSITIVE_BUTTONS_OFF, showSensitiveButton } from '../src/lib/sensitiveButtons.ts';

/**
 * Sensitive-button policy acceptance tests (GAP §8, program item 8).
 * Every test boots its own FRESH-SEED app+DB.
 *
 * What is covered:
 * - The four switches exist in GET /api/settings and are ALL OFF ('0')
 *   by default — sensitive buttons are hidden by default (Kelany 1).
 * - PUT /api/settings flips them (admin.settings only), the change is
 *   written to the audit log (SETTINGS_UPDATED), and a bad value is
 *   rejected with INVALID_SETTING_*.
 * - The display rule itself (pure helpers): switch OFF hides the
 *   button even with the permission; switch ON shows it only WITH the
 *   permission; switch ON without the permission still hides it.
 * - Server-side permissions/SoD/audit for the underlying actions are
 *   untouched — these switches are a display layer only, so no
 *   approval/reversal/correction endpoint is re-tested here.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-sensitive-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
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
    let json: Record<string, any> = {};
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

const FOUR_KEYS = [
  'show_void_button',
  'show_hard_delete_button',
  'show_correct_payment_method_button',
  'show_laundry_delete_button'
] as const;

test('defaults: all four sensitive-button switches are OFF in GET /api/settings', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const res = await api('/api/settings', { token: admin });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    for (const k of FOUR_KEYS) {
      assert.equal(res.json.settings[k], '0', `${k} must default to '0' (hidden by default)`);
    }
  } finally {
    await close();
  }
});

test('PUT flips the switches and the change is audited (SETTINGS_UPDATED)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const put = await api('/api/settings', {
      method: 'PUT',
      token: admin,
      body: { settings: { show_void_button: '1', show_correct_payment_method_button: '1' } }
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    assert.equal(put.json.settings.show_void_button, '1');
    assert.equal(put.json.settings.show_correct_payment_method_button, '1');
    // Untouched switches stay off.
    assert.equal(put.json.settings.show_hard_delete_button, '0');
    assert.equal(put.json.settings.show_laundry_delete_button, '0');
    // A fresh GET sees the same values.
    const get = await api('/api/settings', { token: admin });
    assert.equal(get.json.settings.show_void_button, '1');
    assert.equal(get.json.settings.show_hard_delete_button, '0');
    // The change is in the audit log, by the admin who made it.
    const db = getDb();
    const row = db
      .prepare(`SELECT action, entity_type, username FROM audit_logs WHERE action = 'SETTINGS_UPDATED' ORDER BY id DESC LIMIT 1`)
      .get() as { action: string; entity_type: string; username: string } | undefined;
    assert.ok(row, 'SETTINGS_UPDATED audit row must exist');
    assert.equal(row.entity_type, 'PROPERTY');
    assert.equal(row.username, 'admin');
  } finally {
    await close();
  }
});

test('PUT without admin.settings is rejected (403) and changes nothing', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const reception = await loginAs(api, 'reception');
    const put = await api('/api/settings', {
      method: 'PUT',
      token: reception,
      body: { settings: { show_void_button: '1' } }
    });
    assert.equal(put.status, 403, JSON.stringify(put.json));
    const admin = await loginAs(api, 'admin');
    const get = await api('/api/settings', { token: admin });
    assert.equal(get.json.settings.show_void_button, '0', 'rejected PUT must not flip the switch');
  } finally {
    await close();
  }
});

test('PUT with an invalid switch value is rejected (400 INVALID_SETTING)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const put = await api('/api/settings', {
      method: 'PUT',
      token: admin,
      body: { settings: { show_void_button: 'yes-please' } }
    });
    assert.equal(put.status, 400, JSON.stringify(put.json));
    assert.equal(put.json.error, 'INVALID_SETTING_show_void_button');
    const get = await api('/api/settings', { token: admin });
    assert.equal(get.json.settings.show_void_button, '0');
  } finally {
    await close();
  }
});

test('display rule (pure helpers): off hides even with permission; on shows only with permission', () => {
  // Missing settings map → everything off.
  assert.deepEqual(policyFromSettings(undefined), SENSITIVE_BUTTONS_OFF);
  assert.deepEqual(policyFromSettings({}), SENSITIVE_BUTTONS_OFF);
  // One switch on, the rest off.
  const p = policyFromSettings({ show_void_button: '1', show_hard_delete_button: '0' });
  assert.equal(p.showVoid, true);
  assert.equal(p.showHardDelete, false);
  assert.equal(p.showCorrectPaymentMethod, false);
  assert.equal(p.showLaundryDelete, false);
  // The rule, for every combination that matters:
  assert.equal(showSensitiveButton(false, true), false, 'switch OFF + permission → hidden');
  assert.equal(showSensitiveButton(true, true), true, 'switch ON + permission → shown');
  assert.equal(showSensitiveButton(true, false), false, 'switch ON + no permission → hidden');
  assert.equal(showSensitiveButton(false, false), false, 'switch OFF + no permission → hidden');
});
