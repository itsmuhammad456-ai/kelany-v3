import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
// @ts-expect-error plain JS agent module
import { syncOnce, DEFAULT_GRANTED_MINORS, DEFAULT_FAILED_MINORS } from '../tools/hikvision-sync/sync.mjs';

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port)));
}

test('network failure then return delivers backlog punch made during outage', async () => {
  const punches = [
    { major: 5, minor: 38, employeeNoString: '2', time: new Date(Date.now() - 120000).toISOString() }
  ];
  const device = http.createServer((req, res) => {
    if (!req.headers.authorization) {
      res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="IP Camera", nonce="abc", qop="auth", algorithm=MD5' });
      res.end('Document Error: Unauthorized');
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const cond = JSON.parse(body || '{}').AcsEventCond || {};
      const from = Date.parse(cond.startTime); const to = Date.parse(cond.endTime);
      const list = punches.filter((p) => Date.parse(p.time) >= from && Date.parse(p.time) <= to);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ AcsEvent: { responseStatusStrg: 'OK', InfoList: list } }));
    });
  });
  let kelanyDown = true;
  const received: any[] = [];
  const kelany = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (kelanyDown) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"message":"down"}'); return; }
      const parsed = JSON.parse(body || '{}');
      received.push(...(parsed.events || []));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: (parsed.events || []).length, inserted: (parsed.events || []).length, duplicates: 0, unmapped: 0, failed: 0 }));
    });
  });
  const devicePort = await listen(device);
  const kelanyPort = await listen(kelany);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-backlog-'));
  const statePath = path.join(dir, 'state.json');
  const statusPath = path.join(dir, 'status.json');
  const cfg = {
    deviceIp: `127.0.0.1:${devicePort}`, deviceUser: 'admin', devicePass: 'test-pass',
    kelanyUrl: `http://127.0.0.1:${kelanyPort}`, deviceToken: `kdev_${'a'.repeat(43)}`,
    pollSeconds: 30, deviceTransport: 'http', deviceScheme: 'http', devicePort,
    grantedMinors: DEFAULT_GRANTED_MINORS, failedMinors: DEFAULT_FAILED_MINORS
  };
  try {
    await assert.rejects(syncOnce(cfg, statePath, statusPath));
    assert.equal(fs.existsSync(statePath), false, 'watermark must not advance while Kelany is down');
    // Punch while sync is down; it stays on the terminal.
    punches.push({ major: 5, minor: 38, employeeNoString: '2', time: new Date(Date.now() - 30000).toISOString() });
    kelanyDown = false;
    await syncOnce(cfg, statePath, statusPath);
    assert.equal(received.length, 2);
    assert.ok(fs.existsSync(statePath));
    assert.equal(JSON.parse(fs.readFileSync(statusPath, 'utf8')).state, 'running');
  } finally {
    device.close(); kelany.close();
  }
});

test('verify-auth: network failure is not a dead pairing, only 401 is', async () => {
  let status = 503;
  const kelany = http.createServer((_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end('{"message":"x"}');
  });
  const port = await listen(kelany);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-verify-'));
  fs.writeFileSync(path.join(dir, '.env'), [
    'DEVICE_IP=127.0.0.1', 'DEVICE_USER=admin', 'DEVICE_PASS=test-pass',
    `KELANY_URL=http://127.0.0.1:${port}`, `DEVICE_TOKEN=kdev_${'b'.repeat(43)}`, 'POLL_SECONDS=30'
  ].join('\n'));
  const run = () => new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn(process.execPath, [path.join(process.cwd(), 'tools/hikvision-sync/sync.mjs'), '--verify-auth'], {
      env: { ...process.env, KELANY_SYNC_HOME: dir }
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code: Number(code), out }));
  });
  try {
    const network = await run();
    assert.equal(network.code, 5, network.out);
    assert.match(network.out, /@@AUTH@@ \{"ok":false,"kind":"(network|timeout|unreachable|reset)"/);
    status = 401;
    const auth = await run();
    assert.equal(auth.code, 2, auth.out);
    assert.match(auth.out, /@@AUTH@@ \{"ok":false,"kind":"auth"/);
  } finally { kelany.close(); }
});
