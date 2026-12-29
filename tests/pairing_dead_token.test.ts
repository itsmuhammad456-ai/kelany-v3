import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
// @ts-expect-error plain JS agent module
import { mergeConfig, pairWithKelany, requestJsonWithDeadline, writeSyncStatus } from '../tools/hikvision-sync/sync.mjs';

/**
 * Live 2026-12-29: short-code pairing said success, setup saved
 * .env, then sync 401 forever. Two client-side guards:
 * 1) the paired .env must win over a stray DEVICE_TOKEN left in
 *    the Windows user environment (process env used to override);
 * 2) the agent must prove the delivered token authenticates
 *    before setup saves it as a successful pairing.
 */

test('paired .env wins over stray process environment', () => {
  const merged = mergeConfig(
    { DEVICE_TOKEN: 'kdev_from_env_file', KELANY_URL: 'https://kelany-v3.vercel.app' },
    { DEVICE_TOKEN: 'kdev_stale_user_env', KELANY_URL: 'https://old-tunnel.example', POLL_SECONDS: '45' }
  );
  assert.equal(merged.DEVICE_TOKEN, 'kdev_from_env_file');
  assert.equal(merged.KELANY_URL, 'https://kelany-v3.vercel.app');
  assert.equal(merged.POLL_SECONDS, '45', 'process env still fills unset keys');
});

test('pairing verifies delivered token and refuses a dead one', async () => {
  const serverEcdh = crypto.createECDH('prime256v1');
  const serverPublicKey = serverEcdh.generateKeys();
  let agentPublicKey: Buffer | null = null;
  const fetchImpl = async (url: string, opts: { body?: string } = {}) => {
    const json = (obj: unknown, status = 200) => ({
      ok: status < 300,
      status,
      json: async () => obj
    });
    if (url.endsWith('/api/devices/pairing/start')) {
      agentPublicKey = Buffer.from(JSON.parse(String(opts.body)).publicKey, 'base64url');
      return json({ code: '123456', pairingId: 1, pollSecret: 's', expiresInSeconds: 600 }, 201);
    }
    if (url.endsWith('/api/devices/pairing/poll')) {
      const shared = serverEcdh.computeSecret(agentPublicKey!);
      const key = crypto.createHash('sha256').update(shared).digest();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const token = `kdev_${crypto.randomBytes(32).toString('base64url')}`;
      const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      return json({
        status: 'approved',
        deviceName: 'جهاز اختبار',
        serverPublicKey: serverPublicKey.toString('base64url'),
        encryptedToken: JSON.stringify({
          iv: iv.toString('base64url'),
          tag: cipher.getAuthTag().toString('base64url'),
          data: data.toString('base64url')
        })
      });
    }
    if (url.endsWith('/api/devices/attendance/events')) {
      // Server rejects the delivered token: pairing must NOT
      // report success with it.
      return json({ error: 'DEVICE_UNAUTHORIZED' }, 401);
    }
    throw new Error(`unexpected ${url}`);
  };
  await assert.rejects(
    pairWithKelany('https://kelany-v3.vercel.app', { fetchImpl, pollMs: 1, log: () => {} }),
    (err: Error & { code?: string }) => err.code === 'PAIR_VERIFY_FAILED'
  );
});


test('hard deadline covers hung connect and hung body read', async () => {
  const hungFetch = () => new Promise(() => {});
  await assert.rejects(
    requestJsonWithDeadline(hungFetch, 'https://example.invalid', {}, 25, 'طلب كود الربط'),
    (err: Error & { code?: string }) => err.code === 'KELANY_TIMEOUT' && /انتهت مهلة/.test(err.message)
  );
  const hungBody = async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) });
  await assert.rejects(
    requestJsonWithDeadline(hungBody, 'https://example.invalid', {}, 25, 'متابعة الربط'),
    (err: Error & { code?: string }) => err.code === 'KELANY_TIMEOUT'
  );
});

test('pairing start retries bounded times then fails with explicit Arabic error', async () => {
  let attempts = 0;
  const events: Array<Record<string, unknown>> = [];
  const fetchImpl = async () => {
    attempts += 1;
    return { ok: false, status: 503, text: async () => JSON.stringify({ message: 'الخدمة مشغولة' }) };
  };
  await assert.rejects(
    pairWithKelany('https://kelany-v3.vercel.app', {
      fetchImpl, pollMs: 1, retryDelayMs: 0, requestTimeoutMs: 100,
      log: () => {}, onEvent: (e: Record<string, unknown>) => events.push(e)
    }),
    /مش قادرين نوصل لكيلاني لطلب كود الربط بعد 3 محاولات/
  );
  assert.equal(attempts, 3);
  assert.ok(events.some((e) => e.type === 'retry'));
  assert.ok(events.some((e) => e.type === 'error'));
});

test('successful pairing emits code and paired events for the Arabic window', async () => {
  const serverEcdh = crypto.createECDH('prime256v1');
  const serverPublicKey = serverEcdh.generateKeys();
  let agentPublicKey: Buffer | null = null;
  const token = `kdev_${crypto.randomBytes(32).toString('base64url')}`;
  const fetchImpl = async (url: string, opts: { body?: string } = {}) => {
    const json = (obj: unknown, status = 200) => ({
      ok: status < 300, status,
      text: async () => JSON.stringify(obj),
      json: async () => obj
    });
    if (url.endsWith('/api/devices/pairing/start')) {
      agentPublicKey = Buffer.from(JSON.parse(String(opts.body)).publicKey, 'base64url');
      return json({ code: '654321', pairingId: 2, pollSecret: 's', expiresInSeconds: 600 }, 201);
    }
    if (url.endsWith('/api/devices/pairing/poll')) {
      const shared = serverEcdh.computeSecret(agentPublicKey!);
      const key = crypto.createHash('sha256').update(shared).digest();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      return json({
        status: 'approved', deviceName: 'جهاز اختبار',
        serverPublicKey: serverPublicKey.toString('base64url'),
        encryptedToken: JSON.stringify({
          iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'),
          data: data.toString('base64url')
        })
      });
    }
    if (url.endsWith('/api/devices/attendance/events')) return json({ received: 0 });
    throw new Error(`unexpected ${url}`);
  };
  const events: Array<Record<string, unknown>> = [];
  const got = await pairWithKelany('https://kelany-v3.vercel.app', {
    fetchImpl, pollMs: 1, log: () => {},
    onEvent: (e: Record<string, unknown>) => events.push(e)
  });
  assert.equal(got, token);
  assert.ok(events.some((e) => e.type === 'code' && e.code === '654321'));
  assert.ok(events.some((e) => e.type === 'paired'));
});

test('sync status snapshot is atomic JSON without secrets', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-status-'));
  const statusPath = path.join(dir, 'status.json');
  writeSyncStatus(statusPath, { state: 'running', pollSeconds: 30, lastSyncAt: '2026-12-29T15:00:00.000Z' });
  writeSyncStatus(statusPath, { lastPunchAt: '2026-12-29T15:01:00.000Z', lastErrorAr: '' });
  const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
  assert.equal(status.state, 'running');
  assert.equal(status.pollSeconds, 30);
  assert.equal(status.lastPunchAt, '2026-12-29T15:01:00.000Z');
  assert.ok(!JSON.stringify(status).includes('kdev_'));
});


test('pairing start 400 is not retried and does not blame the network', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    return { ok: false, status: 400, text: async () => JSON.stringify({ message: 'طلب الربط مش سليم' }) };
  };
  await assert.rejects(
    pairWithKelany('https://kelany-v3.vercel.app', {
      fetchImpl, pollMs: 1, retryDelayMs: 0, log: () => {}
    }),
    /كيلاني رفض بدء الربط: طلب الربط مش سليم/
  );
  assert.equal(attempts, 1);
});

test('sync status preserves last punch and never throws on write failure', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-status-'));
  const statusPath = path.join(dir, 'status.json');
  writeSyncStatus(statusPath, { lastPunchAt: '2026-12-29T15:01:00.000Z' });
  writeSyncStatus(statusPath, { lastPunchAt: undefined, lastSyncAt: '2026-12-29T15:02:00.000Z' });
  assert.equal(JSON.parse(fs.readFileSync(statusPath, 'utf8')).lastPunchAt, '2026-12-29T15:01:00.000Z');
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  assert.doesNotThrow(() => writeSyncStatus(path.join(blocker, 'status.json'), { state: 'running' }));
});
