import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JS agent module
import { fixedInstallDir, resolveConfigDir, globalLockPath, mergeConfig, isAuthError } from '../tools/hikvision-sync/sync.mjs';

/**
 * Live 2026-12-29, second failure: pairing succeeded and the device
 * showed connected, but an old extracted folder kept polling with a
 * rotated token (401 every 30s) and the desktop icon led back to an
 * old folder whose .env was dead. Each folder had its own config and
 * lock, so copies could not see each other.
 *
 * Simulation: two old folders with dead tokens + a stray process-env
 * token + one fixed install folder with the live token. Any copy,
 * launched from anywhere, must resolve the fixed config/lock, verify
 * with the live token, and a dead-token copy must exit on 401 instead
 * of looping forever.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const syncPath = path.join(here, '..', 'tools', 'hikvision-sync', 'sync.mjs');
const liveToken = 'kdev_' + 'L'.repeat(43);
const deadToken = 'kdev_' + 'D'.repeat(43);

function writeEnv(dir: string, token: string, kelanyUrl: string, deviceIp = '192.168.1.162') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), [
    `DEVICE_IP=${deviceIp}`,
    'DEVICE_USER="admin"',
    'DEVICE_PASS="test-pass"',
    `KELANY_URL=${kelanyUrl}`,
    `DEVICE_TOKEN=${token}`,
    'POLL_SECONDS=30',
    ''
  ].join('\n'));
}

function runSync(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 15000) {
  return new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [syncPath, ...args], { cwd, env });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`sync did not exit within ${timeoutMs}ms; output: ${out}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { out += String(d); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

test('fixed install dir wins over old folders and stray env; lock is global', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-sync-sim-'));
  const localAppData = path.join(root, 'LocalAppData');
  const fixed = path.join(localAppData, 'KelanyFingerprintSync');
  const old1 = path.join(root, 'Desktop', 'kelany-fingerprint-sync');
  const old2 = path.join(root, 'Desktop', 'kelany-fingerprint-sync (3)', 'hikvision-sync');
  writeEnv(old1, deadToken, 'https://kelany-v3.vercel.app');
  writeEnv(old2, deadToken, 'https://kelany-v3.vercel.app');
  writeEnv(fixed, liveToken, 'https://kelany-v3.vercel.app');

  const env = { LOCALAPPDATA: localAppData, DEVICE_TOKEN: deadToken };
  assert.equal(fixedInstallDir(env), fixed);
  assert.equal(resolveConfigDir(old1, env), fixed);
  assert.equal(resolveConfigDir(old2, env), fixed);
  assert.equal(globalLockPath(old1, env), path.join(fixed, 'sync.lock'));
  assert.equal(globalLockPath(old2, env), path.join(fixed, 'sync.lock'));
  const merged = mergeConfig({ DEVICE_TOKEN: liveToken }, env);
  assert.equal(merged.DEVICE_TOKEN, liveToken);
  assert.equal(isAuthError(Object.assign(new Error('x'), { status: 401 })), true);
});

test('verify-auth launched from an old folder uses the fixed live token', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-sync-sim-'));
  const localAppData = path.join(root, 'LocalAppData');
  const fixed = path.join(localAppData, 'KelanyFingerprintSync');
  const old = path.join(root, 'kelany-fingerprint-sync (2)', 'hikvision-sync');
  const seenAuth: string[] = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization || ''));
    res.writeHead(req.headers.authorization === `Bearer ${liveToken}` ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ received: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const kelanyUrl = `http://127.0.0.1:${port}`;
    writeEnv(old, deadToken, kelanyUrl);
    writeEnv(fixed, liveToken, kelanyUrl);
    fs.copyFileSync(syncPath, path.join(old, 'sync.mjs'));
    const result = await runSync(['--verify-auth'], old, {
      ...process.env,
      LOCALAPPDATA: localAppData,
      DEVICE_TOKEN: deadToken,
      KELANY_URL: kelanyUrl
    });
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /المصادقة ناجحة/);
    assert.deepEqual(seenAuth, [`Bearer ${liveToken}`]);
  } finally {
    server.close();
  }
});

test('dead-token copy exits on 401 instead of looping every 30 seconds', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-sync-sim-'));
  const localAppData = path.join(root, 'LocalAppData');
  const fixed = path.join(localAppData, 'KelanyFingerprintSync');
  let kelanyHits = 0;
  const kelany = http.createServer((_req, res) => {
    kelanyHits += 1;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'DEVICE_UNAUTHORIZED' }));
  });
  const device = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ AcsEvent: { InfoList: [], responseStatusStrg: 'OK' } }));
  });
  await Promise.all([
    new Promise<void>((resolve) => kelany.listen(0, '127.0.0.1', resolve)),
    new Promise<void>((resolve) => device.listen(0, '127.0.0.1', resolve))
  ]);
  try {
    const kelanyPort = (kelany.address() as { port: number }).port;
    const devicePort = (device.address() as { port: number }).port;
    writeEnv(fixed, deadToken, `http://127.0.0.1:${kelanyPort}`, `127.0.0.1:${devicePort}`);
    const result = await runSync([], fixed, {
      ...process.env,
      LOCALAPPDATA: localAppData,
      DEVICE_TOKEN: liveToken
    });
    assert.equal(result.code, 2, result.out);
    assert.match(result.out, /401/);
    assert.match(result.out, /وقفت/);
    assert.equal(kelanyHits, 1);
  } finally {
    kelany.close();
    device.close();
  }
});
