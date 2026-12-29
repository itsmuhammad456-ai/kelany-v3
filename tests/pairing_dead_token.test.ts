import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
// @ts-expect-error plain JS agent module
import { mergeConfig, pairWithKelany } from '../tools/hikvision-sync/sync.mjs';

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
