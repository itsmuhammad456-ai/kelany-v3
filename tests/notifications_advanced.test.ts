import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { emitNotification } from '../server/services/notificationService.ts';
import { processPushOutbox } from '../server/services/pushService.ts';

/**
 * Advanced notifications acceptance tests (track 038).
 * Every test boots its own FRESH-SEED app+DB.
 *
 * The real web-push sender is never used here: emitNotification's
 * setImmediate drain is disabled via KELANY_DISABLE_PUSH_DRAIN and
 * the outbox is drained manually with a fake sender, so no test
 * ever touches the network. The POST /push/devices/:id/test success
 * path (real send, no injectable sender) is covered only for its
 * 403/409 guards; the send itself is covered by the fan-out tests.
 */

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-push-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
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

async function loginAll(api: ReturnType<typeof makeApi>) {
  return {
    mgr: await loginAs(api, 'manager'),
    rec: await loginAs(api, 'reception'),
    fdm: await loginAs(api, 'fd_manager')
  };
}

async function subscribe(
  api: ReturnType<typeof makeApi>,
  token: string,
  endpoint: string,
  deviceName = 'Test Phone',
  deviceType = 'phone'
) {
  const res = await api('/api/notifications/push/subscribe', {
    method: 'POST',
    token,
    body: {
      endpoint,
      keys: { p256dh: `p256dh-${endpoint.slice(-8)}`, auth: `auth-${endpoint.slice(-8)}` },
      deviceName,
      deviceType,
      browser: 'Chrome'
    }
  });
  assert.equal(res.status, 201, `Subscribe failed: ${JSON.stringify(res.json)}`);
  return res.json.subscription as { id: number; endpoint: string };
}

test('1. VAPID public key is generated once and stable; private key never appears in any response', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);

    const noAuth = await api('/api/notifications/push/vapid-public-key');
    assert.equal(noAuth.status, 401);

    const k1 = await api('/api/notifications/push/vapid-public-key', { token: mgr });
    assert.equal(k1.status, 200);
    assert.equal(typeof k1.json.publicKey, 'string');
    assert.ok((k1.json.publicKey as string).length > 50, 'VAPID public key looks real');
    assert.equal('privateKey' in k1.json, false, 'Private key must never be in the response');
    assert.equal(JSON.stringify(k1.json).includes('private'), false);

    const k2 = await api('/api/notifications/push/vapid-public-key', { token: rec });
    assert.equal(k2.status, 200);
    assert.equal(k2.json.publicKey, k1.json.publicKey, 'Key is generated once and stable');

    // The private key exists in the DB (server-side only) — prove no
    // API response anywhere leaks it.
    const db = getDb();
    const cfg = await db.prepare('SELECT private_key FROM push_config WHERE property_id = 1').get() as {
      private_key: string;
    };
    assert.ok(cfg.private_key.length > 20, 'Private key is stored in push_config');
    const devices = await api('/api/notifications/push/devices', { token: mgr });
    const routing = await api('/api/notifications/routing', { token: mgr });
    for (const payload of [k1.json, devices.json, routing.json]) {
      assert.equal(JSON.stringify(payload).includes(cfg.private_key), false, 'Private key leaked in a response');
    }
  } finally {
    await close();
  }
});

test('2. Subscribe + my devices; missing fields 400; endpoint reassigns to the latest user', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);

    const bad = await api('/api/notifications/push/subscribe', {
      method: 'POST',
      token: rec,
      body: { endpoint: 'https://fcm.googleapis.com/fcm/send/ep-bad' }
    });
    assert.equal(bad.status, 400, 'Missing keys must be 400');

    const sub = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-rec-1', 'هاتف الاستقبال');
    const mine = await api('/api/notifications/push/devices', { token: rec });
    assert.equal(mine.status, 200);
    assert.equal((mine.json.devices as Array<{ id: number }>).length, 1);
    assert.equal((mine.json.devices as Array<{ deviceName: string }>)[0].deviceName, 'هاتف الاستقبال');

    // Same endpoint subscribes as the manager: it moves to the manager.
    await subscribe(api, mgr, 'https://fcm.googleapis.com/fcm/send/ep-rec-1', 'هاتف المدير');
    const mineAfter = await api('/api/notifications/push/devices', { token: rec });
    assert.equal((mineAfter.json.devices as Array<unknown>).length, 0, 'Endpoint left the receptionist');
    const mgrDevices = await api('/api/notifications/push/devices', { token: mgr });
    assert.equal((mgrDevices.json.devices as Array<{ id: number }>).length, 1);
    assert.equal((mgrDevices.json.devices as Array<{ id: number }>)[0].id, sub.id, 'Same row, reassigned user');

    // Admin devices list (manager only) shows the username.
    const admin = await api('/api/notifications/push/admin-devices', { token: mgr });
    assert.equal(admin.status, 200);
    assert.equal((admin.json.devices as Array<{ username: string }>)[0].username, 'manager');
    const adminRec = await api('/api/notifications/push/admin-devices', { token: rec });
    assert.equal(adminRec.status, 403, 'Receptionist cannot list all devices');
  } finally {
    await close();
  }
});

test('3. Another user’s device: PATCH / DELETE / test all 403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const sub = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-rec-2');

    const patch = await api(`/api/notifications/push/devices/${sub.id}`, {
      method: 'PATCH',
      token: mgr,
      body: { deviceName: 'سرقة' }
    });
    assert.equal(patch.status, 403);

    const del = await api(`/api/notifications/push/devices/${sub.id}`, { method: 'DELETE', token: mgr });
    assert.equal(del.status, 403);

    const tst = await api(`/api/notifications/push/devices/${sub.id}/test`, { method: 'POST', token: mgr });
    assert.equal(tst.status, 403);

    // The device is untouched and still the receptionist's.
    const mine = await api('/api/notifications/push/devices', { token: rec });
    assert.equal((mine.json.devices as Array<unknown>).length, 1);

    // Own PATCH/DELETE work.
    const okPatch = await api(`/api/notifications/push/devices/${sub.id}`, {
      method: 'PATCH',
      token: rec,
      body: { deviceName: 'هاتفي الجديد' }
    });
    assert.equal(okPatch.status, 200);
    assert.equal(okPatch.json.subscription.deviceName, 'هاتفي الجديد');
    const okDel = await api(`/api/notifications/push/devices/${sub.id}`, { method: 'DELETE', token: rec });
    assert.equal(okDel.status, 200);
    const mineAfter = await api('/api/notifications/push/devices', { token: rec });
    assert.equal((mineAfter.json.devices as Array<unknown>).length, 0);
  } finally {
    await close();
  }
});

test('4. Disabled device: test is 409 and nothing is sent', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { rec } = await loginAll(api);
    const sub = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-rec-3');

    const dis = await api(`/api/notifications/push/devices/${sub.id}`, {
      method: 'PATCH',
      token: rec,
      body: { enabled: false }
    });
    assert.equal(dis.status, 200);
    assert.equal(dis.json.subscription.enabled, false);

    const tst = await api(`/api/notifications/push/devices/${sub.id}/test`, { method: 'POST', token: rec });
    assert.equal(tst.status, 409);
    assert.equal(tst.json.error, 'DEVICE_DISABLED');
  } finally {
    await close();
  }
});

test('5. Routing: receptionist PUT 403, manager PUT 200 and persists, bad type/channel/role 400', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);

    const getRec = await api('/api/notifications/routing', { token: rec });
    assert.equal(getRec.status, 403, 'Routing read needs notifications.manage');

    const get = await api('/api/notifications/routing', { token: mgr });
    assert.equal(get.status, 200);
    const rules = get.json.rules as Array<{ type: string; roleCode: string; channel: string; labelAr: string }>;
    assert.ok(rules.length > 0);
    assert.ok(rules.every((r) => typeof r.labelAr === 'string' && r.labelAr.length > 0), 'Every rule carries labelAr');
    const mgrOverdue = rules.find((r) => r.roleCode === 'HOTEL_MANAGER' && r.type === 'COLLECTION_OVERDUE');
    assert.equal(mgrOverdue?.channel, 'both', 'Default: manager gets COLLECTION_OVERDUE as push');
    const recArrival = rules.find((r) => r.roleCode === 'RECEPTIONIST' && r.type === 'ARRIVALS_TODAY');
    assert.equal(recArrival?.channel, 'bell', 'Default: receptionist gets arrivals as bell only');
    assert.ok(Array.isArray(get.json.types) && (get.json.types as Array<unknown>).length > 0);
    assert.ok(Array.isArray(get.json.roles));

    const putRec = await api('/api/notifications/routing', {
      method: 'PUT',
      token: rec,
      body: { rules: [{ type: 'NEW_BOOKING', roleCode: 'RECEPTIONIST', channel: 'both' }] }
    });
    assert.equal(putRec.status, 403);

    const putBadType = await api('/api/notifications/routing', {
      method: 'PUT',
      token: mgr,
      body: { rules: [{ type: 'NOPE_UNKNOWN', roleCode: 'RECEPTIONIST', channel: 'both' }] }
    });
    assert.equal(putBadType.status, 400);

    const putBadChannel = await api('/api/notifications/routing', {
      method: 'PUT',
      token: mgr,
      body: { rules: [{ type: 'NEW_BOOKING', roleCode: 'RECEPTIONIST', channel: 'smoke-signal' }] }
    });
    assert.equal(putBadChannel.status, 400);

    const putBadRole = await api('/api/notifications/routing', {
      method: 'PUT',
      token: mgr,
      body: { rules: [{ type: 'NEW_BOOKING', roleCode: 'WIZARD', channel: 'both' }] }
    });
    assert.equal(putBadRole.status, 400);

    const put = await api('/api/notifications/routing', {
      method: 'PUT',
      token: mgr,
      body: { rules: [{ type: 'NEW_BOOKING', roleCode: 'RECEPTIONIST', channel: 'both' }] }
    });
    assert.equal(put.status, 200, `Manager PUT failed: ${JSON.stringify(put.json)}`);
    const get2 = await api('/api/notifications/routing', { token: mgr });
    const nb = (get2.json.rules as Array<{ type: string; roleCode: string; channel: string }>).find(
      (r) => r.roleCode === 'RECEPTIONIST' && r.type === 'NEW_BOOKING'
    );
    assert.equal(nb?.channel, 'both', 'PUT persists');
    // Full replace: a type not submitted falls back to its default.
    const overdue = (get2.json.rules as Array<{ type: string; roleCode: string; channel: string }>).find(
      (r) => r.roleCode === 'RECEPTIONIST' && r.type === 'COLLECTION_DUE_TODAY'
    );
    assert.equal(overdue?.channel, 'both', 'Unsubmitted type keeps its default channel');
  } finally {
    await close();
  }
});

test('8. Deleting a device with delivery-log rows succeeds (FK regression); 410 drain with an existing log row also deletes cleanly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { rec } = await loginAll(api);
    const db = getDb();

    const okSender = async () => undefined;

    // (a) DELETE route: subscribe, send once so a 'sent' log row
    // references the subscription, then DELETE the device.
    const sub = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-del-log', 'هاتف مع سجل');
    const ids = await emitNotification(db, {
      propertyId: 1,
      type: 'COLLECTION_DUE_TODAY',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: 'تحصيل مستحق',
      titleEn: 'Collection due',
      bodyAr: 'غرفة 201 عليها 500',
      bodyEn: 'Room 201 owes 500'
    });
    await processPushOutbox(db, okSender);
    const logBefore = await db
      .prepare('SELECT id, subscription_id, status FROM push_delivery_log WHERE notification_id = ?')
      .all(ids[0]) as Array<{ id: number; subscription_id: number | null; status: string }>;
    assert.equal(logBefore.length, 1, 'One delivery-log row must exist before delete');
    assert.equal(logBefore[0].subscription_id, sub.id, 'Log row references the subscription');
    assert.equal(logBefore[0].status, 'sent');

    const del = await api(`/api/notifications/push/devices/${sub.id}`, { method: 'DELETE', token: rec });
    assert.equal(del.status, 200, `DELETE with a log row must not fail FK: ${JSON.stringify(del.json)}`);
    const mine = await api('/api/notifications/push/devices', { token: rec });
    assert.equal((mine.json.devices as Array<unknown>).length, 0, 'Device is gone');
    const logAfter = await db
      .prepare('SELECT subscription_id, status FROM push_delivery_log WHERE id = ?')
      .get(logBefore[0].id) as { subscription_id: number | null; status: string };
    assert.equal(logAfter.status, 'sent', 'History is kept');
    assert.equal(logAfter.subscription_id, null, 'Log row is unlinked (SET NULL), not deleted');

    // (b) 410 drain path: a subscription that ALREADY has a 'sent'
    // log row goes 410 on the next send — the drain's delete must
    // succeed instead of dying on the FK.
    const sub2 = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-gone-log', 'هاتف قديم مع سجل');
    const ids2 = await emitNotification(db, {
      propertyId: 1,
      type: 'COLLECTION_DUE_TODAY',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: 'تحصيل مستحق',
      titleEn: 'Collection due',
      bodyAr: 'أول إرسال ناجح',
      bodyEn: 'First send ok'
    });
    await processPushOutbox(db, okSender);
    const goneSender = async (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) => {
      if (subscription.endpoint.includes('ep-gone-log')) {
        const err = new Error('gone') as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      }
    };
    const ids3 = await emitNotification(db, {
      propertyId: 1,
      type: 'COLLECTION_DUE_TODAY',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: 'تحصيل مستحق',
      titleEn: 'Collection due',
      bodyAr: 'ثاني إرسال — الجهاز مات',
      bodyEn: 'Second send — gone'
    });
    await processPushOutbox(db, goneSender);
    const goneRow = await db
      .prepare('SELECT id FROM push_subscriptions WHERE id = ?')
      .get(sub2.id) as { id: number } | undefined;
    assert.equal(goneRow, undefined, '410 subscription must be deleted even with a prior log row');
    const goneLog = await db
      .prepare("SELECT status, subscription_id FROM push_delivery_log WHERE notification_id = ? AND status = 'gone'")
      .get(ids3[0]) as { status: string; subscription_id: number | null } | undefined;
    assert.ok(goneLog, 'Gone delivery is logged');
    assert.equal(goneLog.subscription_id, null);
    const oldLog = await db
      .prepare('SELECT subscription_id FROM push_delivery_log WHERE notification_id = ?')
      .get(ids2[0]) as { subscription_id: number | null };
    assert.equal(oldLog.subscription_id, null, 'Earlier sent log row is unlinked, not deleted');
    void ids;
  } finally {
    await close();
  }
});

test('7. Routing reset: manager PUT changes a rule, POST /reset restores defaults; receptionist reset 403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);

    const resetRec = await api('/api/notifications/routing/reset', { method: 'POST', token: rec });
    assert.equal(resetRec.status, 403, 'Receptionist cannot reset routing');

    // Change a default: receptionist NEW_BOOKING bell → both.
    const put = await api('/api/notifications/routing', {
      method: 'PUT',
      token: mgr,
      body: { rules: [{ type: 'NEW_BOOKING', roleCode: 'RECEPTIONIST', channel: 'both' }] }
    });
    assert.equal(put.status, 200);
    const changed = await api('/api/notifications/routing', { token: mgr });
    const nbChanged = (changed.json.rules as Array<{ type: string; roleCode: string; channel: string }>).find(
      (r) => r.roleCode === 'RECEPTIONIST' && r.type === 'NEW_BOOKING'
    );
    assert.equal(nbChanged?.channel, 'both');

    // Reset restores the default matrix, same shape as GET /routing.
    const reset = await api('/api/notifications/routing/reset', { method: 'POST', token: mgr });
    assert.equal(reset.status, 200, `Reset failed: ${JSON.stringify(reset.json)}`);
    assert.ok(Array.isArray(reset.json.rules) && Array.isArray(reset.json.types) && Array.isArray(reset.json.roles));
    assert.ok(Array.isArray(reset.json.channels));
    const nbReset = (reset.json.rules as Array<{ type: string; roleCode: string; channel: string; labelAr: string }>).find(
      (r) => r.roleCode === 'RECEPTIONIST' && r.type === 'NEW_BOOKING'
    );
    assert.equal(nbReset?.channel, 'bell', 'NEW_BOOKING for receptionist defaults back to bell');
    assert.ok(nbReset?.labelAr);
    const mgrOverdue = (reset.json.rules as Array<{ type: string; roleCode: string; channel: string }>).find(
      (r) => r.roleCode === 'HOTEL_MANAGER' && r.type === 'COLLECTION_OVERDUE'
    );
    assert.equal(mgrOverdue?.channel, 'both', 'Manager COLLECTION_OVERDUE default restored');
  } finally {
    await close();
  }
});

test('6. Fan-out with a fake sender: bell → no push, both → right role only, disabled skipped, 410 → gone, retries → dead', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const db = getDb();

    const recUser = await db.prepare(`SELECT id FROM users WHERE username = 'reception'`).get() as { id: number };
    const mgrUser = await db.prepare(`SELECT id FROM users WHERE username = 'manager'`).get() as { id: number };

    // Receptionist: one enabled phone + one disabled phone + one gone endpoint.
    const recPhone = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-rec-on', 'هاتف الاستقبال');
    const recOff = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-rec-off', 'هاتف موقوف');
    await api(`/api/notifications/push/devices/${recOff.id}`, {
      method: 'PATCH',
      token: rec,
      body: { enabled: false }
    });
    const recGone = await subscribe(api, rec, 'https://fcm.googleapis.com/fcm/send/ep-gone', 'هاتف قديم');
    // Manager: one enabled phone.
    const mgrPhone = await subscribe(api, mgr, 'https://fcm.googleapis.com/fcm/send/ep-mgr-on', 'هاتف المدير');
    void mgrPhone;

    const sent: Array<{ endpoint: string; payload: string }> = [];
    const fakeSender = async (
      subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
      payload: string
    ) => {
      sent.push({ endpoint: subscription.endpoint, payload });
      if (subscription.endpoint.includes('ep-gone')) {
        const err = new Error('gone') as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      }
    };

    const outboxStatus = async (notificationId: number) =>
      (await db.prepare('SELECT status FROM push_outbox WHERE notification_id = ?').get(notificationId) as { status: string })
        .status;
    const logStatuses = async (notificationId: number) =>
      (
        await db
          .prepare('SELECT status FROM push_delivery_log WHERE notification_id = ? ORDER BY id ASC')
          .all(notificationId) as Array<{ status: string }>
      ).map((r) => r.status);

    // (a) Bell-only type → no push at all, outbox still marked sent.
    const bellIds = await emitNotification(db, {
      propertyId: 1,
      type: 'ARRIVALS_TODAY',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: 'وصول اليوم',
      titleEn: 'Arrivals today',
      bodyAr: 'وصل نزيل جديد',
      bodyEn: 'A guest arrived'
    });
    assert.equal(bellIds.length, 1);
    await processPushOutbox(db, fakeSender);
    assert.equal(sent.length, 0, 'Bell-only type must not push');
    assert.equal(await outboxStatus(bellIds[0]), 'sent');

    // (b) both → receptionist devices only (manager phone untouched).
    const dueIds = await emitNotification(db, {
      propertyId: 1,
      type: 'COLLECTION_DUE_TODAY',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: 'تحصيل مستحق',
      titleEn: 'Collection due',
      bodyAr: 'غرفة 201 عليها 500',
      bodyEn: 'Room 201 owes 500'
    });
    await processPushOutbox(db, fakeSender);
    assert.deepEqual(
      sent.map((s) => s.endpoint).sort(),
      ['https://fcm.googleapis.com/fcm/send/ep-gone', 'https://fcm.googleapis.com/fcm/send/ep-rec-on'].sort(),
      'Only the receptionist enabled + gone endpoints are pushed'
    );
    assert.equal(await outboxStatus(dueIds[0]), 'sent');
    assert.deepEqual(
      (await logStatuses(dueIds[0])).sort(),
      ['gone', 'sent', 'skipped_disabled'].sort(),
      'Disabled device is logged skipped_disabled, gone endpoint logged gone'
    );
    // The gone subscription is deleted; the disabled one stays.
    const goneRow = await db
      .prepare('SELECT id FROM push_subscriptions WHERE id = ?')
      .get(recGone.id) as { id: number } | undefined;
    assert.equal(goneRow, undefined, '410 subscription must be deleted');
    const offRow = await db
      .prepare('SELECT id FROM push_subscriptions WHERE id = ?')
      .get(recOff.id) as { id: number } | undefined;
    assert.ok(offRow, 'Disabled subscription must NOT be deleted');
    // Payload is the Arabic title/body with a link.
    const payload = JSON.parse(sent.find((s) => s.endpoint === 'https://fcm.googleapis.com/fcm/send/ep-rec-on')!.payload) as {
      title: string;
      body: string;
      link: string;
    };
    assert.equal(payload.title, 'تحصيل مستحق');
    assert.equal(payload.body, 'غرفة 201 عليها 500');

    // (c) Manager-only type → only the manager phone.
    sent.length = 0;
    const mgrIds = await emitNotification(db, {
      propertyId: 1,
      type: 'COLLECTION_OVERDUE',
      audience: { roleCode: 'HOTEL_MANAGER' },
      titleAr: 'تحصيل متأخر',
      titleEn: 'Overdue collection',
      bodyAr: 'متأخر 1000',
      bodyEn: 'Overdue 1000'
    });
    await processPushOutbox(db, fakeSender);
    assert.deepEqual(sent.map((s) => s.endpoint), ['https://fcm.googleapis.com/fcm/send/ep-mgr-on']);
    assert.equal(await outboxStatus(mgrIds[0]), 'sent');

    // (d) User-targeted notification → that user's devices, via their role.
    sent.length = 0;
    const userIds = await emitNotification(db, {
      propertyId: 1,
      type: 'CHECKED_OUT_WITH_BALANCE',
      audience: { userId: recUser.id },
      titleAr: 'غادر وعليه رصيد',
      titleEn: 'Checked out with balance',
      bodyAr: 'غرفة 202 عليها 300',
      bodyEn: 'Room 202 owes 300'
    });
    await processPushOutbox(db, fakeSender);
    assert.deepEqual(sent.map((s) => s.endpoint), ['https://fcm.googleapis.com/fcm/send/ep-rec-on']);
    assert.equal(await outboxStatus(userIds[0]), 'sent');
    void mgrUser;

    // (e) Always-failing sender → failed, retried, then dead after 3 attempts.
    const failingSender = async () => {
      throw new Error('push service down');
    };
    const failIds = await emitNotification(db, {
      propertyId: 1,
      type: 'COLLECTION_DUE_TODAY',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: 'تحصيل مستحق',
      titleEn: 'Collection due',
      bodyAr: 'إعادة المحاولة',
      bodyEn: 'Retry me'
    });
    await processPushOutbox(db, failingSender);
    assert.equal(await outboxStatus(failIds[0]), 'failed');
    await processPushOutbox(db, failingSender);
    assert.equal(await outboxStatus(failIds[0]), 'failed');
    await processPushOutbox(db, failingSender);
    assert.equal(await outboxStatus(failIds[0]), 'dead', '3 attempts → dead');
    const attempts = (
      await db.prepare('SELECT attempts FROM push_outbox WHERE notification_id = ?').get(failIds[0]) as {
        attempts: number;
      }
    ).attempts;
    assert.equal(attempts, 3);
  } finally {
    await close();
  }
});
