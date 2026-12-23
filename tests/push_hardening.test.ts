import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as webpush from 'web-push';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { emitNotification } from '../server/services/notificationService.ts';
import {
  arabicPushFailure,
  isSubscriptionGoneError,
  processPushOutbox,
  sendPushToSubscription,
  type PushSubscriptionRow
} from '../server/services/pushService.ts';

/**
 * Push hardening (feature 9): duplicate subscribe, expired/gone
 * cleanup, syncOnly self-heal, VAPID env handling, Arabic failures.
 * Real web-push sender never runs (drain disabled + fake senders).
 */

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.KELANY_VAPID_PUBLIC_KEY;
delete process.env.KELANY_VAPID_PRIVATE_KEY;
delete process.env.KELANY_VAPID_SUBJECT;

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-push-hard-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeDatabase();
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(dbPath + suffix)) {
          try {
            fs.unlinkSync(dbPath + suffix);
          } catch {
            // ignore cleanup race
          }
        }
      }
    }
  };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown } = {}
  ) => {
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
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function login(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

function subBody(endpoint: string, extra: Record<string, unknown> = {}) {
  return {
    endpoint,
    keys: { p256dh: 'p256dh-test-key', auth: 'auth-test-key' },
    deviceName: 'تليفون محمد',
    deviceType: 'phone',
    browser: 'Chrome',
    ...extra
  };
}

test('duplicate subscribe (incl. concurrent) stays ONE row; endpoint never returned', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await login(api, 'manager');
    const ep = 'https://fcm.googleapis.com/fcm/send/dup-1';
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        api('/api/notifications/push/subscribe', { method: 'POST', token: mgr, body: subBody(ep) })
      )
    );
    for (const r of results) {
      assert.equal(r.status, 201, JSON.stringify(r.json));
      assert.equal(r.json.subscription.endpoint, undefined, 'endpoint capability URL must not leak');
    }
    const ids = new Set(results.map((r) => r.json.subscription.id));
    assert.equal(ids.size, 1, 'all duplicate subscribes resolve to the same row');
    const devices = await api('/api/notifications/push/devices', { token: mgr });
    assert.equal(devices.json.devices.length, 1);
    assert.equal(devices.json.devices[0].deviceName, 'تليفون محمد');
  } finally {
    await close();
  }
});

test('syncOnly self-heal never re-enables a switched-off device nor renames it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await login(api, 'manager');
    const ep = 'https://fcm.googleapis.com/fcm/send/sync-1';
    const created = await api('/api/notifications/push/subscribe', {
      method: 'POST',
      token: mgr,
      body: subBody(ep)
    });
    const id = created.json.subscription.id;
    const off = await api(`/api/notifications/push/devices/${id}`, {
      method: 'PATCH',
      token: mgr,
      body: { enabled: false }
    });
    assert.equal(off.json.subscription.enabled, false);

    const synced = await api('/api/notifications/push/subscribe', {
      method: 'POST',
      token: mgr,
      body: subBody(ep, { deviceName: '', syncOnly: true })
    });
    assert.equal(synced.status, 201);
    assert.equal(synced.json.subscription.enabled, false, 'sync must not flip enabled back on');
    assert.equal(synced.json.subscription.deviceName, 'تليفون محمد', 'sync must not erase the name');

    // Explicit re-enable (user pressed the button) DOES turn it back on.
    const reEnabled = await api('/api/notifications/push/subscribe', {
      method: 'POST',
      token: mgr,
      body: subBody(ep, { deviceName: '' })
    });
    assert.equal(reEnabled.json.subscription.enabled, true);
    assert.equal(reEnabled.json.subscription.deviceName, 'تليفون محمد', 'empty name keeps stored name');
  } finally {
    await close();
  }
});

test('invalid / non-https endpoint rejected with Arabic message', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await login(api, 'manager');
    for (const bad of ['not-a-url', 'http://example.com/ep', '']) {
      const r = await api('/api/notifications/push/subscribe', {
        method: 'POST',
        token: mgr,
        body: subBody(bad)
      });
      assert.equal(r.status, 400, `${bad}: ${JSON.stringify(r.json)}`);
      assert.match(String(r.json.message), /[\u0600-\u06FF]/, 'message is Arabic');
    }
    const devices = await api('/api/notifications/push/devices', { token: mgr });
    assert.equal(devices.json.devices.length, 0, 'no junk rows stored');
  } finally {
    await close();
  }
});

test('expired subscription (410) is cleaned up by the drain; VapidPkHashMismatch too; plain 403 is not', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await login(api, 'manager');
    for (const name of ['gone410', 'mismatch', 'forbidden']) {
      const r = await api('/api/notifications/push/subscribe', {
        method: 'POST',
        token: mgr,
        body: subBody(`https://fcm.googleapis.com/fcm/send/${name}`)
      });
      assert.equal(r.status, 201);
    }
    const db = getDb();
    const mgrRow = await db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number };
    await emitNotification(db, {
      propertyId: 1,
      type: 'SYSTEM',
      audience: { userId: mgrRow.id },
      titleAr: 'تنبيه',
      bodyAr: 'نص',
      titleEn: 'Alert',
      bodyEn: 'Body',
      linkRoute: '/notifications'
    });
    // Force push channel for SYSTEM/manager regardless of defaults.
    await db
      .prepare(
        `INSERT INTO notification_routing_rules (property_id, type, target_role_code, channel)
         SELECT 1, 'SYSTEM', code, 'both' FROM roles WHERE id = (SELECT role_id FROM users WHERE id = ?)
         ON CONFLICT(property_id, type, target_role_code) DO UPDATE SET channel = 'both'`
      )
      .run(mgrRow.id);

    const sender = async (sub: { endpoint: string }) => {
      if (sub.endpoint.endsWith('gone410')) throw Object.assign(new Error('gone'), { statusCode: 410 });
      if (sub.endpoint.endsWith('mismatch'))
        throw Object.assign(new Error('VapidPkHashMismatch'), { statusCode: 403, body: 'VapidPkHashMismatch' });
      throw Object.assign(new Error('forbidden'), { statusCode: 403, body: 'BadJwtToken' });
    };
    await processPushOutbox(db, sender);

    const left = await db.prepare('SELECT endpoint FROM push_subscriptions').all() as Array<{ endpoint: string }>;
    assert.deepEqual(
      left.map((r) => r.endpoint),
      ['https://fcm.googleapis.com/fcm/send/forbidden'],
      '410 + key-mismatch rows deleted; plain 403 (possible config error) kept for retry'
    );
  } finally {
    await close();
  }
});

test('gone detection + Arabic failure mapping (unit)', async () => {
  assert.equal(isSubscriptionGoneError({ statusCode: 410 }), true);
  assert.equal(isSubscriptionGoneError({ statusCode: 404 }), true);
  assert.equal(isSubscriptionGoneError({ statusCode: 403, body: 'VapidPkHashMismatch' }), true);
  assert.equal(isSubscriptionGoneError({ statusCode: 403, body: 'BadJwtToken' }), false);
  assert.equal(isSubscriptionGoneError({ statusCode: 500 }), false);
  assert.equal(isSubscriptionGoneError(null), false);

  const row = { endpoint: 'https://example.com/ep', p256dh: 'k', auth: 'a' } as PushSubscriptionRow;
  const gone = await sendPushToSubscription(row, '{}', async () => {
    throw Object.assign(new Error('x'), { statusCode: 410 });
  });
  assert.equal(gone.gone, true);
  await assert.rejects(
    sendPushToSubscription(row, '{}', async () => {
      throw Object.assign(new Error('x'), { statusCode: 500 });
    })
  );

  for (const err of [{ statusCode: 403 }, { statusCode: 429 }, { statusCode: 503 }, new Error('boom')]) {
    assert.match(arabicPushFailure(err), /[\u0600-\u06FF]/, 'failure reason is Arabic');
  }
});

test('VAPID env pair wins; half-set pair is a loud Arabic config error, never silent', async () => {
  const keys = webpush.generateVAPIDKeys();
  process.env.KELANY_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.KELANY_VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.KELANY_VAPID_SUBJECT = 'mailto:owner@example.com';
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await login(api, 'manager');
    const r = await api('/api/notifications/push/vapid-public-key', { token: mgr });
    assert.equal(r.status, 200);
    assert.equal(r.json.publicKey, keys.publicKey, 'env public key is the one browsers subscribe with');
    assert.ok(!JSON.stringify(r.json).includes(keys.privateKey), 'private key never leaves the server');

    delete process.env.KELANY_VAPID_PRIVATE_KEY;
    const bad = await api('/api/notifications/push/vapid-public-key', { token: mgr });
    assert.equal(bad.status, 500);
    assert.equal(bad.json.error, 'VAPID_CONFIG');
    assert.match(String(bad.json.message), /[\u0600-\u06FF]/);
  } finally {
    delete process.env.KELANY_VAPID_PUBLIC_KEY;
    delete process.env.KELANY_VAPID_PRIVATE_KEY;
    delete process.env.KELANY_VAPID_SUBJECT;
    await close();
  }
});
